// #192: AUTO cards carry an acceptance checklist from creation, and the Chief must check every item, with
// evidence, before complete_todo / merge_build go through. The user's own completion and merge, cards without
// a checklist and topics without AUTO are not checked; assertMergeAllowed is unchanged.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import * as mcpTools from '../src/server/mcp-tools.mjs'
import { buildAutomatedWakePrompt, buildWorkerPrompt } from '../src/server/prompts.mjs'
import { judgeAcceptanceResults, normalizeAcceptance, acceptanceTimelineLine } from '../src/server/acceptance.mjs'

// ---- harness (as tests/v104-delivery-completion-guard.test.mjs) -------------------------------------------

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-104-'))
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
const CHECKLIST = ['报告给出三个候选的许可证', '报告给出每个候选近 30 天提交数', '结论写明推荐哪一个及理由']
const RESEARCH_REPORT = '## 结论\n选型推荐 A 方案：社区活跃、许可证 MIT、和现有栈兼容。\n\n## 依据\n- A：近 30 天 120 次提交，issue 响应中位 1 天\n- B：已半年无发布\n\n## 风险\nA 的插件接口在 2.x 有破坏性变更，接入需锁版本。'
const ALL_PASS = [1, 2, 3].map(item => ({ item, result: 'pass', evidence: `报告第 ${item} 段` }))

async function base(ctx, { autopilot = true, autoMerge = false } = {}) {
  const { root, db, orch, run } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  await orch.saveAgent(run, { name: '验收清单测试 Agent', role: 'builder', engine: 'codex', autoFallback: false, modelConfigs: CONFIGS })
  const agent = db.listAgents(1, 'default').find(a => a.name === '验收清单测试 Agent')
  const added = await orch.addProject(run, { name: 'P', repoPath: makeRepo(root), testCommand: 'true' })
  const project = autoMerge ? (await orch.updateProject(run, { id: added.project.id, autopilot: { autoMergeAfterReview: true } })).project : added.project
  const { topic } = await orch.createTopic(run, { projectId: project.id, autopilot })
  return { agent, project, topic }
}

async function endRound(ctx, todoId, text, toolCalls = 0) {
  const sessionId = get(ctx, todoId).buildSessionId
  const s = ctx.sessions.get(sessionId)
  s.is_running = false
  if (toolCalls > 0) s.messages.push({ id: `tc-${s.messages.length}`, role: 'assistant', content: '', tool_calls: Array.from({ length: toolCalls }, (_, i) => ({ id: `call-${i}`, name: 'terminal' })), timestamp: Math.floor(Date.now() / 1000) })
  s.messages.push({ id: `a-${s.messages.length}`, role: 'assistant', content: text, finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
  await ctx.orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: sessionId, finish_reason: 'stop' } }, ctx.run)
  return get(ctx, todoId)
}

// A research card at the deliverable gate, created by the Chief with (or without) a checklist.
async function deliveredCard(ctx, { acceptance, autopilot = true } = {}) {
  const { agent, project, topic } = await base(ctx, { autopilot })
  const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: project.id, topicId: topic.id, title: '调研三个开源方案', kind: 'question', agentId: agent.id, actor: 'chief', ...(acceptance ? { acceptance } : {}) })
  await ctx.orch.startBuild(ctx.run, { todoId: todo.id, withPlan: false })
  const after = await endRound(ctx, todo.id, RESEARCH_REPORT, 3)
  assert.equal(after.gateKind, 'deliverable')
  return { todo: after, project, topic }
}

// A code card at the merge gate, reviewed and approved, in an AUTO topic of an auto-merge project.
async function approvedCard(ctx, { acceptance } = {}) {
  const { agent, project, topic } = await base(ctx, { autopilot: true, autoMerge: true })
  const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: project.id, topicId: topic.id, title: '改 a.txt', kind: 'feature', agentId: agent.id, actor: 'chief', ...(acceptance ? { acceptance } : {}) })
  const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, withPlan: false })
  writeFileSync(join(built.worktreePath, 'a.txt'), 'feature side\n')
  git(built.worktreePath, 'commit', '-am', 'work')
  const atGate = await endRound(ctx, todo.id, 'done')
  assert.equal(atGate.phase, 'review')
  ctx.db.updateTodo(1, 'default', todo.id, { reviewedSha: git(built.worktreePath, 'rev-parse', 'HEAD'), evidence: { reviewVerdict: 'approved', reviewSummary: '逻辑正确。\nVERDICT: APPROVED', testRc: 0 } })
  return { todo: get(ctx, todo.id), project, topic }
}

