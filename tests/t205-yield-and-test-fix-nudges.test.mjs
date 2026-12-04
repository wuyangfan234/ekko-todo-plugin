// #205 (second batch of #203): two "same session, once" resumes inside settleWorkerRunInner, each with a
// rollback switch in the plugin config.
//  - evidence.yieldNudges / config.prematureYieldNudge: a round that changed something but whose reply ends
//    with the worker's own next step is told once to finish before the test gate runs.
//  - evidence.testFixNudges / config.testGateAutoFix: on an AUTO topic a red test gate sends the summary and
//    the first 5 failed test names back once; a second red result stops at the user's gate as before.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { endsWithOwnIntent, judgeTextDeliverable, lastSentence, statesResultOrAdvice } from '../src/server/text-deliverable.mjs'

// ---- harness ---------------------------------------------------------------------------------------------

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
  const root = mkdtempSync(join(tmpdir(), 'ekko-t205-'))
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
  await orch.saveAgent(run, { name: 'T205 Agent', role: 'builder', engine: 'codex', autoFallback: false, modelConfigs: ONE })
  const agent = db.listAgents(1, 'default').find(a => a.name === 'T205 Agent')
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
const lastBuildInput = (ctx, id) => {
  const sid = get(ctx, id).buildSessionId
  const i = ctx.calls.sessions.lastIndexOf(sid)
  return i < 0 ? '' : ctx.calls.inputs[i]
}

let commitSeq = 0
// The worker commits a real change in the card's worktree, then its turn ends with `text`.
async function workerCommitsAndSays(ctx, todoId, text, { commit = true } = {}) {
  const todo = get(ctx, todoId)
  if (commit) {
    commitSeq += 1
    writeFileSync(join(todo.worktreePath, `f${commitSeq}.txt`), `change ${commitSeq}\n`)
    git(todo.worktreePath, 'add', '.')
    git(todo.worktreePath, '-c', 'user.name=W', '-c', 'user.email=w@e.x', 'commit', '-m', `work ${commitSeq}`)
  }
  const s = ctx.sessions.get(todo.buildSessionId)
  s.is_running = false
  s.messages.push({ id: `a-${s.messages.length}`, role: 'assistant', content: text, finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
  await ctx.orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: todo.buildSessionId, finish_reason: 'stop' } }, ctx.run)
  return get(ctx, todoId)
}

const YIELD_LINE = /回复以打算句收尾/
const FIX_LINE = /已把结果和失败用例发回同一会话修复/
// More than 3000 characters before the ending: evidence.workerReport would have cut the intent sentence off.
const LONG_INTENT = `${'已修改 src/a.mjs 并提交 abc1234。'.repeat(200)}\n接下来我去补上对应的测试用例。`
const DONE = '改动已提交 abc1234，`npm test` 退出码 0，全部用例通过。'

const RED = () => ({
  executed: true, exitCode: 1, durationMs: 5, summary: 'tests 9 · pass 2 · fail 7', outputTail: '',
  failures: ['case one', 'case two', 'case three', 'case four', 'case five', 'case six', 'case seven'], failureCount: 7,
})
const GREEN = () => ({ executed: true, exitCode: 0, durationMs: 5, summary: 'tests 9 · pass 9 · fail 0', outputTail: '', failures: [], failureCount: 0 })

// ---- text-deliverable: exports and the conservative wrapper ------------------------------------------------

test('#205 text-deliverable: statesResultOrAdvice / lastSentence are exported and judgeTextDeliverable is unchanged', () => {
  assert.equal(lastSentence('第一句。接下来我去读代码。'), '接下来我去读代码')
  assert.equal(lastSentence('a\nb'), 'b')
  assert.equal(statesResultOrAdvice('建议下一步由用户确认方案 A'), true)
  assert.equal(statesResultOrAdvice('先构建然后重启，服务返回 HTTP 200'), true)
  assert.equal(statesResultOrAdvice('初步分析已完成，接下来我将去读 X'), false)
  const long = '调研结论：`src/a.mjs` 第 10 行的判断有误，根因是边界没有处理，已在本地复现并确认。'
  assert.deepEqual(judgeTextDeliverable({ text: long, kind: 'question', toolCalls: 2 }), { ok: true, reason: '', hint: '' })
  assert.equal(judgeTextDeliverable({ text: `${long}接下来我去读代码。`, kind: 'question', toolCalls: 2 }).reason, 'intent_tail')
  assert.equal(judgeTextDeliverable({ text: '好的', kind: 'question', toolCalls: 2 }).reason, 'too_short')
})

