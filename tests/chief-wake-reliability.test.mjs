// #247: reliable Chief wake delivery.
//   Ledger: a wake_deliveries row is written before a wake turn starts (pending) and settled only when a turn that
//           carried it replied; a reload / lost run end leaves it pending and resumePendingWakes sends it again.
//   Empty reply: a completed turn without a reply is resumed (own count, back-off 20 s / 90 s), then a person is asked.
//   Failover: a failed wake turn retried on the next config replays the wake text, never the last human message.
//   Stopped: a stop nobody asked for keeps the wake pending; a stop the user asked for ends it as before.
//   Every switch off = the behaviour before #247.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'

const SEC = 1000
const MIN = 60 * SEC
const log = { warn() {}, info() {}, error() {} }

function makeHost(state) {
  let seq = 0
  return {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) { const id = `sess-${++seq}`; state.sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input) {
        const text = typeof input === 'string' ? input : JSON.stringify(input)
        state.calls.push({ sessionId: id, input: text })
        const s = state.sessions.get(id)
        if (s) { s.is_running = true; s.messages.push({ id: `u-${++seq}`, role: 'user', content: text, timestamp: 1 }) }
        return { run_id: `run-${++seq}` }
      },
      async stop(id) { const s = state.sessions.get(id); if (s) s.is_running = false; return { ok: true } },
      async get(id) { const s = state.sessions.get(id); return s ? { session: s, is_running: s.is_running } : null },
      async messages(id) { return { messages: state.sessions.get(id)?.messages || [], total: 0, offset: 0, limit: 80, hasMore: false } },
      async connect(id, cb) {
        const timer = setTimeout(() => cb({ event: 'resumed', isWorking: Boolean(state.sessions.get(id)?.is_running), runStartedAt: 0, queueLength: 0 }), 0)
        return { close() { clearTimeout(timer) } }
      },
    },
  }
}

function setup(config = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t247-'))
  const dataDir = join(root, 'data')
  const hooks = { now: Date.now() }
  const state = { sessions: new Map(), calls: [] }
  const host = makeHost(state)
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {}, notify() {} } }
  const ctx = { root, dataDir, hooks, state, run, config: { chiefGateResweepMinutes: 0, chiefBuildingResweepMinutes: 0, ...config } }
  ctx.open = () => {
    ctx.db = createDatabase(dataDir, {})
    ctx.orch = createOrchestrator({ db: ctx.db, dataDir, config: ctx.config, log, settleDelaysMs: [0, 0, 0, 0], clock: () => hooks.now })
  }
  // The plugin instance goes away (Studio reload) and a new one opens the same database.
  ctx.reload = () => {
    try { ctx.orch.dispose?.() } catch {}
    try { ctx.db.close() } catch {}
    ctx.open()
  }
  ctx.cleanup = () => { try { ctx.orch.dispose?.() } catch {} try { ctx.db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  ctx.open()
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

const get = (ctx, id) => ctx.db.getTodo(1, 'default', id)
const topicOf = (ctx, id) => ctx.db.getTopic(1, 'default', id)
const timeline = (ctx, id) => (get(ctx, id).timeline || []).map(e => String(e.event || ''))
const topicTexts = (ctx, id) => (topicOf(ctx, id).messages || []).map(m => String(m.text || ''))
const chiefInputs = (ctx, sid = 'sess-chief') => ctx.state.calls.filter(c => c.sessionId === sid).map(c => c.input)
const wakeInputs = (ctx, reason, sid = 'sess-chief') => chiefInputs(ctx, sid).filter(t => t.includes(`reason=${reason}`))
const hostEvent = (ctx, sessionId, type, data = {}) => ctx.orch.handleHostEvent({ type, data: { session_id: sessionId, ...data } }, ctx.run)

async function gateCard(ctx, { phase = 'review', gateKind = 'merge' } = {}) {
  const { db, orch, run, root } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  const { project } = await orch.addProject(run, { name: 'P', repoPath: makeRepo(root), testCommand: 'true' })
  const { topic } = await orch.createTopic(run, { projectId: project.id, autopilot: true })
  const { todo } = await orch.createTodo(run, { projectId: project.id, topicId: topic.id, title: '关口卡', kind: 'feature' })
  db.updateTodo(1, 'default', todo.id, { phase, gateOwner: 'chief', gateKind })
  if (!db.getActiveWatchesForTodo(1, 'default', todo.id).some(w => w.topicId === topic.id)) db.watchTodo(1, 'default', topic.id, todo.id, 'manager')
  ctx.state.sessions.set('sess-chief', { id: 'sess-chief', messages: [], is_running: false })
  db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sess-chief', isRunning: false })
  return { project, topic, todo: get(ctx, todo.id) }
}

async function wake(ctx, made, reason = 'review_approved') {
  const todo = get(ctx, made.todo.id)
  await ctx.orch.maybeWakeChief(ctx.run, 1, 'default', todo, made.project, reason)
  return `wake:${todo.id}:${todo.revision}:${todo.phase}:${reason}`
}

// The Chief turn ends: `reply` text, or '' for an empty reply (the transcript ends on a tool result).
// `trailing: 'assistant-call'`: the run ends right after the model issued a tool call, before its result came back
// (host killed, upstream timeout): the last message is an assistant message with tool_calls and no text.
async function endChief(ctx, reply, { sid = 'sess-chief', type = 'chat.run.completed', data = {}, trailing = '' } = {}) {
  const s = ctx.state.sessions.get(sid)
  s.is_running = false
  if (trailing === 'assistant-call') s.messages.push({ id: `a-${s.messages.length + 1}`, role: 'assistant', content: '', tool_calls: [{ id: 'c9', function: { name: 'mcp__ekko_todo__ekko_todo__merge_ubuild', arguments: '{}' } }] })
  else if (reply) s.messages.push({ id: `a-${s.messages.length + 1}`, role: 'assistant', content: reply, timestamp: 2 })
  else if (reply === '') {
    s.messages.push({ id: `a-${s.messages.length + 1}`, role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'terminal', arguments: '{}' } }] })
    s.messages.push({ id: `t-${s.messages.length + 1}`, role: 'tool', content: '{"output":"ok"}' })
  }
  await hostEvent(ctx, sid, type, data)
}

