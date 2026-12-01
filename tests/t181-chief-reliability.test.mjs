// #181: Chief reliability. A topic stayed blank after its Chief answered: the host ignores `limit` on
// sessions/{id}/messages and returned the whole 733-row session (5.2 MB) to every read, the read failed in the
// plugin bridge, and safeHostSessionCall swallowed the error; no line, no retry, no catch-up for an idle topic.
//   A — the message an event carries (message.created, and the reply of run.completed) is written from the event;
//       the transcript is read only when the event carries no usable text.
//   B — a failed transcript read is logged and says so in the topic (once per hour per topic).
//   C — the reconcile pass compares the host's message_count with the last synced count, idle topics included.
//   D — rotation reads the prompt size (input_tokens, the only number a Hermes run event carries) and also rotates a
//       session whose transcript is too large to read.
//   E — a building / reviewing card whose worker stopped wakes the Chief (bounded, #179 keys and counts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { CHIEF_CARRY_PACK_HEADER } from '../src/server/prompts.mjs'

const MIN = 60 * 1000

function setup(config = {}, shared = null) {
  const root = shared?.root || mkdtempSync(join(tmpdir(), 'ekko-t181-'))
  const dataDir = join(root, 'data')
  const db = shared?.db || createDatabase(dataDir, {})
  const logs = []
  const log = { warn(msg) { logs.push(String(msg)) }, info(msg) { logs.push(String(msg)) }, error() {} }
  const hooks = shared?.hooks || { now: Date.now(), limit: 100000, messagesError: null, ignoreLimit: false, noMessageCount: false }
  const orch = createOrchestrator({ db, dataDir, config: { chiefGateResweepMinutes: 0, ...config }, log, settleDelaysMs: [0, 0, 0, 0], clock: () => hooks.now })
  let seq = shared?.seq || 0
  const sessions = shared?.sessions || new Map()
  const calls = shared?.calls || { inputs: [], sessions: [], messages: [], gets: [], archived: [] }
  const host = {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request(path) {
      if (path === '/api/studio/sessions/context-length') return hooks.limit ? { context_length: hooks.limit } : null
      return null
    },
    sessions: {
      async create(input) { const id = `sess-${++seq}`; sessions.set(id, { id, ...input, model: 'm-test', messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async archive(id, archived = true) { calls.archived.push([id, archived]); return { ok: true } },
      async run(id, input) {
        const text = typeof input === 'string' ? input : JSON.stringify(input)
        calls.inputs.push(text)
        calls.sessions.push(id)
        const s = sessions.get(id)
        if (s) { s.is_running = true; s.messages.push({ id: String(900000 + (++seq)), role: 'user', content: text, timestamp: 1 }) }
        return { run_id: `run-${++seq}` }
      },
      async stop(id) { const s = sessions.get(id); if (s) s.is_running = false; return { ok: true } },
      async get(id) {
        calls.gets.push(id)
        const s = sessions.get(id)
        if (!s) return null
        const session = { id: s.id, model: s.model, is_running: s.is_running }
        if (!hooks.noMessageCount) session.message_count = hooks.messageCountOf?.[id] ?? s.messages.length
        return { session, is_running: s.is_running }
      },
      async messages(id, opts = {}) {
        calls.messages.push([id, opts])
        if (hooks.messagesError) throw hooks.messagesError
        if (hooks.messagesNull) return null
        const list = sessions.get(id)?.messages || []
        // The live host ignores limit / offset and answers with the whole session.
        const page = hooks.ignoreLimit || !opts.limit ? list : list.slice(-opts.limit)
        return { messages: page, total: list.length, hasMore: false }
      },
      async connect(id, cb) {
        const timer = setTimeout(() => cb({ event: 'resumed', isWorking: Boolean(sessions.get(id)?.is_running), runStartedAt: 0, queueLength: 0 }), 0)
        return { close() { clearTimeout(timer) } }
      },
    },
  }
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {}, notify() {} } }
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { root, db, orch, run, sessions, hooks, calls, logs, cleanup, seq }
}

const topicOf = (ctx, id) => ctx.db.getTopic(1, 'default', id)
const rows = (ctx, id, kind) => (topicOf(ctx, id).messages || []).filter(m => !kind || m.kind === kind)
const systemTexts = (ctx, id) => rows(ctx, id, 'system').map(m => m.text)
const SYNC_FAILED = '话题记录同步失败'

// The shape the host's plugin event has (Studio studio-plugins dispatch: data = eV + chat summary + subject).
function hostShapedEvent(type, sessionId, { messageId, role, content, tokens = 0, toolCallId = '', truncated = false } = {}) {
  return {
    type,
    data: {
      schema_version: 1,
      id: `evt-${messageId || Math.random()}`,
      type,
      occurred_at: new Date(1796061998000).toISOString(),
      timestamp: 1796061998000,
      profile: 'default',
      source: 'chat',
      subject: { session_id: sessionId, run_id: 'run-x', ...(messageId ? { message_id: messageId } : {}), ...(toolCallId ? { tool_call_id: toolCallId } : {}) },
      summary: { status: type === 'chat.run.completed' ? 'completed' : 'created', ...(type === 'chat.message.created' ? { role } : {}), ...(tokens ? { input_tokens: tokens, output_tokens: 900 } : {}) },
      content: content || '',
      content_truncated: truncated,
      ...(role ? { content_role: role } : {}),
      ...(messageId ? { message_id: messageId } : {}),
    },
  }
}

async function idleTopic(ctx, { autopilot = false } = {}) {
  ctx.db.getSettings(1, 'default')
  ctx.db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0, charter: 'CHARTER-181' })
  const { topic } = await ctx.orch.createTopic(ctx.run, { autopilot })
  ctx.sessions.set('sess-chief', { id: 'sess-chief', model: 'm-test', messages: [{ id: '100', role: 'user', content: '开工', timestamp: 1 }], is_running: false })
  ctx.db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sess-chief', isRunning: false, brief: { goal: 'GOAL-181', progress: 'P', next: 'N' } })
  return topicOf(ctx, topic.id)
}

