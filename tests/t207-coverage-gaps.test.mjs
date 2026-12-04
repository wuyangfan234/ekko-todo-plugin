// #207: the two guards of #205 that no test held (found by the independent review of #205, which broke the
// code in a scratch copy and looked for a test that turns red).
//  - yieldResetOnDeliverable (settleWorkerRunInner): a round accepted as a TEXT deliverable ends a premature
//    hand-back chain (evidence.yieldNudges back to 0), and writes nothing when the count is 0 or
//    config.prematureYieldNudge is false. t205 only covers the reset on the build gate (nudgeCountsReset).
//  - `!stopped` in the red-test-gate resume: a round somebody stopped is never sent back for an automatic fix.
// Tests only: no file under src/ is changed by this card.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'

// ---- harness (same shape as tests/t205-yield-and-test-fix-nudges.test.mjs) ---------------------------------

function makeHost(state) {
  const { sessions, calls } = state
  return {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) { calls.create += 1; const id = `sess-${++state.seq}`; sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input) {
        calls.run += 1
        calls.inputs.push(String(input))
        calls.sessions.push(id)
        const s = sessions.get(id)
        if (s) { s.is_running = true; s.messages.push({ id: `u-${++state.seq}`, role: 'user', content: input, timestamp: Math.floor(Date.now() / 1000) }) }
        return { run_id: `run-${++state.seq}` }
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
}

// `gate`: what the injected test gate answers (a function, called once per gate run).
function setup({ config = {}, gate = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t207-'))
  const dataDir = join(root, 'data')
  const state = { seq: 0, sessions: new Map(), calls: { create: 0, run: 0, inputs: [], sessions: [] }, gateRuns: 0 }
  const log = { warn() {}, info() {}, error() {} }
  const ctx = { root, dataDir, state, sessions: state.sessions, calls: state.calls }
  ctx.db = createDatabase(dataDir, {})
  ctx.orch = createOrchestrator({
    db: ctx.db, dataDir, config, log, settleDelaysMs: [0, 0, 0, 0],
    ...(gate ? { testGateImpl: async () => { state.gateRuns += 1; return gate(state.gateRuns) } } : {}),
  })
  ctx.run = { identity: { userId: 1, profile: 'default' }, host: makeHost(state), messages: { emit() {}, notify() {} } }
  ctx.cleanup = () => { try { ctx.orch.dispose?.() } catch {} try { ctx.db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return ctx
}

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()

function makeRepo(root) {
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  return repoPath
}

const ONE = [{ id: 'cfg-1', label: '主力', engine: 'codex', mode: 'global', provider: 'p1', model: 'model-one', reasoningEffort: 'high' }]

async function buildingTodo(ctx, { autopilot = false, testCommand = '', kind = '' } = {}) {
  const { root, db, orch, run } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  await orch.saveAgent(run, { name: 'T207 Agent', role: 'builder', engine: 'codex', autoFallback: false, modelConfigs: ONE })
  const agent = db.listAgents(1, 'default').find(a => a.name === 'T207 Agent')
  const { project } = await orch.addProject(run, { name: 'P', repoPath: makeRepo(root), ...(testCommand ? { testCommand } : {}) })
  const { topic } = await orch.createTopic(run, { projectId: project.id, autopilot })
  const { todo } = await orch.createTodo(run, { projectId: project.id, topicId: topic.id, title: 'T', agentId: agent.id, ...(kind ? { kind } : {}) })
  const built = await orch.startBuild(run, { todoId: todo.id })
  assert.equal(built.phase, 'building')
  assert.ok(built.worktreePath && existsSync(built.worktreePath))
  return { todo: built, agent, project, topic }
}

const get = (ctx, id) => ctx.db.getTodo(1, 'default', id)
const timeline = (ctx, id) => (get(ctx, id).timeline || []).map(e => String(e.event || ''))
const buildRuns = (ctx, id) => ctx.calls.sessions.filter(s => s === get(ctx, id).buildSessionId).length

let commitSeq = 0
// The worker's turn ends with `text`.
//  - commit 'file': a real change is committed first (the branch differs from the base).
//  - commit 'empty': HEAD moves, the tree does not (`git commit --allow-empty`): the round is not idle, and the
//    branch still carries no changed file, so a later round of a research card can be settled as text.
//  - commit '': nothing is touched.
//  - end: the host event that ends the run ('chat.run.stopped' = somebody stopped the round).
async function workerSays(ctx, todoId, text, { commit = '', end = 'chat.run.completed' } = {}) {
  const todo = get(ctx, todoId)
  const commitAs = (...args) => git(todo.worktreePath, '-c', 'user.name=W', '-c', 'user.email=w@e.x', 'commit', ...args)
  if (commit === 'file') {
    commitSeq += 1
    writeFileSync(join(todo.worktreePath, `f${commitSeq}.txt`), `change ${commitSeq}\n`)
    git(todo.worktreePath, 'add', '.')
    commitAs('-m', `work ${commitSeq}`)
  } else if (commit === 'empty') {
    commitAs('--allow-empty', '-m', 'notes (no file)')
  }
  const s = ctx.sessions.get(todo.buildSessionId)
  s.is_running = false
  s.messages.push({ id: `a-${s.messages.length}`, role: 'assistant', content: text, finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
  await ctx.orch.handleHostEvent({ type: end, data: { session_id: todo.buildSessionId, finish_reason: 'stop' } }, ctx.run)
  return get(ctx, todoId)
}

const YIELD_LINE = /回复以打算句收尾/
const FIX_LINE = /已把结果和失败用例发回同一会话修复/
// No code reference in the last sentence: with one, endsWithOwnIntent reads it as a stated result.
const INTENT = '已记录初步线索并提交 abc1234。接下来我去读结算分支的代码。'
// A research report that judgeTextDeliverable accepts without tool calls: long enough, a code reference,
// and an ending that states a result.
const REPORT = '调研结论：`src/a.mjs` 第 10 行的判断有误，根因是边界没有处理，已在本地复现并确认。'
  + '复现命令 `node --test tests/a.test.mjs` 退出码 1，改成闭区间后退出码 0。'
const DONE = '改动已提交 abc1234，`npm test` 退出码 0，全部用例通过。'

const RED = () => ({
  executed: true, exitCode: 1, durationMs: 5, summary: 'tests 9 · pass 2 · fail 7', outputTail: '',
  failures: ['case one', 'case two'], failureCount: 2,
})

// ---- yieldResetOnDeliverable -----------------------------------------------------------------------------------

test('#207 A: a research card nudged once for a premature hand-back (yieldNudges=1) gets the count back to 0 when the next round is accepted as a text deliverable', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx, { kind: 'question' })
    assert.equal(todo.kind, 'question')
    // Round 1: HEAD moved (a commit without files) and the reply ends with the worker's own next step.
    let after = await workerSays(ctx, todo.id, INTENT, { commit: 'empty' })
    assert.equal(after.phase, 'building', 'nudged, still building')
    assert.equal(after.evidence.yieldNudges, 1, 'the premature hand-back was counted')
    assert.equal(buildRuns(ctx, todo.id), 2, 'one resume of the same session')
    assert.equal(timeline(ctx, todo.id).filter(e => YIELD_LINE.test(e)).length, 1)

    // Round 2: nothing changed, the reply is the report: settled as a text deliverable, not as a build.
    after = await workerSays(ctx, todo.id, REPORT)
    assert.equal(after.phase, 'review')
    assert.equal(after.gateKind, 'deliverable', 'the text path (settleTextDeliverable), not the build gate')
    assert.equal(after.evidence.deliverable, REPORT)
    assert.ok(!timeline(ctx, todo.id).some(e => /^构建完成/.test(e)), 'nudgeCountsReset of the build gate did not run')
    assert.equal(after.evidence.yieldNudges, 0, 'reset by yieldResetOnDeliverable')
    assert.equal(buildRuns(ctx, todo.id), 2, 'nothing more was sent')
  } finally { ctx.cleanup() }
})

test('#207 B: with config.prematureYieldNudge === false a stored yieldNudges=1 is left as it is by a text deliverable (switch off: the key is never written)', async () => {
  const ctx = setup({ config: { prematureYieldNudge: false } })
  try {
    const { todo } = await buildingTodo(ctx, { kind: 'question' })
    // Left over from the time the switch was on (the switch is off now, so no round can produce it).
    ctx.db.updateTodo(1, 'default', todo.id, { evidence: { yieldNudges: 1 } })
    assert.equal(get(ctx, todo.id).evidence.yieldNudges, 1)
    const after = await workerSays(ctx, todo.id, REPORT)
    assert.equal(after.phase, 'review')
    assert.equal(after.gateKind, 'deliverable', 'the same text path as in A')
    assert.equal(after.evidence.deliverable, REPORT)
    assert.equal(after.evidence.yieldNudges, 1, 'not touched while the switch is off')
    assert.equal(buildRuns(ctx, todo.id), 1)
  } finally { ctx.cleanup() }
})

// The other half of the guard in yieldResetOnDeliverable (`Number(todo.evidence?.yieldNudges) > 0`): the switch
// is on, but there is nothing to reset. Without this case an unconditional write is only caught through B.
test('#207 B2: a text deliverable on a card that was never nudged writes no yieldNudges key (switch on, count 0)', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx, { kind: 'question' })
    const after = await workerSays(ctx, todo.id, REPORT)
    assert.equal(after.phase, 'review')
    assert.equal(after.gateKind, 'deliverable')
    assert.ok(!('yieldNudges' in after.evidence), 'no key written')
  } finally { ctx.cleanup() }
})