// ── 1. ledger ─────────────────────────────────────────────────────────────────────────────────────────────

test('#247 ledger: a row is written before the wake turn starts and settled only when the turn replied', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const t0 = ctx.hooks.now
    const key = await wake(ctx, made)
    const row = ctx.db.getWakeDelivery(key)
    assert.deepEqual(
      { todoId: row.todoId, topicId: row.topicId, sessionId: row.sessionId, attempt: row.attempt, state: row.state, launchedAt: row.launchedAt, reason: row.reason, phase: row.phase },
      { todoId: made.todo.id, topicId: made.topic.id, sessionId: 'sess-chief', attempt: 1, state: 'pending', launchedAt: t0, reason: 'review_approved', phase: 'review' },
    )
    assert.ok(row.text.includes('reason=review_approved'), 'the wake text is stored')
    assert.equal(wakeInputs(ctx, 'review_approved').length, 1)
    await endChief(ctx, '已合并 #1。')
    const settled = ctx.db.getWakeDelivery(key)
    assert.equal(settled.state, 'settled')
    assert.equal(settled.note, 'replied')
  } finally { ctx.cleanup() }
})

test('#247 ledger: a completed turn without any reply leaves the row pending (wakeInFlight is not the only record)', async () => {
  const ctx = setup({ chiefEmptyReplyResumeMax: 0 })
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    await endChief(ctx, '')
    assert.equal(ctx.db.getWakeDelivery(key).state, 'pending')
  } finally { ctx.cleanup() }
})

test('#247 ledger: a turn cut off after a tool call (no result, no text) is not settled; the ledger sends the same key again', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    const t0 = ctx.hooks.now
    await endChief(ctx, null, { trailing: 'assistant-call' })
    assert.equal(ctx.db.getWakeDelivery(key).state, 'pending', 'neither empty reply nor reply: the row must not be settled')
    assert.equal(ctx.db.getWakeDelivery(key).attempt, 1)
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: false, activeRunId: '' })
    ctx.hooks.now = t0 + 91 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 2, 'the same wake was sent again')
    const row = ctx.db.getWakeDelivery(key)
    assert.deepEqual({ wakeKey: row.wakeKey, state: row.state, attempt: row.attempt }, { wakeKey: key, state: 'pending', attempt: 2 })
  } finally { ctx.cleanup() }
})

test('#247 ledger: the table is created idempotently; reopening keeps rows, an old database without it gains it', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    const before = ctx.db.getWakeDelivery(key)
    ctx.reload()
    ctx.reload()
    assert.deepEqual(ctx.db.getWakeDelivery(key), before, 'two reopenings change nothing')
    const file = join(ctx.dataDir, readdirDb(ctx.dataDir))
    ctx.orch.dispose(); ctx.db.close()
    // An old database: the table does not exist yet (a version before #247).
    const raw = new DatabaseSync(file)
    raw.exec('DROP TABLE wake_deliveries')
    const todosBefore = raw.prepare('SELECT COUNT(*) AS n FROM todos').get().n
    raw.close()
    ctx.open()
    const raw2 = new DatabaseSync(file)
    const cols = raw2.prepare('PRAGMA table_info(wake_deliveries)').all().map(c => c.name)
    const todosAfter = raw2.prepare('SELECT COUNT(*) AS n FROM todos').get().n
    raw2.close()
    assert.deepEqual(cols, ['wake_key', 'todo_id', 'topic_id', 'user_id', 'profile', 'session_id', 'reason', 'phase', 'gate_kind', 'wake_text', 'attempt', 'state', 'created_at', 'launched_at', 'settled_at', 'resumed_at', 'note'])
    assert.equal(todosAfter, todosBefore, 'the upgrade lost no card')
    assert.equal(get(ctx, made.todo.id).title, '关口卡')
  } finally { ctx.cleanup() }
})

