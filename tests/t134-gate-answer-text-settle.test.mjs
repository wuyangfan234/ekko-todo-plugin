// #134: two judgments that locked a card between merge_build and complete_todo.
//   - The user's answer to a question asked at the merge gate was sent to the worker as an instruction: a build
//     round started, the review verdict was cleared, and a bug / deploy card came back as `feature`.
//   - A code card whose round ended with a report and no new commit was settled as a text deliverable although
//     its branch still carried unmerged commits: merge_build said "no code to merge", complete_todo said
//     "unmerged changes".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'

// ---- harness ---------------------------------------------------------------------------------------------

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-134-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const log = { warn() {}, info() {}, error() {} }
  const orch = createOrchestrator({ db, dataDir, config: {}, log, settleDelaysMs: [0, 0, 0, 0] })
  let seq = 0
  const sessions = new Map()
  const calls = { inputs: [], sessions: [] }
  // chiefRunFails: sessions.run of the Chief session rejects (the wake is not delivered).
  const flags = { chiefRunFails: false }
  const host = {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) { const id = `sess-${++seq}`; sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input) {
        if (id === 'sess-chief' && flags.chiefRunFails) throw new Error('host is restarting')
        calls.inputs.push(String(input))
        calls.sessions.push(id)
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
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { root, db, orch, run, calls, flags, sessions, cleanup }
}

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()

function makeRepo(root, name = 'repo') {
  const repoPath = join(root, name)
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  return repoPath
}

const CONFIGS = [{ id: 'cfg-1', label: '主力', engine: 'codex', mode: 'global', provider: 'p1', model: 'model-one', reasoningEffort: 'high' }]
const get = (ctx, id) => ctx.db.getTodo(1, 'default', id)
const timeline = (ctx, id) => (get(ctx, id).timeline || []).map(e => String(e.event || ''))
const watches = (ctx, id) => ctx.db.getActiveWatchesForTodo(1, 'default', id)
// #117: the schema refuses a second watching topic. A database stored before it has no such rule; these
// tests about left-over watches put it back into that state first.
const dropManagingTopicRule = ctx => {
  const raw = new DatabaseSync(join(ctx.root, 'data', 'ekko-todo.sqlite'))
  try { raw.exec('DROP INDEX IF EXISTS idx_todo_watches_one_active; DROP TRIGGER IF EXISTS trg_todo_watch_manager_insert; DROP TRIGGER IF EXISTS trg_todo_watch_manager_update; DROP TRIGGER IF EXISTS trg_todo_topic_moves_watch;') } finally { raw.close() }
}
const topicOf = (ctx, id) => ctx.db.getTopic(1, 'default', id)

async function buildingTodo(ctx, { kind, title = 'T', autopilot = false } = {}) {
  const { root, db, orch, run } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  await orch.saveAgent(run, { name: '交付守卫测试 Agent', role: 'builder', engine: 'codex', autoFallback: false, modelConfigs: CONFIGS })
  const agent = db.listAgents(1, 'default').find(a => a.name === '交付守卫测试 Agent')
  const { project } = await orch.addProject(run, { name: 'P', repoPath: makeRepo(root), testCommand: 'true' })
  const { topic } = await orch.createTopic(run, { projectId: project.id, autopilot })
  const { todo } = await orch.createTodo(run, { projectId: project.id, topicId: topic.id, title, kind, agentId: agent.id })
  const built = await orch.startBuild(run, { todoId: todo.id, withPlan: false })
  assert.equal(built.phase, 'building')
  return { todo: built, agent, project, topic }
}

// The worker's turn ends normally with a last assistant line; `toolCalls` is what the host counted on it.
async function endRound(ctx, todoId, text, toolCalls = 0) {
  const sessionId = get(ctx, todoId).buildSessionId
  const s = ctx.sessions.get(sessionId)
  s.is_running = false
  if (toolCalls > 0) s.messages.push({ id: `tc-${s.messages.length}`, role: 'assistant', content: '', tool_calls: Array.from({ length: toolCalls }, (_, i) => ({ id: `call-${i}`, name: 'terminal' })), timestamp: Math.floor(Date.now() / 1000) })
  s.messages.push({ id: `a-${s.messages.length}`, role: 'assistant', content: text, finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
  await ctx.orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: sessionId, finish_reason: 'stop' } }, ctx.run)
  return get(ctx, todoId)
}

