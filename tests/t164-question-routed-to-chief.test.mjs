// #164: a card question goes to the Chief of its managing topic first; only a question that needs the user
// reaches the user (deploy redline, answer switch off, no managing topic / Chief, escalation, time-out).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator, CHIEF_QUESTION_TIMEOUT_MS } from '../src/server/orchestrator.mjs'
import { registerMcpTools } from '../src/server/mcp-tools.mjs'
import { buildChiefInstructions, buildWorkerPrompt, QUESTION_GATE_RULE } from '../src/server/prompts.mjs'
import { detectCompletionEvents } from '../src/client/notifications.js'
import { confirmLaneCounts } from '../src/client/trust-view.js'
import { getTodoCardStateMeta, QUESTION_AT_CHIEF_STATUS } from '../src/client/utils.js'

function setup({ timeoutMs } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-164-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const log = { warn() {}, info() {}, error() {} }
  let skew = 0
  const clock = () => Date.now() + skew
  const orch = createOrchestrator({ db, dataDir, config: {}, log, settleDelaysMs: [0, 0, 0, 0], clock, ...(timeoutMs ? { chiefQuestionTimeoutMs: timeoutMs } : {}) })
  let seq = 0
  const sessions = new Map()
  const calls = { inputs: [], sessions: [], clarify: [] }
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
        if (s) { s.is_running = true; s.messages.push({ id: `u-${++seq}`, role: 'user', content: input, timestamp: Math.floor(Date.now() / 1000) }) }
        return { run_id: `run-${++seq}` }
      },
      async stop(id) { const s = sessions.get(id); if (s) s.is_running = false; return { ok: true } },
      async get(id) { const s = sessions.get(id); return s ? { session: s, is_running: s.is_running } : null },
      async messages(id) { return { messages: sessions.get(id)?.messages || [], total: 0, offset: 0, limit: 80, hasMore: false } },
      async connect(id, cb) {
        const timer = setTimeout(() => cb({ event: 'resumed', isWorking: Boolean(sessions.get(id)?.is_running), runStartedAt: 0, queueLength: 0 }), 0)
        return {
          close() { clearTimeout(timer) },
          interactions: { async clarify(clarifyId, response) { calls.clarify.push({ sessionId: id, clarifyId, response }) } },
        }
      },
    },
  }
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {}, notify() {} } }
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  const tools = new Map()
  registerMcpTools({ extensions: { tools: { register(d) { tools.set(d.name, d); return () => {} } } } }, { db, orchestrator: orch })
  // A call made from a given host session (the host sets run.identity.sessionId for tool calls).
  const as = sessionId => ({ ...run, identity: { ...run.identity, sessionId } })
  return { root, db, orch, run, calls, sessions, tools, as, cleanup, setSkew: ms => { skew = ms } }
}

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()
function makeRepo(root) {
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  return repoPath
}
const CONFIGS = [{ id: 'cfg-1', label: '主力', engine: 'codex', mode: 'global', provider: 'p1', model: 'model-one', reasoningEffort: 'high' }]
const get = (ctx, id) => ctx.db.getTodo(1, 'default', id)
const timeline = (ctx, id) => (get(ctx, id).timeline || []).map(e => String(e.event || ''))
const OPTIONS = [{ id: 'pg', label: '用 PostgreSQL', recommended: true }, { id: 'sq', label: '用 SQLite' }, { id: 'both', label: '两个都支持' }]
const ask = (ctx, todoId, extra = {}) => ctx.orch.askUserQuestion(ctx.run, { todoId, title: '数据库选哪个？', why: '影响迁移脚本', options: OPTIONS, ...extra })
const topicMessages = (ctx, topicId) => ctx.db.listTopicMessagesPage(1, 'default', topicId, { limit: 200 }).items
const chiefInputs = ctx => ctx.calls.inputs.filter((_, i) => ctx.calls.sessions[i] === 'sess-chief')