function readdirDb(dir) {
  return execFileSync('ls', [dir]).toString().split('\n').find(n => /\.(db|sqlite)$/.test(n))
}

// ── 2. empty reply ────────────────────────────────────────────────────────────────────────────────────────

test('#247 empty reply: resumed after 20 s, then 90 s, own count; used up asks for a person once; visible every time', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    const t0 = ctx.hooks.now
    await endChief(ctx, '')
    const n = `#${made.todo.number}`
    assert.ok(topicTexts(ctx, made.topic.id).some(t => t.startsWith(`${n} 总管模型返回了空回复`) && t.includes('20 秒后自动续跑（空回复续跑第 1/2 次）')), topicTexts(ctx, made.topic.id).join(' | '))
    assert.ok(timeline(ctx, made.todo.id).some(e => e.includes('空回复续跑第 1/2 次')), timeline(ctx, made.todo.id).join(' | '))
    assert.equal(ctx.db.getWakeDelivery(key).state, 'pending')
    assert.equal(ctx.db.listTopicQueue(1, 'default', made.topic.id).length, 1, 'the resume is queued, not sent at once')
    const sent = chiefInputs(ctx).length
    ctx.hooks.now = t0 + 19 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(chiefInputs(ctx).length, sent, 'not before the back-off ends')
    ctx.hooks.now = t0 + 21 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(chiefInputs(ctx).length, sent + 1, 'resumed once')
    const resumeInput = chiefInputs(ctx).at(-1)
    assert.ok(resumeInput.includes('[系统 · 自动续跑]') && resumeInput.includes('reason=review_approved'), 'the resume names the wake it continues')
    // Not the announce budget: the topic's announce resumes stay unused.
    assert.equal(topicOf(ctx, made.topic.id).chiefIdle?.resumes || 0, 0)

    const t1 = ctx.hooks.now
    await endChief(ctx, '')
    assert.ok(topicTexts(ctx, made.topic.id).some(t => t.includes('90 秒后自动续跑（空回复续跑第 2/2 次）')))
    ctx.hooks.now = t1 + 89 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(chiefInputs(ctx).length, sent + 1)
    ctx.hooks.now = t1 + 91 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(chiefInputs(ctx).length, sent + 2, 'second resume')
    assert.equal(ctx.db.getWakeDelivery(key).state, 'pending', 'still carried by the resumed turns')

    await endChief(ctx, '')
    const exhausted = '已自动续跑 2 次仍没有结论，停止自动续跑，需要人工介入'
    assert.equal(topicTexts(ctx, made.topic.id).filter(t => t.includes(exhausted)).length, 1)
    assert.ok(timeline(ctx, made.todo.id).some(e => e.includes(exhausted)))
    assert.equal(ctx.db.getWakeDelivery(key).state, 'abandoned')
    ctx.hooks.now += 10 * MIN
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(chiefInputs(ctx).length, sent + 2, 'stopped: nothing more is sent')
  } finally { ctx.cleanup() }
})

test('#247 empty reply: a turn that replies ends the count and settles the carried wake', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    const t0 = ctx.hooks.now
    await endChief(ctx, '')
    ctx.hooks.now = t0 + 21 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    await endChief(ctx, '已合并，卡片完成。')
    assert.equal(ctx.db.getWakeDelivery(key).state, 'settled')
    assert.equal(ctx.db.listTopicQueue(1, 'default', made.topic.id).length, 0)
  } finally { ctx.cleanup() }
})

test('#247 empty reply off (chiefEmptyReplyResumeMax 0): only the passive notice, nothing queued', async () => {
  const ctx = setup({ chiefEmptyReplyResumeMax: 0, chiefWakeLedger: false })
  try {
    const made = await gateCard(ctx)
    await wake(ctx, made)
    await endChief(ctx, '', { data: { model: 'm1' } })
    const texts = topicTexts(ctx, made.topic.id)
    assert.ok(texts.includes('总管模型返回了空回复（m1），本轮没有结论。可发「继续」重试，或在设置里换总管模型。'), texts.join(' | '))
    assert.ok(!texts.some(t => t.includes('自动续跑')))
    assert.equal(ctx.db.listTopicQueue(1, 'default', made.topic.id).length, 0)
    ctx.hooks.now += 30 * MIN
    const sent = chiefInputs(ctx).length
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(chiefInputs(ctx).length, sent, 'no resume of any kind')
  } finally { ctx.cleanup() }
})