const rejection = async p => { try { await p } catch (err) { return err } assert.fail('expected a rejection') }
// What a refusal may not touch.
const frozen = t => JSON.stringify({ phase: t.phase, gateKind: t.gateKind, gateOwner: t.gateOwner, evidence: t.evidence, timeline: t.timeline, revision: t.revision })

// ---- pure functions --------------------------------------------------------------------------------------

test('#192 normalize: trims, collapses whitespace, drops duplicates; refuses >8, too short, too long, non-strings', () => {
  assert.deepEqual(normalizeAcceptance(['  第一条  检查 ', '第一条 检查', '', '第二条检查项']), ['第一条 检查', '第二条检查项'])
  assert.deepEqual(normalizeAcceptance(undefined), [])
  assert.throws(() => normalizeAcceptance(Array.from({ length: 9 }, (_, i) => `检查项第 ${i} 条`)), /最多 8 条/)
  assert.throws(() => normalizeAcceptance(['短']), /太短/)
  assert.throws(() => normalizeAcceptance(['x'.repeat(301)]), /超过 300/)
  assert.throws(() => normalizeAcceptance([1]), /字符串/)
  assert.throws(() => normalizeAcceptance('一条'), /字符串数组/)
})

test('#192 judge: missing, partial, out of range, repeated, empty evidence → INCOMPLETE naming what is missing', () => {
  assert.equal(judgeAcceptanceResults(CHECKLIST, undefined, { number: 5 }).code, 'INCOMPLETE')
  const partial = judgeAcceptanceResults(CHECKLIST, ALL_PASS.slice(0, 1), { number: 5 })
  assert.equal(partial.code, 'INCOMPLETE')
  assert.match(partial.message, /缺第 2、3 条/)
  assert.match(judgeAcceptanceResults(CHECKLIST, [...ALL_PASS, { item: 4, result: 'pass', evidence: 'x' }]).message, /序号 4 不在 1–3 内/)
  assert.match(judgeAcceptanceResults(CHECKLIST, [...ALL_PASS, ALL_PASS[0]]).message, /第 1 条重复提交/)
  assert.match(judgeAcceptanceResults(CHECKLIST, [ALL_PASS[0], ALL_PASS[1], { item: 3, result: 'pass', evidence: ' ' }]).message, /第 3 条缺少依据/)
  assert.match(judgeAcceptanceResults(CHECKLIST, [ALL_PASS[0], ALL_PASS[1], { item: 3, result: 'ok', evidence: 'x' }]).message, /pass 或 fail/)
})

test('#192 judge: all pass → record; one fail → FAILED with the record and the failed item in the timeline line', () => {
  const ok = judgeAcceptanceResults(CHECKLIST, [...ALL_PASS].reverse(), { number: 5, now: 42 })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.record.items.map(i => i.item), [1, 2, 3])
  assert.equal(ok.record.items[0].text, CHECKLIST[0])
  assert.equal(acceptanceTimelineLine(ok.record), '验收核对 3/3 通过')
  const bad = judgeAcceptanceResults(CHECKLIST, [ALL_PASS[0], { item: 2, result: 'fail', evidence: '报告没有提交数' }, ALL_PASS[2]], { number: 5 })
  assert.equal(bad.code, 'FAILED')
  assert.equal(bad.record.passed, 2)
  assert.equal(acceptanceTimelineLine(bad.record), '验收核对 2/3 通过：第 2 条未通过——报告没有提交数')
})

// ---- create_todo -----------------------------------------------------------------------------------------

test('#192 create: a Chief card in an AUTO topic without a checklist is created (not refused) and marked acceptanceMissing', async () => {
  const ctx = setup()
  try {
    const { project, topic } = await base(ctx)
    const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: project.id, topicId: topic.id, title: '调研', kind: 'question', actor: 'chief' })
    assert.equal(todo.phase, 'todo')
    assert.equal(todo.evidence.acceptanceMissing, true)
    assert.equal(todo.evidence.acceptance, undefined)
    assert.ok(timeline(ctx, todo.id).some(e => e.startsWith('建卡时没有验收清单')))
  } finally { ctx.cleanup() }
})