test('#205 endsWithOwnIntent: fixed positive and negative examples', () => {
  for (const yes of [
    '已改好 a.mjs。接下来我去补上对应的测试用例。',
    '第一步完成并已提交。下一步我会修改结算函数',
    '已提交 abc1234。让我继续处理剩下的两个文件：',
    'Committed the first half. Next, I will update the tests.',
    "Done with part one. I'll now wire the config switch",
    LONG_INTENT,
  ]) assert.equal(endsWithOwnIntent(yes), true, yes.slice(-40))
  for (const no of [
    '',
    DONE,
    // A bare connective trips endsWithIntent but names no plan: a report.
    '测试全部通过，然后提交了 abc1234。',
    // Advice to the reader, a result, a question: real stops.
    '改动已提交。建议下一步由用户确认方案 A。',
    '先构建然后重启，服务返回 HTTP 200。',
    '两种做法都可行，接下来我先改 A 还是先改 B？',
    '接下来请你验收。',
    // The plan is in the middle, the reply ends with the result.
    '接下来我去补测试。补完了，提交 def5678，`npm test` 退出码 0。',
  ]) assert.equal(endsWithOwnIntent(no), false, no.slice(-40))
})

// ---- yieldNudges ---------------------------------------------------------------------------------------------

test('#205 yield: a round with a commit that ends with an intent sentence is resumed once in the same session; the second time is not', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx)
    const sessionId = todo.buildSessionId
    assert.equal(buildRuns(ctx, todo.id), 1)
    let after = await workerCommitsAndSays(ctx, todo.id, LONG_INTENT)
    assert.equal(after.phase, 'building', 'the card stays building')
    assert.equal(after.buildSessionId, sessionId, 'same session')
    assert.equal(after.evidence.yieldNudges, 1)
    assert.equal(buildRuns(ctx, todo.id), 2, 'one resume')
    assert.match(lastBuildInput(ctx, todo.id), /^\[平台自动催促\] 上一轮你已经有改动/)
    assert.equal(timeline(ctx, todo.id).filter(e => YIELD_LINE.test(e)).length, 1)
    assert.match(timeline(ctx, todo.id).find(e => YIELD_LINE.test(e)), /补上对应的测试用例.*（1\/1，不再重复）/)
    assert.ok(!timeline(ctx, todo.id).some(e => /^构建完成/.test(e)), 'not settled as built')

    // The nudged round ends the same way: no second nudge, the round settles as a normal build.
    after = await workerCommitsAndSays(ctx, todo.id, '又提交了一部分。接下来我去补文档。')
    assert.equal(after.phase, 'review')
    assert.equal(after.gateKind, 'merge')
    assert.equal(buildRuns(ctx, todo.id), 2, 'no second resume')
    assert.equal(timeline(ctx, todo.id).filter(e => YIELD_LINE.test(e)).length, 1)
    assert.ok(timeline(ctx, todo.id).some(e => /^构建完成/.test(e)))
  } finally { ctx.cleanup() }
})

test('#205 yield: the count is reset when the output is accepted (build completed), so a later round can be nudged once again', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx)
    let after = await workerCommitsAndSays(ctx, todo.id, LONG_INTENT)
    assert.equal(after.evidence.yieldNudges, 1)
    after = await workerCommitsAndSays(ctx, todo.id, DONE)
    assert.equal(after.phase, 'review')
    assert.equal(after.evidence.yieldNudges, 0, 'reset on build completed')

    // A new instruction starts another round of the same card; it yields early again.
    after = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, extraMessage: '再补一个边界用例', instructionKind: 'message' })
    assert.equal(after.phase, 'building')
    const runsBefore = buildRuns(ctx, todo.id)
    after = await workerCommitsAndSays(ctx, todo.id, '已加用例并提交。接下来我去跑一遍全量测试。')
    assert.equal(after.phase, 'building')
    assert.equal(after.evidence.yieldNudges, 1, 'nudged once again after the reset')
    assert.equal(buildRuns(ctx, todo.id), runsBefore + 1)
    assert.equal(timeline(ctx, todo.id).filter(e => YIELD_LINE.test(e)).length, 2)
  } finally { ctx.cleanup() }
})