async function buildingCard(ctx, { kind = 'feature', chief = true, topic: withTopic = true, project: projectPatch = null } = {}) {
  const { root, db, orch, run } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  await orch.saveAgent(run, { name: '提问测试 Agent', role: 'builder', engine: 'codex', autoFallback: false, modelConfigs: CONFIGS })
  const agent = db.listAgents(1, 'default').find(a => a.name === '提问测试 Agent')
  const { project } = await orch.addProject(run, { name: 'P', repoPath: makeRepo(root), testCommand: 'true' })
  if (projectPatch) db.updateProject(1, 'default', project.id, { autopilot: projectPatch })
  let topic = null
  if (withTopic) {
    topic = (await orch.createTopic(run, { projectId: project.id, autopilot: false })).topic
    if (chief) {
      ctx.sessions.set('sess-chief', { id: 'sess-chief', messages: [], is_running: false })
      db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sess-chief', isRunning: false })
    }
  }
  const { todo } = await orch.createTodo(run, { projectId: project.id, ...(topic ? { topicId: topic.id } : {}), title: '数据层', kind, agentId: agent.id })
  const built = await orch.startBuild(run, { todoId: todo.id, withPlan: false })
  assert.equal(built.phase, 'building')
  // The worker's turn is over when it waits for an answer (an answer is then sent as a new run).
  ctx.sessions.get(built.buildSessionId).is_running = false
  if (!withTopic) {
    // A card stored without a managing topic (createTodo adopts one; older cards and imports have none).
    const raw = new DatabaseSync(join(root, 'data', 'ekko-todo.sqlite'))
    try { raw.prepare("UPDATE todos SET topic_id = '' WHERE id = ?").run(built.id) } finally { raw.close() }
  }
  return { todo: get(ctx, built.id), project, topic }
}

// The page notice for a state change (App toast + browser notification).
const gateNotices = (before, after) => detectCompletionEvents({ todos: [before], topics: [] }, { todos: [after], topics: [] })
  .filter(e => e.id.startsWith('gate:'))

