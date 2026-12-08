// Todo #204 (first batch, prompts only, no contract change):
//  1. an instruction that goes into a NEW build session (idle rerun, failover rerun, forceNewSession / fresh /
//     another engine) is sent as buildFollowUpPrompt: instruction + report of the round before + the FULL task
//     prompt (acceptance checklist, repository guidelines, memories), not the bare instruction + spec;
//  2. the review prompt carries the repository guidelines and the card's acceptance checklist;
//  3. the Chief is told when the independent review sent the same card back N times in a row;
//  4. a guideline file that is cut says that it is cut.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator, readRepoGuidelines } from '../src/server/orchestrator.mjs'
import {
  FOLLOW_UP_HEADING,
  FOLLOW_UP_REPORT_HEADING,
  FOLLOW_UP_SPEC_HEADING,
  FOLLOW_UP_TRIGGERS,
  REWORK_STREAK_THRESHOLD,
  buildAutomatedWakePrompt,
  buildReviewPrompt,
  consecutiveReworkRounds,
} from '../src/server/prompts.mjs'
import { withoutCardToken } from './helpers/card-token.mjs'

const SPEC = 'SPEC-204-BODY：把导出按钮接到后端'
const CHECKLIST = ['导出按钮点击后发出 POST /export 请求', '空列表时按钮置灰并有提示文案', '失败时界面出现可读的错误提示']
const GUIDE = 'GUIDE-204-RULE：提交前必须运行 npm test'
const MEMORY_TITLE = 'MEM-204-TITLE'
const MEMORY_BODY = 'MEM-204-BODY：导出走流式接口'
const CUT_NOTE = /已截断：AGENTS\.md 共 \d+ 字，此处只引用前 \d+ 字；全文见工作树根目录的 AGENTS\.md/

// ---- harness (as tests/v0947-build-idle-gate.test.mjs) ---------------------------------------------------

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-204-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const log = { warn() {}, info() {}, error() {} }
  const orch = createOrchestrator({ db, dataDir, config: {}, log, settleDelaysMs: [0, 0, 0, 0] })
  let seq = 0
  const sessions = new Map()
  const calls = { create: 0, run: 0, inputs: [], sessionIds: [] }
  // runFailsOnce: the next sessions.run rejects with this text (a model service error at launch).
  const flags = { runFailsOnce: '' }
  const host = {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) { calls.create += 1; const id = `sess-${++seq}`; sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input) {
        if (flags.runFailsOnce) { const text = flags.runFailsOnce; flags.runFailsOnce = ''; throw new Error(text) }
        calls.run += 1
        calls.inputs.push(String(input))
        calls.sessionIds.push(id)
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

function makeRepo(root, guidelines = GUIDE) {
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n')
  if (guidelines) writeFileSync(join(repoPath, 'AGENTS.md'), `${guidelines}\n`)
  git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  return repoPath
}

const ONE = [{ id: 'cfg-1', label: '主力', engine: 'codex', mode: 'global', provider: 'p1', model: 'model-one', reasoningEffort: 'high' }]
const TWO = [...ONE, { id: 'cfg-2', label: '备选', engine: 'codex', mode: 'global', provider: 'p2', model: 'model-two', reasoningEffort: 'high' }]

// A card with checklist + guidelines + a project memory, building, its first session idle.
async function buildingTodo(ctx, { configs = TWO, guidelines = GUIDE, acceptance = CHECKLIST } = {}) {
  const { root, db, orch, run } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  await orch.saveAgent(run, { name: '204 Agent', role: 'builder', engine: 'codex', autoFallback: true, modelConfigs: configs })
  const agent = db.listAgents(1, 'default').find(a => a.name === '204 Agent')
  assert.ok(agent, 'agent saved')
  const { project } = await orch.addProject(run, { name: 'P', repoPath: makeRepo(root, guidelines), testCommand: 'true' })
  db.upsertMemory(1, 'default', { scope: 'project', scopeId: project.id, category: 'decision', title: MEMORY_TITLE, content: MEMORY_BODY })
  const { topic } = await orch.createTopic(run, { projectId: project.id, autopilot: false })
  const { todo } = await orch.createTodo(run, { projectId: project.id, topicId: topic.id, title: 'T204', spec: SPEC, agentId: agent.id, actor: 'chief', ...(acceptance ? { acceptance } : {}) })
  const built = await orch.startBuild(run, { todoId: todo.id })
  assert.equal(built.phase, 'building')
  ctx.sessions.get(built.buildSessionId).is_running = false
  return { todo: built, agent, project, topic }
}

const get = (ctx, id) => ctx.db.getTodo(1, 'default', id)
const timeline = (ctx, id) => (get(ctx, id).timeline || []).map(e => String(e.event || ''))

async function completeOnce(ctx, todoId, text) {
  const sessionId = get(ctx, todoId).buildSessionId
  const s = ctx.sessions.get(sessionId)
  s.is_running = false
  s.messages.push({ id: `a-${s.messages.length}`, role: 'assistant', content: text, finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
  await ctx.orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: sessionId, finish_reason: 'stop' } }, ctx.run)
  return get(ctx, todoId)
}