test('#205 yield: not triggered by a result, an advice to the reader, a question, an idle round, or a deploy card', async () => {
  for (const text of [DONE, '改动已提交 abc1234。建议下一步由用户确认方案 A。', '已提交 abc1234。接下来我先改 A 还是先改 B？']) {
    const ctx = setup()
    try {
      const { todo } = await buildingTodo(ctx)
      const after = await workerCommitsAndSays(ctx, todo.id, text)
      assert.equal(after.phase, 'review', text)
      assert.ok(!('yieldNudges' in after.evidence), 'no key written')
      assert.equal(buildRuns(ctx, todo.id), 1)
      assert.ok(!timeline(ctx, todo.id).some(e => YIELD_LINE.test(e)))
    } finally { ctx.cleanup() }
  }
  // No change in the round: the idle branch owns it (idleNudges), not the yield rule.
  {
    const ctx = setup()
    try {
      const { todo } = await buildingTodo(ctx)
      const after = await workerCommitsAndSays(ctx, todo.id, '接下来我去读代码然后提交。', { commit: false })
      assert.equal(after.evidence.idleNudges, 1)
      assert.ok(!('yieldNudges' in after.evidence))
      assert.ok(!timeline(ctx, todo.id).some(e => YIELD_LINE.test(e)))
    } finally { ctx.cleanup() }
  }
  {
    const ctx = setup()
    try {
      const { todo } = await buildingTodo(ctx, { kind: 'deploy' })
      assert.equal(todo.kind, 'deploy')
      const after = await workerCommitsAndSays(ctx, todo.id, LONG_INTENT)
      assert.notEqual(after.phase, 'building', 'a deploy card is never resumed by the yield rule')
      assert.ok(!('yieldNudges' in after.evidence))
      assert.equal(buildRuns(ctx, todo.id), 1)
    } finally { ctx.cleanup() }
  }
})

test('#205 yield: config.prematureYieldNudge === false turns it off (no key, no resume, no timeline line; settles as before)', async () => {
  const ctx = setup({ config: { prematureYieldNudge: false } })
  try {
    const { todo } = await buildingTodo(ctx)
    const after = await workerCommitsAndSays(ctx, todo.id, LONG_INTENT)
    assert.equal(after.phase, 'review', 'the round settles as a normal build')
    assert.equal(after.gateKind, 'merge')
    assert.equal(after.gateOwner, 'human')
    assert.ok(!('yieldNudges' in after.evidence), 'key not written')
    assert.ok(!('testFixNudges' in after.evidence))
    assert.equal(buildRuns(ctx, todo.id), 1, 'no resume')
    assert.ok(!timeline(ctx, todo.id).some(e => YIELD_LINE.test(e) || /平台自动/.test(e)))
    assert.ok(timeline(ctx, todo.id).some(e => /^构建完成（1 文件 \+1\/-0）$/.test(e)))
    assert.equal(after.evidence.workerReport, LONG_INTENT.slice(0, 3000))
  } finally { ctx.cleanup() }
})

// ---- testFixNudges -------------------------------------------------------------------------------------------

test('#205 test fix: AUTO topic + red gate sends the summary and the first 5 failures back once; a second red result stops at the user gate', async () => {
  const ctx = setup({ gate: RED })
  try {
    const { todo } = await buildingTodo(ctx, { autopilot: true, testCommand: 'npm test' })
    const sessionId = todo.buildSessionId
    let after = await workerCommitsAndSays(ctx, todo.id, DONE)
    assert.equal(ctx.state.gateRuns, 1)
    assert.equal(after.phase, 'building', 'the card stays building')
    assert.equal(after.buildSessionId, sessionId)
    assert.equal(after.evidence.testFixNudges, 1)
    assert.equal(buildRuns(ctx, todo.id), 2, 'one resume of the same session')
    const sent = lastBuildInput(ctx, todo.id)
    assert.match(sent, /^\[平台自动回流\]/)
    assert.match(sent, /命令：npm test，退出码 1/)
    assert.match(sent, /测试结果：tests 9 · pass 2 · fail 7/)
    assert.match(sent, /失败用例（前 5 条，共 7 条）：\n1\. case one\n2\. case two\n3\. case three\n4\. case four\n5\. case five\n/)
    assert.ok(!sent.includes('case six'), 'only the first 5 names')
    assert.match(sent, /修好再提交，不要只解释原因/)
    assert.equal(timeline(ctx, todo.id).filter(e => FIX_LINE.test(e)).length, 1)
    assert.match(timeline(ctx, todo.id).find(e => FIX_LINE.test(e)), /rc=1：tests 9 · pass 2 · fail 7.*（1\/1/)
    assert.ok(!timeline(ctx, todo.id).some(e => /^构建完成/.test(e)))

    // Still red: the existing path, at the user's gate; the count is not raised and nothing is sent.
    after = await workerCommitsAndSays(ctx, todo.id, DONE)
    assert.equal(ctx.state.gateRuns, 2)
    assert.equal(after.phase, 'review')
    assert.equal(after.gateKind, 'merge')
    assert.equal(after.gateOwner, 'human')
    assert.equal(after.evidence.testFixNudges, 1, 'not raised')
    assert.equal(after.evidence.testRc, 1)
    assert.deepEqual(after.evidence.testFailures.slice(0, 2), ['case one', 'case two'])
    assert.equal(buildRuns(ctx, todo.id), 2, 'no second resume')
    assert.equal(timeline(ctx, todo.id).filter(e => FIX_LINE.test(e)).length, 1)
    assert.ok(timeline(ctx, todo.id).some(e => /^构建完成（.*测试 rc=1）$/.test(e)))
  } finally { ctx.cleanup() }
})

