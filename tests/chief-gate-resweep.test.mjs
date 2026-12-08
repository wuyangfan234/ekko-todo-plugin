// #248: a card at a Chief gate (review / confirm, gateOwner chief) whose wake landed — the Chief answered — but
// that nobody moved on (no merge, no plan confirmed, no dispatch) is woken again by sweepStalledChiefGates.
// #247's ledger owns a wake that did not land (pending row → resumePendingWakes); this pass must not send a second
// wake for such a card. Trigger matrix: each condition that must hold has a case where it does not, and no wake goes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'

const MIN = 60 * 1000

function setup(config = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t248-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const log = { warn() {}, info() {}, error() {} }
  const hooks = { now: Date.now() }
  const orch = createOrchestrator({ db, dataDir, config: { chiefGateResweepMinutes: 10, chiefBuildingResweepMinutes: 0, ...config }, log, settleDelaysMs: [0, 0, 0, 0], clock: () => hooks.now })
  let seq = 0
  const sessions = new Map()
  const calls = { inputs: [], sessions: [] }
  const host = {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) { const id = `sess-${++seq}`; sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input) {
        calls.inputs.push(typeof input === 'string' ? input : JSON.stringify(input))
        calls.sessions.push(id)
        const s = sessions.get(id)
        if (s) { s.is_running = true; s.messages.push({ id: `u-${++seq}`, role: 'user', content: typeof input === 'string' ? input : JSON.stringify(input), timestamp: 1 }) }
        return { run_id: `run-${++seq}` }
      },
      async stop(id) { const s = sessions.get(id); if (s) s.is_running = false; return { ok: true } },
      async get(id) { const s = sessions.get(id); return s ? { session: s, is_running: s.is_running } : null },
      async messages(id) { return { messages: sessions.get(id)?.messages || [], total: 0, offset: 0, limit: 80, hasMore: false } },
      async connect(id, cb) {
        const timer = setTimeout(() => cb({ event: 'resumed', isWorking: Boolean(sessions.get(id)?.is_running), runStartedAt: 0, queueLength: 0 }), 0)
        return { close() { clearTimeout(timer) } }
      },
    },
  }
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {}, notify() {} } }
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { root, db, orch, run, calls, sessions, hooks, cleanup }
}

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()
function makeRepo(root) {
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  return repoPath
}

const get = (ctx, id) => ctx.db.getTodo(1, 'default', id)
const topicOf = (ctx, id) => ctx.db.getTopic(1, 'default', id)
const timeline = (ctx, id) => (get(ctx, id).timeline || []).map(e => String(e.event || ''))
const topicTexts = (ctx, id) => (topicOf(ctx, id).messages || []).map(m => String(m.text || ''))
const resweepInputs = ctx => ctx.calls.inputs.filter((t, i) => ctx.calls.sessions[i] === 'sess-chief' && t.includes('reason=gate_resweep'))
const bucketKey = (ctx, made, phase = 'review') => `${phase}:chiefresweep:${made.todo.id}:${Math.floor(ctx.hooks.now / (10 * MIN))}`
const sweep = ctx => ctx.orch.sweepStalledChiefGates(ctx.run)

// A card at a Chief gate of an AUTO topic whose Chief session exists and is idle.
async function gateCard(ctx, { phase = 'review', gateKind = 'merge', autopilot = true, chief = true } = {}) {
  const { db, orch, run, root } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  const { project } = await orch.addProject(run, { name: 'P', repoPath: makeRepo(root), testCommand: 'true' })
  const { topic } = await orch.createTopic(run, { projectId: project.id, autopilot })
  const { todo } = await orch.createTodo(run, { projectId: project.id, topicId: topic.id, title: '关口卡', kind: 'feature' })
  db.updateTodo(1, 'default', todo.id, { phase, gateOwner: 'chief', gateKind })
  if (!db.getActiveWatchesForTodo(1, 'default', todo.id).some(w => w.topicId === topic.id)) db.watchTodo(1, 'default', topic.id, todo.id, 'manager')
  ctx.sessions.set('sess-chief', { id: 'sess-chief', messages: [], is_running: false })
  db.updateTopic(1, 'default', topic.id, { chiefSessionId: chief ? 'sess-chief' : '', isRunning: false })
  return { project, topic, todo: get(ctx, todo.id) }
}

