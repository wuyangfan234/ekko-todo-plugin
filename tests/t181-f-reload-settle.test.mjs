// #181 (F): a plugin reload (dispose + apply) must not swallow a settle under way. Live evidence 2026-11-30 09:51:
// a file change in the dev directory made Studio reload the plugin three times in 25 s; the test gate of #103 was
// aborted twice (rc=130), the settle was dropped ("写入已废弃"), and the card stayed `building` with nothing on the
// card and nothing that would resume it but the 30-minute stall watchdog.
//   F1 — a pending_settles row is written before the gate starts; dispose keeps it and writes one timeline line.
//   F2 — the next instance (alive 10 s) resumes it once; 24 h old or 3 attempts: stops with a timeline line.
//   F3 — an aborted gate never becomes a test result (no testRc 130, no false failure).
//   F4 — instances of a reload storm (younger than 10 s) resume nothing; two live instances resume once in total.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'

const SEC = 1000
const RELOAD_LINE = '门禁被插件重载中止，重载后重跑'
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()
const sleep = ms => new Promise(r => setTimeout(r, ms))

function setup(config = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t181f-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const hooks = { now: Date.now() }
  const logs = []
  const log = { warn(m) { logs.push(String(m)) }, info(m) { logs.push(String(m)) }, error() {} }
  let seq = 0
  const sessions = new Map()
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
        const timer = setTimeout(() => cb({ event: 'resumed', isWorking: Boolean(sessions.get(id)?.is_running), runStartedAt: 0, queueLength: 0 }), 0)
        return { close() { clearTimeout(timer) } }
      },
    },
  }
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {}, notify() {} } }
  const instances = []
  // One plugin instance (what apply() creates); the database outlives it, as across a Studio reload.
  const instance = (extra = {}) => {
    const orch = createOrchestrator({ db, dataDir, config: { gateInlineWaitMs: 50, chiefGateResweepMinutes: 0, chiefBuildingResweepMinutes: 0, chiefCatchUpSync: false, ...config }, log, settleDelaysMs: [0, 0, 0, 0], clock: () => hooks.now, ...extra })
    instances.push(orch)
    return orch
  }
  const cleanup = () => { for (const o of instances) { try { o.dispose() } catch {} } try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { root, db, run, sessions, hooks, logs, instance, cleanup }
}