test('#205 test fix: a gate that passes after the fix resets the count', async () => {
  const ctx = setup({ gate: n => (n === 1 ? RED() : GREEN()) })
  try {
    const { todo } = await buildingTodo(ctx, { autopilot: true, testCommand: 'npm test' })
    let after = await workerCommitsAndSays(ctx, todo.id, DONE)
    assert.equal(after.evidence.testFixNudges, 1)
    after = await workerCommitsAndSays(ctx, todo.id, DONE)
    assert.equal(after.phase, 'review')
    assert.equal(after.evidence.testRc, 0)
    assert.equal(after.evidence.testFixNudges, 0, 'reset on a green gate')
  } finally { ctx.cleanup() }
})

test('#205 test fix: not on a topic that is not AUTO, and not on a deploy card', async () => {
  for (const opts of [{ autopilot: false }, { autopilot: true, kind: 'deploy' }]) {
    const ctx = setup({ gate: RED })
    try {
      const { todo } = await buildingTodo(ctx, { ...opts, testCommand: 'npm test' })
      const after = await workerCommitsAndSays(ctx, todo.id, DONE)
      assert.equal(after.phase, 'review', JSON.stringify(opts))
      assert.equal(after.gateOwner, 'human')
      assert.equal(after.evidence.testRc, 1)
      assert.ok(!('testFixNudges' in after.evidence), 'no key written')
      assert.equal(buildRuns(ctx, todo.id), 1)
      assert.ok(!timeline(ctx, todo.id).some(e => FIX_LINE.test(e)))
    } finally { ctx.cleanup() }
  }
})

test('#205 test fix: config.testGateAutoFix === false turns it off (first red result stops at the user gate, no key, nothing sent)', async () => {
  const ctx = setup({ gate: RED, config: { testGateAutoFix: false } })
  try {
    const { todo } = await buildingTodo(ctx, { autopilot: true, testCommand: 'npm test' })
    const after = await workerCommitsAndSays(ctx, todo.id, DONE)
    assert.equal(ctx.state.gateRuns, 1)
    assert.equal(after.phase, 'review')
    assert.equal(after.gateKind, 'merge')
    assert.equal(after.gateOwner, 'human')
    assert.equal(after.evidence.testRc, 1)
    assert.ok(!('testFixNudges' in after.evidence), 'key not written')
    assert.ok(!('yieldNudges' in after.evidence))
    assert.equal(buildRuns(ctx, todo.id), 1, 'nothing sent to the build session')
    assert.ok(!timeline(ctx, todo.id).some(e => FIX_LINE.test(e) || /平台自动/.test(e)))
    assert.ok(timeline(ctx, todo.id).some(e => /^构建完成（1 文件 \+1\/-0 · 测试 rc=1）$/.test(e)))
  } finally { ctx.cleanup() }
})

test('#205 switches are independent: with one off the other still works', async () => {
  // Yield off, test fix on.
  let ctx = setup({ gate: RED, config: { prematureYieldNudge: false } })
  try {
    const { todo } = await buildingTodo(ctx, { autopilot: true, testCommand: 'npm test' })
    const after = await workerCommitsAndSays(ctx, todo.id, LONG_INTENT)
    assert.equal(after.phase, 'building')
    assert.equal(after.evidence.testFixNudges, 1)
    assert.ok(!('yieldNudges' in after.evidence))
  } finally { ctx.cleanup() }
  // Test fix off, yield on: the yield nudge comes before the gate, which is not run on the half-done tree.
  ctx = setup({ gate: RED, config: { testGateAutoFix: false } })
  try {
    const { todo } = await buildingTodo(ctx, { autopilot: true, testCommand: 'npm test' })
    const after = await workerCommitsAndSays(ctx, todo.id, LONG_INTENT)
    assert.equal(after.phase, 'building')
    assert.equal(after.evidence.yieldNudges, 1)
    assert.equal(ctx.state.gateRuns, 0, 'the gate did not run')
    assert.ok(!('testFixNudges' in after.evidence))
  } finally { ctx.cleanup() }
})

test('#205 manifest: both switches are declared in configSchema (boolean, default true) so they can be set', () => {
  const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))
  for (const key of ['prematureYieldNudge', 'testGateAutoFix']) {
    const prop = manifest.configSchema.properties[key]
    assert.equal(prop?.type, 'boolean', key)
    assert.equal(prop.default, true, key)
    assert.match(prop.description, /^#205: .*false = rollback/s, key)
  }
})