// A round that ends with words only; the same-session nudges ("keep going") idle too (see v0947).
async function idleRound(ctx, todoId, text = 'Base is current. Now set up the plan and read code.') {
  let after = await completeOnce(ctx, todoId, text)
  const nudged = () => after.phase === 'building' && /已在同一会话催促它实际执行/.test(after.timeline.at(-2)?.event || after.timeline.at(-1)?.event || '')
  for (let i = 0; i < 3 && nudged(); i += 1) after = await completeOnce(ctx, todoId, text)
  return after
}

// #235: the worker prompt points at AGENTS.md: section heading, the path of the file, its size (= the fixture's
// GUIDE, trimmed, as written by makeRepo) and the read-it-first instruction, all at once; the text itself is absent.
function assertGuidePointer(prompt, size = GUIDE.length) {
  assert.ok(prompt.includes('Repository Guidelines (AGENTS.md / CLAUDE.md):\n[AGENTS.md] '), 'the Repository Guidelines section, pointer form')
  assert.match(prompt, new RegExp(`\\[AGENTS\\.md\\] (/\\S*/AGENTS\\.md)（共 ${size} 字，此处不内嵌正文）\\n动手前先用读文件工具把 \\1 读完（共 ${size} 字）`), 'path + size + read-first instruction')
  assert.ok(!prompt.includes(GUIDE), 'the AGENTS.md text is not in the worker prompt')
}

// The three blocks that only the full task prompt (buildWorkerPrompt) carries.
function assertFullTaskBook(prompt, { instruction } = {}) {
  assert.ok(prompt.includes(FOLLOW_UP_HEADING), 'the instruction is under the follow-up heading')
  assert.ok(prompt.includes(FOLLOW_UP_REPORT_HEADING), 'the report section of the round before is there')
  assert.ok(prompt.includes(FOLLOW_UP_SPEC_HEADING), 'and the task prompt section')
  assert.ok(prompt.includes('Task Specification:') && prompt.includes(SPEC), 'with the specification')
  assert.ok(prompt.includes('Acceptance Checklist ('), 'the Acceptance Checklist section')
  CHECKLIST.forEach((item, i) => assert.ok(prompt.includes(`${i + 1}. ${item}`), `checklist item ${i + 1}`))
  // #235: the guidelines travel as a pointer (heading + path + size of the fixture file), not as the text.
  assertGuidePointer(prompt)
  assert.ok(prompt.includes('Project & Agent Memories:') && prompt.includes(MEMORY_TITLE) && prompt.includes(MEMORY_BODY), 'the Project & Agent Memories section')
  if (instruction) assert.ok(prompt.indexOf(instruction) < prompt.indexOf(FOLLOW_UP_SPEC_HEADING), 'the instruction comes before the task prompt')
}

// ---- 1. the idle rerun -----------------------------------------------------------------------------------

