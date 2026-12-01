// #173: a model kept sending a host `memory` call that a pre_tool_call hook refuses every time (42 times in one
// Chief session, 469 in one worker session). Hermes returns a blocked call as the tool result
// `{"error": "<message>"}` (a retryable failure to the model), emits no tool.started event for it and its own
// repeat check never sees it, so nothing ended the run. The plugin now counts refusals of one tool in a row in the
// host transcript and stops the run at 3 (detectRefusedToolStreak), for Chief, build and review sessions.
// Control groups: the same tool succeeding many times in a row never stops anything (workers keep full
// capability, the Chief may read without limit); two refused tools taking turns, or two refusals, do not stop.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { detectRefusedToolStreak, formatLoopStopNotice, isLoopStopNotice, refusalTextOf, REFUSED_TOOL_STREAK_LIMIT } from '../src/shared/loop-guard.mjs'

// The refusal text of the ekko-todo-memory-guard host plugin, as stored in ~/.hermes/state.db (session 7b1fc37d).
const BLOCK = 'memory 写入已禁用：Ekko ToDo 的会话不写宿主记忆（记忆照常注入，只能读）。记进度用 update_topic_brief，记团队规则用 manage_memory。不要再调用 memory。'
const blocked = message => JSON.stringify({ error: message })

