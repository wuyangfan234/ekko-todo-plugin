// #158: the Chief of topic-3308cc30 was "interrupted" five times. Evidence (host state.db + server.log + topic
// messages): every interruption fell in the same second as a Chief `terminal` call `sleep 20–55`, followed by the
// plugin's own notice「已自动结束大总管的轮询等待」and a host `[chat-run-socket][abort]` for the session — the
// busy-poll guard called sessions.stop. Not an HTTP / RPC timeout.
//
// Locked here:
//   R  a bounded sleep (≤ 120 s in total) no longer stops the turn; an unbounded / long wait still does, and
//      that stop is recorded as `run aborted` (stage=stream, cause=plugin-stop) with sessionId/runId/topicId.
//   1  a launch whose calling handle ends while sessions.run is in flight is the third state "detached":
//      no throw, topic stays running, notice to the user, `run aborted` with the three ids.
//   2  sessions.run aborted after 5 s while the host run goes on: the probe with the ended handle answers
//      working (host-event evidence), and nothing is dispatched twice.
//   2' counter-case: an ended handle without any host event still answers not-working (#64 kept).
//   3  a detached launch the host never confirms is resolved without loss (bubble keeps a reason; a wake
//      goes back to the queue).
//   5  an RPC that ends with an abort is recorded with the RPC name and topic / session.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { withAbortRecord } from '../src/server/rpc-handlers.mjs'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const abortedError = () => new Error('This operation was aborted')