const REPLY_1136 = ('天机阁 #103 构建停在 building，我先核对构建会话再决定是否重派。'.repeat(40)).slice(0, 1136)

// ── A: event-driven writes ─────────────────────────────────────────────────────────────────────────────

test('#181 A1: an assistant message event is written from the event, host id kept, no transcript read', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    ctx.hooks.messagesError = new Error('transcript must not be read')
    await ctx.orch.handleHostEvent(hostShapedEvent('chat.message.created', 'sess-chief', { messageId: '526061', role: 'assistant', content: '派工已完成，等待构建。' }), ctx.run)
    const chief = rows(ctx, topic.id, 'chief')
    assert.equal(chief.length, 1)
    assert.equal(chief[0].text, '派工已完成，等待构建。')
    assert.equal(chief[0].hostMessageId, '526061')
    assert.equal(ctx.calls.messages.length, 0, 'no transcript read')
    assert.ok(!systemTexts(ctx, topic.id).some(t => t.includes(SYNC_FAILED)))
  } finally { ctx.cleanup() }
})

test('#181 A2: the same event delivered twice gives one row; a later transcript read adds nothing', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    const evt = hostShapedEvent('chat.message.created', 'sess-chief', { messageId: '526062', role: 'assistant', content: '好的。' })
    await ctx.orch.handleHostEvent(evt, ctx.run)
    await ctx.orch.handleHostEvent(evt, ctx.run)
    assert.equal(rows(ctx, topic.id, 'chief').length, 1)
    ctx.sessions.get('sess-chief').messages.push({ id: '526062', role: 'assistant', content: '好的。', timestamp: 1796061998 })
    await ctx.orch.syncChiefTranscript(ctx.run, 1, 'default', topic.id, false)
    assert.equal(rows(ctx, topic.id, 'chief').length, 1, 'same host id: not stored again')
  } finally { ctx.cleanup() }
})

test('#181 A3: a tool-result event is not written as Chief text and reads no transcript', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    // Studio folds role `tool` into `user`; the call id marks it.
    await ctx.orch.handleHostEvent(hostShapedEvent('chat.message.created', 'sess-chief', { messageId: '526063', role: 'user', content: '{"ok": true, "todos": []}', toolCallId: 'call_1' }), ctx.run)
    assert.equal(rows(ctx, topic.id, 'chief').length, 0)
    assert.equal(rows(ctx, topic.id, 'human').length, 0)
    assert.equal(ctx.calls.messages.length, 0)
  } finally { ctx.cleanup() }
})

test('#181 A4: an event without usable text (no text, no host id, or cut by the host) falls back to the transcript', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    ctx.sessions.get('sess-chief').messages.push({ id: '526064', role: 'assistant', content: '从转录补到的回复', timestamp: 1796061998 })
    await ctx.orch.handleHostEvent({ type: 'chat.message.created', data: { session_id: 'sess-chief' } }, ctx.run)
    assert.equal(ctx.calls.messages.length, 1, 'transcript read once')
    assert.deepEqual(rows(ctx, topic.id, 'chief').map(m => m.text), ['从转录补到的回复'])
    await ctx.orch.handleHostEvent(hostShapedEvent('chat.message.created', 'sess-chief', { role: 'assistant', content: '没有 id' }), ctx.run)
    assert.equal(ctx.calls.messages.length, 2, 'no host id: transcript')
    await ctx.orch.handleHostEvent(hostShapedEvent('chat.message.created', 'sess-chief', { messageId: '526065', role: 'assistant', content: '被截断的', truncated: true }), ctx.run)
    assert.equal(ctx.calls.messages.length, 3, 'cut text: transcript')
    assert.ok(!rows(ctx, topic.id, 'chief').some(m => m.text === '被截断的'))
  } finally { ctx.cleanup() }
})