async function buildingCard(ctx, orch, testCommand) {
  const { root, db, run } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  await orch.saveAgent(run, { name: 'F Agent', role: 'builder', engine: 'codex', modelConfigs: [{ id: 'cfg-1', label: 'm', engine: 'codex', mode: 'global', provider: 'p', model: 'm1' }] })
  const agent = db.listAgents(1, 'default').find(a => a.name === 'F Agent')
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  const { project } = await orch.addProject(run, { name: 'P', repoPath, testCommand })
  const { topic } = await orch.createTopic(run, { projectId: project.id, autopilot: false })
  const { todo } = await orch.createTodo(run, { projectId: project.id, topicId: topic.id, title: '重载卡', agentId: agent.id })
  const built = await orch.startBuild(run, { todoId: todo.id, withPlan: false })
  assert.ok(built.worktreePath && existsSync(built.worktreePath))
  writeFileSync(join(built.worktreePath, 'a.txt'), 'feature\n')
  git(built.worktreePath, 'commit', '-am', 'feature')
  const s = ctx.sessions.get(built.buildSessionId)
  s.is_running = false
  s.messages.push({ id: `a-${s.messages.length}`, role: 'assistant', content: '已实现并提交 feature，门禁 rc=0。', finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
  return built
}

// The build run ends and its settle starts the (slow) gate in the background.
async function endRound(ctx, orch, card) {
  await orch.handleHostEventDeferred({ type: 'chat.run.completed', data: { session_id: card.buildSessionId } }, ctx.run)
  await orch.processRunEnds(ctx.run)
}

const card = (ctx, id) => ctx.db.getTodo(1, 'default', id)
const lines = (ctx, id) => card(ctx, id).timeline.map(e => String(e.event))
const slowGate = marker => `test -f ${marker} || sleep 30`

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms
  while (Date.now() < end) { if (fn()) return true; await sleep(20) }
  return fn()
}

test('#181 F① gate cut by a reload: card stays building with a pending row and no failure; the next instance reruns the gate and settles', async () => {
  const ctx = setup()
  try {
    const marker = join(ctx.root, 'gate-ok')
    const a = ctx.instance()
    const built = await buildingCard(ctx, a, slowGate(marker))
    await endRound(ctx, a, built)
    assert.equal(a.gateInFlightFor(built.id), true, 'gate runs in the background')
    assert.equal(ctx.db.getPendingSettle(built.id)?.stage, 'gate', 'written ahead of the gate')
    a.dispose()
    await sleep(300) // the aborted gate process ends
    let cur = card(ctx, built.id)
    assert.equal(cur.phase, 'building')
    assert.notEqual(Number(cur.evidence.testRc), 130, 'the abort is no test result')
    assert.ok(!['failed'].includes(cur.gateKind))
    const rec = ctx.db.getPendingSettle(built.id)
    assert.ok(rec, 'pending row kept across the reload')
    assert.deepEqual({ stage: rec.stage, sessionId: rec.sessionId, attempts: rec.attempts }, { stage: 'gate', sessionId: built.buildSessionId, attempts: 0 })
    assert.ok(rec.tail.includes(':'), 'tail fingerprint head:tree')
    assert.equal(lines(ctx, built.id).filter(l => l === RELOAD_LINE).length, 1, 'one line on the card')
    // Next instance (the gate passes now).
    writeFileSync(marker, 'ok')
    const b = ctx.instance()
    ctx.hooks.now += 11 * SEC
    await b.reconcileActiveRuns(ctx.run)
    assert.ok(await waitFor(() => card(ctx, built.id).phase !== 'building'), 'settled')
    cur = card(ctx, built.id)
    assert.equal(cur.phase, 'review')
    assert.equal(Number(cur.evidence.testRc), 0)
    assert.ok(lines(ctx, built.id).some(l => l.includes('插件重载后自动续结算（第 1/3 次，等门禁阶段）')))
    assert.equal(lines(ctx, built.id).filter(l => l.startsWith('构建完成')).length, 1)
    assert.equal(ctx.db.getPendingSettle(built.id), null, 'row removed when the round is settled')
  } finally { ctx.cleanup() }
})

test('#181 F② reload while the gate result was being written: no second settle, one triage line, no second review', async () => {
  const ctx = setup()
  try {
    const a = ctx.instance()
    const built = await buildingCard(ctx, a, 'true')
    // The gate passed and the settle wrote it (card at the merge gate) ...
    await endRound(ctx, a, built)
    const settled = card(ctx, built.id)
    assert.equal(settled.phase, 'review')
    // ... but the reload came before the row could go: an earlier instance's finalize row is still there.
    ctx.db.upsertPendingSettle(1, 'default', { todoId: built.id, sessionId: built.buildSessionId, runId: built.buildRunId, phase: 'building', stage: 'finalize', tail: 'x:y', note: 'rc=0' }, ctx.hooks.now)
    a.dispose()
    const b = ctx.instance()
    ctx.hooks.now += 11 * SEC
    await b.reconcileActiveRuns(ctx.run)
    ctx.hooks.now += 11 * SEC
    await b.reconcileActiveRuns(ctx.run)
    const cur = card(ctx, built.id)
    assert.equal(cur.phase, 'review')
    assert.equal(cur.reviewSessionId || '', settled.reviewSessionId || '', 'no review dispatched by the resume')
    assert.equal(lines(ctx, built.id).filter(l => l.startsWith('构建完成')).length, 1, 'triage written once')
    assert.ok(!lines(ctx, built.id).some(l => l.includes('自动续结算')), 'a round that is over is not resumed')
    assert.equal(ctx.db.getPendingSettle(built.id), null)
  } finally { ctx.cleanup() }
})

test('#181 F② (still building): reload after the gate passed but before the card was written: settled exactly once on resume', async () => {
  const ctx = setup()
  try {
    const a = ctx.instance()
    const built = await buildingCard(ctx, a, 'true')
    // The reload hit between the gate result (finalize row written) and the card write.
    ctx.db.upsertPendingSettle(1, 'default', { todoId: built.id, sessionId: built.buildSessionId, runId: built.buildRunId, phase: 'building', stage: 'finalize', tail: 'x:y', note: 'rc=0' }, ctx.hooks.now)
    a.dispose()
    const b = ctx.instance()
    ctx.hooks.now += 11 * SEC
    await b.reconcileActiveRuns(ctx.run)
    ctx.hooks.now += 11 * SEC
    await b.reconcileActiveRuns(ctx.run)
    const cur = card(ctx, built.id)
    assert.equal(cur.phase, 'review')
    assert.equal(lines(ctx, built.id).filter(l => l.startsWith('构建完成')).length, 1, 'triage written once')
    assert.equal(lines(ctx, built.id).filter(l => l.includes('自动续结算（第 1/3 次，写结算阶段）')).length, 1)
    assert.equal(lines(ctx, built.id).filter(l => l.includes('派发独立')).length, 0, 'no review dispatched (topic not AUTO)')
    assert.equal(ctx.db.getPendingSettle(built.id), null)
  } finally { ctx.cleanup() }
})

test('#181 F③ a pending row older than 24 h is not resumed; the card says why, once, and no other path settles it', async () => {
  const ctx = setup()
  try {
    const marker = join(ctx.root, 'gate-ok')
    const a = ctx.instance()
    const built = await buildingCard(ctx, a, slowGate(marker))
    await endRound(ctx, a, built)
    a.dispose()
    await sleep(200)
    writeFileSync(marker, 'ok')
    const b = ctx.instance()
    ctx.hooks.now += 25 * 60 * 60 * SEC
    await b.reconcileActiveRuns(ctx.run)
    ctx.hooks.now += 11 * SEC
    await b.reconcileActiveRuns(ctx.run)
    await sleep(200)
    const cur = card(ctx, built.id)
    assert.equal(cur.phase, 'building', 'not settled automatically')
    assert.equal(lines(ctx, built.id).filter(l => l.startsWith('待结算记录已超过 24 小时')).length, 1)
    assert.ok(!lines(ctx, built.id).some(l => l.includes('自动续结算（第')))
    assert.equal(ctx.db.getPendingSettle(built.id)?.stage, 'expired')
  } finally { ctx.cleanup() }
})

test('#181 F④ reload storm: reloads within 10 s resume once; a resume a storm reload cuts off is not counted; two live instances resume once', async () => {
  const ctx = setup()
  try {
    const marker = join(ctx.root, 'gate-ok')
    const a = ctx.instance()
    const built = await buildingCard(ctx, a, slowGate(marker))
    await endRound(ctx, a, built)
    a.dispose()
    await sleep(200)
    const resumes = () => lines(ctx, built.id).filter(l => l.includes('插件重载后自动续结算（第')).length
    // Reload 1: b resumes at once (gate still slow), reload 2 cuts it 4 s later.
    const b = ctx.instance()
    await b.reconcileActiveRuns(ctx.run)
    assert.equal(resumes(), 1)
    assert.equal(b.gateInFlightFor(built.id), true)
    ctx.hooks.now += 4 * SEC
    b.dispose()
    await sleep(200)
    assert.equal(ctx.db.getPendingSettle(built.id).attempts, 0, 'a storm reload gives the attempt back')
    // Reload 2 instance, still inside the 10 s window of b's claim: handles nothing.
    const c = ctx.instance()
    await c.reconcileActiveRuns(ctx.run)
    ctx.hooks.now += 3 * SEC
    await c.reconcileActiveRuns(ctx.run)
    assert.equal(resumes(), 1, 'only one resume inside 10 s')
    assert.equal(c.gateInFlightFor(built.id), false, 'no second gate inside the window')
    assert.equal(card(ctx, built.id).phase, 'building', 'and no other path settled it')
    c.dispose()
    // Two live instances after the window: one resume between them.
    writeFileSync(marker, 'ok')
    const d = ctx.instance()
    const e = ctx.instance()
    ctx.hooks.now += 11 * SEC
    await Promise.all([d.reconcileActiveRuns(ctx.run), e.reconcileActiveRuns(ctx.run)])
    assert.ok(await waitFor(() => card(ctx, built.id).phase === 'review'))
    assert.equal(resumes(), 2, 'one more resume, not two')
    assert.equal(lines(ctx, built.id).filter(l => l.startsWith('构建完成')).length, 1)
  } finally { ctx.cleanup() }
})

test('#181 F⑤ attempts are capped at 3, then one stop line and the row stays (no silent re-settle)', async () => {
  const ctx = setup()
  try {
    const marker = join(ctx.root, 'gate-ok')
    let inst = ctx.instance()
    const built = await buildingCard(ctx, inst, slowGate(marker))
    await endRound(ctx, inst, built)
    for (let i = 0; i < 3; i += 1) {
      inst.dispose()
      await sleep(200)
      inst = ctx.instance()
      ctx.hooks.now += 11 * SEC
      await inst.reconcileActiveRuns(ctx.run) // resumes; the gate is slow again and the next reload cuts it
      assert.equal(ctx.db.getPendingSettle(built.id).attempts, i + 1)
    }
    inst.dispose()
    await sleep(200)
    inst = ctx.instance()
    ctx.hooks.now += 11 * SEC
    await inst.reconcileActiveRuns(ctx.run)
    await inst.reconcileActiveRuns(ctx.run)
    assert.equal(lines(ctx, built.id).filter(l => l.startsWith('插件重载后已自动续结算 3 次仍未完成')).length, 1)
    assert.equal(ctx.db.getPendingSettle(built.id).stage, 'stopped')
    assert.equal(card(ctx, built.id).phase, 'building')
    assert.equal(inst.gateInFlightFor(built.id), false, 'no fourth gate')
  } finally { ctx.cleanup() }
})

test('#181 F3 lock: an aborted gate result in a live instance is not written as a test result (no rc=130 at the merge gate)', async () => {
  const ctx = setup()
  try {
    const aborted = async () => ({ executed: true, aborted: true, exitCode: 130, durationMs: 10, summary: 'Aborted (rc=130, 0.0s) | 门禁已中止：插件实例已卸载', failures: [], failureCount: 0 })
    const a = ctx.instance({ testGateImpl: aborted })
    const built = await buildingCard(ctx, a, 'true')
    await endRound(ctx, a, built)
    const cur = card(ctx, built.id)
    assert.equal(cur.phase, 'building', 'not moved to the merge gate')
    assert.notEqual(Number(cur.evidence.testRc), 130)
    assert.ok(!lines(ctx, built.id).some(l => l.includes('测试 rc=130')))
    assert.ok(lines(ctx, built.id).includes(RELOAD_LINE))
    assert.equal(ctx.db.getPendingSettle(built.id)?.note, 'aborted', 'kept pending')
  } finally { ctx.cleanup() }
})

test('#181 F control: settleResumeOnReload false writes no row and keeps the old drop behaviour', async () => {
  const ctx = setup({ settleResumeOnReload: false })
  try {
    const marker = join(ctx.root, 'gate-ok')
    const a = ctx.instance()
    const built = await buildingCard(ctx, a, slowGate(marker))
    await endRound(ctx, a, built)
    assert.equal(ctx.db.getPendingSettle(built.id), null)
    a.dispose()
    await sleep(200)
    assert.ok(!lines(ctx, built.id).includes(RELOAD_LINE))
  } finally { ctx.cleanup() }
})
