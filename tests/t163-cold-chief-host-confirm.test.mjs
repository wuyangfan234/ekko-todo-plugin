// Todo #163: a CLI / external-channel Chief whose very first tool call of a turn is set_topic_project was refused
// (CALLER_AMBIGUOUS): activeChiefRuns is filled only by host chat events, which reach the plugin after the MCP call.
// The active-run tier now also takes the host's own answer: when the memory table has no valid entry for the
// declared topic's chiefSessionId, the plugin asks the host (sessions.connect -> resumed.isWorking) whether that
// session is running. Only a known `true` counts; everything else keeps the refusal. Every boundary stays:
//   1  memory empty + host says running + own topic declared            -> accepted (tier active-run)
//   2  second call inside the cache window                              -> no second host query
//   3  memory empty + host says NOT running                             -> refused
//   4  host says running, topic archived                                -> refused
//   5  host says running, topic.isRunning false                         -> refused
//   6  host says running, declared topic of another user / profile      -> refused
//   7  declared topic is no candidate (unknown id / no Chief session)    -> refused
//   8  declared topic's Chief holds a tool_call wrapper: #201 takes the host's answer here too -> accepted when
//      the host says running, refused when it says not running
//   9  host cannot answer (no connect, real-Studio GET without a flag)   -> refused (fail-closed)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { registerMcpTools } from '../src/server/mcp-tools.mjs'

function initRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, stdio: 'ignore' })
  git('init', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test User')
  writeFileSync(join(repoDir, 'app.txt'), 'ok\n', 'utf8')
  git('add', '.')
  git('commit', '-m', 'init')
}