test('#181 A5: the 1136-char reply of a completed run is stored from the run-end event while the transcript read fails', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    ctx.hooks.messagesError = new Error('Plugin host response too large (5245732 bytes)')
    ctx.db.updateTopic(1, 'default', topic.id, { isRunning: true })
    await ctx.orch.handleHostEvent(hostShapedEvent('chat.run.completed', 'sess-chief', { messageId: '526061', role: 'assistant', content: REPLY_1136, tokens: 314390 }), ctx.run)
    const chief = rows(ctx, topic.id, 'chief')
    assert.equal(chief.length, 1)
    assert.equal(chief[0].text.length, 1136)
    assert.equal(chief[0].hostMessageId, '526061')
    assert.equal(topicOf(ctx, topic.id).isRunning, false)
  } finally { ctx.cleanup() }
})

test('#181 A6: a user message event binds the host id onto the plugin-sent bubble (no second bubble); wake prompts stay hidden', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    ctx.db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: '继续推进 #103', createdAt: 1796061990000 })
    await ctx.orch.handleHostEvent(hostShapedEvent('chat.message.created', 'sess-chief', { messageId: '526070', role: 'user', content: '继续推进 #103' }), ctx.run)
    const humans = rows(ctx, topic.id, 'human')
    assert.equal(humans.length, 1)
    assert.equal(humans[0].hostMessageId, '526070')
    await ctx.orch.handleHostEvent(hostShapedEvent('chat.message.created', 'sess-chief', { messageId: '526071', role: 'user', content: 'Automated notice (not typed by the user): a watched todo changed state:' }), ctx.run)
    assert.equal(rows(ctx, topic.id, 'human').length, 1, 'wake prompt not shown')
    assert.equal(ctx.calls.messages.length, 0)
  } finally { ctx.cleanup() }
})

test('#181 A7: chiefEventIngest false = rollback: every message event reads the transcript again', async () => {
  const ctx = setup({ chiefEventIngest: false })
  try {
    const topic = await idleTopic(ctx)
    await ctx.orch.handleHostEvent(hostShapedEvent('chat.message.created', 'sess-chief', { messageId: '526061', role: 'assistant', content: '只在事件里' }), ctx.run)
    assert.equal(ctx.calls.messages.length, 1)
    assert.equal(rows(ctx, topic.id, 'chief').length, 0, 'the transcript does not have it')
  } finally { ctx.cleanup() }
})

// ── B: a failed transcript read is never silent ────────────────────────────────────────────────────────

test('#181 B1: a failed read writes one topic line and a log line; the second failure within the hour writes no second line', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    ctx.hooks.messagesError = new Error('bridge closed')
    const r1 = await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    assert.deepEqual({ ok: r1.ok, reason: r1.reason }, { ok: false, reason: 'failed' })
    assert.equal(systemTexts(ctx, topic.id).filter(t => t.includes(SYNC_FAILED)).length, 1)
    assert.ok(systemTexts(ctx, topic.id).some(t => t === '话题记录同步失败（读取宿主会话记录失败），总管的最新回复可能未显示；可稍后重试或点刷新。'))
    assert.ok(ctx.logs.some(l => l.includes('Chief transcript sync failed (failed): bridge closed')))
    ctx.hooks.now += 30 * MIN
    await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    assert.equal(systemTexts(ctx, topic.id).filter(t => t.includes(SYNC_FAILED)).length, 1, 'once per hour per topic')
  } finally { ctx.cleanup() }
})

test('#181 B2: a good read ends the failing state but not the one-hour cooldown: 1 min later no line, after the hour a line', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    const count = () => systemTexts(ctx, topic.id).filter(t => t.includes(SYNC_FAILED)).length
    ctx.hooks.messagesError = new Error('bridge closed')
    await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    assert.equal(count(), 1)
    ctx.hooks.messagesError = null
    ctx.sessions.get('sess-chief').messages.push({ id: '300', role: 'assistant', content: '恢复了', timestamp: 2 })
    const ok = await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    assert.equal(ok.ok, true)
    assert.ok(ctx.logs.some(l => l.includes('Chief transcript sync recovered')), 'failing state ended')
    assert.equal(count(), 1, 'no line while reads work')
    ctx.hooks.now += 1 * MIN
    ctx.hooks.messagesError = new Error('bridge closed')
    await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    assert.equal(count(), 1, 'a good read does not shorten the hour: no second line 1 min later')
    ctx.hooks.now += 60 * MIN
    await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    assert.equal(count(), 2, 'after the hour the failure is said again')
  } finally { ctx.cleanup() }
})

