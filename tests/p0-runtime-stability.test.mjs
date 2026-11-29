// P0 runtime stability: run ends settled outside the 120 s event callback (P0-1), no probe storm in the
// reconcile loop (P0-2), and a running flag that always ends (P0-3). Each core change has a case that calls
// the changed function directly (not through another path), and a counter-case that keeps the protection it
// must not remove.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { createRunEndQueue, isRunEndEvent } from '../src/server/run-end-queue.mjs'
import { RUN_FLAG_STALE_MS, shouldEndStaleRunFlag, todoProbeDecision, topicProbeDecision } from '../src/server/run-liveness.mjs'
import { apply } from '../src/server/index.mjs'

const SEC = 1000
const never = () => new Promise(() => {})

/* ── pure modules ─────────────────────────────────────────────────────────────────────────────────── */

test('P0-1 queue: ends of one session stay in order, a held job blocks only its own session, retries are bounded', () => {
  const q = createRunEndQueue({ maxAttempts: 2 })
  const a1 = q.enqueue({ sessionId: 'A', kind: 'todo', todoId: 't1' })
  const b1 = q.enqueue({ sessionId: 'B', kind: 'chief' })
  const a2 = q.enqueue({ sessionId: 'A', kind: 'todo', todoId: 't1' })
  assert.deepEqual(q.due().map(j => j.id), [a1.id, b1.id], 'the second end of A waits for the first')
  assert.deepEqual(q.due(j => j === a1).map(j => j.id), [b1.id], 'a held job holds its session only')
  q.remove(a1)
  assert.deepEqual(q.due().map(j => j.id), [b1.id, a2.id])
  assert.equal(q.retry(b1), true, 'first retry kept')
  assert.equal(q.retry(b1), false, 'bounded: dropped at maxAttempts')
  assert.equal(q.size, 1)
  assert.ok(isRunEndEvent('chat.run.completed') && isRunEndEvent('chat.run.failed') && isRunEndEvent('chat.run.stopped'))
  assert.ok(!isRunEndEvent('chat.run.started'))
})

test('P0-2 decisions: fresh events skip the probe, an unchanged idle topic is not re-probed, anything else is', () => {
  const now = 1_000_000
  assert.equal(topicProbeDecision({ isRunning: true, lastEventAt: now - 5 * SEC, now }), 'skip-fresh')
  assert.equal(topicProbeDecision({ isRunning: true, lastEventAt: now - 25 * SEC, now }), 'probe', 'quiet running session is probed')
  const idleProbe = { at: now - 10 * SEC, topicUpdatedAt: 42 }
  assert.equal(topicProbeDecision({ isRunning: false, topicUpdatedAt: 42, idleProbe, now }), 'skip-idle')
  assert.equal(topicProbeDecision({ isRunning: false, topicUpdatedAt: 43, idleProbe, now }), 'probe', 'topic changed')
  assert.equal(topicProbeDecision({ isRunning: false, topicUpdatedAt: 42, idleProbe, hasQueue: true, now }), 'probe', 'queued follow-up')
  assert.equal(topicProbeDecision({ isRunning: false, topicUpdatedAt: 42, idleProbe, launching: true, now }), 'probe')
  assert.equal(topicProbeDecision({ isRunning: false, topicUpdatedAt: 42, idleProbe, lastEventAt: now - 1 * SEC, now }), 'probe', 'an event after the idle probe')
  assert.equal(topicProbeDecision({ isRunning: false, topicUpdatedAt: 42, idleProbe: { ...idleProbe, at: now - 61 * SEC }, now }), 'probe', 'idle recheck window over')
  assert.equal(todoProbeDecision({ lastEventAt: now - 1 * SEC, now }), 'skip-fresh')
  assert.equal(todoProbeDecision({ lastEventAt: 0, now }), 'probe')
})

test('P0-3 decision: only unknown for the whole window AND silent for the whole window ends a flag', () => {
  const now = 10_000_000
  const base = { isRunning: true, unknownSince: now - RUN_FLAG_STALE_MS, lastEventAt: 0, now }
  assert.equal(shouldEndStaleRunFlag(base), true)
  assert.equal(shouldEndStaleRunFlag({ ...base, unknownSince: now - RUN_FLAG_STALE_MS + 1 }), false, 'window not over')
  assert.equal(shouldEndStaleRunFlag({ ...base, lastEventAt: now - 10 * SEC }), false, 'the session spoke recently')
  assert.equal(shouldEndStaleRunFlag({ ...base, launching: true }), false, 'a launch under way')
  assert.equal(shouldEndStaleRunFlag({ ...base, unknownSince: 0 }), false, 'never unknown (host said working or idle)')
  assert.equal(shouldEndStaleRunFlag({ ...base, isRunning: false }), false)
})