// A code card at the merge gate with one committed change on its branch.
async function reviewCard(ctx, opts = {}) {
  const made = await buildingTodo(ctx, opts)
  writeFileSync(join(made.todo.worktreePath, 'a.txt'), 'feature side\n')
  git(made.todo.worktreePath, 'commit', '-am', 'work')
  const after = await endRound(ctx, made.todo.id, 'done')
  assert.equal(after.phase, 'review')
  return { ...made, todo: after }
}

function attachChief(ctx, topicId, patch = {}) {
  ctx.sessions.set('sess-chief', { id: 'sess-chief', messages: [], is_running: false })
  ctx.db.updateTopic(1, 'default', topicId, { chiefSessionId: 'sess-chief', isRunning: false, ...patch })
}
const chiefInputs = ctx => ctx.calls.inputs.filter((_, i) => ctx.calls.sessions[i] === 'sess-chief')
const count = (text, needle) => String(text).split(needle).length - 1


const REPORT = '已核对：本卡的改动此前已经提交在分支上，提交 `abc1234` 只修改了 docs/deploy-history.md 一处。本轮按你的决定没有再改任何文件，也没有新的提交。\n\n复核命令与结果：`git status --porcelain` 输出为空；`git log --oneline -1` 仍是上一轮的提交；`npm test` 退出码 rc=0。\n\n结论：分支内容与上一轮审查时完全一致，可以按原结论合并，不需要补任何提交。'
const workerRuns = ctx => ctx.calls.sessions.filter(id => id !== 'sess-chief').length
const approve = (ctx, id) => ctx.db.updateTodo(1, 'default', id, { evidence: { reviewVerdict: 'approved', reviewSummary: 'LGTM' } })
// A merge by the user of a build no review is bound to asks once (existing rule), then merges.
async function userMerge(ctx, id) {
  await assert.rejects(ctx.orch.mergeBuild(ctx.run, { todoId: id, caller: 'user' }), err => {
    assert.doesNotMatch(err.message, /没有代码可合并/)
    assert.match(err.message, /再点一次合并/)
    return true
  })
  assert.equal(get(ctx, id).phase, 'review')
  return ctx.orch.mergeBuild(ctx.run, { todoId: id, caller: 'user' })
}
const ask = (ctx, id) => ctx.orch.askUserQuestion(ctx.run, { todoId: id, title: '放行合并吗？', why: '只多一份推送记录', options: [{ id: 'go', label: '放行合并', recommended: true }, { id: 'no', label: '先不合' }] })

// ---- A / C: the answer at the merge gate -----------------------------------------------------------------