test('#181 B3: three outcomes are told apart: unsupported (log only), too large, failed', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    ctx.hooks.messagesError = new Error('Response too large for the plugin bridge')
    const big = await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    assert.equal(big.reason, 'too_large')
    assert.ok(systemTexts(ctx, topic.id).some(t => t.includes('宿主返回的会话记录过大')))
    // Backoff: no new read of a too-large session for 5 minutes (each try moves the whole session).
    const before = ctx.calls.messages.length
    await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    assert.equal(ctx.calls.messages.length, before)
    delete ctx.run.host.sessions.messages
    const other = setup()
    try {
      const t2 = await idleTopic(other)
      delete other.run.host.sessions.messages
      const none = await other.orch.syncChiefTranscriptDetailed(other.run, 1, 'default', t2.id, false)
      assert.equal(none.reason, 'unsupported')
      assert.ok(!systemTexts(other, t2.id).some(t => t.includes(SYNC_FAILED)), 'a capability gap is no sync failure line')
      assert.ok(other.logs.some(l => l.includes('Chief transcript sync failed (unsupported)')))
    } finally { other.cleanup() }
  } finally { ctx.cleanup() }
})

async function reasonOf(errMessage) {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    ctx.hooks.messagesError = new Error(errMessage)
    const res = await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    ctx.hooks.messagesError = null
    const marked = ctx.logs.some(l => l.includes('Chief transcript too large to read'))
    // Does the next turn rotate the session?
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续推进' })
    const rotated = topicOf(ctx, topic.id).chiefSessionId !== 'sess-chief'
    // A failed read does not stop the next background read (the 5-minute backoff is for too_large only).
    const reads = ctx.calls.messages.length
    await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    return { reason: res.reason, marked, rotated, readAgain: ctx.calls.messages.length > reads }
  } finally { ctx.cleanup() }
}

test('#181 B3b: timeouts, rate limits and other errors are `failed` (no oversized mark, no rotation); real size errors are `too_large`', async () => {
  for (const msg of ['Request timeout exceeded', 'rate limit exceeded', 'Invalid payload: session not found',
    'connect ECONNREFUSED 127.0.0.1:8413', 'request id 7f413 failed', 'session ab98-a413-xx not found']) {
    const r = await reasonOf(msg)
    assert.deepEqual(r, { reason: 'failed', marked: false, rotated: false, readAgain: true }, msg)
  }
  for (const msg of ['413 Payload Too Large', 'ERR_STRING_TOO_LONG']) {
    const r = await reasonOf(msg)
    assert.deepEqual({ reason: r.reason, marked: r.marked, rotated: r.rotated }, { reason: 'too_large', marked: true, rotated: true }, msg)
  }
})

test('#181 B6: the host answers null (session gone): `empty`, logged once, no topic line, no rotation', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    ctx.hooks.messagesNull = true
    const r1 = await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    assert.equal(r1.reason, 'empty')
    assert.ok(!systemTexts(ctx, topic.id).some(t => t.includes(SYNC_FAILED)), 'no failure line')
    assert.equal(ctx.logs.filter(l => l.includes('Chief transcript read returned nothing')).length, 1, 'logged once')
    assert.ok(!ctx.logs.some(l => l.includes('Chief transcript too large to read')))
    ctx.hooks.messagesNull = false
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续推进' })
    assert.equal(topicOf(ctx, topic.id).chiefSessionId, 'sess-chief', 'no rotation')
  } finally { ctx.cleanup() }
})

test('#181 B4: a host page that ignores limit is logged once as host behaviour', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    ctx.hooks.ignoreLimit = true
    const s = ctx.sessions.get('sess-chief')
    for (let i = 0; i < 733; i += 1) s.messages.push({ id: String(1000 + i), role: i % 2 ? 'assistant' : 'tool', content: `row ${i}`, timestamp: 2 })
    await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    assert.equal(ctx.calls.messages[0][1].limit, 80, 'asked for 80')
    assert.equal(ctx.logs.filter(l => l.includes('Host transcript page ignored limit: asked 80, got 734 rows')).length, 1)
  } finally { ctx.cleanup() }
})

test('#181 B5: transcriptSyncNotice false logs only', async () => {
  const ctx = setup({ transcriptSyncNotice: false })
  try {
    const topic = await idleTopic(ctx)
    ctx.hooks.messagesError = new Error('bridge closed')
    await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    assert.ok(!systemTexts(ctx, topic.id).some(t => t.includes(SYNC_FAILED)))
    assert.ok(ctx.logs.some(l => l.includes('Chief transcript sync failed')))
  } finally { ctx.cleanup() }
})