// ── 3. failover replays the wake ──────────────────────────────────────────────────────────────────────────

const CONFIGS = [
  { id: 'cfg-1', label: '主力', engine: 'codex', mode: 'global', provider: 'p1', model: 'model-one', reasoningEffort: 'high' },
  { id: 'cfg-2', label: '备选', engine: 'codex', mode: 'global', provider: 'p2', model: 'model-two', reasoningEffort: 'high' },
]

function chiefWithFallback(ctx) {
  const agents = ctx.db.ensureDefaultAgents(1, 'default', [])
  const chief = agents.find(a => a.role === 'chief') || agents[0]
  ctx.db.upsertAgent(1, 'default', { ...chief, autoFallback: true, modelConfigs: CONFIGS })
}

test('#247 failover: a failed wake turn retried on the next config replays the wake text, not the last human message', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    chiefWithFallback(ctx)
    ctx.db.addTopicMessage(1, 'default', made.topic.id, { kind: 'human', text: '很久以前的人类消息：先别合并' })
    const key = await wake(ctx, made)
    const before = ctx.state.calls.length
    await endChief(ctx, null, { type: 'chat.run.failed', data: { error: '503 Service Unavailable' } })
    const retry = ctx.state.calls.slice(before)
    assert.equal(retry.length, 1, 'one failover run')
    assert.notEqual(retry[0].sessionId, 'sess-chief', 'a new session')
    assert.ok(retry[0].input.includes('reason=review_approved'), retry[0].input.slice(0, 300))
    assert.ok(!retry[0].input.includes('很久以前的人类消息'), 'the old human message is not replayed')
    const row = ctx.db.getWakeDelivery(key)
    assert.equal(row.state, 'pending')
    assert.ok(row.note.startsWith('failover:'))
    assert.equal(row.sessionId, retry[0].sessionId, 'the row follows the retry session')
    await endChief(ctx, '已处理。', { sid: retry[0].sessionId })
    assert.equal(ctx.db.getWakeDelivery(key).state, 'settled', 'the retry that replied landed the wake')
  } finally { ctx.cleanup() }
})

test('#247 failover (counter-example): a failed user turn still replays the last human message', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    chiefWithFallback(ctx)
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: made.topic.id, text: '用户刚问：进度如何' })
    const sid = ctx.state.calls.at(-1).sessionId
    const before = ctx.state.calls.length
    await endChief(ctx, null, { sid, type: 'chat.run.failed', data: { error: '503 Service Unavailable' } })
    const retry = ctx.state.calls.slice(before)
    assert.equal(retry.length, 1)
    assert.ok(retry[0].input.includes('用户刚问：进度如何'))
  } finally { ctx.cleanup() }
})

test('#247 failover with the ledger off: the wake turn replays the last human message as before', async () => {
  const ctx = setup({ chiefWakeLedger: false })
  try {
    const made = await gateCard(ctx)
    chiefWithFallback(ctx)
    ctx.db.addTopicMessage(1, 'default', made.topic.id, { kind: 'human', text: '很久以前的人类消息' })
    await wake(ctx, made)
    const before = ctx.state.calls.length
    await endChief(ctx, null, { type: 'chat.run.failed', data: { error: '503 Service Unavailable' } })
    const retry = ctx.state.calls.slice(before)
    assert.equal(retry.length, 1)
    assert.ok(retry[0].input.includes('很久以前的人类消息'))
  } finally { ctx.cleanup() }
})

// ── 4. reload ─────────────────────────────────────────────────────────────────────────────────────────────

test('#247 reload: a wake whose run ended while the plugin reloaded is sent again (same key) once the row is stale', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    const t0 = ctx.hooks.now
    ctx.reload()
    // The run ended during the reload with no reply; the end event reached nobody.
    const s = ctx.state.sessions.get('sess-chief')
    s.is_running = false
    s.messages.push({ id: 't-x', role: 'tool', content: '{}' })
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: false, activeRunId: '' })
    ctx.hooks.now = t0 + 89 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 1, 'not before chiefWakeLedgerStaleSeconds')
    ctx.hooks.now = t0 + 91 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 2, 'sent again')
    const row = ctx.db.getWakeDelivery(key)
    assert.deepEqual({ state: row.state, attempt: row.attempt }, { state: 'pending', attempt: 2 })
    const line = '唤醒重投第 1/3 次'
    assert.ok(topicTexts(ctx, made.topic.id).some(t => t.startsWith(`#${made.todo.number} `) && t.includes(line) && t.includes('运行结束未被记录')))
    assert.ok(timeline(ctx, made.todo.id).some(e => e.includes(line)))
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 2, 'once')
    await endChief(ctx, '已处理。')
    assert.equal(ctx.db.getWakeDelivery(key).state, 'settled')
  } finally { ctx.cleanup() }
})