test('#164 1/2/3: a worker question waits at the Chief, no answer box, no notice, the Chief is woken', async () => {
  const ctx = setup()
  try {
    const { todo, topic } = await buildingCard(ctx)
    const before = get(ctx, todo.id)
    const asked = await ask(ctx, todo.id)
    // 1. at the Chief's gate, not in the user's count
    assert.equal(asked.phase, 'confirm')
    assert.equal(asked.gateOwner, 'chief')
    assert.equal(asked.gateKind, 'question')
    assert.equal(asked.question.active, true)
    assert.ok(asked.question.routedToChiefAt > 0)
    assert.equal(asked.question.escalated, '')
    assert.deepEqual(asked.question.askedFrom, { phase: 'building', gateKind: before.gateKind, gateOwner: before.gateOwner })
    assert.equal(confirmLaneCounts([asked]).human, 0, '待你处理 does not count it')
    assert.equal(getTodoCardStateMeta(asked).statusText, QUESTION_AT_CHIEF_STATUS)
    // 2. nothing pops up: no message carries questionTodoId, the page raises no gate notice
    const msgs = topicMessages(ctx, topic.id)
    assert.equal(msgs.filter(m => m.questionTodoId).length, 0, 'no chat answer box')
    const forChief = msgs.find(m => m.text.includes('执行者提问，请总管代答或升级给人'))
    assert.ok(forChief, 'message for the Chief is in the topic')
    assert.equal(forChief.kind, 'system')
    assert.ok('执行者提问，请总管代答或升级给人'.length <= 25)
    assert.deepEqual(gateNotices(before, asked), [])
    // 3. the Chief got a wake turn quoting the question
    const wakes = chiefInputs(ctx)
    assert.equal(wakes.length, 1, 'one Chief turn was launched')
    assert.match(wakes[0], /reason=question_for_chief/)
    assert.match(wakes[0], /数据库选哪个/)
    assert.match(wakes[0], /message_todo\(todo_id="/)
    assert.ok(timeline(ctx, todo.id).some(e => e.startsWith('提问已交给话题')))
  } finally { ctx.cleanup() }
})

test('#164 3b: a busy Chief gets the question in its topic queue, not a second run', async () => {
  const ctx = setup()
  try {
    const { todo, topic } = await buildingCard(ctx)
    ctx.db.updateTopic(1, 'default', topic.id, { isRunning: true })
    const asked = await ask(ctx, todo.id)
    assert.equal(asked.gateOwner, 'chief')
    assert.equal(chiefInputs(ctx).length, 0, 'no run into a busy Chief')
    const queue = ctx.db.listTopicQueue(1, 'default', topic.id)
    assert.equal(queue.length, 1)
    assert.equal(queue[0].kind, 'wake')
    assert.match(queue[0].text, /question_for_chief/)
  } finally { ctx.cleanup() }
})

test('#164 4: the Chief answers with message_todo, the card continues, nothing ever pops up', async () => {
  const ctx = setup()
  try {
    const { todo, topic } = await buildingCard(ctx)
    const workerSession = get(ctx, todo.id).buildSessionId
    const asked = await ask(ctx, todo.id)
    const resumed = await ctx.orch.messageTodo(ctx.run, { todoId: todo.id, note: '用 PostgreSQL', caller: 'chief' })
    const after = get(ctx, todo.id)
    assert.equal(after.phase, 'building', 'back to the phase it asked from')
    assert.equal(after.question.active, false)
    assert.equal(after.question.answeredText, '用 PostgreSQL')
    assert.equal(after.question.answeredBy, 'chief')
    assert.match(after.spec, /Chief Decision \(v1\): 用 PostgreSQL/)
    assert.ok(timeline(ctx, todo.id).includes('总管代答：用 PostgreSQL'))
    const workerPrompt = ctx.calls.inputs.filter((_, i) => ctx.calls.sessions[i] === workerSession).at(-1)
    assert.match(workerPrompt, /The Chief answered your blocking question/)
    assert.ok(resumed)
    assert.equal(topicMessages(ctx, topic.id).filter(m => m.questionTodoId).length, 0)
    assert.deepEqual(gateNotices(asked, after), [])
  } finally { ctx.cleanup() }
})

test('#164 5: the Chief escalates with ask_user on the same card; then, and only then, the user is asked', async () => {
  const ctx = setup()
  try {
    const { todo, topic } = await buildingCard(ctx)
    const asked = await ask(ctx, todo.id)
    const escalated = await ctx.orch.askUserQuestion(ctx.as('sess-chief'), { todoId: todo.id, title: '这是用户的偏好', why: '任务书没写', options: [{ label: '别的选项' }] })
    assert.ok(timeline(ctx, todo.id).some(e => e.startsWith('提问升级给用户（总管判定需要你拍板）')))
    assert.equal(get(ctx, todo.id).timeline.at(-1).actor, 'chief')
    assert.equal(escalated.gateOwner, 'human')
    assert.equal(escalated.gateKind, 'question')
    assert.equal(escalated.phase, 'confirm')
    assert.equal(escalated.question.active, true)
    assert.equal(escalated.question.escalated, 'chief')
    assert.equal(escalated.question.version, asked.question.version, 'no new question')
    assert.equal(escalated.question.title, '数据库选哪个？')
    assert.equal(escalated.question.why, '影响迁移脚本')
    assert.deepEqual(escalated.question.options.map(o => [o.id, o.label, o.recommended]), [['pg', '用 PostgreSQL', true], ['sq', '用 SQLite', false], ['both', '两个都支持', false]])
    const box = topicMessages(ctx, topic.id).filter(m => m.questionTodoId === todo.id)
    assert.equal(box.length, 1, 'the chat answer box appears now')
    assert.match(box[0].text, /需要你拍板/)
    assert.match(box[0].text, /这是用户的偏好/)
    const notices = gateNotices(asked, escalated)
    assert.equal(notices.length, 1)
    assert.match(notices[0].title, /执行中遇到决策问题，等你回复/)
    assert.equal(confirmLaneCounts([escalated]).human, 1)
    // The Chief may not answer what it handed to the user.
    await assert.rejects(ctx.orch.messageTodo(ctx.run, { todoId: todo.id, note: '用 SQLite', caller: 'chief' }), /等用户本人答复/)
    assert.equal(get(ctx, todo.id).question.active, true)
    // The user answers as before.
    const answered = await ctx.orch.answerQuestion(ctx.run, { todoId: todo.id, optionId: 'sq', note: '' })
    assert.equal(answered.phase, 'building')
    assert.equal(get(ctx, todo.id).question.answeredBy, 'user')
  } finally { ctx.cleanup() }
})

test('#164 user first: the user may answer a question that waits at the Chief', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingCard(ctx)
    await ask(ctx, todo.id)
    const answered = await ctx.orch.answerQuestion(ctx.run, { todoId: todo.id, optionId: 'both', note: '' })
    assert.equal(answered.phase, 'building')
    const after = get(ctx, todo.id)
    assert.equal(after.question.active, false)
    assert.equal(after.question.answeredText, '两个都支持')
    assert.equal(after.question.answeredBy, 'user')
  } finally { ctx.cleanup() }
})