// hostMode: 'socket' (connect answers resumed.isWorking), 'unsupported' (no connect; GET without a running flag,
// the shape of the real Studio GET /api/studio/sessions/:id), 'silent' (connect never answers).
async function setup({ hostMode = 'socket' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t163-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, { maxConcurrentBuilds: 4 })
  const orch = createOrchestrator({ db, dataDir, config: { maxConcurrentBuilds: 4 }, log: { warn() {}, info() {} } })
  const working = new Map()
  const probes = { connect: 0, get: 0 }
  const sessions = {
    async create(body) { return { session: { id: `s-${Math.random()}`, title: body?.title } } },
    async setWorkspace() { return { ok: true } },
    async setModel() { return { ok: true } },
    async get(sid) { probes.get += 1; return { session: { id: sid, ended_at: null } } },
    async run() { return { run_id: 'r' } },
    async stop() {},
    async messages() { return { messages: [] } },
  }
  if (hostMode === 'socket') {
    sessions.connect = async (sid, cb) => {
      probes.connect += 1
      setTimeout(() => cb({ event: 'resumed', isWorking: Boolean(working.get(sid)), runStartedAt: Date.now() }), 2)
      return { close() {} }
    }
  } else if (hostMode === 'silent') {
    sessions.connect = async () => { probes.connect += 1; return { close() {} } }
  }
  const host = {
    agents: { async list() { return { agents: [{ id: 'hermes', name: 'Hermes', status: { installed: true }, modes: ['scoped'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions,
  }
  const makeRun = (identity = { userId: 1, profile: 'default', surface: 'mcp' }) => ({ identity, host, messages: { emit() {} } })
  const run = makeRun()
  const tools = new Map()
  registerMcpTools({ extensions: { tools: { register(def) { tools.set(def.name, def); return () => {} } } } }, { db, orchestrator: orch })
  const call = async (name, input, runCtx = run) => tools.get(name).execute(input, runCtx)
  const repoPath = join(root, 'alpha')
  initRepo(repoPath)
  const alpha = (await orch.addProject(run, { name: 'alpha', repoPath })).project
  // A Chief topic as the user found it: chief_session_id = the CLI session, is_running = 1, archived = 0,
  // and no host chat event delivered yet (activeChiefRuns empty).
  const chiefTopic = async (sessionId, { userId = 1, profile = 'default', running = true, title = 'CLI 话题' } = {}) => {
    const runCtx = makeRun({ userId, profile, surface: 'mcp' })
    if (userId !== 1 || profile !== 'default') {
      db.getSettings(userId, profile)
    }
    const { topic } = await orch.createTopic(runCtx, { title })
    db.updateTopic(userId, profile, topic.id, { chiefSessionId: sessionId, isRunning: running })
    return db.getTopic(userId, profile, topic.id)
  }
  const hostEvent = (type, sessionId, data = {}) => orch.handleHostEvent({ type, subject: { session_id: sessionId }, data }, run)
  const topicOf = (id, uid = 1, prof = 'default') => db.getTopic(uid, prof, id)
  return {
    db, orch, run, makeRun, call, alpha, working, probes, chiefTopic, hostEvent, topicOf,
    cleanup: () => { try { db.close() } catch {}; rmSync(root, { recursive: true, force: true }) },
  }
}

test('#163-1: cold turn (activeChiefRuns empty) + host says the Chief session is running + own topic -> accepted', async () => {
  const ctx = await setup()
  try {
    const { call, alpha, working, probes, chiefTopic, topicOf, orch, run } = ctx
    const topic = await chiefTopic('sess-cli-cold')
    working.set('sess-cli-cold', true)
    // Before the call nothing in memory: the synchronous resolver alone falls to tier none.
    const before = orch.resolveChiefCaller(run, 'set_topic_project', topic.id, { allowActiveRunDeclaration: true })
    assert.equal(before.tier, 'none')
    const res = await call('set_topic_project', { topic_id: topic.id, project_id: alpha.id })
    assert.equal(res.ok, true, `actual: ${JSON.stringify({ ok: res.ok, error: res.error, content: res.content })}`)
    assert.deepEqual(res.data, { topicId: topic.id, projectId: alpha.id, previousProjectId: '', changed: true })
    assert.equal(topicOf(topic.id).projectId, alpha.id)
    assert.equal(probes.connect, 1)
  } finally { ctx.cleanup() }
})

test('#163-2: a second call inside the cache window asks the host no second time', async () => {
  const ctx = await setup()
  try {
    const { call, alpha, working, probes, chiefTopic } = ctx
    const topic = await chiefTopic('sess-cli-cache')
    working.set('sess-cli-cache', true)
    const first = await call('set_topic_project', { topic_id: topic.id, project_id: alpha.id })
    assert.equal(first.ok, true, first.content)
    assert.equal(probes.connect, 1)
    const second = await call('set_topic_project', { topic_id: topic.id, project_id: alpha.id })
    assert.equal(second.ok, true, second.content)
    assert.equal(second.data.changed, false)
    assert.equal(probes.connect, 1, 'cache hit: no second host query')
    assert.equal(probes.get, 0)
  } finally { ctx.cleanup() }
})

test('#163-2b: warm path (memory table already has the run) asks the host nothing', async () => {
  const ctx = await setup()
  try {
    const { call, alpha, probes, chiefTopic, hostEvent } = ctx
    const topic = await chiefTopic('sess-cli-warm')
    await hostEvent('chat.run.started', 'sess-cli-warm')
    const res = await call('set_topic_project', { topic_id: topic.id, project_id: alpha.id })
    assert.equal(res.ok, true, res.content)
    assert.equal(probes.connect + probes.get, 0)
  } finally { ctx.cleanup() }
})

test('#163-3: memory empty + host says NOT running -> refused, text says the host said so', async () => {
  const ctx = await setup()
  try {
    const { call, alpha, working, chiefTopic, topicOf } = ctx
    const topic = await chiefTopic('sess-cli-idle')
    working.set('sess-cli-idle', false)
    const res = await call('set_topic_project', { topic_id: topic.id, project_id: alpha.id })
    assert.equal(res.ok, true)
    assert.equal(res.error, 'CALLER_AMBIGUOUS')
    assert.match(res.content, /宿主核实：该话题的总管会话 sess-cli-idle 当前没有在运行/)
    assert.equal(topicOf(topic.id).projectId, '')
  } finally { ctx.cleanup() }
})

test('#163-4: host says running but the topic is archived -> refused', async () => {
  const ctx = await setup()
  try {
    const { call, alpha, working, chiefTopic, topicOf, db } = ctx
    const topic = await chiefTopic('sess-cli-arch')
    db.updateTopic(1, 'default', topic.id, { archived: true })
    working.set('sess-cli-arch', true)
    const res = await call('set_topic_project', { topic_id: topic.id, project_id: alpha.id })
    assert.equal(res.ok, true, res.content)
    assert.equal(res.error, 'CALLER_AMBIGUOUS')
    assert.match(res.content, /已归档/)
    assert.equal(topicOf(topic.id).projectId, '')
  } finally { ctx.cleanup() }
})

test('#163-5: host says running but topic.isRunning is false -> refused', async () => {
  const ctx = await setup()
  try {
    const { call, alpha, working, chiefTopic, topicOf } = ctx
    const topic = await chiefTopic('sess-cli-notrun', { running: false })
    working.set('sess-cli-notrun', true)
    const res = await call('set_topic_project', { topic_id: topic.id, project_id: alpha.id })
    assert.equal(res.ok, true, res.content)
    assert.equal(res.error, 'CALLER_AMBIGUOUS')
    assert.match(res.content, /未标记为运行中/)
    assert.equal(topicOf(topic.id).projectId, '')
  } finally { ctx.cleanup() }
})

test('#163-6: host says running but the declared topic belongs to another user / profile -> refused', async () => {
  const ctx = await setup()
  try {
    const { call, alpha, working, chiefTopic, topicOf, makeRun } = ctx
    const topic = await chiefTopic('sess-cli-u1')
    working.set('sess-cli-u1', true)
    const crossUser = await call('set_topic_project', { topic_id: topic.id, project_id: alpha.id }, makeRun({ userId: 2, profile: 'default', surface: 'mcp' }))
    assert.equal(crossUser.ok, true, crossUser.content)
    assert.equal(crossUser.error, 'CALLER_AMBIGUOUS')
    const crossProfile = await call('set_topic_project', { topic_id: topic.id, project_id: alpha.id }, makeRun({ userId: 1, profile: 'other', surface: 'mcp' }))
    assert.equal(crossProfile.ok, true, crossProfile.content)
    assert.equal(crossProfile.error, 'CALLER_AMBIGUOUS')
    assert.equal(topicOf(topic.id).projectId, '')
  } finally { ctx.cleanup() }
})

test('#163-7: declared topic is no candidate (unknown id, topic without a Chief session) -> refused', async () => {
  const ctx = await setup()
  try {
    const { call, alpha, working, chiefTopic, orch, run, topicOf, hostEvent } = ctx
    await chiefTopic('sess-cli-real')
    working.set('sess-cli-real', true)
    // Another Chief really runs (memory has it), so the active-run tier has a candidate that is not the declared one.
    await hostEvent('chat.run.started', 'sess-cli-real')
    const unknown = await call('set_topic_project', { topic_id: 'topic-nope', project_id: alpha.id })
    assert.equal(unknown.ok, true, unknown.content)
    assert.equal(unknown.error, 'CALLER_AMBIGUOUS')
    const { topic: plain } = await orch.createTopic(run, { title: '无总管话题' })
    const noChief = await call('set_topic_project', { topic_id: plain.id, project_id: alpha.id })
    assert.equal(noChief.ok, true, noChief.content)
    assert.equal(noChief.error, 'CALLER_AMBIGUOUS')
    assert.equal(topicOf(plain.id).projectId, '')
  } finally { ctx.cleanup() }
})

test('#163-8 / #201: declared topic Chief holds a tool_call wrapper -> the host decides: running accepted, not running refused', async () => {
  const ctx = await setup()
  try {
    const { call, alpha, working, chiefTopic, hostEvent, topicOf, probes } = ctx
    const idle = await chiefTopic('sess-cli-wrap-idle', { title: '包装·宿主说没在跑' })
    working.set('sess-cli-wrap-idle', false)
    await hostEvent('chat.tool.started', 'sess-cli-wrap-idle', { name: 'tool_call' })
    const refused = await call('set_topic_project', { topic_id: idle.id, project_id: alpha.id })
    assert.equal(refused.ok, true, refused.content)
    assert.deepEqual(refused.data, { refused: true, code: 'CALLER_AMBIGUOUS' })
    assert.match(refused.content, /^\[CALLER_AMBIGUOUS\] /)
    assert.match(refused.content, /tool_call 包装/)
    assert.match(refused.content, /宿主核实：该话题的总管会话 sess-cli-wrap-idle 当前没有在运行/)
    assert.equal(topicOf(idle.id).projectId, '')
    // The same shape, the host says running: the declaration is believed (tier host-confirmed).
    const topic = await chiefTopic('sess-cli-wrap')
    working.set('sess-cli-wrap', true)
    await hostEvent('chat.tool.started', 'sess-cli-wrap', { name: 'tool_call' })
    const before = probes.connect
    const res = await call('set_topic_project', { topic_id: topic.id, project_id: alpha.id })
    assert.equal(res.ok, true, res.content)
    assert.equal(res.data?.refused, undefined, res.content)
    assert.equal(res.data.changed, true)
    assert.equal(topicOf(topic.id).projectId, alpha.id)
    assert.equal(probes.connect - before, 1, 'asked once')
  } finally { ctx.cleanup() }
})

test('#163-9: host cannot answer (no connect; GET without a running flag) -> refused, text says it could not be verified', async () => {
  const ctx = await setup({ hostMode: 'unsupported' })
  try {
    const { call, alpha, working, chiefTopic, topicOf, probes } = ctx
    const topic = await chiefTopic('sess-cli-nohost')
    working.set('sess-cli-nohost', true)
    const res = await call('set_topic_project', { topic_id: topic.id, project_id: alpha.id })
    assert.equal(res.ok, true, res.content)
    assert.equal(res.error, 'CALLER_AMBIGUOUS')
    assert.match(res.content, /宿主未能答复/)
    assert.equal(topicOf(topic.id).projectId, '')
    assert.equal(probes.get, 1)
  } finally { ctx.cleanup() }
})

test('#163-9b: host connect never answers -> refused within the probe deadline (fail-closed)', async () => {
  const ctx = await setup({ hostMode: 'silent' })
  try {
    const { call, alpha, chiefTopic, topicOf } = ctx
    const topic = await chiefTopic('sess-cli-silent')
    const t0 = Date.now()
    const res = await call('set_topic_project', { topic_id: topic.id, project_id: alpha.id })
    const took = Date.now() - t0
    assert.equal(res.ok, true, res.content)
    assert.equal(res.error, 'CALLER_AMBIGUOUS')
    assert.match(res.content, /宿主未能答复/)
    assert.ok(took < 3000, `probe bounded, took ${took}ms`)
    assert.equal(topicOf(topic.id).projectId, '')
  } finally { ctx.cleanup() }
})

test('#163-10: read-only tools keep their synchronous resolver and never ask the host', async () => {
  const ctx = await setup()
  try {
    const { call, working, chiefTopic, probes } = ctx
    await chiefTopic('sess-cli-ro')
    working.set('sess-cli-ro', true)
    await call('list_todos', {})
    assert.equal(probes.connect + probes.get, 0)
  } finally { ctx.cleanup() }
})