test('#134 gate answer: recorded on the card, back at the merge gate, no build started, review verdict and kind kept', async () => {
  const ctx = setup()
  try {
    const { todo } = await reviewCard(ctx, { kind: 'bug' })
    approve(ctx, todo.id)
    const before = get(ctx, todo.id)
    assert.equal(before.gateKind, 'merge')
    const asked = await ask(ctx, todo.id)
    assert.equal(asked.phase, 'confirm')
    assert.equal(asked.gateKind, 'question')
    assert.equal(asked.question.active, true)
    assert.equal(asked.kind, 'bug', 'asking does not change the kind of the card')
    assert.deepEqual(asked.question.askedFrom, { phase: 'review', gateKind: 'merge', gateOwner: before.gateOwner })

    const runs = workerRuns(ctx)
    const res = await ctx.orch.answerQuestion(ctx.run, { todoId: todo.id, optionId: 'go', note: '' })
    assert.equal(res.phase, 'review', 'not sent back to building')
    assert.equal(res.gateKind, 'merge')
    assert.equal(res.gateOwner, 'human')
    assert.equal(res.kind, 'bug')
    assert.equal(res.question.active, false)
    assert.equal(res.question.answeredText, '放行合并')
    assert.equal(workerRuns(ctx), runs, 'no worker run was started')
    assert.equal(res.buildSessionId, before.buildSessionId)
    assert.equal(res.evidence.reviewVerdict, 'approved', 'the review verdict is kept')
    assert.equal(res.evidence.testRc, before.evidence.testRc)
    assert.equal(res.evidence.commitSha, before.evidence.commitSha)
    assert.equal(res.snapshotSha, before.snapshotSha)
    assert.equal(res.spec, before.spec)
    const lines = timeline(ctx, todo.id)
    assert.ok(lines.includes('用户决策：放行合并'), lines.join(' | '))
    assert.ok(lines.some(e => e.includes('未唤醒执行者')), lines.join(' | '))

    // The same answer again (double click) changes nothing and starts nothing.
    const again = await ctx.orch.answerQuestion(ctx.run, { todoId: todo.id, optionId: 'go', note: '' })
    assert.equal(again.duplicate, true)
    assert.equal(workerRuns(ctx), runs)
    assert.equal(get(ctx, todo.id).phase, 'review')

    // The gate is open: the merge goes through and the commit is in main.
    // The verdict here was written by hand (no reviewed commit): the user's merge keeps its existing rule,
    // one confirmation, and is never answered with "no code to merge".
    const merged = await userMerge(ctx, todo.id)
    assert.equal(merged.phase, 'done')
  } finally { ctx.cleanup() }
})

test('#134 gate answer: in an AUTO topic the Chief is told the answer; a deploy card stays a deploy card at its gate', async () => {
  const ctx = setup()
  try {
    const { todo, topic } = await reviewCard(ctx, { kind: 'deploy', autopilot: true })
    attachChief(ctx, topic.id)
    assert.equal(get(ctx, todo.id).gateKind, 'deploy')
    await ask(ctx, todo.id)
    assert.equal(get(ctx, todo.id).kind, 'deploy')
    const runs = workerRuns(ctx)
    const chiefBefore = chiefInputs(ctx).length
    const res = await ctx.orch.answerQuestion(ctx.run, { todoId: todo.id, optionId: '', note: '放行，合并进 main' })
    assert.equal(res.phase, 'review')
    assert.equal(res.gateKind, 'deploy')
    assert.equal(res.gateOwner, 'human', 'a deploy gate stays with the user')
    assert.equal(res.kind, 'deploy')
    assert.equal(workerRuns(ctx), runs)
    const woke = chiefInputs(ctx).slice(chiefBefore)
    assert.equal(woke.length, 1, 'the existing wake path told the Chief once')
    assert.match(woke[0], /reason=question_answered/)
    assert.match(woke[0], /放行，合并进 main/)
  } finally { ctx.cleanup() }
})

// ---- B / C: a question asked while building ---------------------------------------------------------------

test('#134 build answer: a question asked while building is still answered to the worker; a bug card stays a bug card', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx, { kind: 'bug' })
    ctx.sessions.get(todo.buildSessionId).is_running = false
    const asked = await ask(ctx, todo.id)
    assert.equal(asked.phase, 'confirm')
    assert.equal(asked.kind, 'bug')
    assert.equal(asked.question.askedFrom.phase, 'building')
    const runs = workerRuns(ctx)
    const res = await ctx.orch.answerQuestion(ctx.run, { todoId: todo.id, optionId: 'no', note: '' })
    assert.equal(res.phase, 'building')
    assert.equal(res.kind, 'bug', 'the answer does not turn a bug card into a feature card')
    assert.equal(workerRuns(ctx), runs + 1, 'the worker got the answer')
    assert.match(ctx.calls.inputs.at(-1), /先不合/)
    assert.match(get(ctx, todo.id).spec, /User Decision \(v1\): 先不合/)
  } finally { ctx.cleanup() }
})