// The Chief answered the wake (settles the ledger row) and did nothing with the card.
async function chiefAnswers(ctx) {
  const s = ctx.sessions.get('sess-chief')
  s.is_running = false
  s.messages.push({ id: `a-${s.messages.length + 1}`, role: 'assistant', content: '收到，稍后处理。', timestamp: 2 })
  await ctx.orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: 'sess-chief' } }, ctx.run)
}

// ── positive ────────────────────────────────────────────────────────────────────────────────────────────

test('#248 P1: a review card the Chief answered but left is woken once, key <phase>:chiefresweep:<id>:<bucket>, timeline + topic line', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    ctx.hooks.now += 11 * MIN
    assert.equal(await sweep(ctx), 1)
    assert.equal(resweepInputs(ctx).length, 1)
    const key = bucketKey(ctx, made)
    assert.equal(ctx.db.hasWakeKey(key), true, key)
    const row = ctx.db.getWakeDelivery(key)
    assert.equal(row?.state, 'pending', 'the resweep wake is in the #247 ledger')
    const line = `#${made.todo.number} 在总管关口（review/merge）停留约 11 分钟且总管空闲，已重新唤醒总管（第 1/2 次）`
    assert.equal(timeline(ctx, made.todo.id).filter(e => e.includes(line)).length, 1, timeline(ctx, made.todo.id).join(' | '))
    assert.equal(topicTexts(ctx, made.topic.id).filter(t => t.includes(line)).length, 1, topicTexts(ctx, made.topic.id).join(' | '))
    const card = get(ctx, made.todo.id)
    assert.deepEqual({ phase: card.phase, gateOwner: card.gateOwner, gateKind: card.gateKind }, { phase: 'review', gateOwner: 'chief', gateKind: 'merge' }, 'no phase / gate field written')
    await chiefAnswers(ctx)
    assert.equal(ctx.db.getWakeDelivery(key)?.state, 'settled')
  } finally { ctx.cleanup() }
})

test('#248 P2: confirm (plan) is covered too', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx, { phase: 'confirm', gateKind: 'plan' })
    ctx.hooks.now += 11 * MIN
    await sweep(ctx)
    assert.equal(resweepInputs(ctx).length, 1)
    assert.equal(ctx.db.hasWakeKey(bucketKey(ctx, made, 'confirm')), true)
  } finally { ctx.cleanup() }
})

test('#248 P3: capped at chiefGateResweepMax; the stop is written once on the card and once in the topic', async () => {
  const ctx = setup({ chiefGateResweepMax: 2 })
  try {
    const made = await gateCard(ctx)
    const t0 = ctx.hooks.now
    for (const m of [11, 22]) {
      ctx.hooks.now = t0 + m * MIN
      await sweep(ctx)
      await chiefAnswers(ctx)
    }
    assert.equal(resweepInputs(ctx).length, 2)
    for (const m of [33, 44, 90]) { ctx.hooks.now = t0 + m * MIN; await sweep(ctx) }
    assert.equal(resweepInputs(ctx).length, 2, 'no third wake')
    const stop = `关口重扫已唤醒总管 2 次，#${made.todo.number} 仍停在总管关口`
    assert.equal(timeline(ctx, made.todo.id).filter(e => e.includes(stop)).length, 1)
    assert.equal(topicTexts(ctx, made.topic.id).filter(t => t.includes(stop)).length, 1)
    assert.ok(timeline(ctx, made.todo.id).some(e => e.includes('第 2/2 次')))
  } finally { ctx.cleanup() }
})