test('#192 create: not marked outside AUTO, nor for the user\'s own card', async () => {
  const ctx = setup()
  try {
    const { project, topic } = await base(ctx, { autopilot: false })
    const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: project.id, topicId: topic.id, title: '调研', kind: 'question', actor: 'chief' })
    assert.equal(todo.evidence.acceptanceMissing, undefined)
    const auto = await ctx.orch.createTopic(ctx.run, { projectId: project.id, autopilot: true })
    const mine = (await ctx.orch.createTodo(ctx.run, { projectId: project.id, topicId: auto.topic.id, title: '调研 2', kind: 'question' })).todo
    assert.equal(mine.evidence.acceptanceMissing, undefined)
  } finally { ctx.cleanup() }
})

test('#192 create: a checklist is stored on the card with a timeline line; a malformed one leaves no card', async () => {
  const ctx = setup()
  try {
    const { project, topic } = await base(ctx)
    const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: project.id, topicId: topic.id, title: '调研', kind: 'question', actor: 'chief', acceptance: CHECKLIST })
    assert.deepEqual(todo.evidence.acceptance, CHECKLIST)
    assert.equal(todo.evidence.acceptanceMissing, undefined)
    assert.ok(timeline(ctx, todo.id).includes('验收清单 3 条'))
    const before = ctx.db.listTodos(1, 'default').length
    await assert.rejects(ctx.orch.createTodo(ctx.run, { projectId: project.id, topicId: topic.id, title: '坏', actor: 'chief', acceptance: Array.from({ length: 9 }, (_, i) => `检查项第 ${i} 条`) }), /最多 8 条/)
    assert.equal(ctx.db.listTodos(1, 'default').length, before, 'nothing stored')
  } finally { ctx.cleanup() }
})

// ---- complete_todo ---------------------------------------------------------------------------------------