test('#247 reload: a run end lost in the reload whose session did reply is settled, not sent again', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    const t0 = ctx.hooks.now
    ctx.reload()
    const s = ctx.state.sessions.get('sess-chief')
    s.is_running = false
    s.messages.push({ id: 'a-x', role: 'assistant', content: '已合并。', timestamp: 2 })
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: false, activeRunId: '' })
    ctx.hooks.now = t0 + 91 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 1)
    assert.equal(ctx.db.getWakeDelivery(key).state, 'settled')
  } finally { ctx.cleanup() }
})

test('#247 reload storm: one resume per key per 10 s; a resume cut off by a storm reload gives its attempt back', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    const now = ctx.hooks.now
    assert.ok(ctx.db.claimWakeDeliveryResume(key, 10 * SEC, now))
    assert.equal(ctx.db.claimWakeDeliveryResume(key, 10 * SEC, now + 5 * SEC), null, 'a second instance within 10 s gets nothing')
    assert.ok(ctx.db.claimWakeDeliveryResume(key, 10 * SEC, now + 11 * SEC))
    // The run end is lost in a reload; a fresh instance (started at hooks.now) resumes the stale row at once and
    // is itself reloaded within 10 s of its start: the attempt comes back.
    const s = ctx.state.sessions.get('sess-chief')
    s.is_running = false
    s.messages.push({ id: 't-x', role: 'tool', content: '{}' })
    ctx.hooks.now = now + 2 * MIN
    ctx.reload()
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: false, activeRunId: '' })
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(ctx.db.getWakeDelivery(key).attempt, 2, 'resumed: attempt 2')
    ctx.reload() // within 10 s of that instance's start
    assert.equal(ctx.db.getWakeDelivery(key).attempt, 1, 'the storm-cut resume gave its attempt back')
  } finally { ctx.cleanup() }
})

test('#247 reload: attempts and 24 h are capped, each with one visible line', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    const raw = () => new DatabaseSync(join(ctx.dataDir, readdirDb(ctx.dataDir)))
    let r = raw(); r.prepare('UPDATE wake_deliveries SET attempt = 4 WHERE wake_key = ?').run(key); r.close()
    ctx.reload()
    ctx.state.sessions.get('sess-chief').is_running = false
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: false, activeRunId: '' })
    ctx.hooks.now += 2 * MIN
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(ctx.db.getWakeDelivery(key).state, 'abandoned')
    assert.equal(ctx.db.getWakeDelivery(key).note, 'attempts-used-up')
    const capLine = '已投递 4 次仍未落地'
    assert.equal(topicTexts(ctx, made.topic.id).filter(t => t.includes(capLine)).length, 1)
    assert.ok(timeline(ctx, made.todo.id).some(e => e.includes(capLine)))
    assert.equal(wakeInputs(ctx, 'review_approved').length, 1)

    // 24 h: a second wake of the same card, created long ago.
    const key2 = await wake(ctx, made, 'review_failed')
    r = raw(); r.prepare('UPDATE wake_deliveries SET created_at = ?, launched_at = ? WHERE wake_key = ?').run(ctx.hooks.now - 25 * 60 * MIN, ctx.hooks.now - 25 * 60 * MIN, key2); r.close()
    ctx.reload()
    ctx.state.sessions.get('sess-chief').is_running = false
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: false, activeRunId: '' })
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(ctx.db.getWakeDelivery(key2).note, 'expired')
    assert.ok(topicTexts(ctx, made.topic.id).some(t => t.includes('超过 24 小时仍未落地')))
  } finally { ctx.cleanup() }
})

test('#247 reload: a card that left the gate of the wake is not woken again', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    ctx.reload()
    ctx.state.sessions.get('sess-chief').is_running = false
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: false, activeRunId: '' })
    ctx.db.updateTodo(1, 'default', made.todo.id, { phase: 'building', gateOwner: '', gateKind: '' })
    ctx.hooks.now += 2 * MIN
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(ctx.db.getWakeDelivery(key).note, 'superseded')
    assert.equal(wakeInputs(ctx, 'review_approved').length, 1)
  } finally { ctx.cleanup() }
})