// ── trigger matrix: a condition missing → no wake ───────────────────────────────────────────────────────

test('#248 M1: no Chief session → no wake', async () => {
  const ctx = setup()
  try {
    await gateCard(ctx, { chief: false })
    ctx.hooks.now += 60 * MIN
    assert.equal(await sweep(ctx), 0)
    assert.equal(resweepInputs(ctx).length, 0)
  } finally { ctx.cleanup() }
})

test('#248 M2: AUTO off → no wake', async () => {
  const ctx = setup()
  try {
    await gateCard(ctx, { autopilot: false })
    ctx.hooks.now += 60 * MIN
    assert.equal(await sweep(ctx), 0)
    assert.equal(resweepInputs(ctx).length, 0)
  } finally { ctx.cleanup() }
})

test('#248 M3: gateOwner human → never touched (review and confirm)', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    ctx.db.updateTodo(1, 'default', made.todo.id, { gateOwner: 'human' })
    ctx.hooks.now += 60 * MIN
    assert.equal(await sweep(ctx), 0)
    ctx.db.updateTodo(1, 'default', made.todo.id, { phase: 'confirm', gateKind: 'plan', gateOwner: 'human' })
    ctx.hooks.now += 60 * MIN
    assert.equal(await sweep(ctx), 0)
    assert.equal(resweepInputs(ctx).length, 0)
    assert.ok(!timeline(ctx, made.todo.id).some(e => e.includes('关口重扫')))
  } finally { ctx.cleanup() }
})

test('#248 M4: the card changed within the window → no wake', async () => {
  const ctx = setup()
  try {
    await gateCard(ctx)
    ctx.hooks.now += 9 * MIN
    assert.equal(await sweep(ctx), 0)
    assert.equal(resweepInputs(ctx).length, 0)
  } finally { ctx.cleanup() }
})

test('#248 M5: the Chief is busy (running flag / host says working) → no wake', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    ctx.hooks.now += 11 * MIN
    ctx.sessions.get('sess-chief').is_running = true
    assert.equal(await sweep(ctx), 0, 'host says working')
    ctx.sessions.get('sess-chief').is_running = false
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: true })
    assert.equal(await sweep(ctx), 0, 'running flag')
    assert.equal(resweepInputs(ctx).length, 0)
  } finally { ctx.cleanup() }
})

test('#248 M6: the card has a pending #247 ledger row → no new wake (the ledger resume owns it)', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    ctx.hooks.now += 11 * MIN
    ctx.db.upsertWakeDelivery(1, 'default', { wakeKey: `wake:${made.todo.id}:1:review:review_approved`, todoId: made.todo.id, topicId: made.topic.id, reason: 'review_approved', phase: 'review', gateKind: 'merge', text: 'x' }, { sessionId: 'sess-chief', at: ctx.hooks.now })
    assert.equal(await sweep(ctx), 0)
    assert.equal(resweepInputs(ctx).length, 0)
    assert.equal(ctx.db.hasWakeKey(bucketKey(ctx, made)), false)
  } finally { ctx.cleanup() }
})

test('#248 M7: chiefGateResweepMinutes 0 → off, exactly as before (no wake, no line)', async () => {
  const ctx = setup({ chiefGateResweepMinutes: 0 })
  try {
    const made = await gateCard(ctx)
    ctx.hooks.now += 24 * 60 * MIN
    assert.equal(await sweep(ctx), 0)
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(resweepInputs(ctx).length, 0)
    assert.ok(!timeline(ctx, made.todo.id).some(e => e.includes('关口重扫')))
    assert.ok(!topicTexts(ctx, made.topic.id).some(t => t.includes('关口重扫')))
  } finally { ctx.cleanup() }
})

// ── with the #247 ledger: one resweep = one delivery ────────────────────────────────────────────────────