test('#164 6: a question at the Chief past the time-out goes to the user with a notice', async () => {
  const ctx = setup({ timeoutMs: 60000 })
  try {
    const { todo, topic } = await buildingCard(ctx)
    const asked = await ask(ctx, todo.id)
    ctx.setSkew(30000)
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(get(ctx, todo.id).gateOwner, 'chief', 'not before the time-out')
    ctx.setSkew(61000)
    await ctx.orch.reconcileActiveRuns(ctx.run)
    const after = get(ctx, todo.id)
    assert.equal(after.gateOwner, 'human')
    assert.equal(after.question.escalated, 'timeout')
    assert.equal(after.question.active, true)
    assert.deepEqual(after.question.options.map(o => o.label), OPTIONS.map(o => o.label))
    assert.ok(timeline(ctx, todo.id).some(e => /^提问升级给用户（总管 \d+ 分钟内未代答）/.test(e)))
    assert.equal(topicMessages(ctx, topic.id).filter(m => m.questionTodoId === todo.id).length, 1)
    assert.equal(gateNotices(asked, after).length, 1, 'the user is notified')
    // Once is enough: a later tick changes nothing.
    const rev = get(ctx, todo.id).revision
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(get(ctx, todo.id).revision, rev)
    assert.equal(CHIEF_QUESTION_TIMEOUT_MS, 15 * 60 * 1000)
  } finally { ctx.cleanup() }
})

test('#164 7: deploy redline: a deploy card asks the user even with the answer switch on', async () => {
  const ctx = setup()
  try {
    const { todo, topic } = await buildingCard(ctx, { kind: 'deploy' })
    const project = ctx.db.getProject(1, 'default', todo.projectId)
    assert.notEqual(project.autopilot.autoAnswerRoutine, false)
    assert.notEqual(project.autopilot.requireHumanForDeploy, false)
    const asked = await ask(ctx, todo.id)
    assert.equal(asked.gateOwner, 'human')
    assert.equal(asked.question.routedToChiefAt, 0)
    assert.equal(chiefInputs(ctx).length, 0)
    assert.equal(topicMessages(ctx, topic.id).filter(m => m.questionTodoId === todo.id).length, 1)
    await assert.rejects(ctx.orch.messageTodo(ctx.run, { todoId: todo.id, note: '直接部署', caller: 'chief' }), /等用户本人答复/)
  } finally { ctx.cleanup() }
})

test('#164 7b: with the deploy redline off a deploy card is routed like any other', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingCard(ctx, { kind: 'deploy', project: { requireHumanForDeploy: false } })
    assert.equal((await ask(ctx, todo.id)).gateOwner, 'chief')
  } finally { ctx.cleanup() }
})

test('#164 answer switch off: the question goes to the user', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingCard(ctx, { project: { autoAnswerRoutine: false } })
    const asked = await ask(ctx, todo.id)
    assert.equal(asked.gateOwner, 'human')
    assert.equal(chiefInputs(ctx).length, 0)
  } finally { ctx.cleanup() }
})