test('#247 reload: a wake queued before the reload is carried by the drained turn again (found by its text) and settled once it replied', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: true })
    ctx.state.sessions.get('sess-chief').is_running = true
    const key = await wake(ctx, made)
    assert.equal(ctx.db.listTopicQueue(1, 'default', made.topic.id).length, 1, 'queued while the Chief was busy')
    assert.equal(ctx.db.getWakeDelivery(key).state, 'pending')
    ctx.reload()
    ctx.state.sessions.get('sess-chief').is_running = false
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: false, activeRunId: '' })
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 1, 'the queued wake was drained')
    await endChief(ctx, '已合并。')
    assert.equal(ctx.db.getWakeDelivery(key).state, 'settled', 'the drained turn carried the row again')
    ctx.hooks.now += 10 * MIN
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 1, 'not sent a second time')
  } finally { ctx.cleanup() }
})

// ── 5. stopped ────────────────────────────────────────────────────────────────────────────────────────────

test('#247 stopped without anyone asking: the wake stays pending, its retry count stays, and it is sent again', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    const t0 = ctx.hooks.now
    // A first failure gives the #179 retry count 1; its retry run is then stopped by the host (upstream timeout).
    await endChief(ctx, null, { type: 'chat.run.failed', data: { error: 'upstream connection reset' } })
    ctx.hooks.now = t0 + 31 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 2)
    await endChief(ctx, null, { type: 'chat.run.stopped' })
    assert.ok(ctx.orch.getChiefWakeRetryState(made.topic.id, made.todo.id), 'the retry count was not cleared')
    const row = ctx.db.getWakeDelivery(key)
    assert.deepEqual({ state: row.state, note: row.note }, { state: 'pending', note: 'stopped' })
    const line = '唤醒未完成（会话被停止'
    assert.ok(topicTexts(ctx, made.topic.id).some(t => t.startsWith(`#${made.todo.number} `) && t.includes(line)))
    assert.ok(timeline(ctx, made.todo.id).some(e => e.includes(line)))
    ctx.hooks.now = t0 + 31 * SEC + 91 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 3, 'the ledger sent it again')
    assert.ok(topicTexts(ctx, made.topic.id).some(t => t.includes('会话被停止') && t.includes('唤醒重投第 2/3 次')))
  } finally { ctx.cleanup() }
})

test('#247 stopped by the user: as before (count cleared, nothing sent again, no extra line)', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    await ctx.orch.stopTopicRun(ctx.run, made.topic.id)
    const linesBefore = topicTexts(ctx, made.topic.id).length
    await endChief(ctx, null, { type: 'chat.run.stopped' })
    assert.equal(ctx.orch.getChiefWakeRetryState(made.topic.id, made.todo.id), null)
    assert.equal(ctx.db.getWakeDelivery(key).state, 'abandoned')
    assert.ok(!topicTexts(ctx, made.topic.id).slice(linesBefore).some(t => t.includes('唤醒未完成')))
    ctx.hooks.now += 10 * MIN
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 1)
  } finally { ctx.cleanup() }
})

// ── 6. #249 hardening ─────────────────────────────────────────────────────────────────────────────────────

const NUDGE = '你上一轮没有给出任何回复'

test('#249 wakeOwnedInMemory: a wake backing off in the #179 retry is not resent by the ledger after 90 s', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    const t0 = ctx.hooks.now
    await endChief(ctx, null, { type: 'chat.run.failed', data: { error: 'upstream connection reset' } })
    ctx.hooks.now = t0 + 31 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 2, 'first #179 retry sent')
    const t1 = ctx.hooks.now
    // Second failure: the retry backs off 120 s. Chief idle, queue empty, row stale: only the retry owns it.
    await endChief(ctx, null, { type: 'chat.run.failed', data: { error: 'upstream connection reset' } })
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: false, activeRunId: '' })
    assert.equal(ctx.db.listTopicQueue(1, 'default', made.topic.id).length, 0)
    assert.ok(ctx.orch.getChiefWakeRetryState(made.topic.id, made.todo.id).nextAt > t1 + 91 * SEC)
    ctx.hooks.now = t1 + 91 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 2, 'the ledger leaves a row the retry owns alone')
    assert.deepEqual({ state: ctx.db.getWakeDelivery(key).state, attempt: ctx.db.getWakeDelivery(key).attempt }, { state: 'pending', attempt: 2 })
    ctx.hooks.now = t1 + 121 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 3, 'the retry itself sends it, once')
  } finally { ctx.cleanup() }
})