// A transcript builder: one assistant row with one tool call, then its tool row.
function transcript() {
  const rows = [{ id: 'u0', role: 'user', content: '继续' }]
  let n = 0
  const api = {
    rows,
    call(name, args, result) {
      n += 1
      rows.push({ id: `a${n}`, role: 'assistant', content: '', tool_calls: [{ id: `c${n}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
      rows.push({ id: `t${n}`, role: 'tool', tool_call_id: `c${n}`, tool_name: name, content: result })
      return api
    },
    refused(name = 'memory', args = { action: 'list' }, message = BLOCK) { return api.call(name, args, blocked(message)) },
    ok(name = 'read_file') { return api.call(name, { path: 'a.txt' }, JSON.stringify({ content: '1|x', total_lines: 1 })) },
  }
  return api
}

test('#173 refusalTextOf: only a result that is exactly {"error": "<text>"} is a refusal', () => {
  assert.equal(refusalTextOf(blocked(BLOCK)), BLOCK)
  assert.equal(refusalTextOf(JSON.stringify({ error: 'x', status: 'cancelled' })), '', 'an extra key is not the block shape')
  assert.equal(refusalTextOf(JSON.stringify({ output: '', exit_code: 1, error: null })), '', 'a failed command is not a refusal')
  assert.equal(refusalTextOf(JSON.stringify({ error: '' })), '')
  assert.equal(refusalTextOf('plain text'), '')
  assert.equal(refusalTextOf('{broken'), '')
})

test('#173 three refusals of one tool in a row are a streak; the default limit is 3', () => {
  assert.equal(REFUSED_TOOL_STREAK_LIMIT, 3)
  const v = detectRefusedToolStreak(transcript().refused().refused().refused().rows)
  assert.deepEqual({ kind: v?.kind, tool: v?.tool, count: v?.count }, { kind: 'refused-tool', tool: 'memory', count: 3 })
  assert.equal(v.message, BLOCK)
})

test('#173 two refusals are not a streak', () => {
  assert.equal(detectRefusedToolStreak(transcript().refused().refused().rows), null)
})

test('#173 two refused tools taking turns are not a streak', () => {
  const t = transcript().refused('memory').refused('skill_manage', {}, 'blocked by policy')
    .refused('memory').refused('skill_manage', {}, 'blocked by policy').refused('memory')
  assert.equal(detectRefusedToolStreak(t.rows), null)
})

test('#173 the arguments are not compared: {}, {"action":"list"} and {"action":"none"} all count', () => {
  const v = detectRefusedToolStreak(transcript().refused('memory', {}).refused('memory', { action: 'list' }).refused('memory', { action: 'none' }).rows)
  assert.equal(v?.count, 3)
})

test('#173 another tool in between starts the count again', () => {
  assert.equal(detectRefusedToolStreak(transcript().refused().refused().ok().refused().refused().rows), null)
  assert.equal(detectRefusedToolStreak(transcript().refused().refused().ok().refused().refused().refused().rows)?.count, 3)
})

test('#173 control: one tool succeeding many times in a row is never a streak', () => {
  const t = transcript()
  for (let i = 0; i < 12; i += 1) t.ok('read_file')
  assert.equal(detectRefusedToolStreak(t.rows), null)
})

test('#173 the count is per turn, the tool name may come from the call id, and the limit can be set', () => {
  const t = transcript().refused().refused()
  t.rows.push({ id: 'u1', role: 'user', content: '换个做法' })
  t.refused()
  assert.equal(detectRefusedToolStreak(t.rows), null, 'refusals of the previous turn do not count')
  const noName = transcript().refused().refused().refused()
  for (const row of noName.rows) if (row.role === 'tool') delete row.tool_name
  assert.equal(detectRefusedToolStreak(noName.rows)?.tool, 'memory')
  assert.equal(detectRefusedToolStreak(transcript().refused().refused().rows, 2)?.count, 2)
  assert.equal(detectRefusedToolStreak(transcript().refused().refused().refused().rows, 5), null)
})

test('#173 envelope calls: the name comes from tool_name before name before the call id, so a tool row naming the inner tool counts under it', () => {
  // Assumed shape (the host's stored shape for a refused envelope call was not verified in #173): the assistant
  // row's function.name is tool_call and the tool row's tool_name is the inner tool.
  const rows = [{ id: 'u0', role: 'user', content: '继续' }]
  for (let n = 1; n <= 3; n += 1) {
    rows.push({ id: `a${n}`, role: 'assistant', content: '', tool_calls: [{ id: `c${n}`, function: { name: 'tool_call', arguments: JSON.stringify({ calls: [{ name: 'memory', arguments: {} }] }) } }] })
    rows.push({ id: `t${n}`, role: 'tool', tool_call_id: `c${n}`, tool_name: 'memory', content: blocked(BLOCK) })
  }
  assert.deepEqual({ tool: detectRefusedToolStreak(rows)?.tool, count: detectRefusedToolStreak(rows)?.count }, { tool: 'memory', count: 3 })
  // A direct refused call and an envelope refused call of the same tool are one streak.
  const mixed = transcript().refused().refused()
  mixed.rows.push({ id: 'ax', role: 'assistant', content: '', tool_calls: [{ id: 'cx', function: { name: 'tool_call', arguments: '{}' } }] })
  mixed.rows.push({ id: 'tx', role: 'tool', tool_call_id: 'cx', tool_name: 'memory', content: blocked(BLOCK) })
  assert.equal(detectRefusedToolStreak(mixed.rows)?.count, 3)
})

test('#173 the stop notice names the tool and keeps the loop-stop prefix the client keys on', () => {
  const text = formatLoopStopNotice({ kind: 'refused-tool', tool: 'memory', count: 3 })
  assert.ok(isLoopStopNotice(text))
  assert.match(text, /memory/)
  assert.match(text, /连续 3 次被拒绝执行/)
})

test('#173 the host memory guard says not to retry, and promises no stop it may not make', () => {
  const py = readFileSync(new URL('../host/ekko-todo-memory-guard/__init__.py', import.meta.url), 'utf8')
  const msg = py.match(/BLOCK_MSG = \(([\s\S]*?)\)\n/)?.[1] || ''
  assert.match(msg, /不要重试这个工具/)
  assert.match(msg, /可能被停轮/, 'the stop can be switched off (refusedToolLoopStop), so it is not promised')
  assert.doesNotMatch(msg, /一定|必定|会被停轮/)
})

// ── orchestrator ────────────────────────────────────────────────────────────────────────────────────────

function setup(config = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t173-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const logs = []
  const log = { warn(msg) { logs.push(String(msg)) }, info() {}, error() {} }
  const hooks = { now: 0 }
  const orch = createOrchestrator({ db, dataDir, config, log, settleDelaysMs: [0, 0, 0, 0], clock: () => hooks.now || Date.now() })
  let seq = 0
  const sessions = new Map()
  const stops = []
  const host = {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) {
        const id = `sess-${++seq}`
        sessions.set(id, { id, ...input, messages: [], is_running: false })
        return { session: { id } }
      },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input) {
        const s = sessions.get(id)
        if (s) { s.is_running = true; s.messages.push({ id: `u-${++seq}`, role: 'user', content: typeof input === 'string' ? input : JSON.stringify(input), timestamp: 1 }) }
        return { run_id: `run-${++seq}` }
      },
      async stop(id) { stops.push(id); const s = sessions.get(id); if (s) s.is_running = false; if (hooks.onStop) await hooks.onStop(id); return { ok: true } },
      async get(id) { const s = sessions.get(id); return s ? { session: s, is_running: s.is_running } : null },
      async messages(id, opts = {}) {
        const list = sessions.get(id)?.messages || []
        return { messages: opts.limit ? list.slice(-opts.limit) : list, total: list.length, hasMore: false }
      },
    },
  }
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {}, notify() {} } }
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { root, db, orch, run, sessions, stops, logs, hooks, cleanup }
}

const hostEvent = (ctx, sessionId, type, data = {}) => ctx.orch.handleHostEvent({ type, data: { session_id: sessionId, ...data } }, ctx.run)

// One model step of a session as the host stores it, then the message event the plugin hears. A blocked call
// gets no chat.tool.* event (Hermes skips _begin_tool_execution for it), so only chat.message.created is sent.
async function step(ctx, sessionId, name, args, result) {
  const s = ctx.sessions.get(sessionId)
  const n = s.messages.length + 1
  s.messages.push({ id: `a${sessionId}-${n}`, role: 'assistant', content: '', tool_calls: [{ id: `c${sessionId}-${n}`, function: { name, arguments: JSON.stringify(args) } }] })
  s.messages.push({ id: `t${sessionId}-${n}`, role: 'tool', tool_call_id: `c${sessionId}-${n}`, tool_name: name, content: result })
  await hostEvent(ctx, sessionId, 'chat.message.created')
}
const refusedStep = (ctx, sid, args = { action: 'list' }) => step(ctx, sid, 'memory', args, blocked(BLOCK))
const okStep = (ctx, sid, name = 'read_file') => step(ctx, sid, name, { path: 'a.txt' }, JSON.stringify({ content: '1|x' }))

async function chiefTopic(ctx) {
  ctx.db.getSettings(1, 'default')
  ctx.db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  const { topic } = await ctx.orch.createTopic(ctx.run, {})
  ctx.sessions.set('sess-chief', { id: 'sess-chief', is_running: true, messages: [{ id: 'u1', role: 'user', content: '复核 #172', timestamp: 1 }] })
  ctx.db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sess-chief', isRunning: true })
  await hostEvent(ctx, 'sess-chief', 'chat.run.started')
  return topic
}
const loopNotices = (ctx, topicId) => (ctx.db.getTopic(1, 'default', topicId)?.messages || []).filter(m => isLoopStopNotice(m.text))

test('#173 Chief: memory refused 3 times in a row → one stop, a visible notice, the topic is freed', async () => {
  const ctx = setup()
  try {
    const topic = await chiefTopic(ctx)
    await refusedStep(ctx, 'sess-chief', {})
    await refusedStep(ctx, 'sess-chief', { action: 'list' })
    assert.deepEqual(ctx.stops, [], 'two refusals stop nothing')
    await refusedStep(ctx, 'sess-chief', { action: 'none' })
    assert.deepEqual(ctx.stops, ['sess-chief'], 'the third refusal stops the run')
    const notices = loopNotices(ctx, topic.id)
    assert.equal(notices.length, 1)
    assert.match(notices[0].text, /工具 memory 连续 3 次被拒绝执行/)
    assert.equal(ctx.db.getTopic(1, 'default', topic.id).isRunning, false)
    // The stopped run's tail (late rows) does not stop it again.
    await refusedStep(ctx, 'sess-chief')
    await refusedStep(ctx, 'sess-chief')
    assert.deepEqual(ctx.stops, ['sess-chief'], 'no second stop within the stopped run')
    assert.equal(loopNotices(ctx, topic.id).length, 1)
  } finally { ctx.cleanup() }
})

test('#173 Chief: within the cooldown a second streak of the same run is not stopped again', async () => {
  const ctx = setup()
  try {
    await chiefTopic(ctx)
    await refusedStep(ctx, 'sess-chief'); await refusedStep(ctx, 'sess-chief'); await refusedStep(ctx, 'sess-chief')
    assert.equal(ctx.stops.length, 1)
    // A late tool event of the stopped run must not mark it running or let it be stopped twice.
    await hostEvent(ctx, 'sess-chief', 'chat.tool.completed', { name: 'memory' })
    for (let i = 0; i < 4; i += 1) await refusedStep(ctx, 'sess-chief')
    assert.equal(ctx.stops.length, 1)
  } finally { ctx.cleanup() }
})

test('#173 Chief: a new run counts afresh and is stopped again at its own third refusal', async () => {
  const ctx = setup()
  try {
    await chiefTopic(ctx)
    await refusedStep(ctx, 'sess-chief'); await refusedStep(ctx, 'sess-chief'); await refusedStep(ctx, 'sess-chief')
    assert.equal(ctx.stops.length, 1)
    ctx.sessions.get('sess-chief').messages.push({ id: 'u2', role: 'user', content: '继续', timestamp: 2 })
    await hostEvent(ctx, 'sess-chief', 'chat.run.started')
    await refusedStep(ctx, 'sess-chief'); await refusedStep(ctx, 'sess-chief')
    assert.equal(ctx.stops.length, 1, 'refusals of the previous turn are not carried over')
    await refusedStep(ctx, 'sess-chief')
    assert.equal(ctx.stops.length, 2)
  } finally { ctx.cleanup() }
})

test('#173 Chief: another tool in between starts the count again; reading many times in a row is never stopped', async () => {
  const ctx = setup()
  try {
    await chiefTopic(ctx)
    await refusedStep(ctx, 'sess-chief'); await refusedStep(ctx, 'sess-chief')
    await okStep(ctx, 'sess-chief', 'search_files')
    await refusedStep(ctx, 'sess-chief'); await refusedStep(ctx, 'sess-chief')
    for (let i = 0; i < 10; i += 1) await okStep(ctx, 'sess-chief', 'read_file')
    assert.deepEqual(ctx.stops, [])
  } finally { ctx.cleanup() }
})

test('#173 rollback: plugin config refusedToolLoopStop false stops nothing; refusedToolStreakLimit sets the count', async () => {
  const off = setup({ refusedToolLoopStop: false })
  try {
    await chiefTopic(off)
    for (let i = 0; i < 6; i += 1) await refusedStep(off, 'sess-chief')
    assert.deepEqual(off.stops, [])
  } finally { off.cleanup() }
  const five = setup({ refusedToolStreakLimit: 5 })
  try {
    await chiefTopic(five)
    for (let i = 0; i < 4; i += 1) await refusedStep(five, 'sess-chief')
    assert.deepEqual(five.stops, [])
    await refusedStep(five, 'sess-chief')
    assert.deepEqual(five.stops, ['sess-chief'])
  } finally { five.cleanup() }
})

// ── build / review sessions ─────────────────────────────────────────────────────────────────────────────

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()
function makeRepo(root) {
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  return repoPath
}
const CONFIGS = [{ id: 'cfg-1', label: '主力', engine: 'codex', mode: 'global', provider: 'p1', model: 'model-one', reasoningEffort: 'high' }]

async function buildingCard(ctx) {
  ctx.db.getSettings(1, 'default')
  ctx.db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0, maxConcurrentBuilds: 2 })
  await ctx.orch.saveAgent(ctx.run, { name: '连击测试 Agent', role: 'builder', engine: 'codex', autoFallback: true, modelConfigs: CONFIGS })
  const agent = ctx.db.listAgents(1, 'default').find(a => a.name === '连击测试 Agent')
  const { project } = await ctx.orch.addProject(ctx.run, { name: 'P', repoPath: makeRepo(ctx.root), testCommand: 'true' })
  const { topic } = await ctx.orch.createTopic(ctx.run, { projectId: project.id, autopilot: false })
  const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: project.id, topicId: topic.id, title: 'T', agentId: agent.id })
  const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, withPlan: false })
  assert.equal(built.phase, 'building')
  return ctx.db.getTodo(1, 'default', todo.id)
}
const timeline = (ctx, id) => (ctx.db.getTodo(1, 'default', id).timeline || []).map(e => String(e.event || ''))

test('#173 build session: memory refused 3 times in a row → one stop, the card goes back to todo with the reason, worktree kept', async () => {
  const ctx = setup()
  try {
    const card = await buildingCard(ctx)
    const sid = card.buildSessionId
    await refusedStep(ctx, sid, {}); await refusedStep(ctx, sid, { action: 'list' })
    assert.deepEqual(ctx.stops, [])
    await refusedStep(ctx, sid, { action: 'none' })
    assert.deepEqual(ctx.stops, [sid])
    const after = ctx.db.getTodo(1, 'default', card.id)
    assert.equal(after.phase, 'todo')
    assert.match(after.lastError, /工具 memory 连续 3 次被拒绝执行/)
    assert.ok(after.worktreePath, 'the worktree is kept for a re-dispatch')
    assert.ok(timeline(ctx, card.id).some(e => /连续 3 次被拒绝执行.*已停轮并退回待派发/.test(e)))
    await refusedStep(ctx, sid); await refusedStep(ctx, sid)
    assert.deepEqual(ctx.stops, [sid], 'no second stop')
  } finally { ctx.cleanup() }
})

test('#173 build session control: tools succeeding many times in a row, or two refusals, never stop the build', async () => {
  const ctx = setup()
  try {
    const card = await buildingCard(ctx)
    const sid = card.buildSessionId
    for (let i = 0; i < 8; i += 1) await okStep(ctx, sid, 'read_file')
    for (let i = 0; i < 5; i += 1) await okStep(ctx, sid, 'terminal')
    await refusedStep(ctx, sid); await refusedStep(ctx, sid)
    await okStep(ctx, sid, 'patch')
    await refusedStep(ctx, sid); await refusedStep(ctx, sid)
    assert.deepEqual(ctx.stops, [])
    assert.equal(ctx.db.getTodo(1, 'default', card.id).phase, 'building')
  } finally { ctx.cleanup() }
})

test('#173 review session: memory refused 3 times in a row → one stop, back to the merge gate with no verdict', async () => {
  const ctx = setup()
  try {
    const card = await buildingCard(ctx)
    writeFileSync(join(card.worktreePath, 'a.txt'), 'work\n')
    git(card.worktreePath, 'commit', '-am', 'work')
    const s = ctx.sessions.get(card.buildSessionId)
    s.is_running = false
    s.messages.push({ id: 'a-done', role: 'assistant', content: '完成：改了 a.txt 并提交。', finish_reason: 'stop', timestamp: 2 })
    await hostEvent(ctx, card.buildSessionId, 'chat.run.completed', { finish_reason: 'stop' })
    assert.equal(ctx.db.getTodo(1, 'default', card.id).phase, 'review')
    const reviewing = await ctx.orch.runIndependentReview(ctx.run, { todoId: card.id })
    assert.equal(reviewing.phase, 'reviewing')
    const sid = reviewing.reviewSessionId
    const before = ctx.stops.length
    await refusedStep(ctx, sid); await refusedStep(ctx, sid)
    assert.equal(ctx.stops.length, before)
    await refusedStep(ctx, sid)
    assert.deepEqual(ctx.stops.slice(before), [sid])
    const after = ctx.db.getTodo(1, 'default', card.id)
    assert.equal(after.phase, 'review', 'back to the merge gate, not to todo')
    assert.equal(after.evidence.reviewVerdict, 'none', 'no verdict is written')
    assert.match(after.lastError, /^审查会话工具 memory 连续 3 次被拒绝执行、模型仍在重试同一调用，已停轮并回到待合并关口/)
    await refusedStep(ctx, sid)
    assert.equal(ctx.stops.length, before + 1, 'no second stop')
  } finally { ctx.cleanup() }
})

test('#173 review session: the stop lands but the card cannot be moved (write lock held) → one timeline line, never a second', async () => {
  const ctx = setup()
  try {
    const card = await buildingCard(ctx)
    writeFileSync(join(card.worktreePath, 'a.txt'), 'work\n')
    git(card.worktreePath, 'commit', '-am', 'work')
    const s = ctx.sessions.get(card.buildSessionId)
    s.is_running = false
    s.messages.push({ id: 'a-done', role: 'assistant', content: '完成：改了 a.txt 并提交。', finish_reason: 'stop', timestamp: 2 })
    await hostEvent(ctx, card.buildSessionId, 'chat.run.completed', { finish_reason: 'stop' })
    const reviewing = await ctx.orch.runIndependentReview(ctx.run, { todoId: card.id })
    assert.equal(reviewing.phase, 'reviewing')
    const sid = reviewing.reviewSessionId
    // When the plugin stops the review session, a user stop of the card starts and holds the card's write lock
    // (it waits on its own stop of the review session) until `release` is called.
    let release
    const held = new Promise(resolve => { release = resolve })
    let reviewStops = 0
    let userStop = null
    ctx.hooks.onStop = async id => {
      if (id !== sid) return
      reviewStops += 1
      if (reviewStops === 1) userStop = ctx.orch.cancelBuild(ctx.run, { todoId: card.id }).catch(() => null)
      else if (reviewStops === 2) await held
    }
    const unmoved = () => timeline(ctx, card.id).filter(e => e.includes('卡片正在结算或派发中，状态未改，等卡住检测兜底'))
    await refusedStep(ctx, sid); await refusedStep(ctx, sid); await refusedStep(ctx, sid)
    assert.equal(ctx.db.getTodo(1, 'default', card.id).phase, 'reviewing', 'the card was not moved')
    assert.equal(unmoved().length, 1, 'the stop is recorded on the card')
    assert.match(unmoved()[0], /^审查会话工具 memory 连续 3 次被拒绝执行、模型仍在重试同一调用，已停轮/)
    // After the cooldown a new streak of the same session stops it again; the line is not written twice.
    ctx.hooks.now = Date.now() + 61 * 1000
    await refusedStep(ctx, sid); await refusedStep(ctx, sid); await refusedStep(ctx, sid)
    assert.ok(reviewStops >= 3, 'the second streak was acted on')
    assert.equal(unmoved().length, 1, 'no second line')
    release()
    await userStop
  } finally { ctx.cleanup() }
})

test('#173 build session: rollback switch off leaves the build running', async () => {
  const ctx = setup({ refusedToolLoopStop: false })
  try {
    const card = await buildingCard(ctx)
    for (let i = 0; i < 5; i += 1) await refusedStep(ctx, card.buildSessionId)
    assert.deepEqual(ctx.stops, [])
    assert.equal(ctx.db.getTodo(1, 'default', card.id).phase, 'building')
  } finally { ctx.cleanup() }
})