test('#204: FOLLOW_UP_TRIGGERS names the idle rerun and the failover rerun; the four entries before are unchanged', () => {
  assert.equal(FOLLOW_UP_TRIGGERS.idle_rerun, 'idle_rerun')
  assert.equal(FOLLOW_UP_TRIGGERS.failover, 'failover_rerun')
  assert.deepEqual(
    { message: FOLLOW_UP_TRIGGERS.message, changes: FOLLOW_UP_TRIGGERS.changes, answer: FOLLOW_UP_TRIGGERS.answer, plan: FOLLOW_UP_TRIGGERS.plan },
    { message: 'message_todo', changes: 'request_changes', answer: 'answer_question', plan: 'confirm_plan' },
  )
})

test('#204: the idle rerun opens a new session with the full task prompt (checklist + guidelines + memories), triggered by idle_rerun', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx)
    const firstSession = todo.buildSessionId
    const after = await idleRound(ctx, todo.id)
    assert.equal(after.phase, 'building', 'rerun instead of failing')
    assert.equal(after.activeConfigId, 'cfg-2')
    assert.notEqual(after.buildSessionId, firstSession, 'a new session')
    assert.equal(ctx.calls.sessionIds.at(-1), after.buildSessionId)
    const prompt = ctx.calls.inputs.at(-1)
    assert.match(prompt, /上一轮构建会话正常结束，但没有任何产出/)
    assert.ok(prompt.includes(todo.worktreePath), 'the rerun instruction names the worktree')
    assertFullTaskBook(prompt, { instruction: '上一轮构建会话正常结束，但没有任何产出' })
    assert.match(prompt, /由 idle_rerun 触发/, 'the trigger is idle_rerun')
    assert.doesNotMatch(prompt, /由 message_todo 触发/, 'not the fallback message_todo')
    assert.equal(prompt.split(SPEC).length - 1, 1, 'the specification is quoted once, in the task prompt')
    const line = timeline(ctx, todo.id).find(t => t.startsWith('本轮由 idle_rerun 触发'))
    assert.ok(line && line.includes('已与原任务书、上一轮报告一并下达'), 'the timeline says what started the round')
  } finally { ctx.cleanup() }
})

// ---- 2. any instruction into a new session ---------------------------------------------------------------

test('#204: a message to a building card that gets a fresh session (phase=building, needFreshSession) carries the full task prompt', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx)
    const res = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, extraMessage: 'MSG-204：补一条空列表用例', instructionKind: 'message', forceNewSession: true })
    assert.equal(res.phase, 'building')
    assert.notEqual(res.buildSessionId, todo.buildSessionId, 'a new session')
    const prompt = ctx.calls.inputs.at(-1)
    assertFullTaskBook(prompt, { instruction: 'MSG-204：补一条空列表用例' })
    assert.match(prompt, /由 message_todo 触发/)
  } finally { ctx.cleanup() }
})

for (const [name, opts] of [['forceNewSession', { forceNewSession: true }], ['fresh', { fresh: true }]]) {
  test(`#204: an instruction without a kind into a new session (${name}) carries the full task prompt too`, async () => {
    const ctx = setup()
    try {
      const { todo } = await buildingTodo(ctx)
      const res = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, extraMessage: 'INTERNAL-204：从头再来', ...opts })
      assert.notEqual(res.buildSessionId, todo.buildSessionId, 'a new session')
      assertFullTaskBook(ctx.calls.inputs.at(-1), { instruction: 'INTERNAL-204：从头再来' })
    } finally { ctx.cleanup() }
  })
}

test('#204: another engine means a new session: the instruction carries the full task prompt', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx)
    // The card ran on another engine before: the dispatch below opens a session for the agent's engine.
    ctx.db.updateTodo(1, 'default', todo.id, { engine: 'claude' })
    const res = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, extraMessage: 'ENGINE-204：换引擎后接着做' })
    assert.notEqual(res.buildSessionId, todo.buildSessionId, 'a new session')
    assertFullTaskBook(ctx.calls.inputs.at(-1), { instruction: 'ENGINE-204：换引擎后接着做' })
  } finally { ctx.cleanup() }
})