/* ── Chief harness ────────────────────────────────────────────────────────────────────────────────── */

function makeChiefHost() {
  let seq = 0
  const sessions = new Map()
  const flags = { probeUnknown: false, hangMessages: false }
  const calls = { get: 0, messages: 0, run: 0 }
  const host = {
    agents: { async list() { return { agents: [] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) { const id = `sess-${++seq}`; sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input) {
        calls.run += 1
        const s = sessions.get(id)
        if (s) { s.is_running = true; s.messages.push({ id: String(++seq), role: 'user', content: input, timestamp: Math.floor(Date.now() / 1000) }) }
        return { run_id: `run-${seq}` }
      },
      async stop(id) { const s = sessions.get(id); if (s) s.is_running = false; return { ok: true } },
      async get(id) {
        calls.get += 1
        const s = sessions.get(id)
        if (!s) return null
        return flags.probeUnknown ? { session: { id } } : { session: s, is_running: s.is_running }
      },
      async messages(id, query = {}) {
        calls.messages += 1
        if (flags.hangMessages) return never()
        const all = sessions.get(id)?.messages || []
        const limit = Math.max(1, Number(query.limit) || 150)
        const offset = Math.max(0, Number(query.offset) || 0)
        const end = Math.max(0, all.length - offset)
        return { messages: all.slice(Math.max(0, end - limit), end), total: all.length, offset, limit, hasMore: false }
      },
    },
  }
  const push = (sid, role, content) => {
    const id = String(++seq)
    sessions.get(sid).messages.push({ id, role, content, timestamp: Math.floor(Date.now() / 1000) })
    return id
  }
  return { host, sessions, flags, calls, push }
}

function chiefSetup({ clockRef = null, config = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-p0-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const warnings = []
  const clock = clockRef ? () => clockRef.now : Date.now
  const orch = createOrchestrator({ db, dataDir, config, clock, log: { warn(msg, meta) { warnings.push({ msg, meta }) }, info() {}, error() {} }, settleDelaysMs: [0, 0, 0, 0] })
  const fake = makeChiefHost()
  const run = { identity: { userId: 1, profile: 'default' }, host: fake.host, messages: { emit() {}, notify() {} } }
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { root, db, orch, fake, run, warnings, cleanup }
}

async function startTurn(ctx, text = 'hi') {
  const { topic } = await ctx.orch.createTopic(ctx.run, {})
  await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text })
  const sid = ctx.db.getTopic(1, 'default', topic.id).chiefSessionId
  return { topicId: topic.id, sid }
}

const chiefTexts = (db, topicId) => db.getTopic(1, 'default', topicId).messages.filter(m => m.kind === 'chief').map(m => m.text)
const within = (p, ms) => Promise.race([p.then(() => 'done'), new Promise(r => setTimeout(() => r('pending'), ms))])

/* ── P0-1: the event callback ─────────────────────────────────────────────────────────────────────── */

test('P0-1: handleHostEventDeferred returns at once on a Chief run end, ends the running flag, and calls the host for nothing', async () => {
  const ctx = chiefSetup()
  try {
    const { db, orch, fake, run } = ctx
    const { topicId, sid } = await startTurn(ctx)
    assert.equal(db.getTopic(1, 'default', topicId).isRunning, true)
    fake.push(sid, 'assistant', 'FINAL')
    fake.sessions.get(sid).is_running = false
    // Every host read hangs: a callback that awaited one would never return (the host would cut it at 120 s).
    fake.flags.hangMessages = true
    const before = { ...fake.calls }
    const outcome = await within(orch.handleHostEventDeferred({ type: 'chat.run.completed', data: { session_id: sid } }, run), 300)
    assert.equal(outcome, 'done', 'the callback returns without waiting on the host')
    assert.deepEqual(fake.calls, before, 'no host call inside the callback')
    assert.equal(db.getTopic(1, 'default', topicId).isRunning, false, 'the flag ends with the event, not after a transcript read')
    assert.equal(orch.runEndQueueSize(), 1, 'the rest of the settle is queued')
    // The scheduler action, with its own (working) handle, does the rest.
    fake.flags.hangMessages = false
    const res = await orch.processRunEnds({ ...run })
    assert.equal(res.processed, 1)
    assert.equal(orch.runEndQueueSize(), 0)
    assert.deepEqual(chiefTexts(db, topicId), ['FINAL'], 'the reply is copied by the action')
  } finally { ctx.cleanup() }
})