test('#134 compat: a question stored before this change (kind question, no askedFrom) is answered as before', async () => {
  const ctx = setup()
  try {
    const { todo } = await reviewCard(ctx)
    await ask(ctx, todo.id)
    ctx.db.updateTodo(1, 'default', todo.id, { kind: 'question', question: { askedFrom: null } })
    const res = await ctx.orch.answerQuestion(ctx.run, { todoId: todo.id, optionId: 'go', note: '' })
    assert.equal(res.phase, 'building')
    assert.equal(res.kind, 'feature')
  } finally { ctx.cleanup() }
})

// ---- D / E: a text-only round on a branch with unmerged commits --------------------------------------------

test('#134 settle: a report without a new commit on a branch with unmerged commits stops at the merge gate; merge and complete do not lock each other', async () => {
  const ctx = setup()
  try {
    const { todo, project } = await reviewCard(ctx)
    approve(ctx, todo.id)
    await ctx.orch.messageTodo(ctx.run, { todoId: todo.id, note: '用户已放行，请确认分支状态' })
    assert.equal(get(ctx, todo.id).phase, 'building')
    const after = await endRound(ctx, todo.id, REPORT, 2)
    assert.equal(after.phase, 'review')
    assert.equal(after.gateKind, 'merge', 'not the text acceptance gate')
    assert.notEqual(after.evidence.gateSkipped, 'no-new-commit')
    assert.equal(after.evidence.testRc, 0, 'the test gate ran in this round')
    assert.equal(after.evidence.reviewVerdict, 'none', 'the new round still needs its own review')
    assert.equal(after.evidence.deliverable, REPORT, 'the report is kept on the card')
    assert.ok(after.evidence.filesChanged > 0)
    assert.ok(timeline(ctx, todo.id).some(e => e.includes('未合入') && e.includes('合并关口')), timeline(ctx, todo.id).join(' | '))

    // The Chief may not merge without a review of this round (no bypass) ...
    await assert.rejects(ctx.orch.mergeBuild(ctx.run, { todoId: todo.id, caller: 'chief' }), err => {
      assert.doesNotMatch(err.message, /没有代码可合并/)
      assert.match(err.message, /拒绝合并/)
      return true
    })
    // ... complete_todo still says the branch is unmerged, and that is now consistent: the merge is open.
    await assert.rejects(ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief' }), /有未合并改动，请走合并或先取消/)
    const merged = await userMerge(ctx, todo.id)
    assert.equal(merged.phase, 'done')
    assert.equal(git(project.repoPath, 'show', 'main:a.txt'), 'feature side')
  } finally { ctx.cleanup() }
})

test('#134 settle: a branch that is already in the default branch still goes to acceptance and can be completed', async () => {
  const ctx = setup()
  try {
    const { todo, project } = await reviewCard(ctx)
    git(project.repoPath, 'merge', '--no-ff', '-m', 'merge by hand', todo.branch)
    await ctx.orch.messageTodo(ctx.run, { todoId: todo.id, note: '为什么上一轮没有改 b.txt？' })
    const after = await endRound(ctx, todo.id, REPORT, 2)
    assert.equal(after.phase, 'review')
    assert.equal(after.gateKind, 'deliverable')
    assert.equal(after.evidence.gateSkipped, 'no-new-commit')
    await assert.rejects(ctx.orch.mergeBuild(ctx.run, { todoId: todo.id, caller: 'user' }), /没有代码可合并/)
    const done = await ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief' })
    assert.equal(done.phase, 'done')
  } finally { ctx.cleanup() }
})

test('#134 settle: a code card that never committed anything and reports why still goes to acceptance', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx)
    const after = await endRound(ctx, todo.id, REPORT, 2)
    assert.equal(after.phase, 'review')
    assert.equal(after.gateKind, 'deliverable')
    const done = await ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'user' })
    assert.equal(done.phase, 'done')
  } finally { ctx.cleanup() }
})