test('#164 8: a question stored before #164 stays with the user and is answered as before', async () => {
  const ctx = setup({ timeoutMs: 1000 })
  try {
    const { todo } = await buildingCard(ctx)
    // The shape ask_user wrote before #164: gateOwner human, no routedToChiefAt / escalated / answeredBy.
    ctx.db.updateTodo(1, 'default', todo.id, {
      phase: 'confirm', gateOwner: 'human', gateKind: 'question',
      question: { active: true, version: 1, title: '旧提问', why: '', options: [{ id: 'a', label: '甲', recommended: true }], answeredText: '', askedFrom: { phase: 'building', gateKind: 'none', gateOwner: 'chief' } },
    })
    const stored = get(ctx, todo.id)
    assert.equal(stored.question.routedToChiefAt, undefined)
    ctx.setSkew(3600000)
    await ctx.orch.reconcileActiveRuns(ctx.run)
    const after = get(ctx, todo.id)
    assert.equal(after.gateOwner, 'human')
    assert.equal(after.revision, stored.revision, 'not rewritten')
    assert.equal(after.question.escalated, undefined)
    assert.equal(chiefInputs(ctx).length, 0)
    const answered = await ctx.orch.answerQuestion(ctx.run, { todoId: todo.id, optionId: 'a', note: '' })
    assert.equal(answered.phase, 'building')
    assert.equal(get(ctx, todo.id).question.active, false)
  } finally { ctx.cleanup() }
})

test('#164 9: a card without a managing topic asks the user directly', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingCard(ctx, { topic: false })
    assert.equal(get(ctx, todo.id).topicId || '', '')
    const asked = await ask(ctx, todo.id)
    assert.equal(asked.gateOwner, 'human')
    assert.equal(asked.question.routedToChiefAt, 0)
    assert.equal(chiefInputs(ctx).length, 0)
  } finally { ctx.cleanup() }
})

test('#164 9b: a topic without a Chief session asks the user directly', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingCard(ctx, { chief: false })
    assert.equal((await ask(ctx, todo.id)).gateOwner, 'human')
  } finally { ctx.cleanup() }
})

test('#164 host clarify of a Chief session becomes a topic decision; other sessions are untouched', async () => {
  const ctx = setup()
  try {
    const { topic } = await buildingCard(ctx)
    await ctx.orch.handleHostEvent({ type: 'chat.clarification.requested', data: { session_id: 'sess-chief', clarify_id: 'clar-2', question: '先做哪个？', choices: ['A', 'B'] } }, ctx.run)
    const t = ctx.db.getTopic(1, 'default', topic.id)
    assert.equal(t.brief.waitingTitle, '先做哪个？')
    assert.deepEqual(t.brief.waitingOptions.map(o => o.label), ['A', 'B'])
    assert.equal(ctx.calls.clarify.length, 1)
    assert.match(ctx.calls.clarify[0].response, /ask_user/)
    assert.doesNotMatch(ctx.calls.clarify[0].response, /按推荐|已选择/, 'it decides nothing for the user')
    assert.match(ctx.calls.clarify[0].response, /message_todo/)
    // The same clarify id delivered again is answered once.
    await ctx.orch.handleHostEvent({ type: 'chat.clarification.requested', data: { session_id: 'sess-chief', clarify_id: 'clar-2', question: '先做哪个？' } }, ctx.run)
    assert.equal(ctx.calls.clarify.length, 1, 'same clarify id answered once')
  } finally { ctx.cleanup() }
})

test('#164 prompts: the Chief learns when to escalate; Chief and worker are told not to use clarify', () => {
  for (const k of ['real business fork', 'personal preference', 'deployment redline', 'outside what the user has authorized', 'message_todo', 'ask_user(todo_id']) {
    assert.ok(QUESTION_GATE_RULE.includes(k), k)
  }
  const worker = buildWorkerPrompt({ todo: { number: 1, title: 't', branch: 'b', worktreePath: '/w', spec: 's', kind: 'feature' }, project: { name: 'P', defaultBranch: 'main' }, withPlan: false })
  assert.match(worker, /Never use the host `clarify` tool/)
  assert.equal(typeof buildChiefInstructions, 'function')
})