test('#249 wakeOwnedInMemory: a wake whose run end processRunEnd is still settling is not resent after 90 s', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    const t0 = ctx.hooks.now
    // processRunEnd stops at its first transcript read (held until released).
    const host = ctx.run.host.sessions
    const realMessages = host.messages
    let release, reached
    const hit = new Promise(r => { reached = r })
    const gate = new Promise(r => { release = r })
    let held = false
    host.messages = async (...a) => { if (!held) { held = true; reached(); await gate } return realMessages(...a) }
    const s = ctx.state.sessions.get('sess-chief')
    s.is_running = false
    s.messages.push({ id: 't-1', role: 'tool', content: '{}' })
    const ending = hostEvent(ctx, 'sess-chief', 'chat.run.completed')
    await hit
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: false, activeRunId: '' })
    assert.equal(ctx.db.listTopicQueue(1, 'default', made.topic.id).length, 0)
    ctx.hooks.now = t0 + 91 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 1, 'a row being settled is left alone')
    assert.equal(ctx.db.getWakeDelivery(key).attempt, 1)
    release()
    await ending
  } finally { ctx.cleanup() }
})

test('#249 person takes over: the queued empty-reply resume is dropped (user message), other queue items stay', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    await wake(ctx, made)
    const t0 = ctx.hooks.now
    await endChief(ctx, '')
    assert.equal(ctx.db.listTopicQueue(1, 'default', made.topic.id).filter(q => q.text.includes(NUDGE)).length, 1, 'resume queued')
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: made.topic.id, text: '我来处理这张卡' })
    assert.equal(ctx.db.listTopicQueue(1, 'default', made.topic.id).filter(q => q.text.includes(NUDGE)).length, 0, 'the resume left the queue')
    await endChief(ctx, '好的，我先看看。')
    ctx.hooks.now = t0 + 25 * MIN
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(chiefInputs(ctx).filter(t => t.includes(NUDGE)).length, 0, 'never sent to the Chief')
  } finally { ctx.cleanup() }
})

test('#249 person takes over: message_todo / a new build start drop the resume about that card only, a user item stays', async () => {
  for (const how of ['message', 'build']) {
    const ctx = setup()
    try {
      const made = await gateCard(ctx)
      await wake(ctx, made)
      const t0 = ctx.hooks.now
      await endChief(ctx, '')
      // A user follow-up queued behind it (the Chief looked busy) must survive.
      ctx.db.enqueueTopicItem(1, 'default', made.topic.id, { kind: 'user', text: '用户排队的消息' })
      if (how === 'message') await ctx.orch.messageTodo(ctx.run, { todoId: made.todo.id, note: '先别合并' }).catch(() => null)
      else await ctx.orch.startBuild(ctx.run, { todoId: made.todo.id }).catch(() => null)
      const left = ctx.db.listTopicQueue(1, 'default', made.topic.id)
      assert.deepEqual(left.map(q => q.text), ['用户排队的消息'], `${how}: only the plugin's resume item went`)
      ctx.hooks.now = t0 + 25 * MIN
      await ctx.orch.reconcileActiveRuns(ctx.run)
      assert.equal(chiefInputs(ctx).filter(t => t.includes(NUDGE)).length, 0, `${how}: never sent to the Chief`)
    } finally { ctx.cleanup() }
  }
})

test('#249 stop intent: a stop asked for while no turn ran is void once the next turn starts; a stopped wake turn is then not a user stop', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    // The user presses stop while the Chief is idle (no turn runs).
    await ctx.orch.stopTopicRun(ctx.run, made.topic.id)
    ctx.hooks.now += 1 * MIN // well inside the 5-minute window
    const key = await wake(ctx, made)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 1)
    // The host marks this turn stopped (upstream timeout): nobody asked for it.
    await endChief(ctx, null, { type: 'chat.run.stopped' })
    const row = ctx.db.getWakeDelivery(key)
    assert.deepEqual({ state: row.state, note: row.note }, { state: 'pending', note: 'stopped' }, 'kept for the ledger, not ended as a user stop')
    assert.ok(topicTexts(ctx, made.topic.id).some(t => t.includes('唤醒未完成（会话被停止')))
  } finally { ctx.cleanup() }
})

test('#249 stop intent (counter-check): a stop of a running turn still counts when another turn starts before its stopped event', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    await ctx.orch.stopTopicRun(ctx.run, made.topic.id)
    // A second wake turn starts before the stopped event of the first one arrives.
    const key2 = await wake(ctx, made, 'review_failed')
    assert.equal(wakeInputs(ctx, 'review_failed').length, 1)
    await endChief(ctx, null, { type: 'chat.run.stopped' })
    assert.equal(ctx.db.getWakeDelivery(key2).state, 'abandoned', 'the user stop is still recognised')
    assert.equal(ctx.db.getWakeDelivery(key2).note, 'stopped: user')
    assert.ok(key)
  } finally { ctx.cleanup() }
})