test('P0-1 control: the synchronous path (rollback switch / tests) still awaits the host inside the callback', async () => {
  const ctx = chiefSetup()
  try {
    const { orch, fake, run } = ctx
    const { sid } = await startTurn(ctx)
    fake.sessions.get(sid).is_running = false
    fake.flags.hangMessages = true
    const outcome = await within(orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: sid } }, run), 300)
    assert.equal(outcome, 'pending', 'this is the hang the deferred path removes')
  } finally { ctx.cleanup() }
})

test('P0-1: a job whose handle ends mid-way is kept and settled by a later tick (bounded)', async () => {
  const ctx = chiefSetup()
  try {
    const { db, orch, fake, run } = ctx
    const { topicId, sid } = await startTurn(ctx)
    fake.push(sid, 'assistant', 'LATE')
    fake.sessions.get(sid).is_running = false
    await orch.handleHostEventDeferred({ type: 'chat.run.completed', data: { session_id: sid } }, run)
    const dead = new AbortController()
    dead.abort()
    const deadRun = { ...run, signal: dead.signal }
    const r1 = await orch.processRunEnds(deadRun)
    assert.equal(r1.processed, 0, 'nothing is done with an ended handle')
    assert.equal(orch.runEndQueueSize(), 1, 'the job is still there')
    await orch.processRunEnds(run)
    assert.equal(orch.runEndQueueSize(), 0)
    assert.deepEqual(chiefTexts(db, topicId), ['LATE'])
  } finally { ctx.cleanup() }
})

test('P0-1 counter-case: a failed Chief turn keeps its flag until the failover decides (no early clear)', async () => {
  const ctx = chiefSetup()
  try {
    const { db, orch, run } = ctx
    const { topicId, sid } = await startTurn(ctx)
    await orch.handleHostEventDeferred({ type: 'chat.run.failed', data: { session_id: sid, error: 'boom' } }, run)
    assert.equal(db.getTopic(1, 'default', topicId).isRunning, true, 'kept: a retry on a fallback model may follow')
    await orch.processRunEnds(run)
    const tp = db.getTopic(1, 'default', topicId)
    assert.equal(tp.isRunning, false)
    assert.match(tp.lastError, /boom/)
  } finally { ctx.cleanup() }
})

/* ── P0-1: the index.mjs wiring ───────────────────────────────────────────────────────────────────── */

function applyIndex(root, config) {
  const actions = new Map()
  const schedules = []
  let listener = null
  const dispose = apply({
    paths: { dataDir: join(root, 'idx-data') },
    config,
    extensions: {
      rpc: { register() { return () => {} } },
      tools: { register() { return () => {} } },
      actions: { register(def) { actions.set(def.name, def); return () => actions.delete(def.name) } },
    },
    events: { on(pat, fn) { listener = fn; return () => {} } },
    scheduler: { every(id, ms, action) { schedules.push({ id, ms, action }); return () => {} } },
    lifecycle: { add() {} },
    log: { info() {}, warn() {}, error() {} },
  })
  return { actions, schedules, listener: (...a) => listener(...a), dispose }
}

async function seedChiefTopic(root, sid) {
  // The plugin's database under the same data directory: a topic whose Chief session is `sid`, running.
  const db = createDatabase(join(root, 'idx-data'), {})
  const topic = db.createTopic(1, 'default', { title: 't' })
  db.updateTopic(1, 'default', topic.id, { chiefSessionId: sid, isRunning: true })
  return { db, topicId: topic.id }
}