test('#204: a card without a build session gets the full task prompt with the instruction', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx)
    ctx.db.updateTodo(1, 'default', todo.id, { buildSessionId: '', buildRunId: '' })
    const res = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, extraMessage: 'NOSESSION-204：会话没了接着做' })
    assert.ok(res.buildSessionId && res.buildSessionId !== todo.buildSessionId, 'a new session')
    assertFullTaskBook(ctx.calls.inputs.at(-1), { instruction: 'NOSESSION-204：会话没了接着做' })
  } finally { ctx.cleanup() }
})

test('#204 (unchanged): an instruction into the SAME session of a building card stays the bare text', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx)
    for (const kind of ['', 'message']) {
      ctx.sessions.get(todo.buildSessionId).is_running = false
      const res = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, extraMessage: `SAME-204-${kind || 'none'}`, instructionKind: kind })
      assert.equal(res.buildSessionId, todo.buildSessionId, 'same session')
      assert.equal(withoutCardToken(ctx.calls.inputs.at(-1)), `SAME-204-${kind || 'none'}`, 'the bare instruction, no task prompt again')
    }
  } finally { ctx.cleanup() }
})

test('#204: a launch that fails over to another config sends the full task prompt, also for an instruction without a kind', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx)
    const creates = ctx.calls.create
    ctx.flags.runFailsOnce = '429 rate limit exceeded'
    const res = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, extraMessage: 'LAUNCH-204：继续' })
    assert.equal(res.phase, 'building')
    assert.equal(res.activeConfigId, 'cfg-2', 'switched to the other config')
    assert.equal(ctx.calls.create, creates + 1, 'in a new session')
    assert.notEqual(res.buildSessionId, todo.buildSessionId)
    assertFullTaskBook(ctx.calls.inputs.at(-1), { instruction: 'LAUNCH-204：继续' })
  } finally { ctx.cleanup() }
})

test('#204: the failover rerun after a model service error sends the full task prompt, triggered by failover_rerun', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx)
    await ctx.orch.handleHostEvent({ type: 'chat.run.failed', data: { session_id: todo.buildSessionId, error: '429 rate limit exceeded' } }, ctx.run)
    const after = get(ctx, todo.id)
    assert.equal(after.phase, 'building', `rerun on the other config (${after.lastError})`)
    assert.equal(after.activeConfigId, 'cfg-2')
    assert.notEqual(after.buildSessionId, todo.buildSessionId, 'a new session')
    const prompt = ctx.calls.inputs.at(-1)
    assert.match(prompt, /The previous model configuration encountered a service error/)
    assertFullTaskBook(prompt, { instruction: 'The previous model configuration encountered a service error' })
    assert.match(prompt, /由 failover_rerun 触发/)
    assert.equal(prompt.split(SPEC).length - 1, 1, 'the specification is quoted once')
  } finally { ctx.cleanup() }
})

// ---- 3. repository guidelines that are cut say so --------------------------------------------------------