function setup(config = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t158-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const logs = []
  const log = {
    warn(msg, data) { logs.push({ level: 'warn', msg, data }) },
    info(msg, data) { logs.push({ level: 'info', msg, data }) },
    error(msg, data) { logs.push({ level: 'error', msg, data }) },
  }
  const orch = createOrchestrator({ db, dataDir, config, log, settleDelaysMs: [0, 0, 0, 0] })
  let seq = 0
  const sessions = new Map()
  const calls = { run: 0, stop: [] }
  // runImpl(session, id, input) may replace the default run behaviour.
  const hooks = { runImpl: null }
  const host = {
    agents: { async list() { return { agents: [{ id: 'hermes', name: 'Hermes', status: { installed: true }, modes: ['scoped'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '标题' } } },
    async request() { return null },
    sessions: {
      async create(input) { const id = `sess-${++seq}`; sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input, options) {
        calls.run += 1
        const s = sessions.get(id)
        if (hooks.runImpl) return hooks.runImpl(s, id, input, options)
        if (s) s.is_running = true
        return { run_id: `run-${++seq}` }
      },
      async stop(id) { calls.stop.push(id); const s = sessions.get(id); if (s) s.is_running = false; return { ok: true } },
      async get(id) { const s = sessions.get(id); return s ? { session: { ...s }, is_running: s.is_running } : null },
      async messages(id, opts = {}) { const list = sessions.get(id)?.messages || []; return { messages: opts.limit ? list.slice(-opts.limit) : list } },
    },
  }
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {}, notify() {} } }
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { root, db, orch, run, host, sessions, calls, hooks, logs, cleanup }
}

function makeRepo(root) {
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  const g = (...a) => execFileSync('git', a, { cwd: repoPath, stdio: 'pipe' }).toString().trim()
  g('init', '-b', 'main'); g('config', 'user.name', 'T'); g('config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); g('add', '.'); g('commit', '-m', 'init')
  return repoPath
}

async function topicWithChief(ctx, { pendingTodo = true } = {}) {
  const { db, orch, run, root, sessions } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  const { project } = await orch.addProject(run, { name: 'DemoApp', repoPath: makeRepo(root) })
  const { topic } = await orch.createTopic(run, { projectId: project.id })
  let todo = null
  if (pendingTodo) todo = (await orch.createTodo(run, { projectId: project.id, topicId: topic.id, title: '#21 修复门禁' })).todo
  sessions.set('sess-chief', { id: 'sess-chief', is_running: true, messages: [] })
  db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sess-chief', isRunning: true, activeRunId: 'run-live-1' })
  return { project, topic, todo }
}

const chiefCalls = (ctx, command) => {
  ctx.sessions.get('sess-chief').messages = [{ role: 'assistant', content: '', tool_calls: [{ id: `c-${Math.random()}`, function: { name: 'terminal', arguments: JSON.stringify({ command }) } }] }]
}
const toolStarted = { type: 'chat.tool.started', subject: { session_id: 'sess-chief' }, summary: { tool_name: 'terminal' } }
const abortLogs = ctx => ctx.logs.filter(l => /^run aborted:/.test(l.msg))

/* ── R: the real cause ─────────────────────────────────────────────────────────────────────────────────── */

test('#158 R: a bounded `sleep 55` of the Chief (pending card, production settings) no longer stops the turn', async () => {
  const ctx = setup()
  try {
    const { topic } = await topicWithChief(ctx)
    // The exact commands of topic-3308cc30 (host state.db, session 157a0c32…).
    for (const command of ['sleep 55; date +%H:%M:%S', 'sleep 55; echo waited', 'sleep 40; date +%H:%M:%S; cd /x && git log --oneline -1 main', 'sleep 20; echo ok', 'sleep 50; date +%H:%M:%S']) {
      chiefCalls(ctx, command)
      await ctx.orch.handleHostEvent({ ...toolStarted, identity: { runId: 'run-live-1' } }, ctx.run)
    }
    const t = ctx.db.getTopic(1, 'default', topic.id)
    console.log(`[R] stopped=${JSON.stringify(ctx.calls.stop)} isRunning=${t.isRunning} pollNotices=${t.messages.filter(m => /轮询等待/.test(m.text)).length}`)
    assert.deepEqual(ctx.calls.stop, [], 'no sessions.stop for a bounded sleep')
    assert.equal(t.isRunning, true, 'the turn keeps running')
    assert.ok(!t.messages.some(m => /已自动结束大总管的轮询等待/.test(m.text)), 'no "poll ended" notice')
  } finally { ctx.cleanup() }
})

test('#158 R+3: an unbounded wait is still stopped, and that stop is logged as `run aborted` with sessionId/runId/topicId', async () => {
  const ctx = setup()
  try {
    const { topic } = await topicWithChief(ctx)
    chiefCalls(ctx, 'while true; do git log -1; sleep 5; done')
    await ctx.orch.handleHostEvent({ ...toolStarted, identity: { runId: 'run-live-1' } }, ctx.run)
    assert.deepEqual(ctx.calls.stop, ['sess-chief'])
    const rows = abortLogs(ctx)
    console.log(`[R+3] log=${JSON.stringify(rows.at(-1))}`)
    assert.equal(rows.length, 1)
    const { msg, data } = rows[0]
    assert.equal(data.stage, 'stream')
    assert.equal(data.cause, 'plugin-stop')
    assert.equal(data.sessionId, 'sess-chief')
    assert.equal(data.runId, 'run-live-1')
    assert.equal(data.topicId, topic.id)
    assert.equal(typeof data.elapsedMs, 'number')
    // The host server log keeps only the text: the ids are in it too.
    assert.match(msg, new RegExp(`topicId=${topic.id} sessionId=sess-chief runId=run-live-1`))
    const recent = ctx.orch.listRecentAborts(ctx.run)
    assert.equal(recent[0].topicId, topic.id)
    assert.equal(recent[0].cause, 'plugin-stop')
    const report = await ctx.orch.getHostCapabilities(ctx.run)
    assert.equal(report.recentAborts[0].stage, 'stream', 'Settings › 运行环境 reads it from get-host-capabilities')
    assert.equal(report.recentAborts[0].runId, 'run-live-1')
  } finally { ctx.cleanup() }
})

/* ── 1: abort while sessions.run is in flight → third state ────────────────────────────────────────────── */

test('#158 1: a Chief send whose calling handle ends while sessions.run is in flight is "detached", not failed', async () => {
  const ctx = setup()
  try {
    const { topic } = await topicWithChief(ctx, { pendingTodo: false })
    ctx.db.updateTopic(1, 'default', topic.id, { isRunning: false, activeRunId: '' })
    ctx.sessions.get('sess-chief').is_running = false
    const controller = new AbortController()
    const scoped = { ...ctx.run, signal: controller.signal }
    ctx.hooks.runImpl = async s => {
      // The request reached the host and the run starts there; then the plugin call ends before the answer.
      s.is_running = true
      await ctx.orch.handleHostEvent({ type: 'chat.run.started', data: { session_id: 'sess-chief', run_id: 'run-host-9' } }, ctx.run)
      controller.abort()
      throw abortedError()
    }
    let thrown = null
    try { await ctx.orch.sendTopicMessage(scoped, { topicId: topic.id, text: '继续推进 demoapp' }) } catch (err) { thrown = err }
    const t = ctx.db.getTopic(1, 'default', topic.id)
    const rows = abortLogs(ctx)
    console.log(`[1] thrown=${thrown?.code || thrown?.message || 'none'} isRunning=${t.isRunning} lastError=${JSON.stringify(t.lastError)} log=${JSON.stringify(rows.at(-1)?.data)}`)
    assert.equal(thrown, null, 'not a terminal failure: nothing is thrown')
    assert.equal(t.isRunning, true, 'the topic keeps running')
    assert.ok(!t.lastError, 'no launch failure written')
    assert.ok(t.messages.some(m => m.kind === 'system' && /启动请求已断开/.test(m.text)), 'the user reads "request cut off, may still run"')
    assert.ok(t.messages.some(m => m.kind === 'human' && /继续推进 demoapp/.test(m.text) && !m.sendError), 'the message is kept, no send error')
    assert.equal(ctx.calls.run, 1)
    const launch = rows.find(r => r.data.stage === 'launch')
    assert.ok(launch, '`run aborted` stage=launch logged')
    assert.equal(launch.data.cause, 'client-abort')
    assert.equal(launch.data.sessionId, 'sess-chief')
    assert.equal(launch.data.topicId, topic.id)
    assert.equal(launch.data.runId, 'run-host-9', 'the run id comes from the host event')
  } finally { ctx.cleanup() }
})

test('#158 1 (kept #64 E): a handle that had already ended before the request still throws HOST_CALL_ENDED', async () => {
  const ctx = setup()
  try {
    const c = new AbortController(); c.abort()
    const run = { identity: { userId: 1, profile: 'default' }, signal: c.signal, host: { sessions: { async run() { throw abortedError() } } } }
    let thrown = null
    try { await ctx.orch.launchSessionRun(run, 'sid', 'hi', { wait: false }, { topicId: 'topic-x', detachOnAbort: true }) } catch (err) { thrown = err }
    assert.equal(thrown?.code, 'HOST_CALL_ENDED', 'nothing was sent: not detached')
  } finally { ctx.cleanup() }
})

/* ── 2: run aborted after 5 s while the host run goes on ───────────────────────────────────────────────── */

test('#158 2: sessions.run aborted after 5 s while the host run goes on: the ended-handle probe answers working and nothing is dispatched twice', { timeout: 20000 }, async () => {
  const ctx = setup()
  try {
    const { topic } = await topicWithChief(ctx, { pendingTodo: false })
    ctx.db.updateTopic(1, 'default', topic.id, { isRunning: false, activeRunId: '' })
    ctx.sessions.get('sess-chief').is_running = false
    const controller = new AbortController()
    const scoped = { ...ctx.run, signal: controller.signal }
    ctx.hooks.runImpl = async s => {
      s.is_running = true
      await ctx.orch.handleHostEvent({ type: 'chat.run.started', data: { session_id: 'sess-chief', run_id: 'run-long' } }, ctx.run)
      // A long terminal call keeps the host busy; the starting call ends after 5 s.
      await ctx.orch.handleHostEvent({ ...toolStarted }, ctx.run)
      await sleep(5000)
      controller.abort()
      throw abortedError()
    }
    const started = Date.now()
    await ctx.orch.sendTopicMessage(scoped, { topicId: topic.id, text: '跑一下门禁' })
    assert.ok(Date.now() - started >= 4900)
    // The probe with the ended handle, called directly.
    const probe = await ctx.orch.probeSessionWorking(scoped, 'sess-chief', { timeoutMs: 300 })
    console.log(`[2] probe=${JSON.stringify(probe)}`)
    assert.equal(probe.handleEnded, true)
    assert.equal(probe.isWorking, true, 'host events say the session is working')
    assert.equal(probe.evidence, 'host-events')
    // Another message on the same ended handle is queued, not launched a second time.
    await ctx.orch.sendTopicMessage(scoped, { topicId: topic.id, text: '再补一句' }).catch(() => {})
    // And a reconcile tick with a fresh handle sees the host run and keeps it.
    await ctx.orch.reconcileActiveRuns(ctx.run)
    const t = ctx.db.getTopic(1, 'default', topic.id)
    console.log(`[2] runs=${ctx.calls.run} isRunning=${t.isRunning} queue=${ctx.db.listTopicQueue(1, 'default', topic.id).length}`)
    assert.equal(ctx.calls.run, 1, 'no duplicate dispatch')
    assert.equal(t.isRunning, true)
    assert.ok(!t.lastError)
  } finally { ctx.cleanup() }
})

test('#158 2\': an ended handle with no host event of the session still answers not-working (#64 not reopened)', async () => {
  const ctx = setup()
  try {
    const c = new AbortController(); c.abort()
    const run = { identity: { userId: 1, profile: 'default' }, signal: c.signal, host: { sessions: { async get() { return { is_running: true } } } } }
    const probe = await ctx.orch.probeSessionWorking(run, 'sid-silent', { timeoutMs: 300 })
    console.log(`[2'] probe=${JSON.stringify(probe)}`)
    assert.equal(probe.handleEnded, true)
    assert.equal(probe.isWorking, false)
    assert.equal(probe.known, false)
    const rec = ctx.orch.listRecentAborts(run)
    assert.equal(rec[0]?.stage, 'probe')
    assert.equal(rec[0]?.sessionId, 'sid-silent')
  } finally { ctx.cleanup() }
})

/* ── 3: a detached launch the host never confirms ──────────────────────────────────────────────────────── */

test('#158 3: a detached send the host never confirms keeps the message with a reason on it (nothing lost)', async () => {
  const ctx = setup({ detachedLaunchGraceMs: 0 })
  try {
    const { topic } = await topicWithChief(ctx, { pendingTodo: false })
    ctx.db.updateTopic(1, 'default', topic.id, { isRunning: false, activeRunId: '' })
    ctx.sessions.get('sess-chief').is_running = false
    const controller = new AbortController()
    const scoped = { ...ctx.run, signal: controller.signal }
    // The request is cut off and the host never starts the run (no event).
    ctx.hooks.runImpl = async () => { controller.abort(); throw abortedError() }
    await ctx.orch.sendTopicMessage(scoped, { topicId: topic.id, text: '这条没送到' })
    assert.equal(ctx.db.getTopic(1, 'default', topic.id).isRunning, true, 'third state first')
    ctx.hooks.runImpl = null
    // Fresh handle: the session is idle and said nothing since → resolved, the user's bubble carries a reason.
    await ctx.orch.reconcileActiveRuns(ctx.run)
    const t = ctx.db.getTopic(1, 'default', topic.id)
    const bubble = t.messages.find(m => m.kind === 'human' && /这条没送到/.test(m.text))
    console.log(`[3] isRunning=${t.isRunning} sendError=${JSON.stringify(bubble?.sendError)}`)
    assert.ok(bubble, 'the message is still there')
    assert.match(String(bubble.sendError || ''), /没有确认收到/)
    assert.ok(ctx.logs.some(l => /Detached Chief launch was not confirmed/.test(l.msg) && l.data?.topicId === topic.id))
  } finally { ctx.cleanup() }
})

/* ── 5: RPC aborts carry the ids the host log lacks ────────────────────────────────────────────────────── */

test('#158 5: an RPC ended by an abort is recorded with its name, topic and session; the error is rethrown unchanged', async () => {
  const ctx = setup()
  try {
    const { topic } = await topicWithChief(ctx, { pendingTodo: false })
    const c = new AbortController()
    const run = { ...ctx.run, signal: c.signal }
    const original = abortedError()
    const handler = withAbortRecord(ctx.orch, 'send-topic-message', async () => { c.abort(); throw original })
    let thrown = null
    try { await handler({ topicId: topic.id, text: 'x' }, run) } catch (err) { thrown = err }
    assert.equal(thrown, original)
    const row = abortLogs(ctx).at(-1)
    console.log(`[5] ${row?.msg}`)
    assert.equal(row.data.stage, 'rpc')
    assert.equal(row.data.rpc, 'send-topic-message')
    assert.equal(row.data.topicId, topic.id)
    assert.equal(row.data.sessionId, 'sess-chief')
    // A plain business error is not an abort.
    const plain = withAbortRecord(ctx.orch, 'create-todo', async () => { throw new Error('标题不能为空') })
    await plain({ topicId: topic.id }, ctx.run).catch(() => {})
    assert.equal(abortLogs(ctx).length, 1)
  } finally { ctx.cleanup() }
})