// ── C: catch-up sync ───────────────────────────────────────────────────────────────────────────────────

// Nine newer topics take the reconcile loop's "recent topics" slots, so the idle topic is reached only by C.
async function idleTopicOutsideRecent(ctx) {
  const topic = await idleTopic(ctx)
  await new Promise(resolve => setTimeout(resolve, 15))
  for (let i = 0; i < 9; i += 1) {
    const { topic: t } = await ctx.orch.createTopic(ctx.run, {})
    ctx.sessions.set(`sess-other-${i}`, { id: `sess-other-${i}`, model: 'm-test', messages: [], is_running: false })
    ctx.db.updateTopic(1, 'default', t.id, { chiefSessionId: `sess-other-${i}` })
  }
  return topic
}

test('#181 C1: an idle topic whose host session grew gets the new reply at the next tick', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopicOutsideRecent(ctx)
    await ctx.orch.reconcileActiveRuns(ctx.run)
    ctx.sessions.get('sess-chief').messages.push({ id: '526061', role: 'assistant', content: REPLY_1136, timestamp: 1796061998 })
    ctx.hooks.now += 61 * 1000
    for (let i = 0; i < 4; i += 1) { await ctx.orch.reconcileActiveRuns(ctx.run); ctx.hooks.now += 61 * 1000 }
    const chief = rows(ctx, topic.id, 'chief')
    assert.equal(chief.length, 1)
    assert.equal(chief[0].hostMessageId, '526061')
  } finally { ctx.cleanup() }
})

test('#181 C1 (control): chiefCatchUpSync false leaves the idle topic blank', async () => {
  const ctx = setup({ chiefCatchUpSync: false })
  try {
    const topic = await idleTopicOutsideRecent(ctx)
    await ctx.orch.reconcileActiveRuns(ctx.run)
    ctx.sessions.get('sess-chief').messages.push({ id: '526061', role: 'assistant', content: REPLY_1136, timestamp: 1796061998 })
    ctx.hooks.now += 61 * 1000
    for (let i = 0; i < 4; i += 1) { await ctx.orch.reconcileActiveRuns(ctx.run); ctx.hooks.now += 61 * 1000 }
    assert.equal(rows(ctx, topic.id, 'chief').length, 0)
  } finally { ctx.cleanup() }
})

test('#181 C2: no growth = no transcript read; at most 3 topics per tick, each once per minute', async () => {
  const ctx = setup()
  try {
    await idleTopicOutsideRecent(ctx)
    for (let i = 0; i < 6; i += 1) { await ctx.orch.reconcileActiveRuns(ctx.run); ctx.hooks.now += 61 * 1000 }
    const chiefReads = () => ctx.calls.messages.filter(([id]) => id === 'sess-chief').length
    const after = chiefReads()
    assert.ok(after >= 1, 'read once to learn the count')
    const getsBefore = ctx.calls.gets.length
    await ctx.orch.reconcileActiveRuns(ctx.run)
    assert.ok(ctx.calls.gets.length - getsBefore <= 3 + 9, 'bounded per tick')
    for (let i = 0; i < 6; i += 1) { ctx.hooks.now += 61 * 1000; await ctx.orch.reconcileActiveRuns(ctx.run) }
    assert.equal(chiefReads(), after, 'count unchanged: no transcript read')
  } finally { ctx.cleanup() }
})

test('#181 C3: after a reload (count record lost) the first look syncs once and stores nothing twice', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopicOutsideRecent(ctx)
    ctx.sessions.get('sess-chief').messages.push({ id: '526061', role: 'assistant', content: '第一条', timestamp: 2 })
    for (let i = 0; i < 5; i += 1) { await ctx.orch.reconcileActiveRuns(ctx.run); ctx.hooks.now += 61 * 1000 }
    assert.equal(rows(ctx, topic.id, 'chief').length, 1)
    ctx.orch.dispose?.()
    const reloaded = setup({}, ctx)
    ctx.sessions.get('sess-chief').messages.push({ id: '526099', role: 'assistant', content: '重载期间的回复', timestamp: 3 })
    for (let i = 0; i < 5; i += 1) { await reloaded.orch.reconcileActiveRuns(reloaded.run); ctx.hooks.now += 61 * 1000 }
    assert.deepEqual(rows(ctx, topic.id, 'chief').map(m => m.text), ['第一条', '重载期间的回复'])
    try { reloaded.orch.dispose?.() } catch {}
  } finally { ctx.cleanup() }
})

// ── D: rotation takes effect (two independent triggers) ─────────────────────────────────────────────────