test('#248 L1: a resweep wake that did not land is not swept again in the next window; one key, one ledger row', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const t0 = ctx.hooks.now
    ctx.hooks.now = t0 + 11 * MIN
    await sweep(ctx)
    const first = bucketKey(ctx, made)
    // The turn is lost: stopped by nobody we know of, no reply; #247 keeps the row pending.
    ctx.sessions.get('sess-chief').is_running = false
    await ctx.orch.handleHostEvent({ type: 'chat.run.stopped', data: { session_id: 'sess-chief' } }, ctx.run)
    assert.equal(ctx.db.getWakeDelivery(first)?.state, 'pending')
    assert.equal(topicOf(ctx, made.topic.id).isRunning, false)
    ctx.hooks.now = t0 + 22 * MIN
    assert.equal(await sweep(ctx), 0)
    assert.equal(ctx.db.hasWakeKey(bucketKey(ctx, made)), false, 'no key of the next window')
    const rows = ctx.db.listPendingWakeDeliveries(1, 'default', { todoId: made.todo.id })
    assert.deepEqual(rows.map(r => r.wakeKey), [first])
    assert.equal(rows[0].attempt, 1)
    assert.equal(resweepInputs(ctx).length, 1)
  } finally { ctx.cleanup() }
})

test('#248 L3: a pending row held only as the in-flight wake of an idle Chief (run end lost) does not block the resweep', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const todo = get(ctx, made.todo.id)
    await ctx.orch.maybeWakeChief(ctx.run, 1, 'default', todo, made.project, 'review_approved')
    const lost = `wake:${todo.id}:${todo.revision}:review:review_approved`
    assert.equal(ctx.db.getWakeDelivery(lost)?.state, 'pending')
    // The host run ended, no end event reached the plugin; the reconcile probe ends the running flag.
    ctx.sessions.get('sess-chief').is_running = false
    const t0 = ctx.hooks.now
    ctx.hooks.now = t0 + 2 * MIN
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(topicOf(ctx, made.topic.id).isRunning, false, 'the probe ended the running flag')
    assert.equal(resweepInputs(ctx).length, 0)
    ctx.hooks.now = t0 + 11 * MIN
    assert.equal(ctx.db.getWakeDelivery(lost)?.state, 'pending', 'the lost wake is still pending')
    assert.equal(await sweep(ctx), 1)
    assert.equal(resweepInputs(ctx).length, 1)
  } finally { ctx.cleanup() }
})

test('#248 rollback: chiefWakeLedger false + a pending row left from before the rollback does not block the resweep', async () => {
  const ctx = setup({ chiefWakeLedger: false })
  try {
    const made = await gateCard(ctx)
    ctx.db.upsertWakeDelivery(1, 'default', { wakeKey: `review:resweep:${made.todo.id}:0`, todoId: made.todo.id, topicId: made.topic.id, reason: 'review_approved', phase: 'review', gateKind: 'merge', text: 'old' }, { sessionId: 'sess-chief', at: ctx.hooks.now - 60 * MIN })
    ctx.hooks.now += 60 * MIN
    assert.equal(await sweep(ctx), 1)
    assert.equal(resweepInputs(ctx).length, 1)
  } finally { ctx.cleanup() }
})

test('#248 L2: the same window never claims its key twice (repeat passes, and the #179 key of that window counts)', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    ctx.hooks.now += 11 * MIN
    // A key the #179 build sent in this window before the reload.
    ctx.db.claimWakeKey(`review:resweep:${made.todo.id}:${Math.floor(ctx.hooks.now / (10 * MIN))}`, made.todo.id, made.topic.id)
    assert.equal(await sweep(ctx), 0)
    assert.equal(resweepInputs(ctx).length, 0)
    ctx.hooks.now += 10 * MIN
    await sweep(ctx)
    await chiefAnswers(ctx)
    await sweep(ctx)
    assert.equal(resweepInputs(ctx).length, 1)
  } finally { ctx.cleanup() }
})