test('#164 clarify spy: no session other than a Chief session of this plugin is touched', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingCard(ctx)
    const workerSid = get(ctx, todo.id).buildSessionId
    let connects = 0
    const realConnect = ctx.run.host.sessions.connect
    ctx.run.host.sessions.connect = async (...a) => { connects += 1; return realConnect(...a) }
    const before = get(ctx, todo.id).revision
    for (const [sid, cid] of [[workerSid, 'c-w'], ['user-own-chat', 'c-u'], ['other-plugin-sess', 'c-o'], ['', 'c-empty']]) {
      await ctx.orch.handleHostEvent({ type: 'chat.clarification.requested', data: { session_id: sid, clarify_id: cid, question: '要不要删旧表？', choices: ['删', '保留'] } }, ctx.run)
    }
    assert.equal(ctx.calls.clarify.length, 0, 'interactions.clarify called 0 times')
    assert.equal(connects, 0, 'no session handle opened')
    assert.equal(get(ctx, todo.id).revision, before, 'the worker card is not written')
    assert.equal(get(ctx, todo.id).question.active, false)
  } finally { ctx.cleanup() }
})

test('#164 caller 1: the worker asking again while its question waits at the Chief is refused, nothing written', async () => {
  const ctx = setup()
  try {
    const { todo, topic } = await buildingCard(ctx)
    const workerSid = get(ctx, todo.id).buildSessionId
    const first = await ask(ctx, todo.id)
    assert.equal(first.gateOwner, 'chief')
    const rev = get(ctx, todo.id).revision
    const msgCount = topicMessages(ctx, topic.id).length
    // Through the MCP tool, as the worker session.
    const res = await ctx.tools.get('ask_user').execute({ todo_id: todo.id, title: '第二个问题', options: [{ label: 'x' }, { label: 'y' }] }, ctx.as(workerSid))
    assert.equal(res.ok, false)
    assert.equal(res.error, 'QUESTION_AT_CHIEF')
    assert.match(res.content, /上一个问题还在等总管答复/)
    const after = get(ctx, todo.id)
    assert.equal(after.gateOwner, 'chief')
    assert.equal(after.question.title, '数据库选哪个？')
    assert.equal(after.question.escalated, '')
    assert.equal(after.revision, rev, 'nothing written')
    assert.equal(topicMessages(ctx, topic.id).filter(m => m.questionTodoId).length, 0, 'no answer box in the topic')
    assert.equal(topicMessages(ctx, topic.id).length, msgCount)
    // A caller without a session id is not taken for the Chief either.
    await assert.rejects(ctx.orch.askUserQuestion(ctx.run, { todoId: todo.id, title: '再问', options: OPTIONS }), /无法从会话身份确认/)
    assert.equal(get(ctx, todo.id).gateOwner, 'chief')
    // The Chief of another topic of the project cannot escalate it.
    const other = (await ctx.orch.createTopic(ctx.run, { projectId: todo.projectId, autopilot: false })).topic
    ctx.db.updateTopic(1, 'default', other.id, { chiefSessionId: 'sess-other-chief' })
    await assert.rejects(ctx.orch.askUserQuestion(ctx.as('sess-other-chief'), { todoId: todo.id, title: '再问', options: OPTIONS }), /无法从会话身份确认/)
    assert.equal(get(ctx, todo.id).gateOwner, 'chief')
  } finally { ctx.cleanup() }
})

test('#164 caller 2: only the Chief session of the managing topic escalates; the timeline records who asked', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingCard(ctx)
    const workerSid = get(ctx, todo.id).buildSessionId
    await ctx.orch.askUserQuestion(ctx.as(workerSid), { todoId: todo.id, title: '数据库选哪个？', why: '影响迁移脚本', options: OPTIONS })
    const asked = get(ctx, todo.id)
    assert.equal(asked.gateOwner, 'chief')
    assert.equal(asked.timeline.find(e => e.event.startsWith('发起决策提问')).actor, 'builder', 'the worker asked, not the Chief')
    const res = await ctx.tools.get('ask_user').execute({ todo_id: todo.id, title: '需要用户定', options: [{ label: 'a' }, { label: 'b' }] }, ctx.as('sess-chief'))
    assert.equal(res.ok, true)
    const after = get(ctx, todo.id)
    assert.equal(after.gateOwner, 'human')
    assert.equal(after.question.escalated, 'chief')
    assert.deepEqual(after.question.options.map(o => o.label), OPTIONS.map(o => o.label))
  } finally { ctx.cleanup() }
})