// A run end of the live shape: summary.input_tokens is the SUM over the run's model calls; contextTokens (per call)
// only when given.
async function endTurn(ctx, sessionId, { input = 0, context = 0, messageId }) {
  const s = ctx.sessions.get(sessionId)
  if (s) s.is_running = false
  const evt = hostShapedEvent('chat.run.completed', sessionId, { messageId, role: 'assistant', content: '好的。', tokens: input })
  if (context) evt.data.contextTokens = context
  await ctx.orch.handleHostEvent(evt, ctx.run)
}

test('#181 D1: input sum 150000 (6 x 25k) under a 200000 window is no context use and does not rotate', async () => {
  const ctx = setup()
  ctx.hooks.limit = 200000
  try {
    const topic = await idleTopic(ctx)
    await endTurn(ctx, 'sess-chief', { input: 150000, messageId: '700' })
    assert.equal(topicOf(ctx, topic.id).chiefContext.contextTokens, 0, 'the sum is not stored as context use')
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续推进' })
    assert.equal(topicOf(ctx, topic.id).chiefSessionId, 'sess-chief', 'no rotation from a sum (75 % would be wrong)')
  } finally { ctx.cleanup() }
})

test('#181 D2: per-call contextTokens at 70 % rotate the next turn (the #178 path)', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    await endTurn(ctx, 'sess-chief', { input: 90000, context: 70000, messageId: '701' })
    assert.equal(topicOf(ctx, topic.id).chiefContext.contextPct, 70)
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续推进' })
    const after = topicOf(ctx, topic.id)
    assert.notEqual(after.chiefSessionId, 'sess-chief')
    assert.ok(ctx.calls.inputs.at(-1).includes(CHIEF_CARRY_PACK_HEADER))
    assert.ok(systemTexts(ctx, topic.id).includes('上下文已达 70%（70000/100000），已换新会话继续；旧会话已归档。'))
  } finally { ctx.cleanup() }
})

test('#181 D3: the host session holds 733 messages (the live case): the next turn rotates once (message_count)', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    ctx.hooks.messageCountOf = { 'sess-chief': 733 }
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续推进' })
    const fresh = topicOf(ctx, topic.id).chiefSessionId
    assert.notEqual(fresh, 'sess-chief')
    const input = ctx.calls.inputs.at(-1)
    assert.ok(input.includes(CHIEF_CARRY_PACK_HEADER) && input.includes('上一个大总管会话已累积 733 条消息'), input.slice(0, 200))
    assert.ok(systemTexts(ctx, topic.id).includes('旧会话已累积 733 条消息，已换新会话继续；旧会话已归档。'))
    assert.ok(ctx.calls.archived.some(([id, a]) => id === 'sess-chief' && a === true), 'old session archived')
    // Once: the fresh session has few messages.
    await endTurn(ctx, fresh, { messageId: '703' })
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '再看看' })
    assert.equal(topicOf(ctx, topic.id).chiefSessionId, fresh)
  } finally { ctx.cleanup() }
})

test('#181 D3b: message_count trigger bounds: 599 no, no count from the host no, chiefRotateOnMessageCount 0 off', async () => {
  for (const [label, config, hooks] of [
    ['599 < 600', {}, { messageCountOf: { 'sess-chief': 599 } }],
    ['host gives no count', {}, { noMessageCount: true }],
    ['switch 0', { chiefRotateOnMessageCount: 0 }, { messageCountOf: { 'sess-chief': 5000 } }],
  ]) {
    const ctx = setup(config)
    Object.assign(ctx.hooks, hooks)
    try {
      const topic = await idleTopic(ctx)
      await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续推进' })
      assert.equal(topicOf(ctx, topic.id).chiefSessionId, 'sess-chief', label)
    } finally { ctx.cleanup() }
  }
})

test('#181 D3c: chiefRotateOnWindowOverflow is OFF by default: input sum 314390 over 131072 does not rotate', async () => {
  const ctx = setup()
  ctx.hooks.limit = 131072
  try {
    const topic = await idleTopic(ctx)
    await endTurn(ctx, 'sess-chief', { input: 314390, messageId: '707' })
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续推进' })
    assert.equal(topicOf(ctx, topic.id).chiefSessionId, 'sess-chief', 'opt-in: unproven input_tokens meaning')
  } finally { ctx.cleanup() }
})