test('#204: readRepoGuidelines says when the file is cut (and where the full text is); a file that fits has no such line', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-204-guide-'))
  try {
    const long = `${'规'.repeat(2400)}TAIL-AFTER-THE-CUT${'则'.repeat(100)}`
    writeFileSync(join(root, 'AGENTS.md'), long)
    const cut = readRepoGuidelines(root)
    assert.ok(cut.startsWith('[AGENTS.md]\n'))
    assert.match(cut, CUT_NOTE)
    assert.ok(cut.includes(`共 ${long.length} 字，此处只引用前 2400 字`), 'with the real sizes')
    assert.ok(!cut.includes('TAIL-AFTER-THE-CUT'), 'the text after the cut is not quoted')
    assert.ok(cut.includes('规'.repeat(2400)), 'the first 2400 chars are')

    const exact = '规'.repeat(2400)
    writeFileSync(join(root, 'AGENTS.md'), exact)
    const whole = readRepoGuidelines(root)
    assert.equal(whole, `[AGENTS.md]\n${exact}`, 'exactly at the limit: quoted whole')
    assert.doesNotMatch(whole, /已截断/)

    writeFileSync(join(root, 'AGENTS.md'), 'short rules')
    assert.equal(readRepoGuidelines(root), '[AGENTS.md]\nshort rules')
    assert.match(readRepoGuidelines(root, 5), /已截断：AGENTS\.md 共 11 字，此处只引用前 5 字/, 'the limit given by the caller is the one named')
    assert.equal(readRepoGuidelines(''), '')
    assert.equal(readRepoGuidelines(join(root, 'nope')), '')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// #235: the worker prompt no longer quotes AGENTS.md (it points at it), so the cut note is checked where it still
// lives: readRepoGuidelines, which the review prompt uses. The worker prompt of both files is a pointer, no cut note.
test('#204: readRepoGuidelines carries the cut note for a long AGENTS.md and none for a short one; the worker prompt points at both', async () => {
  for (const [guidelines, cut] of [[`${GUIDE}\n${'长'.repeat(3000)}`, true], [GUIDE, false]]) {
    const ctx = setup()
    try {
      const repoPath = makeRepo(ctx.root, guidelines)
      const quoted = readRepoGuidelines(repoPath)
      assert.ok(quoted.startsWith(`[AGENTS.md]\n${GUIDE}`))
      if (cut) assert.match(quoted, CUT_NOTE)
      else assert.doesNotMatch(quoted, /已截断/)
      rmSync(repoPath, { recursive: true, force: true })
      await buildingTodo(ctx, { guidelines })
      const prompt = ctx.calls.inputs.at(-1)
      assertGuidePointer(prompt, guidelines.length)
      assert.doesNotMatch(prompt, /已截断/)
    } finally { ctx.cleanup() }
  }
})

// ---- 4. the review prompt ---------------------------------------------------------------------------------

const PROJECT = { name: 'P', defaultBranch: 'main', autopilot: { autoMergeAfterReview: true } }
const card = (over = {}) => ({
  id: 'todo-204', number: 204, title: 'T204', spec: SPEC, branch: 'b', snapshotSha: 'abc', kind: 'feature',
  phase: 'review', gateOwner: 'chief', gateKind: 'merge', diffs: [], buildChat: [], timeline: [], question: {},
  ...over,
  evidence: { testRc: 0, testSummary: 'ok', ...(over.evidence || {}) },
})

test('#204: buildReviewPrompt carries the repository guidelines and every acceptance item, and tells the reviewer what a failed item means', () => {
  const prompt = buildReviewPrompt({ todo: card({ evidence: { acceptance: CHECKLIST } }), project: PROJECT, repoGuidelines: `[AGENTS.md]\n${GUIDE}` })
  assert.ok(prompt.includes(`Repository Guidelines (AGENTS.md / CLAUDE.md):\n[AGENTS.md]\n${GUIDE}`))
  assert.ok(prompt.includes('Acceptance Checklist ('))
  assert.ok(prompt.includes(CHECKLIST.map((t, i) => `${i + 1}. ${t}`).join('\n')), 'the items, numbered as acceptanceListOf gives them')
  const spec = prompt.indexOf('Task Specification:')
  const list = prompt.indexOf('Acceptance Checklist (')
  const guide = prompt.indexOf('Repository Guidelines (')
  const report = prompt.indexOf("Worker's Final Report")
  assert.ok(spec < list && list < guide && guide < report, 'after the specification, before the report')
  const checklist = prompt.slice(prompt.indexOf('Review Checklist:'))
  assert.match(checklist, /^3\. Acceptance Checklist: verify each of the 3 items above\. If ANY item does not hold, the verdict is CHANGES_REQUESTED and your findings name the item number\(s\) that failed and why\.$/m)
  assert.match(checklist, /^4\. Do not commit, edit or leave files in the worktree/m)
  assert.match(checklist, /^5\. End your response with an explicit standalone verdict line/m)
  assert.deepEqual(prompt.trimEnd().split('\n').slice(-3).map(s => s.trim()), ['VERDICT: APPROVED', 'or', 'VERDICT: CHANGES_REQUESTED'], 'the verdict lines are unchanged and last')
})

test('#204: a card without a checklist has no checklist heading and no checklist item in the review prompt; no guidelines, no heading', () => {
  for (const evidence of [{}, { acceptance: [] }, { acceptance: ['', null] }]) {
    const prompt = buildReviewPrompt({ todo: card({ evidence }), project: PROJECT })
    assert.doesNotMatch(prompt, /Acceptance Checklist/)
    assert.doesNotMatch(prompt, /Repository Guidelines/)
    const checklist = prompt.slice(prompt.indexOf('Review Checklist:'))
    assert.match(checklist, /^1\. Functional correctness/m)
    assert.match(checklist, /^2\. Regression risk/m)
    assert.match(checklist, /^3\. Do not commit, edit or leave files in the worktree/m)
    assert.match(checklist, /^4\. End your response with an explicit standalone verdict line/m)
    assert.doesNotMatch(checklist, /^5\. /m)
  }
})

test('#204 (dispatch): the review prompt sent to the reviewer holds the worktree guidelines and the card checklist', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingTodo(ctx)
    writeFileSync(join(todo.worktreePath, 'a.txt'), 'work\n')
    git(todo.worktreePath, '-c', 'user.name=T', '-c', 'user.email=t@e.x', 'commit', '-am', 'work')
    const atGate = await completeOnce(ctx, todo.id, '改了 a.txt，门禁 rc=0')
    assert.equal(atGate.phase, 'review', `settled at the gate (${atGate.lastError})`)
    const reviewing = await ctx.orch.runIndependentReview(ctx.run, { todoId: todo.id })
    assert.equal(reviewing.phase, 'reviewing')
    const prompt = ctx.calls.inputs.find(t => t.includes('independent READ-ONLY code review'))
    assert.ok(prompt, 'a review prompt was sent')
    assert.ok(prompt.includes(`Repository Guidelines (AGENTS.md / CLAUDE.md):\n[AGENTS.md]\n${GUIDE}`), 'guidelines read from the worktree')
    CHECKLIST.forEach((item, i) => assert.ok(prompt.includes(`${i + 1}. ${item}`), `checklist item ${i + 1}`))
    assert.match(prompt, /If ANY item does not hold, the verdict is CHANGES_REQUESTED/)
  } finally { ctx.cleanup() }
})