test('#164 receipt: the ask_user result says where the question went', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingCard(ctx)
    const workerSid = get(ctx, todo.id).buildSessionId
    const toChief = await ctx.tools.get('ask_user').execute({ todo_id: todo.id, title: '选哪个？', options: [{ label: 'a' }, { label: 'b' }] }, ctx.as(workerSid))
    assert.equal(toChief.ok, true)
    assert.equal(toChief.data.gateOwner, 'chief')
    assert.match(toChief.content, /handed to the Chief/)
    assert.doesNotMatch(toChief.content, /human confirmation gate/)
    assert.doesNotMatch(ctx.tools.get('ask_user').description, /visible in the "待你处理"/)
  } finally { ctx.cleanup() }
  const ctx2 = setup()
  try {
    const { todo } = await buildingCard(ctx2, { kind: 'deploy' })
    const workerSid = get(ctx2, todo.id).buildSessionId
    const toUser = await ctx2.tools.get('ask_user').execute({ todo_id: todo.id, title: '部署吗？', options: [{ label: 'a' }, { label: 'b' }] }, ctx2.as(workerSid))
    assert.equal(toUser.data.gateOwner, 'human')
    assert.match(toUser.content, /parked at human confirmation gate/)
  } finally { ctx2.cleanup() }
})

test('#164 stale wake: the user answers first, the queued Chief wake is dropped, the worker gets no second instruction', async () => {
  const ctx = setup()
  try {
    const { todo, topic } = await buildingCard(ctx)
    const workerSid = get(ctx, todo.id).buildSessionId
    ctx.db.updateTopic(1, 'default', topic.id, { isRunning: true })
    await ask(ctx, todo.id)
    assert.equal(ctx.db.listTopicQueue(1, 'default', topic.id).length, 1, 'wake queued while the Chief is busy')
    await ctx.orch.answerQuestion(ctx.run, { todoId: todo.id, optionId: 'sq', note: '' })
    const workerRunsAfterUser = ctx.calls.sessions.filter(sid => sid === workerSid).length
    // The Chief's turn ends; its queue is drained.
    ctx.db.updateTopic(1, 'default', topic.id, { isRunning: false })
    ctx.sessions.get(workerSid).is_running = false
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(chiefInputs(ctx).filter(t => /question_for_chief/.test(t)).length, 0, 'the Chief is not woken by the stale question')
    assert.equal(ctx.db.listTopicQueue(1, 'default', topic.id).length, 0, 'the stale wake is gone')
    assert.equal(ctx.calls.sessions.filter(sid => sid === workerSid).length, workerRunsAfterUser, 'the worker gets nothing more')
    assert.ok(timeline(ctx, todo.id).some(e => e.startsWith('排队中的总管代答唤醒已作废')))
    assert.equal(get(ctx, todo.id).question.answeredText, '用 SQLite')
  } finally { ctx.cleanup() }
})

test('#164 stale wake control: a wake whose question still waits at the Chief is delivered', async () => {
  const ctx = setup()
  try {
    const { todo, topic } = await buildingCard(ctx)
    ctx.db.updateTopic(1, 'default', topic.id, { isRunning: true })
    await ask(ctx, todo.id)
    ctx.db.updateTopic(1, 'default', topic.id, { isRunning: false })
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(chiefInputs(ctx).filter(t => /question_for_chief/.test(t)).length, 1)
  } finally { ctx.cleanup() }
})

test('#164 rework2 1: the Chief asking about a card (no open question) reaches the user, no wake to itself', async () => {
  const ctx = setup()
  try {
    const { todo, topic } = await buildingCard(ctx)
    assert.equal(get(ctx, todo.id).question.active, false)
    const res = await ctx.tools.get('ask_user').execute({ todo_id: todo.id, title: '要不要合并？', options: [{ label: '合并', recommended: true }, { label: '先不合' }] }, ctx.as('sess-chief'))
    assert.equal(res.ok, true)
    assert.equal(res.data.gateOwner, 'human')
    const after = get(ctx, todo.id)
    assert.equal(after.gateOwner, 'human')
    assert.equal(after.gateKind, 'question')
    assert.equal(after.question.active, true)
    assert.equal(after.question.routedToChiefAt, 0)
    assert.equal(after.timeline.find(e => e.event.startsWith('发起决策提问')).actor, 'chief')
    const box = topicMessages(ctx, topic.id).filter(m => m.questionTodoId === todo.id)
    assert.equal(box.length, 1, 'answer box for the user')
    assert.equal(box[0].kind, 'chief')
    assert.equal(topicMessages(ctx, topic.id).filter(m => /执行者提问/.test(m.text)).length, 0, 'not labelled as a worker question')
    assert.equal(ctx.db.listTopicQueue(1, 'default', topic.id).filter(q => String(q.id).startsWith('tq-qchief:')).length, 0, 'no question wake queued')
    assert.equal(chiefInputs(ctx).filter(t => /question_for_chief/.test(t)).length, 0, 'the Chief is not woken by its own question')
  } finally { ctx.cleanup() }
})