test('#181 D3d (opt-in): chiefRotateOnWindowOverflow true: input sum 314390 over a 131072 window rotates once', async () => {
  const ctx = setup({ chiefRotateOnWindowOverflow: true })
  ctx.hooks.limit = 131072
  try {
    const topic = await idleTopic(ctx)
    await endTurn(ctx, 'sess-chief', { input: 314390, messageId: '702' })
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续推进' })
    const fresh = topicOf(ctx, topic.id).chiefSessionId
    assert.notEqual(fresh, 'sess-chief')
    const input = ctx.calls.inputs.at(-1)
    assert.ok(input.includes(CHIEF_CARRY_PACK_HEADER) && input.includes('最后一轮输入合计 314390 tokens，已超过上下文窗口 131072'), input.slice(0, 200))
    assert.ok(systemTexts(ctx, topic.id).includes('上一轮输入合计 314390 tokens，已超过上下文窗口 131072，已换新会话继续；旧会话已归档。'))
    await endTurn(ctx, fresh, { input: 20000, messageId: '703' })
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '再看看' })
    assert.equal(topicOf(ctx, topic.id).chiefSessionId, fresh)
  } finally { ctx.cleanup() }
})

test('#181 D4: a per-call number above the window is dirty data: not stored, no rotation', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    await endTurn(ctx, 'sess-chief', { context: 150000, messageId: '704' })
    assert.equal(topicOf(ctx, topic.id).chiefContext.contextTokens, 0)
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续' })
    assert.equal(topicOf(ctx, topic.id).chiefSessionId, 'sess-chief')
  } finally { ctx.cleanup() }
})

test('#181 D5: a transcript too large to read rotates the next turn once', async () => {
  const ctx = setup()
  try {
    const topic = await idleTopic(ctx)
    ctx.hooks.messagesError = new Error('payload too large')
    await ctx.orch.syncChiefTranscriptDetailed(ctx.run, 1, 'default', topic.id, false)
    ctx.hooks.messagesError = null
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续推进' })
    const fresh = topicOf(ctx, topic.id).chiefSessionId
    assert.notEqual(fresh, 'sess-chief')
    const input = ctx.calls.inputs.at(-1)
    assert.ok(input.includes(CHIEF_CARRY_PACK_HEADER) && input.includes('记录已大到插件读不动'), input.slice(0, 160))
    assert.ok(systemTexts(ctx, topic.id).includes('旧总管会话的记录已大到插件读不动（回复无法同步到话题），已换新会话继续；旧会话已归档。'))
    await endTurn(ctx, fresh, { input: 5000, messageId: '705' })
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '再看看' })
    assert.equal(topicOf(ctx, topic.id).chiefSessionId, fresh)
  } finally { ctx.cleanup() }
})

test('#181 D6: switch off: chiefRotateOnOversizedTranscript false does not rotate; chiefRotateOnWindowOverflow false (explicit) neither', async () => {
  const a = setup({ chiefRotateOnOversizedTranscript: false })
  try {
    const topic = await idleTopic(a)
    a.hooks.messagesError = new Error('payload too large')
    await a.orch.syncChiefTranscriptDetailed(a.run, 1, 'default', topic.id, false)
    a.hooks.messagesError = null
    await a.orch.sendTopicMessage(a.run, { topicId: topic.id, text: '继续推进' })
    assert.equal(topicOf(a, topic.id).chiefSessionId, 'sess-chief')
  } finally { a.cleanup() }
  const b = setup({ chiefRotateOnWindowOverflow: false })
  b.hooks.limit = 131072
  try {
    const topic = await idleTopic(b)
    await endTurn(b, 'sess-chief', { input: 314390, messageId: '706' })
    await b.orch.sendTopicMessage(b.run, { topicId: topic.id, text: '继续推进' })
    assert.equal(topicOf(b, topic.id).chiefSessionId, 'sess-chief')
  } finally { b.cleanup() }
})

// ── E: building / reviewing stall wakes ────────────────────────────────────────────────────────────────

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()
function makeRepo(root) {
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  return repoPath
}

async function buildingCard(ctx, { phase = 'building', autopilot = true, working = false } = {}) {
  const { db, orch, run, root } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  const { project } = await orch.addProject(run, { name: 'P', repoPath: makeRepo(root), testCommand: 'true' })
  const { topic } = await orch.createTopic(run, { projectId: project.id, autopilot })
  const { todo } = await orch.createTodo(run, { projectId: project.id, topicId: topic.id, title: '构建卡', kind: 'feature' })
  ctx.sessions.set('sess-build', { id: 'sess-build', model: 'm-test', messages: [], is_running: working })
  db.updateTodo(1, 'default', todo.id, phase === 'reviewing'
    ? { phase, gateOwner: 'chief', gateKind: 'none', reviewSessionId: 'sess-build', reviewRunId: 'run-r', lastError: '测试门禁超时' }
    : { phase, gateOwner: 'chief', gateKind: 'none', buildSessionId: 'sess-build', lastError: '测试门禁超时' })
  if (!db.getActiveWatchesForTodo(1, 'default', todo.id).some(w => w.topicId === topic.id)) db.watchTodo(1, 'default', topic.id, todo.id, 'manager')
  ctx.sessions.set('sess-chief', { id: 'sess-chief', model: 'm-test', messages: [], is_running: false })
  db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sess-chief', isRunning: false })
  return { project, topic, todo: db.getTodo(1, 'default', todo.id) }
}