// ---- 5. sent back by the review N times in a row ---------------------------------------------------------

const ev = event => ({ event })
// The lines a real card collects (orchestrator: 构建完成（…） by the build settle, 独立审查结论：… by the review settle).
const BUILT = '构建完成（1 文件 +1/-0 · 测试 rc=0）'
const REWORK = '独立审查结论：需修改'
const APPROVED = '独立审查结论：通过'
const ROUND = '本轮由 message_todo 触发，追加要求 20 字，已与原任务书、上一轮报告一并下达：改'

test('#204: consecutiveReworkRounds counts the rejections in a row from the end of the timeline', () => {
  assert.equal(REWORK_STREAK_THRESHOLD, 2)
  assert.equal(consecutiveReworkRounds({}), 0)
  assert.equal(consecutiveReworkRounds({ timeline: [] }), 0)
  assert.equal(consecutiveReworkRounds({ timeline: [ev(BUILT), ev(REWORK)] }), 1)
  // Two in a row: each rejection is followed by a rework round that commits (构建完成) and is rejected again.
  assert.equal(consecutiveReworkRounds({ timeline: [ev(BUILT), ev(REWORK), ev(ROUND), ev(BUILT), ev(REWORK)] }), 2)
  assert.equal(consecutiveReworkRounds({ timeline: [ev(BUILT), ev(REWORK), ev(ROUND), ev(BUILT), ev(REWORK), ev(ROUND), ev(BUILT), ev(REWORK)] }), 3)
  // Failed rounds and other lines between two rejections do not end the count.
  assert.equal(consecutiveReworkRounds({ timeline: [ev(REWORK), ev('构建失败：x'), ev(ROUND), ev(BUILT), ev('审查运行失败：y'), ev(REWORK)] }), 2)
})