for (const deferRunEnd of [true, false]) {
  test(`P0-1 wiring: deferRunEnd=${deferRunEnd} — the chat.* listener ${deferRunEnd ? 'returns without the host and the run-end action settles' : 'settles inside the callback (rollback)'}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'ekko-p0-idx-'))
    let idx = null
    let seeded = null
    try {
      idx = applyIndex(root, { deferRunEnd })
      assert.ok(idx.actions.has('run-end'), 'run-end action registered')
      assert.ok(idx.schedules.some(s => s.id === 'run-end-loop' && s.action === 'run-end'), 'run-end-loop scheduled')
      seeded = await seedChiefTopic(root, 'sid-x')
      const fake = makeChiefHost()
      fake.sessions.set('sid-x', { id: 'sid-x', messages: [], is_running: false })
      fake.flags.hangMessages = true
      const run = { identity: { userId: 1, profile: 'default' }, host: fake.host, messages: { emit() {}, notify() {} } }
      const outcome = await within(idx.listener({ type: 'chat.run.completed', data: { session_id: 'sid-x' } }, run), 300)
      assert.equal(outcome, deferRunEnd ? 'done' : 'pending')
      if (deferRunEnd) {
        assert.equal(fake.calls.messages, 0, 'no transcript read inside the callback')
        fake.flags.hangMessages = false
        fake.push('sid-x', 'assistant', 'VIA ACTION')
        const res = await idx.actions.get('run-end').execute({}, run)
        assert.equal(res.processed, 1)
        const texts = seeded.db.getTopic(1, 'default', seeded.topicId).messages.filter(m => m.kind === 'chief').map(m => m.text)
        assert.deepEqual(texts, ['VIA ACTION'])
      }
    } finally {
      try { seeded?.db.close() } catch {}
      try { idx?.dispose?.() } catch {}
      rmSync(root, { recursive: true, force: true })
    }
  })
}

/* ── P0-1: the test gate runs in the background ───────────────────────────────────────────────────── */

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()

function buildSetup(config) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-p0-gate-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const orch = createOrchestrator({ db, dataDir, config, log: { warn() {}, info() {}, error() {} }, settleDelaysMs: [0, 0, 0, 0] })
  let seq = 0
  const sessions = new Map()
  const probes = { connect: 0 }
  const host = {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) { const id = `sess-${++seq}`; sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input) {
        const s = sessions.get(id)
        if (s) { s.is_running = true; s.messages.push({ id: `u-${++seq}`, role: 'user', content: input, timestamp: Math.floor(Date.now() / 1000) }) }
        return { run_id: `run-${++seq}` }
      },
      async stop(id) { const s = sessions.get(id); if (s) s.is_running = false; return { ok: true } },
      async get(id) { const s = sessions.get(id); return s ? { session: s, is_running: s.is_running } : null },
      async messages(id) { return { messages: sessions.get(id)?.messages || [], total: 0, offset: 0, limit: 80, hasMore: false } },
      async connect(id, cb) {
        probes.connect += 1
        const timer = setTimeout(() => cb({ event: 'resumed', isWorking: Boolean(sessions.get(id)?.is_running), runStartedAt: 0, queueLength: 0 }), 0)
        return { close() { clearTimeout(timer) } }
      },
    },
  }
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {}, notify() {} } }
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { root, db, orch, run, sessions, probes, cleanup }
}

async function buildingCard(ctx, testCommand) {
  const { root, db, orch, run } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  await orch.saveAgent(run, { name: 'P0 Agent', role: 'builder', engine: 'codex', modelConfigs: [{ id: 'cfg-1', label: 'm', engine: 'codex', mode: 'global', provider: 'p', model: 'm1' }] })
  const agent = db.listAgents(1, 'default').find(a => a.name === 'P0 Agent')
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  const { project } = await orch.addProject(run, { name: 'P', repoPath, testCommand })
  const { topic } = await orch.createTopic(run, { projectId: project.id, autopilot: false })
  const { todo } = await orch.createTodo(run, { projectId: project.id, topicId: topic.id, title: 'T', agentId: agent.id })
  const built = await orch.startBuild(run, { todoId: todo.id, withPlan: false })
  assert.ok(built.worktreePath && existsSync(built.worktreePath))
  return built
}

function commitRound(ctx, card, text) {
  writeFileSync(join(card.worktreePath, 'a.txt'), 'feature\n')
  git(card.worktreePath, 'commit', '-am', 'feature')
  const s = ctx.sessions.get(card.buildSessionId)
  s.is_running = false
  s.messages.push({ id: `a-${s.messages.length}`, role: 'assistant', content: text, finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
}

test('P0-1: a test gate longer than the inline wait runs in the background; the card settles from its result on a later tick', async () => {
  const ctx = buildSetup({ gateInlineWaitMs: 50 })
  try {
    const card = await buildingCard(ctx, 'sleep 1.2')
    commitRound(ctx, card, '已实现并提交 feature，门禁 rc=0。')
    await ctx.orch.handleHostEventDeferred({ type: 'chat.run.completed', data: { session_id: card.buildSessionId } }, ctx.run)
    const t0 = Date.now()
    await ctx.orch.processRunEnds(ctx.run)
    assert.ok(Date.now() - t0 < 1000, 'the action did not wait for the whole gate')
    let cur = ctx.db.getTodo(1, 'default', card.id)
    assert.equal(cur.phase, 'building', 'waiting for the gate')
    assert.equal(ctx.orch.gateInFlightFor(card.id), true)
    assert.ok(cur.timeline.some(e => /测试门禁在后台运行/.test(e.event)), 'the card says why it waits')
    assert.equal(ctx.orch.runEndQueueSize(), 1, 'the job waits for the gate')
    // While the gate runs, ticks and reconcile passes do not settle the round a second time.
    await ctx.orch.processRunEnds(ctx.run)
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(ctx.db.getTodo(1, 'default', card.id).phase, 'building')
    await new Promise(r => setTimeout(r, 1600))
    assert.equal(ctx.orch.gateInFlightFor(card.id), false)
    await ctx.orch.processRunEnds(ctx.run)
    cur = ctx.db.getTodo(1, 'default', card.id)
    assert.notEqual(cur.phase, 'building', 'settled from the gate result')
    assert.equal(Number(cur.evidence.testRc), 0)
    assert.equal(ctx.orch.runEndQueueSize(), 0)
    assert.equal(cur.timeline.filter(e => /测试门禁在后台运行/.test(e.event)).length, 1, 'one line, not one per tick')
  } finally { ctx.cleanup() }
})

test('P0-1 counter-case: a gate within the inline wait settles in the same pass (no extra round trip)', async () => {
  const ctx = buildSetup({})
  try {
    const card = await buildingCard(ctx, 'true')
    commitRound(ctx, card, '已实现并提交 feature，门禁 rc=0。')
    await ctx.orch.handleHostEventDeferred({ type: 'chat.run.completed', data: { session_id: card.buildSessionId } }, ctx.run)
    await ctx.orch.processRunEnds(ctx.run)
    const cur = ctx.db.getTodo(1, 'default', card.id)
    assert.notEqual(cur.phase, 'building')
    assert.equal(Number(cur.evidence.testRc), 0)
    assert.ok(!cur.timeline.some(e => /测试门禁在后台运行/.test(e.event)))
  } finally { ctx.cleanup() }
})

/* ── P0-2: probes ─────────────────────────────────────────────────────────────────────────────────── */

test('P0-2: idle topics are probed once, not on every reconcile pass; an event or the recheck window brings the probe back', async () => {
  const clockRef = { now: Date.now() }
  const ctx = chiefSetup({ clockRef })
  try {
    const { orch, fake, run } = ctx
    const topics = []
    for (let i = 0; i < 4; i += 1) {
      const t = await startTurn(ctx, `q${i}`)
      fake.sessions.get(t.sid).is_running = false
      await orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: t.sid } }, run)
      topics.push(t)
    }
    const g0 = fake.calls.get
    await orch.reconcileActiveRuns(run)
    const afterFirst = fake.calls.get
    assert.equal(afterFirst - g0, 4, 'first pass: each idle topic is probed once')
    for (let i = 0; i < 5; i += 1) await orch.reconcileActiveRuns(run)
    assert.equal(fake.calls.get - afterFirst, 0, 'no probe of unchanged idle topics on the next passes')
    // A host event of one idle session after its idle probe (a run started from the Web UI, say).
    clockRef.now += 1 * SEC
    await orch.handleHostEvent({ type: 'chat.reasoning.delta', data: { session_id: topics[0].sid } }, run)
    const beforeEvent = fake.calls.get
    await orch.reconcileActiveRuns(run)
    assert.equal(fake.calls.get - beforeEvent, 1, 'exactly the session that spoke is probed')
    clockRef.now += 61 * SEC
    const beforeWindow = fake.calls.get
    await orch.reconcileActiveRuns(run)
    assert.equal(fake.calls.get - beforeWindow, 4, 'after the recheck window every idle topic is probed again')
  } finally { ctx.cleanup() }
})

test('P0-2: a running Chief session that just sent an event is not probed; once quiet it is', async () => {
  const clockRef = { now: Date.now() }
  const ctx = chiefSetup({ clockRef })
  try {
    const { orch, fake, run } = ctx
    const { sid } = await startTurn(ctx)
    await orch.handleHostEvent({ type: 'chat.reasoning.delta', data: { session_id: sid } }, run)
    const before = fake.calls.get
    await orch.reconcileActiveRuns(run)
    assert.equal(fake.calls.get, before, 'alive by its events: no probe')
    clockRef.now += 25 * SEC
    await orch.reconcileActiveRuns(run)
    assert.ok(fake.calls.get > before, 'quiet for longer than the window: probed')
  } finally { ctx.cleanup() }
})

test('P0-2: a building card whose session just sent an event is not probed by the reconcile pass; a quiet one is', async () => {
  const ctx = buildSetup({})
  try {
    const card = await buildingCard(ctx, 'true')
    await ctx.orch.handleHostEvent({ type: 'chat.reasoning.delta', data: { session_id: card.buildSessionId } }, ctx.run)
    const before = ctx.probes.connect
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(ctx.probes.connect, before, 'alive by its events: no probe socket')
    assert.equal(ctx.db.getTodo(1, 'default', card.id).phase, 'building')
  } finally { ctx.cleanup() }
})

/* ── P0-3: the running flag always ends ───────────────────────────────────────────────────────────── */

test('P0-3: a running flag the host cannot confirm, of a silent session, is ended after the stale window (not before)', async () => {
  const clockRef = { now: Date.now() }
  const ctx = chiefSetup({ clockRef })
  try {
    const { db, orch, fake, run } = ctx
    const { topicId, sid } = await startTurn(ctx)
    fake.push(sid, 'assistant', 'SAID BEFORE THE END WAS LOST')
    fake.flags.probeUnknown = true
    const t0 = clockRef.now
    await orch.reconcileActiveRuns(run)
    clockRef.now = t0 + RUN_FLAG_STALE_MS - 1 * SEC
    await orch.reconcileActiveRuns(run)
    assert.equal(db.getTopic(1, 'default', topicId).isRunning, true, 'inside the window: kept')
    clockRef.now = t0 + RUN_FLAG_STALE_MS + 1 * SEC
    await orch.reconcileActiveRuns(run)
    assert.equal(db.getTopic(1, 'default', topicId).isRunning, false, 'ended after the window')
    assert.ok(ctx.warnings.some(w => /running flag ended without an end event/.test(w.msg)), 'logged')
    assert.deepEqual(chiefTexts(db, topicId), ['SAID BEFORE THE END WAS LOST'])
  } finally { ctx.cleanup() }
})

test('P0-3 counter-case: events inside the window keep the flag, and a host that says "working" is never overruled', async () => {
  const clockRef = { now: Date.now() }
  const ctx = chiefSetup({ clockRef })
  try {
    const { db, orch, fake, run } = ctx
    const { topicId, sid } = await startTurn(ctx)
    fake.flags.probeUnknown = true
    const t0 = clockRef.now
    await orch.reconcileActiveRuns(run)
    clockRef.now = t0 + 100 * SEC
    await orch.handleHostEvent({ type: 'chat.reasoning.delta', data: { session_id: sid } }, run)
    clockRef.now = t0 + RUN_FLAG_STALE_MS + 1 * SEC
    await orch.reconcileActiveRuns(run)
    assert.equal(db.getTopic(1, 'default', topicId).isRunning, true, 'the session spoke 81 s ago: kept')
    // The host can tell again and says working: no window of silence ends it.
    fake.flags.probeUnknown = false
    fake.sessions.get(sid).is_running = true
    clockRef.now = t0 + 30 * 60 * SEC
    await orch.reconcileActiveRuns(run)
    assert.equal(db.getTopic(1, 'default', topicId).isRunning, true, 'host says working: kept')
  } finally { ctx.cleanup() }
})