test('#249 listPendingWakeDeliveriesAny is partitioned by user_id / profile; a person taking over ends only their own rows', async () => {
  const ctx = setup()
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    const at = ctx.hooks.now
    // Rows of another user and another profile under the same topic / card ids.
    const other = { todoId: made.todo.id, topicId: made.topic.id, reason: 'x', phase: 'review', gateKind: 'merge', text: 'other' }
    ctx.db.upsertWakeDelivery(2, 'default', { ...other, wakeKey: 'k-user2' }, { sessionId: 's2', at })
    ctx.db.upsertWakeDelivery(1, 'work', { ...other, wakeKey: 'k-profile' }, { sessionId: 's3', at })
    assert.deepEqual(ctx.db.listPendingWakeDeliveriesAny(1, 'default', { topicId: made.topic.id }).map(r => r.wakeKey), [key])
    assert.deepEqual(ctx.db.listPendingWakeDeliveriesAny(1, 'default', { todoId: made.todo.id }).map(r => r.wakeKey), [key])
    assert.deepEqual(ctx.db.listPendingWakeDeliveriesAny(2, 'default', { topicId: made.topic.id }).map(r => r.wakeKey), ['k-user2'])
    await endChief(ctx, '已看。')
    const key2 = await wake(ctx, made, 'review_failed')
    await endChief(ctx, null, { trailing: 'assistant-call' })
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: made.topic.id, text: '我接手' })
    assert.equal(ctx.db.getWakeDelivery(key2).note, 'person-took-over')
    assert.equal(ctx.db.getWakeDelivery('k-user2').state, 'pending', 'another user\'s row is not touched')
    assert.equal(ctx.db.getWakeDelivery('k-profile').state, 'pending', 'another profile\'s row is not touched')
  } finally { ctx.cleanup() }
})

// ── 7. switches off ──────────────────────────────────────────────────────────────────────────────────────

test('#247 chiefWakeLedger false: no row, a stop without intent ends the wake, a reload sends nothing again', async () => {
  const ctx = setup({ chiefWakeLedger: false })
  try {
    const made = await gateCard(ctx)
    const key = await wake(ctx, made)
    assert.equal(ctx.db.getWakeDelivery(key), null)
    await endChief(ctx, null, { type: 'chat.run.stopped' })
    assert.ok(!topicTexts(ctx, made.topic.id).some(t => t.includes('唤醒未完成')))
    ctx.reload()
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: false, activeRunId: '' })
    ctx.hooks.now += 10 * MIN
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 1)
  } finally { ctx.cleanup() }
})

test('#247 chiefWakeLedgerStaleSeconds: clamped to 30–600 and used as the resume threshold', async () => {
  const ctx = setup({ chiefWakeLedgerStaleSeconds: 5 })
  try {
    const made = await gateCard(ctx)
    await wake(ctx, made)
    const t0 = ctx.hooks.now
    ctx.reload()
    ctx.state.sessions.get('sess-chief').is_running = false
    ctx.state.sessions.get('sess-chief').messages.push({ id: 't', role: 'tool', content: '{}' })
    ctx.db.updateTopic(1, 'default', made.topic.id, { isRunning: false, activeRunId: '' })
    ctx.hooks.now = t0 + 29 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 1, '5 s is clamped up to 30 s')
    ctx.hooks.now = t0 + 31 * SEC
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.equal(wakeInputs(ctx, 'review_approved').length, 2)
  } finally { ctx.cleanup() }
})

test('#247 config: plugin.json declares the three switches (default on) and the contract docs name them', () => {
  const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))
  const props = manifest.configSchema.properties
  assert.deepEqual([props.chiefWakeLedger.type, props.chiefWakeLedger.default], ['boolean', true])
  assert.deepEqual([props.chiefEmptyReplyResumeMax.type, props.chiefEmptyReplyResumeMax.default, props.chiefEmptyReplyResumeMax.minimum, props.chiefEmptyReplyResumeMax.maximum], ['integer', 2, 0, 5])
  assert.deepEqual([props.chiefWakeLedgerStaleSeconds.type, props.chiefWakeLedgerStaleSeconds.default, props.chiefWakeLedgerStaleSeconds.minimum, props.chiefWakeLedgerStaleSeconds.maximum], ['integer', 90, 30, 600])
  const docs = readFileSync(new URL('../docs/CONTRACTS.md', import.meta.url), 'utf8')
  const fields = readFileSync(new URL('../docs/FIELD_REFERENCE.md', import.meta.url), 'utf8')
  for (const k of ['chiefWakeLedger', 'chiefEmptyReplyResumeMax', 'chiefWakeLedgerStaleSeconds', 'wake_deliveries']) {
    assert.ok(docs.includes(k), `CONTRACTS.md names ${k}`)
    assert.ok(fields.includes(k), `FIELD_REFERENCE.md names ${k}`)
  }
  const contract = JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8'))
  assert.ok(contract.description.includes('chiefWakeLedger'))
})