test('#164 rework2 2 (control): the worker asking about the same kind of card still goes to the Chief', async () => {
  const ctx = setup()
  try {
    const { todo, topic } = await buildingCard(ctx)
    const res = await ctx.tools.get('ask_user').execute({ todo_id: todo.id, title: '要不要合并？', options: [{ label: '合并' }, { label: '先不合' }] }, ctx.as(get(ctx, todo.id).buildSessionId))
    assert.equal(res.data.gateOwner, 'chief')
    assert.equal(topicMessages(ctx, topic.id).filter(m => m.questionTodoId).length, 0)
  } finally { ctx.cleanup() }
})

test('#164 rework2 3: deploy redline stays first for a question the Chief asks', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingCard(ctx, { kind: 'deploy' })
    const asked = await ctx.orch.askUserQuestion(ctx.as('sess-chief'), { todoId: todo.id, title: '部署吗？', options: OPTIONS })
    assert.equal(asked.gateOwner, 'human')
    assert.equal(asked.question.routedToChiefAt, 0)
    await assert.rejects(ctx.orch.messageTodo(ctx.run, { todoId: todo.id, note: '部署', caller: 'chief' }), /等用户本人答复/)
  } finally { ctx.cleanup() }
})

test('#164 rework2 delivered wake: after the user answered, the first Chief message is refused once, the second goes through', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingCard(ctx)
    const workerSid = get(ctx, todo.id).buildSessionId
    await ask(ctx, todo.id)
    // The wake was delivered to a running Chief turn; meanwhile the user answers.
    await ctx.orch.answerQuestion(ctx.run, { todoId: todo.id, optionId: 'sq', note: '' })
    ctx.sessions.get(workerSid).is_running = false
    const workerRuns = ctx.calls.sessions.filter(sid => sid === workerSid).length
    await assert.rejects(ctx.orch.messageTodo(ctx.run, { todoId: todo.id, note: '用 PostgreSQL', caller: 'chief' }), /已由用户答复：「用 SQLite」/)
    assert.equal(ctx.calls.sessions.filter(sid => sid === workerSid).length, workerRuns, 'the worker gets nothing')
    assert.equal(get(ctx, todo.id).question.chiefToldAnswered, true)
    assert.ok(timeline(ctx, todo.id).includes('总管指令没有发出：该提问已由用户答复（只拦一次）'))
    await ctx.orch.messageTodo(ctx.run, { todoId: todo.id, note: '另外补一条测试', caller: 'chief' })
    assert.ok(ctx.calls.sessions.filter(sid => sid === workerSid).length > workerRuns, 'a second message is a normal instruction')
  } finally { ctx.cleanup() }
})

test('#164 rework2 delivered wake control: the user\'s own messages and a Chief-answered question are not held', async () => {
  const ctx = setup()
  try {
    const { todo } = await buildingCard(ctx)
    const workerSid = get(ctx, todo.id).buildSessionId
    await ask(ctx, todo.id)
    await ctx.orch.messageTodo(ctx.run, { todoId: todo.id, note: '用 PostgreSQL', caller: 'chief' })
    ctx.sessions.get(workerSid).is_running = false
    const n = ctx.calls.sessions.filter(sid => sid === workerSid).length
    await ctx.orch.messageTodo(ctx.run, { todoId: todo.id, note: '再补一条', caller: 'chief' })
    assert.ok(ctx.calls.sessions.filter(sid => sid === workerSid).length > n)
  } finally { ctx.cleanup() }
})