// ---- `!stopped` in the red-gate resume ---------------------------------------------------------------------------

test('#207 C: AUTO topic + red test gate + the round was stopped: the card stops at the user gate, testFixNudges is not raised and nothing is sent back', async () => {
  const ctx = setup({ gate: RED })
  try {
    const { todo } = await buildingTodo(ctx, { autopilot: true, testCommand: 'npm test' })
    const sessionId = todo.buildSessionId
    const after = await workerSays(ctx, todo.id, DONE, { commit: 'file', end: 'chat.run.stopped' })
    assert.equal(ctx.state.gateRuns, 1, 'the gate did run on the stopped round and was red')
    assert.equal(after.evidence.testRc, 1)
    assert.equal(after.phase, 'review', 'not left building')
    assert.equal(after.gateKind, 'merge')
    assert.equal(after.gateOwner, 'human', 'the user gate')
    assert.ok(!('testFixNudges' in after.evidence), 'the count was not raised (no key written)')
    assert.equal(after.buildSessionId, sessionId)
    assert.equal(buildRuns(ctx, todo.id), 1, 'the stopped session was not resumed')
    assert.equal(ctx.calls.run, 1, 'no run was started anywhere')
    assert.ok(!ctx.calls.inputs.some(i => /平台自动回流/.test(i)))
    assert.ok(!timeline(ctx, todo.id).some(e => FIX_LINE.test(e)))
  } finally { ctx.cleanup() }
})