test('#192 complete: the Chief without results is refused (ACCEPTANCE_INCOMPLETE) and nothing is written', async () => {
  const ctx = setup()
  try {
    const { todo } = await deliveredCard(ctx, { acceptance: CHECKLIST })
    const before = frozen(get(ctx, todo.id))
    const err = await rejection(ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief' }))
    assert.equal(err.acceptanceRefused, true)
    assert.equal(err.code, 'ACCEPTANCE_INCOMPLETE')
    assert.match(err.message, /没有提交逐条核对结果/)
    assert.equal(frozen(get(ctx, todo.id)), before)
    const partial = await rejection(ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief', acceptanceResults: ALL_PASS.slice(0, 2) }))
    assert.match(partial.message, /缺第 3 条/)
    assert.equal(frozen(get(ctx, todo.id)), before)
  } finally { ctx.cleanup() }
})

test('#192 complete: every item passed → done, results and 验收核对 3/3 通过 before 总管标记完成', async () => {
  const ctx = setup()
  try {
    const { todo } = await deliveredCard(ctx, { acceptance: CHECKLIST })
    const done = await ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief', acceptanceResults: ALL_PASS })
    assert.equal(done.phase, 'done')
    assert.equal(done.evidence.acceptanceResults.passed, 3)
    assert.equal(done.evidence.acceptanceResults.by, 'chief')
    const lines = timeline(ctx, todo.id)
    const i = lines.indexOf('验收核对 3/3 通过')
    assert.ok(i >= 0 && i < lines.indexOf('总管标记完成'), lines.join(' | '))
  } finally { ctx.cleanup() }
})

test('#192 complete: a failed item is refused (ACCEPTANCE_FAILED), recorded on the card, the card stays at its gate', async () => {
  const ctx = setup()
  try {
    const { todo } = await deliveredCard(ctx, { acceptance: CHECKLIST })
    const results = [ALL_PASS[0], { item: 2, result: 'fail', evidence: '报告没有给提交数' }, ALL_PASS[2]]
    const err = await rejection(ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief', acceptanceResults: results }))
    assert.equal(err.code, 'ACCEPTANCE_FAILED')
    assert.match(err.message, /message_todo/)
    const after = get(ctx, todo.id)
    assert.equal(after.phase, 'review')
    assert.equal(after.gateKind, 'deliverable')
    assert.equal(after.evidence.acceptanceResults.passed, 2)
    assert.equal(after.evidence.acceptanceResults.items[1].result, 'fail')
    assert.ok(timeline(ctx, todo.id).includes('验收核对 2/3 通过：第 2 条未通过——报告没有给提交数'))
    assert.ok(!timeline(ctx, todo.id).includes('总管标记完成'))
  } finally { ctx.cleanup() }
})

test('#192 complete: the user\'s completion is not checked', async () => {
  const ctx = setup()
  try {
    const { todo } = await deliveredCard(ctx, { acceptance: CHECKLIST })
    const done = await ctx.orch.completeTodo(ctx.run, { todoId: todo.id })
    assert.equal(done.phase, 'done')
    assert.equal(done.evidence.acceptanceResults ?? null, null, 'no check recorded (null since the dispatch reset)')
  } finally { ctx.cleanup() }
})

// A card stored before #192: no checklist and no acceptanceMissing key (evidence is merged, so the mark is set to null).
const asPre192 = (ctx, id) => ctx.db.updateTodo(1, 'default', id, { evidence: { acceptanceMissing: null } })

test('#192 complete: a card without a checklist (as before #192), or outside AUTO, is completed by the Chief as before', async () => {
  const ctx = setup()
  try {
    const { todo } = await deliveredCard(ctx)
    asPre192(ctx, todo.id)
    assert.equal((await ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief' })).phase, 'done')
  } finally { ctx.cleanup() }
  const ctx2 = setup()
  try {
    const { todo } = await deliveredCard(ctx2, { acceptance: CHECKLIST, autopilot: false })
    assert.equal((await ctx2.orch.completeTodo(ctx2.run, { todoId: todo.id, caller: 'chief' })).phase, 'done')
  } finally { ctx2.cleanup() }
})

test('#192 complete: an earlier refusal (#104) still answers first, with its own wording', async () => {
  const ctx = setup()
  try {
    const { todo } = await deliveredCard(ctx, { acceptance: CHECKLIST })
    await ctx.orch.askUserQuestion(ctx.run, { todoId: todo.id, title: '用哪个？', why: '两个都行', options: ['A', 'B'] })
    const err = await rejection(ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief', acceptanceResults: ALL_PASS }))
    assert.equal(err.completeRefused, true)
    assert.equal(err.acceptanceRefused, undefined)
  } finally { ctx.cleanup() }
})

// ---- merge_build -----------------------------------------------------------------------------------------

test('#192 merge: the Chief merging an approved card without results is refused, main does not move', async () => {
  const ctx = setup()
  try {
    const { todo, project } = await approvedCard(ctx, { acceptance: CHECKLIST })
    const mainBefore = git(project.repoPath, 'rev-parse', 'main')
    const err = await rejection(ctx.orch.mergeBuild(ctx.run, { todoId: todo.id, caller: 'chief' }))
    assert.equal(err.code, 'ACCEPTANCE_INCOMPLETE')
    assert.equal(get(ctx, todo.id).phase, 'review')
    assert.equal(git(project.repoPath, 'rev-parse', 'main'), mainBefore)
    const failed = await rejection(ctx.orch.mergeBuild(ctx.run, { todoId: todo.id, caller: 'chief', acceptanceResults: [ALL_PASS[0], ALL_PASS[1], { item: 3, result: 'fail', evidence: '没写理由' }] }))
    assert.equal(failed.code, 'ACCEPTANCE_FAILED')
    assert.equal(get(ctx, todo.id).phase, 'review')
    assert.equal(get(ctx, todo.id).evidence.acceptanceResults.passed, 2)
    assert.equal(git(project.repoPath, 'rev-parse', 'main'), mainBefore)
  } finally { ctx.cleanup() }
})

test('#192 merge: every item passed → merged, with the record on the card', async () => {
  const ctx = setup()
  try {
    const { todo, project } = await approvedCard(ctx, { acceptance: CHECKLIST })
    const done = await ctx.orch.mergeBuild(ctx.run, { todoId: todo.id, caller: 'chief', acceptanceResults: ALL_PASS })
    assert.equal(done.phase, 'done')
    assert.equal(git(project.repoPath, 'show', 'main:a.txt'), 'feature side')
    assert.equal(get(ctx, todo.id).evidence.acceptanceResults.passed, 3)
    assert.ok(timeline(ctx, todo.id).includes('验收核对 3/3 通过'))
  } finally { ctx.cleanup() }
})

test('#192 merge: the merge gate answers first (all pass does not lift an unapproved review); the user\'s merge is not checked', async () => {
  const ctx = setup()
  try {
    const { todo } = await approvedCard(ctx, { acceptance: CHECKLIST })
    ctx.db.updateTodo(1, 'default', todo.id, { evidence: { reviewVerdict: 'changes' } })
    const err = await rejection(ctx.orch.mergeBuild(ctx.run, { todoId: todo.id, caller: 'chief', acceptanceResults: ALL_PASS }))
    assert.match(err.message, /独立审查结论为「changes」/)
    assert.equal(err.acceptanceRefused, undefined)
    assert.equal(get(ctx, todo.id).evidence.acceptanceResults ?? null, null, 'nothing recorded when the merge gate refused')
  } finally { ctx.cleanup() }
  const ctx2 = setup()
  try {
    const { todo } = await approvedCard(ctx2, { acceptance: CHECKLIST })
    const done = await ctx2.orch.mergeBuild(ctx2.run, { todoId: todo.id, caller: 'user' })
    assert.equal(done.phase, 'done')
  } finally { ctx2.cleanup() }
})

test('#192 merge: an approved card without a checklist (as before #192) is merged by the Chief as before', async () => {
  const ctx = setup()
  try {
    const { todo } = await approvedCard(ctx)
    asPre192(ctx, todo.id)
    assert.equal((await ctx.orch.mergeBuild(ctx.run, { todoId: todo.id, caller: 'chief' })).phase, 'done')
  } finally { ctx.cleanup() }
})

// ---- rework: a card created in AUTO without a checklist cannot skip the check ---------------------------

test('#192 missing: the Chief cannot complete a card marked acceptanceMissing (ACCEPTANCE_MISSING), nothing written', async () => {
  const ctx = setup()
  try {
    const { todo } = await deliveredCard(ctx)
    assert.equal(todo.evidence.acceptanceMissing, true)
    const before = frozen(get(ctx, todo.id))
    for (const acceptanceResults of [undefined, ALL_PASS]) {
      const err = await rejection(ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief', ...(acceptanceResults ? { acceptanceResults } : {}) }))
      assert.equal(err.acceptanceRefused, true)
      assert.equal(err.code, 'ACCEPTANCE_MISSING')
      assert.match(err.message, /建卡时没有验收清单，AUTO 下不能直接完成或合并/)
      assert.match(err.message, new RegExp(`update_todo\\(todo_id="${todo.id}"`))
      assert.equal(frozen(get(ctx, todo.id)), before, 'card unchanged')
    }
    // The user's own completion is not checked.
    assert.equal((await ctx.orch.completeTodo(ctx.run, { todoId: todo.id })).phase, 'done')
  } finally { ctx.cleanup() }
})

test('#192 missing: the Chief cannot merge a card marked acceptanceMissing; main does not move; the user can', async () => {
  const ctx = setup()
  try {
    const { todo, project } = await approvedCard(ctx)
    assert.equal(todo.evidence.acceptanceMissing, true)
    const mainBefore = git(project.repoPath, 'rev-parse', 'main')
    const before = frozen(get(ctx, todo.id))
    const err = await rejection(ctx.orch.mergeBuild(ctx.run, { todoId: todo.id, caller: 'chief', acceptanceResults: ALL_PASS }))
    assert.equal(err.code, 'ACCEPTANCE_MISSING')
    assert.equal(frozen(get(ctx, todo.id)), before, 'card unchanged')
    assert.equal(git(project.repoPath, 'rev-parse', 'main'), mainBefore)
    assert.equal((await ctx.orch.mergeBuild(ctx.run, { todoId: todo.id, caller: 'user' })).phase, 'done')
  } finally { ctx.cleanup() }
})

test('#192 missing: once a checklist is added, all-pass results complete the card and merge the code card', async () => {
  const ctx = setup()
  try {
    const { todo } = await deliveredCard(ctx)
    ctx.orch.setTodoAcceptance(ctx.run, { todoId: todo.id, acceptance: CHECKLIST })
    const incomplete = await rejection(ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief' }))
    assert.equal(incomplete.code, 'ACCEPTANCE_INCOMPLETE', 'now the usual item-by-item check')
    const done = await ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief', acceptanceResults: ALL_PASS })
    assert.equal(done.phase, 'done')
    assert.equal(done.evidence.acceptanceResults.passed, 3)
  } finally { ctx.cleanup() }
  const ctx2 = setup()
  try {
    const { todo, project } = await approvedCard(ctx2)
    ctx2.orch.setTodoAcceptance(ctx2.run, { todoId: todo.id, acceptance: CHECKLIST })
    const done = await ctx2.orch.mergeBuild(ctx2.run, { todoId: todo.id, caller: 'chief', acceptanceResults: ALL_PASS })
    assert.equal(done.phase, 'done')
    assert.equal(git(project.repoPath, 'show', 'main:a.txt'), 'feature side')
  } finally { ctx2.cleanup() }
})

test('#192 missing: outside AUTO a marked card is not checked', async () => {
  const ctx = setup()
  try {
    const { todo } = await deliveredCard(ctx)
    ctx.db.updateTopic(1, 'default', todo.topicId, { autopilot: false })
    assert.equal((await ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief' })).phase, 'done')
  } finally { ctx.cleanup() }
})

// ---- update_todo and a new round -------------------------------------------------------------------------

test('#192 update: a checklist added later clears acceptanceMissing and voids the old check; it cannot be emptied', async () => {
  const ctx = setup()
  try {
    const { project, topic } = await base(ctx)
    const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: project.id, topicId: topic.id, title: '调研', kind: 'question', actor: 'chief' })
    ctx.db.updateTodo(1, 'default', todo.id, { evidence: { acceptanceResults: { at: 1, by: 'chief', total: 1, passed: 1, items: [] } } })
    const updated = ctx.orch.setTodoAcceptance(ctx.run, { todoId: todo.id, acceptance: CHECKLIST })
    assert.deepEqual(updated.evidence.acceptance, CHECKLIST)
    assert.equal(updated.evidence.acceptanceMissing, false)
    assert.equal(updated.evidence.acceptanceResults, null)
    assert.ok(timeline(ctx, todo.id).includes('验收清单已更新（3 条）'))
    assert.throws(() => ctx.orch.setTodoAcceptance(ctx.run, { todoId: todo.id, acceptance: [] }), /不能清空/)
  } finally { ctx.cleanup() }
})

test('#192 round: a new dispatch voids the previous check and keeps the checklist', async () => {
  const ctx = setup()
  try {
    const { todo } = await deliveredCard(ctx, { acceptance: CHECKLIST })
    await rejection(ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief', acceptanceResults: [ALL_PASS[0], ALL_PASS[1], { item: 3, result: 'fail', evidence: '缺' }] }))
    assert.ok(get(ctx, todo.id).evidence.acceptanceResults)
    await ctx.orch.startBuild(ctx.run, { todoId: todo.id, withPlan: false })
    const again = get(ctx, todo.id)
    assert.equal(again.evidence.acceptanceResults, null)
    assert.deepEqual(again.evidence.acceptance, CHECKLIST)
  } finally { ctx.cleanup() }
})

test('#192 update: refused while a merge is in flight or another write holds the card; nothing written', async () => {
  const ctx = setup()
  try {
    const { todo } = await deliveredCard(ctx)
    ctx.db.updateTodo(1, 'default', todo.id, { phase: 'merging' })
    assert.throws(() => ctx.orch.setTodoAcceptance(ctx.run, { todoId: todo.id, acceptance: CHECKLIST }), /任务正在合并/)
    ctx.db.updateTodo(1, 'default', todo.id, { phase: 'review' })
    const held = ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'chief' }) // takes the write lock synchronously
    assert.throws(() => ctx.orch.setTodoAcceptance(ctx.run, { todoId: todo.id, acceptance: CHECKLIST }), err => err.code === 'TODO_BUSY')
    await held.catch(() => {})
    assert.equal(get(ctx, todo.id).evidence.acceptance, undefined)
    assert.equal(get(ctx, todo.id).evidence.acceptanceMissing, true)
  } finally { ctx.cleanup() }
})

test('#192 update tool: checklist and title/spec go in one write; a refused checklist writes neither', async () => {
  const ctx = setup()
  try {
    const { project, topic } = await base(ctx)
    const tools = fakeTools(ctx.orch, ctx.db)
    const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: project.id, topicId: topic.id, title: '旧标题', kind: 'question', actor: 'chief' })
    const rev = get(ctx, todo.id).revision
    const ok = await tools.get('update_todo').execute({ todo_id: todo.id, title: '新标题', spec: '新任务书', acceptance: CHECKLIST }, ctx.run)
    assert.equal(ok.ok, true)
    const after = get(ctx, todo.id)
    assert.equal(after.title, '新标题')
    assert.equal(after.spec, '新任务书')
    assert.deepEqual(after.evidence.acceptance, CHECKLIST)
    assert.equal(after.revision, rev + 2, 'one card write + its timeline line (the split version wrote three times)')
    const bad = await tools.get('update_todo').execute({ todo_id: todo.id, title: '不该写入', acceptance: ['短'] }, ctx.run)
    assert.deepEqual([bad.ok, bad.error], [false, 'ACCEPTANCE_INVALID'])
    assert.equal(get(ctx, todo.id).title, '新标题', 'title not written either')
  } finally { ctx.cleanup() }
})

// ---- tools -----------------------------------------------------------------------------------------------

function fakeTools(orchestrator, db = {}) {
  const tools = new Map()
  mcpTools.registerMcpTools(
    { extensions: { tools: { register(def) { tools.set(def.name, def); return () => {} } } } },
    { db: { getSettings: () => ({}), getTodo: () => null, ...db }, orchestrator },
  )
  return tools
}

test('#192 tools: complete_todo / merge_build pass acceptance_results and answer an acceptance refusal with its code', async () => {
  const seen = []
  const refuse = code => Object.assign(new Error(`#7 ${code}`), { acceptanceRefused: true, code })
  const tools = fakeTools({
    async completeTodo(_run, args) { seen.push(['complete', args]); if (args.todoId === 'x') throw refuse('ACCEPTANCE_FAILED'); return { id: args.todoId, number: 7, phase: 'done' } },
    async mergeBuild(_run, args) { seen.push(['merge', args]); throw refuse('ACCEPTANCE_INCOMPLETE') },
  })
  const run = { identity: { userId: 1, profile: 'default' } }
  assert.equal((await tools.get('complete_todo').execute({ todo_id: 't1', acceptance_results: ALL_PASS }, run)).ok, true)
  assert.deepEqual(seen[0][1].acceptanceResults, ALL_PASS)
  assert.equal('acceptanceResults' in (await (async () => { await tools.get('complete_todo').execute({ todo_id: 't2' }, run); return seen[1][1] })()), false, 'left out when not given')
  const failed = await tools.get('complete_todo').execute({ todo_id: 'x', acceptance_results: ALL_PASS }, run)
  assert.deepEqual([failed.ok, failed.error], [false, 'ACCEPTANCE_FAILED'])
  const merge = await tools.get('merge_build').execute({ todo_id: 'm' }, run)
  assert.deepEqual([merge.ok, merge.error], [false, 'ACCEPTANCE_INCOMPLETE'])
  for (const name of ['complete_todo', 'merge_build']) {
    const schema = tools.get(name).inputSchema.properties.acceptance_results
    assert.equal(schema.type, 'array')
    assert.deepEqual(schema.items.required, ['item', 'result', 'evidence'])
  }
  for (const name of ['create_todo', 'update_todo']) assert.equal(tools.get(name).inputSchema.properties.acceptance.maxItems, 8)
})

test('#192 tools: create_todo answers acceptanceMissing with a hint, and acceptanceCount', async () => {
  const ctx = setup()
  try {
    const { project, topic } = await base(ctx)
    const tools = fakeTools(ctx.orch, ctx.db)
    const missing = await tools.get('create_todo').execute({ project_id: project.id, topic_id: topic.id, title: '调研', kind: 'question' }, ctx.run)
    assert.equal(missing.ok, true)
    assert.equal(missing.data.acceptanceMissing, true)
    assert.equal(missing.data.acceptanceCount, 0)
    assert.match(missing.content, /没有验收清单（acceptance）/)
    const withList = await tools.get('create_todo').execute({ project_id: project.id, topic_id: topic.id, title: '调研 2', kind: 'question', acceptance: CHECKLIST }, ctx.run)
    assert.equal(withList.data.acceptanceCount, 3)
    assert.equal(withList.data.acceptanceMissing, undefined)
    const detail = mcpTools.todoDetailToolResult(ctx.db, ctx.run.identity, get(ctx, withList.data.id))
    assert.deepEqual(detail.data.acceptance, CHECKLIST)
    assert.match(detail.content, /验收清单（3 条）/)
    const plain = mcpTools.todoDetailToolResult(ctx.db, ctx.run.identity, get(ctx, missing.data.id))
    assert.equal(plain.data.acceptance, undefined)
    assert.equal(plain.data.acceptanceMissing, true)
  } finally { ctx.cleanup() }
})

// ---- prompts ---------------------------------------------------------------------------------------------

const PROJECT = { name: 'P', defaultBranch: 'main', autopilot: { autoMergeAfterReview: true } }
const card = extra => ({ id: 'td-1', number: 7, title: 'T', kind: 'question', spec: 'S', branch: 'b', worktreePath: '/w', phase: 'review', gateKind: 'deliverable', gateOwner: 'chief', question: { active: false }, evidence: {}, ...extra })

test('#192 prompts: the builder sees the checklist; a card without one gets the same prompt as before', () => {
  const withList = buildWorkerPrompt({ todo: card({ evidence: { acceptance: CHECKLIST } }), project: PROJECT, withPlan: false })
  assert.match(withList, /Acceptance Checklist/)
  assert.match(withList, /1\. 报告给出三个候选的许可证\n2\. /)
  const without = buildWorkerPrompt({ todo: card(), project: PROJECT, withPlan: false })
  assert.doesNotMatch(without, /Acceptance Checklist/)
})

test('#192 prompts: AUTO wakes for a deliverable and an approved merge gate list the checklist and ask for acceptance_results', () => {
  const topic = { autopilot: true }
  const deliverable = buildAutomatedWakePrompt({ topic, todo: card({ evidence: { acceptance: CHECKLIST } }), project: PROJECT, reason: 'x', recentDigest: '' })
  assert.match(deliverable, /Acceptance checklist of this card:\n1\. 报告给出三个候选的许可证/)
  assert.match(deliverable, /before complete_todo: pass acceptance_results/)
  const merge = buildAutomatedWakePrompt({ topic, todo: card({ kind: 'feature', gateKind: 'merge', evidence: { acceptance: CHECKLIST } }), project: PROJECT, reason: 'x', recentDigest: '' })
  assert.match(merge, /before merge_build: pass acceptance_results/)
  const plain = buildAutomatedWakePrompt({ topic, todo: card(), project: PROJECT, reason: 'x', recentDigest: '' })
  assert.doesNotMatch(plain, /acceptance_results|Acceptance checklist/)
})

test('#192 prompts: AUTO wakes for a card marked acceptanceMissing say to add the checklist with update_todo first', () => {
  const topic = { autopilot: true }
  const deliverable = buildAutomatedWakePrompt({ topic, todo: card({ evidence: { acceptanceMissing: true } }), project: PROJECT, reason: 'x', recentDigest: '' })
  assert.match(deliverable, /WITHOUT an acceptance checklist[^\n]*complete_todo is refused \(ACCEPTANCE_MISSING\)[^\n]*update_todo\(todo_id="td-1", acceptance=/)
  const merge = buildAutomatedWakePrompt({ topic, todo: card({ kind: 'feature', gateKind: 'merge', evidence: { acceptanceMissing: true } }), project: PROJECT, reason: 'x', recentDigest: '' })
  assert.match(merge, /merge_build is refused \(ACCEPTANCE_MISSING\)[^\n]*update_todo\(todo_id="td-1"/)
})

test('#192 contract: the five tools describe the checklist; tool count unchanged; review prompt and assertMergeAllowed untouched by #192', () => {
  const contract = JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8'))
  for (const name of ['create_todo', 'update_todo', 'complete_todo', 'merge_build', 'get_todo_detail']) assert.match(contract.tools[name].description, /#192/, name)
  assert.equal(Object.keys(contract.tools).length, 34)
  const src = readFileSync(new URL('../src/server/orchestrator.mjs', import.meta.url), 'utf8')
  const gate = src.slice(src.indexOf('function assertMergeAllowed('), src.indexOf('function assertMergeAllowed(') + 2600)
  assert.doesNotMatch(gate.slice(0, gate.indexOf('\n  }\n') + 4), /acceptanceGate|acceptanceResults|cardAcceptance|judgeAcceptance/)
})