test('#204: consecutiveReworkRounds ends at an approved review, a merge, a delivered result, and a build not reviewed yet', () => {
  // Interrupted by an approval: only the rejection after it counts.
  assert.equal(consecutiveReworkRounds({ timeline: [ev(REWORK), ev(BUILT), ev(REWORK), ev(BUILT), ev(APPROVED), ev(ROUND), ev(BUILT), ev(REWORK)] }), 1)
  assert.equal(consecutiveReworkRounds({ timeline: [ev(REWORK), ev(BUILT), ev(REWORK), ev(BUILT), ev(APPROVED)] }), 0)
  assert.equal(consecutiveReworkRounds({ timeline: [ev(REWORK), ev(BUILT), ev(REWORK), ev('已合并至 main（abc，快进）'), ev(BUILT), ev(REWORK)] }), 1)
  assert.equal(consecutiveReworkRounds({ timeline: [ev(REWORK), ev(BUILT), ev(REWORK), ev('成果已交付（调研类任务，不要求改代码；成果 900 字），待验收'), ev(REWORK)] }), 1)
  // The latest build is newer than every verdict: it has not been sent back.
  assert.equal(consecutiveReworkRounds({ timeline: [ev(BUILT), ev(REWORK), ev(ROUND), ev(BUILT), ev(REWORK), ev(ROUND), ev(BUILT)] }), 0)
})

const changesCard = timelineEvents => card({
  gateKind: 'changes',
  timeline: timelineEvents.map(ev),
  evidence: { reviewVerdict: 'changes_requested', reviewSummary: '缺空列表用例。\nVERDICT: CHANGES_REQUESTED' },
})
const wake = (todo, topic = { autopilot: true }) => buildAutomatedWakePrompt({ topic, todo, project: PROJECT, reason: 'review_changes_requested', recentDigest: [] })
const STREAK = /sent back by the independent review (\d+) times in a row \(已连续 \1 次被审查退回\)/

test('#204: the wake prompt of a card sent back twice in a row names the count and the four other routes', () => {
  const twice = wake(changesCard([BUILT, REWORK, ROUND, BUILT, REWORK]))
  assert.equal(twice.match(STREAK)?.[1], '2')
  for (const route of ['换切法', '换 agent', '换思考档', '拆小']) assert.ok(twice.includes(route), `route ${route}`)
  assert.match(twice, /Do NOT just forward the findings as one more rework message of the same kind/)
  assert.match(twice, /the independent review REQUESTED CHANGES/, 'the guidance of the changes gate is still there')

  const thrice = wake(changesCard([BUILT, REWORK, ROUND, BUILT, REWORK, ROUND, BUILT, REWORK]))
  assert.equal(thrice.match(STREAK)?.[1], '3')
  // The count does not depend on AUTO: the Chief of a topic without it is told as well.
  assert.equal(wake(changesCard([BUILT, REWORK, ROUND, BUILT, REWORK]), { autopilot: false }).match(STREAK)?.[1], '2')
})

test('#204: no streak sentence below two rejections in a row, after an approval in between, or outside the changes gate', () => {
  assert.doesNotMatch(wake(changesCard([BUILT, REWORK])), STREAK)
  assert.doesNotMatch(wake(changesCard([BUILT, REWORK])), /换切法/)
  assert.doesNotMatch(wake(changesCard([BUILT, REWORK, BUILT, APPROVED, ROUND, BUILT, REWORK])), STREAK)
  // Same timeline, but the card is not waiting at the changes gate.
  assert.doesNotMatch(wake({ ...changesCard([BUILT, REWORK, ROUND, BUILT, REWORK]), gateKind: 'merge' }), STREAK)
})