const stallWakes = ctx => ctx.calls.inputs.filter((t, i) => ctx.calls.sessions[i] === 'sess-chief' && t.includes('reason=stall_resweep'))

async function endChief(ctx) {
  ctx.sessions.get('sess-chief').is_running = false
  await ctx.orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: 'sess-chief' } }, ctx.run)
}

// The reconcile pass settles a finished worker run of an active card; these tests look at E alone.
async function sweepOnly(ctx) { return ctx.orch.sweepStalledWorkerCards(ctx.run) }

test('#181 E1: a building card idle 20 minutes, worker not working, Chief idle: one wake per window, bounded', async () => {
  const ctx = setup({ chiefBuildingResweepMinutes: 15 })
  try {
    const made = await buildingCard(ctx)
    const t0 = ctx.hooks.now
    ctx.hooks.now = t0 + 14 * MIN
    await sweepOnly(ctx)
    assert.equal(stallWakes(ctx).length, 0, 'not before 15 minutes')
    ctx.hooks.now = t0 + 20 * MIN
    await sweepOnly(ctx)
    assert.equal(stallWakes(ctx).length, 1)
    const prompt = stallWakes(ctx)[0]
    assert.ok(prompt.includes('phase=building') && prompt.includes('Last error: 测试门禁超时') && prompt.includes('build session is not working'), prompt)
    await sweepOnly(ctx)
    assert.equal(stallWakes(ctx).length, 1, 'idempotent in the window')
    const card = ctx.db.getTodo(1, 'default', made.todo.id)
    assert.equal(card.phase, 'building', 'no phase written')
    assert.ok((card.timeline || []).some(e => String(e.event).includes('停滞重扫') && String(e.event).includes('第 1/2 次')))
    assert.ok(systemTexts(ctx, made.topic.id).some(t => t.includes('停滞重扫') && t.includes('最近错误：测试门禁超时')))
    await endChief(ctx)
    ctx.hooks.now = t0 + 36 * MIN
    await sweepOnly(ctx)
    assert.equal(stallWakes(ctx).length, 2)
    await endChief(ctx)
    ctx.hooks.now = t0 + 90 * MIN
    await sweepOnly(ctx)
    assert.equal(stallWakes(ctx).length, 2, 'stopped after chiefGateResweepMax (2)')
  } finally { ctx.cleanup() }
})

test('#181 E2: a worker session that still works (host says so, or a recent event) is not woken for', async () => {
  const ctx = setup({ chiefBuildingResweepMinutes: 15 })
  try {
    await buildingCard(ctx, { working: true })
    ctx.hooks.now += 20 * MIN
    await sweepOnly(ctx)
    assert.equal(stallWakes(ctx).length, 0, 'host says working')
    ctx.sessions.get('sess-build').is_running = false
    await ctx.orch.handleHostEvent({ type: 'chat.tool.started', data: { session_id: 'sess-build', name: 'terminal' } }, ctx.run)
    ctx.hooks.now += 5 * MIN
    await sweepOnly(ctx)
    assert.equal(stallWakes(ctx).length, 0, 'event 5 minutes ago')
  } finally { ctx.cleanup() }
})

test('#181 E3: chiefBuildingResweepMinutes 0 never sweeps; a reviewing card is covered too', async () => {
  const off = setup({ chiefBuildingResweepMinutes: 0 })
  try {
    await buildingCard(off)
    off.hooks.now += 3 * 60 * MIN
    await sweepOnly(off)
    await off.orch.reconcileActiveRuns(off.run)
    assert.equal(stallWakes(off).length, 0)
  } finally { off.cleanup() }
  const rv = setup({ chiefBuildingResweepMinutes: 15 })
  try {
    await buildingCard(rv, { phase: 'reviewing' })
    rv.hooks.now += 20 * MIN
    await sweepOnly(rv)
    assert.equal(stallWakes(rv).length, 1)
    assert.ok(stallWakes(rv)[0].includes('run_review'))
  } finally { rv.cleanup() }
})

test('#181 E4: a topic without AUTO is not swept', async () => {
  const ctx = setup({ chiefBuildingResweepMinutes: 15 })
  try {
    await buildingCard(ctx, { autopilot: false })
    ctx.hooks.now += 20 * MIN
    await sweepOnly(ctx)
    assert.equal(stallWakes(ctx).length, 0)
  } finally { ctx.cleanup() }
})
