// Todo #141: Studio host compatibility fixes & read-only host capabilities self-check.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { assertContracts, validateModel } from '../sdk/harness/contracts.mjs'
import { apply } from '../src/server/index.mjs'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import {
  buildHostCapabilitiesReport,
  extractHostList,
  invokeHostSession,
  runHostStartupCheck,
} from '../src/server/host-compat.mjs'
import { fetchHostSessionTracePages } from '../src/server/session-trace.mjs'
import { generateTopicTitleWithModel } from '../src/server/title-generator.mjs'
import { buildStudioUploadHeaders } from '../src/client/local-files.js'
import { loadClient, cleanupClient, mountElement, pkgRoot } from './helpers/mini-dom.mjs'

const tempDirs = []
after(() => {
  cleanupClient()
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

function makeWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t141-'))
  tempDirs.push(root)
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir)
  const orch = createOrchestrator({ db, dataDir, config: {}, log: { info() {}, warn() {}, error() {} }, pluginVersion: '0.9.86' })
  return { root, dataDir, db, orch }
}

const contract = assertContracts(JSON.parse(readFileSync(join(pkgRoot, 'contracts/plugin.json'), 'utf8')))
const AI_SLOP_RE = /智能|无缝|一键|赋能|生态/

/* ---------- Fix #1: Guarded host.sessions.* calls (never throw raw TypeError) ---------- */

test('#141 fix 1a: getTopicContext degrades cleanly when host omits sessions.get', async () => {
  const { db, orch } = makeWorkspace()
  const run = { identity: { userId: 1, profile: 'default' }, host: { sessions: {} }, messages: { emit() {} } }
  const topic = db.createTopic(1, 'default', { title: '缺 sessions.get 话题' })
  db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sid-no-get' })

  const ctxRes = await orch.getTopicContext(run, { topicId: topic.id })
  assert.equal(ctxRes.topicId, topic.id)
  assert.equal(ctxRes.sessionId, 'sid-no-get')
  assert.equal(ctxRes.commandChannel, 'unknown')
  assert.match(ctxRes.reason, /sessions\.get/)
})

test('#141 fix 1b: sendTopicMessage degrades when optional setWorkspace/setModel missing, and explains clearly when create/run missing', async () => {
  const { db, orch } = makeWorkspace()
  const topic = db.createTopic(1, 'default', { title: '最小宿主话题' })

  // Host provides create + run only (no setWorkspace, no setModel, no stop, no messages)
  const runCalls = []
  const minimalHost = {
    sessions: {
      async create() { return { id: 'sid-min-1' } },
      async run(sid, input, opts) { runCalls.push({ sid, input, opts }); return { run_id: 'r-min-1' } },
    },
  }
  const runMin = { identity: { userId: 1, profile: 'default' }, host: minimalHost, messages: { emit() {} } }
  await orch.sendTopicMessage(runMin, { topicId: topic.id, text: '测试最小宿主启动' })
  assert.equal(runCalls.length, 1)
  assert.equal(runCalls[0].sid, 'sid-min-1')

  // stopTopicRun also works without sessions.stop
  await orch.stopTopicRun(runMin, topic.id)
  assert.equal(db.getTopic(1, 'default', topic.id).isRunning, false)

  // Missing sessions.create throws clear Chinese HOST_CAPABILITY_MISSING (not raw TypeError)
  const topicNoCreate = db.createTopic(1, 'default', { title: '缺 create 话题' })
  const runNoCreate = { identity: { userId: 1, profile: 'default' }, host: { sessions: {} }, messages: { emit() {} } }
  await assert.rejects(
    () => orch.sendTopicMessage(runNoCreate, { topicId: topicNoCreate.id, text: '触发缺 create' }),
    err => err?.code === 'HOST_CAPABILITY_MISSING' && /sessions\.create/.test(err.message),
  )

  // Missing sessions.run throws clear Chinese HOST_CAPABILITY_MISSING
  const topicNoRun = db.createTopic(1, 'default', { title: '缺 run 话题' })
  db.updateTopic(1, 'default', topicNoRun.id, { chiefSessionId: 'sid-existing' })
  const runNoRun = { identity: { userId: 1, profile: 'default' }, host: { sessions: {} }, messages: { emit() {} } }
  await assert.rejects(
    () => orch.sendTopicMessage(runNoRun, { topicId: topicNoRun.id, text: '触发缺 run' }),
    err => err?.code === 'HOST_CAPABILITY_MISSING' && /sessions\.run/.test(err.message),
  )

  // invokeHostSession optional call never throws on null host
  const optRes = await invokeHostSession(null, 'messages', ['sid'], { required: false, fallback: null })
  assert.equal(optRes.supported, false)
  assert.equal(optRes.value, null)
})

/* ---------- Fix #2: get-session-trace distinguishes unsupported host vs error / not_found ---------- */

test('#141 fix 2a: fetchHostSessionTracePages & getSessionTrace return hostStatus=unsupported when read APIs are absent', async () => {
  const raw = await fetchHostSessionTracePages({}, 'sid-1')
  assert.equal(raw.hostStatus, 'unsupported')
  assert.match(raw.errorMessage, /不提供/)

  const { db, orch } = makeWorkspace()
  const topic = db.createTopic(1, 'default', { title: '无记录接口宿主' })
  db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sid-trace-1' })
  const run = { identity: { userId: 1, profile: 'default' }, host: { sessions: {} }, messages: { emit() {} } }
  const res = await orch.getSessionTrace(run, { sessionId: 'sid-trace-1' })
  assert.equal(res.trace.hostStatus, 'unsupported')
  assert.deepEqual(res.trace.steps, [])
})

test('#141 fix 2b: SessionTraceView renders trace-empty-unsupported without a retry button', async () => {
  const mod = await loadClient({ SessionTraceView: 'components/SessionTraceView.jsx' })
  const ctx = {
    rpc: {
      async call(name, args) {
        assert.equal(name, 'get-session-trace')
        const sessions = [{ sessionId: 'sid-u1', kind: 'chief', label: '总管 · 测试', updatedAt: Date.now(), running: false }]
        if (!args?.sessionId) return { sessions, sessionsTotal: 1, sessionsTruncated: false, trace: null }
        return {
          sessions,
          trace: {
            sessionId: 'sid-u1',
            kind: 'chief',
            label: '总管 · 测试',
            hostStatus: 'unsupported',
            running: false,
            steps: [],
            toolCalls: 0,
            startedAt: 0,
            lastActiveAt: 0,
          },
        }
      },
    },
  }
  const mounted = await mountElement(mod, mod.React.createElement(mod.SessionTraceView, { ctx, initialSessionId: 'sid-u1', onBack() {} }))
  const box = mounted.q('trace-empty-unsupported')
  assert.ok(box, 'expected trace-empty-unsupported box')
  assert.match(box.textContent, /当前宿主不提供会话记录读取/)
  assert.equal(mounted.q('trace-retry'), null, 'unsupported host must not render a futile retry button')
  assert.equal(mounted.q('trace-empty-error'), null)
  await mounted.unmount()
})

/* ---------- Fix #3: Host response shape tolerance (bare array & wrapped forms) ---------- */

test('#141 fix 3: host APIs returning bare arrays still work across messages, categories, models and title generation', async () => {
  assert.deepEqual(extractHostList([1, 2], ['messages']), [1, 2])
  assert.deepEqual(extractHostList({ items: ['a'] }, ['messages', 'items']), ['a'])
  assert.deepEqual(extractHostList(null, ['messages']), [])

  const { db, orch } = makeWorkspace()
  const topic = db.createTopic(1, 'default', { title: '裸数组响应话题' })
  db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sid-arr-1' })

  const postCategoryCalls = []
  const bareArrayHost = {
    async request(path, opts) {
      if (path === '/api/studio/session-categories' && opts?.method === 'GET') {
        return [{ id: 42, name: 'Ekko ToDo' }] // bare array instead of { categories: [...] }
      }
      if (path === '/api/studio/session-categories' && opts?.method === 'POST') {
        postCategoryCalls.push(opts)
        return { id: 99 }
      }
      if (path.endsWith('/category')) return { ok: true }
      return null
    },
    agents: {
      async list() {
        return [{ id: 'ekko-agent', name: 'Ekko Agent', status: { installed: true, version: '1.0' }, modes: ['scoped'] }]
      },
      async models() {
        return [{ id: 'gpt-5', name: 'GPT-5', provider: 'openai', isDefault: true }]
      },
    },
    models: {
      async list() {
        return [{ id: 'openai/gpt-5-mini', display_name: 'GPT-5 Mini' }]
      },
      async respond({ model }) {
        return { output_text: `标题-${model}` }
      },
    },
    sessions: {
      async messages() {
        // Bare array instead of { messages: [...] }
        return [
          { id: 101, role: 'user', content: '你好', timestamp: 1700000001 },
          { id: 102, role: 'assistant', content: '裸数组回复已同步', timestamp: 1700000002 },
        ]
      },
      async archive() { return { ok: true } },
    },
  }
  const run = { identity: { userId: 1, profile: 'default' }, host: bareArrayHost, messages: { emit() {} } }

  // 3a. syncChiefTranscript syncs assistant message from bare-array sessions.messages()
  const added = await orch.syncChiefTranscript(run, 1, 'default', topic.id)
  assert.equal(added, true)
  const msgs = db.getTopic(1, 'default', topic.id).messages
  assert.ok(msgs.some(m => m.kind === 'chief' && m.text.includes('裸数组回复已同步')))

  // 3b. ensureStudioCategory reuses existing category from bare array without creating a duplicate
  const iso = await orch.syncSessionIsolation(run, { wait: true })
  assert.equal(iso.ok, true)
  assert.equal(postCategoryCalls.length, 0, 'must reuse category 42 from bare array without POST')

  // 3c. getModelCatalog parses bare-array host.models.list() & host.agents.models()
  const hermesCat = await orch.getModelCatalog(run, { engine: 'hermes', refresh: true })
  assert.equal(hermesCat.status, 'ready')
  assert.equal(hermesCat.models[0].id, 'gpt-5-mini')

  const extCat = await orch.getModelCatalog(run, { engine: 'codex', refresh: true })
  assert.equal(extCat.status, 'ready')
  assert.equal(extCat.models[0].id, 'gpt-5')

  // 3d. title generator resolves model from bare-array host.models.list()
  const titleRes = await generateTopicTitleWithModel(run, { userText: '测试裸数组标题生成' })
  assert.equal(titleRes.generatedByModel, true)
  assert.match(titleRes.modelId, /gpt-5-mini/)
})

/* ---------- Fix #4: Upload headers prioritize authoritative ctx.identity.profile ---------- */

test('#141 fix 4: buildStudioUploadHeaders prefers identityProfile and survives sandboxed storage', () => {
  const fakeStorage = {
    getItem(k) {
      if (k === 'hermes_active_profile_name') return 'stale-profile'
      if (k === 'hermes_api_key') return 'tok-123'
      return null
    },
  }
  const h1 = buildStudioUploadHeaders({ identityProfile: 'prod-profile', storage: fakeStorage })
  assert.equal(h1['X-Hermes-Profile'], 'prod-profile')
  assert.equal(h1.Authorization, 'Bearer tok-123')

  const throwingStorage = {
    getItem() { throw new Error('SecurityError: sandboxed iframe') },
  }
  const h2 = buildStudioUploadHeaders({ identityProfile: 'work', storage: throwingStorage })
  assert.equal(h2['X-Hermes-Profile'], 'work')
  assert.equal(h2.Authorization, undefined)
})

/* ---------- Fix #5 & C: Startup check, read-only get-host-capabilities RPC, engine diffs, Settings UI ---------- */

test('#141 fix 5a: runHostStartupCheck logs once, treats sessions.create/run as required and get/messages as optional', () => {
  const infos = []
  const warns = []
  const fullCtx = {
    plugin: { version: '0.9.86', apiVersion: 1 },
    host: {
      request() {},
      sessions: { create() {}, run() {}, messages() {}, get() {}, stop() {}, setModel() {}, setWorkspace() {}, connect() {} },
    },
    events: { on() {} },
    scheduler: { every() {} },
    extensions: { actions: { register() {} }, tools: { register() {} }, hooks: { register() {} } },
    log: { info: m => infos.push(m), warn: m => warns.push(m) },
  }
  const okSnap = runHostStartupCheck(fullCtx, { hookRegistered: true, mcpToolCount: 34, deferRunEnd: true })
  assert.equal('hostApiVersion' in okSnap, false, 'must not fabricate hostApiVersion from plugin manifest')
  assert.equal('apiVersionMatch' in okSnap, false, 'must not fabricate apiVersionMatch from plugin manifest')
  assert.equal(okSnap.missingRequired.length, 0)
  assert.equal(okSnap.missingOptional.length, 0)
  assert.equal(infos.length, 1)
  assert.equal(warns.length, 0)

  // Host with create/run only (missing get/messages/tools) -> get & messages are optional, not required
  const optInfos = []
  const optWarns = []
  const optOnlyCtx = {
    plugin: { version: '0.9.86' },
    host: { sessions: { create() {}, run() {} } },
    log: { info: m => optInfos.push(m), warn: m => optWarns.push(m) },
  }
  const optSnap = runHostStartupCheck(optOnlyCtx, { hookRegistered: false, mcpToolCount: 0 })
  assert.deepEqual(optSnap.missingRequired, [])
  assert.ok(optSnap.missingOptional.includes('sessions.messages'))
  assert.ok(optSnap.missingOptional.includes('sessions.get'))
  assert.equal(optWarns.length, 1)

  // Missing sessions.run -> listed in missingRequired
  const badInfos = []
  const badWarns = []
  const degradedCtx = {
    plugin: { version: '0.9.86' },
    host: { sessions: { create() {} } },
    log: { info: m => badInfos.push(m), warn: m => badWarns.push(m) },
  }
  const badSnap = runHostStartupCheck(degradedCtx, { hookRegistered: false, mcpToolCount: 0 })
  assert.deepEqual(badSnap.missingRequired, ['sessions.run'])
  assert.equal(badInfos.length, 0)
  assert.equal(badWarns.length, 1, 'must log once without spamming')
  assert.match(badWarns[0], /缺失必需能力: sessions\.run/)
})

test('#141 fix 5b: get-host-capabilities matches contract, drops fake hostApiVersion, reflects engine diffs & plain copy', async () => {
  const { orch } = makeWorkspace()
  const requestCalls = []
  const run = {
    identity: { userId: 1, profile: 'default' },
    host: {
      request(...args) { requestCalls.push(args); return null },
      models: { list() {}, respond() {} },
      agents: { list() {}, models() {} },
      sessions: { create() {}, run() {}, get() {}, messages() {}, stop() {}, setModel() {}, setWorkspace() {}, connect() {}, archive() {} },
    },
    messages: { emit() {} },
  }

  orch.setStartupCheck({
    pluginVersion: '0.9.86',
    eventsOn: true,
    schedulerEvery: true,
    actionsRegister: true,
    toolsRegister: true,
    hooksRegister: true,
    hookRegistered: true,
    mcpToolCount: 34,
  })

  // Hermes chief -> hook is degraded (post-hoc notice)
  const reportHermes = await orch.getHostCapabilities(run)
  validateModel(contract, 'hostCapabilitiesOutput', reportHermes)
  assert.equal('hostApiVersion' in reportHermes, false)
  assert.equal('apiVersionMatch' in reportHermes, false)
  assert.equal('expectedApiVersion' in reportHermes, false)
  assert.equal(requestCalls.length, 0, 'read-only self-check must not send network requests')
  assert.equal(reportHermes.chiefEngine, 'hermes')
  const hookItemHermes = reportHermes.items.find(i => i.id === 'hooks_tool_before')
  assert.equal(hookItemHermes.status, 'degraded')
  const streamItem = reportHermes.items.find(i => i.id === 'sessions_stream')
  assert.equal(streamItem.note, '支持实时流', 'sessions_stream must not overclaim /compress support')

  // Plain-language & <=25 chars check on every item and engineNote
  for (const item of reportHermes.items) {
    assert.ok([...item.note].length <= 25, `note too long (${[...item.note].length}): ${item.note}`)
    assert.equal(AI_SLOP_RE.test(item.note), false, `AI-slop word in note: ${item.note}`)
  }
  for (const note of reportHermes.engineNotes) {
    assert.ok([...note.note].length <= 25, `engine note too long: ${note.note}`)
    assert.equal(AI_SLOP_RE.test(note.note), false, `AI-slop word in engine note: ${note.note}`)
  }

  // Ekko Agent chief -> hook is available
  const reportEkko = buildHostCapabilitiesReport(run, {
    startupCheck: { hookRegistered: true, eventsOn: true, schedulerEvery: true, actionsRegister: true, toolsRegister: true, mcpToolCount: 34 },
    chiefEngine: 'ekko-agent',
    pluginVersion: '0.9.86',
  })
  validateModel(contract, 'hostCapabilitiesOutput', reportEkko)
  assert.equal(reportEkko.items.find(i => i.id === 'hooks_tool_before').status, 'available')
  assert.equal(reportEkko.engineNotes.find(n => n.id === 'engine_hook').status, 'available')

  // Degraded host without sessions.get/messages -> sessions_read is unavailable
  const reportNoRead = buildHostCapabilitiesReport({ identity: { userId: 1, profile: 'default' }, host: { sessions: { create() {}, run() {} } } }, {
    chiefEngine: 'hermes',
    pluginVersion: '0.9.86',
  })
  validateModel(contract, 'hostCapabilitiesOutput', reportNoRead)
  assert.equal(reportNoRead.items.find(i => i.id === 'sessions_read').status, 'unavailable')
  assert.ok(reportNoRead.summary.unavailable >= 1)

  // Verify truthful mcpToolCount in snapshot runtime
  const snap = await orch.getSnapshot(run)
  assert.equal(snap.runtime.mcpToolCount, 34)
})

test('#141 fix 5c: apply() without extensions.tools.register reports mcp_bridge=unavailable and runtime.mcpToolCount=0 (no 0||34 bug)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t141-apply-'))
  tempDirs.push(root)
  const dataDir = join(root, 'data')
  const rpcs = new Map()
  const host = {
    request() { return null },
    models: { list() { return [] }, respond() { return null } },
    agents: { list() { return [] }, models() { return [] } },
    sessions: { create() {}, run() {}, get() {}, messages() {}, stop() {}, setModel() {}, setWorkspace() {}, connect() {}, archive() {} },
  }
  const cleanup = apply({
    plugin: { id: 'ekko-todo', version: '0.9.86', apiVersion: 1 },
    paths: { dataDir },
    config: {},
    host,
    events: { on() { return () => {} } },
    scheduler: { every() { return () => {} } },
    // Intentionally omit extensions.tools so registerMcpTools returns [] (mcpToolCount = 0)
    extensions: {
      rpc: {
        register(name, handler) {
          rpcs.set(name, handler)
          return () => {}
        },
      },
      actions: { register() { return () => {} } },
    },
    log: { info() {}, warn() {}, error() {} },
  })
  try {
    assert.ok(rpcs.has('get-host-capabilities'), 'apply() must register get-host-capabilities RPC')
    const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {} } }

    const report = await rpcs.get('get-host-capabilities')(null, run)
    validateModel(contract, 'hostCapabilitiesOutput', report)
    const mcpItem = report.items.find(i => i.id === 'mcp_bridge')
    assert.ok(mcpItem, 'mcp_bridge item must exist')
    assert.equal(mcpItem.status, 'unavailable', '0 tools without tools.register must be unavailable, not falsy-zero 34')
    assert.equal(mcpItem.note, '宿主未开放工具注册通道')

    const snap = await rpcs.get('get-state')(null, run)
    assert.equal(snap.runtime.mcpToolCount, 0, 'runtime.mcpToolCount must be 0 when no tools were registered')
  } finally {
    cleanup()
  }

  // Client SettingsPanel must use ?? 0, never || 34
  const settingsSrc = readFileSync(join(pkgRoot, 'src/client/components/SettingsPanel.jsx'), 'utf8')
  assert.doesNotMatch(settingsSrc, /mcpToolCount\s*\|\|\s*34/)
  assert.match(settingsSrc, /rt\.mcpToolCount\s*\?\?\s*0/)
})

test('#141 fix 5d: getHostCapabilities is strictly read-only on empty DB and legacy-named agents DB', async () => {
  // 1) Empty DB: neither agents nor settings may gain any rows
  const { db, orch } = makeWorkspace()
  const rawDb = new DatabaseSync(db.dbPath)
  try {
    const run = {
      identity: { userId: 1, profile: 'default' },
      host: { sessions: { create() {}, run() {} } },
      messages: { emit() {} },
    }
    const agentsBefore = rawDb.prepare('SELECT * FROM agents').all()
    const settingsBefore = rawDb.prepare('SELECT * FROM settings').all()
    assert.equal(agentsBefore.length, 0)
    assert.equal(settingsBefore.length, 0)

    const reportEmpty = await orch.getHostCapabilities(run)
    validateModel(contract, 'hostCapabilitiesOutput', reportEmpty)
    assert.equal(reportEmpty.chiefEngine, 'hermes')

    const agentsAfter = rawDb.prepare('SELECT * FROM agents').all()
    const settingsAfter = rawDb.prepare('SELECT * FROM settings').all()
    assert.equal(agentsAfter.length, 0, 'getHostCapabilities must not insert default agents on empty DB')
    assert.equal(settingsAfter.length, 0, 'getHostCapabilities must not insert default settings on empty DB')

    // 2) Legacy-named agent row (would be UPDATEd by ensureDefaultAgents): row count and contents must stay identical
    db.upsertAgent(1, 'default', {
      id: 'legacy-chief',
      name: 'Chief Orchestrator',
      role: 'chief',
      engine: 'ekko-agent',
      description: 'old desc',
      systemPrompt: 'Coordinate projects, decompose requirements',
    })
    const snapshotBefore = rawDb.prepare('SELECT id, name, role, engine, description, system_prompt, updated_at FROM agents ORDER BY id').all()
    assert.equal(snapshotBefore.length, 1)
    assert.equal(snapshotBefore[0].name, 'Chief Orchestrator')

    const reportLegacy = await orch.getHostCapabilities(run)
    validateModel(contract, 'hostCapabilitiesOutput', reportLegacy)
    assert.equal(reportLegacy.chiefEngine, 'ekko-agent')

    const snapshotAfter = rawDb.prepare('SELECT id, name, role, engine, description, system_prompt, updated_at FROM agents ORDER BY id').all()
    assert.deepEqual(snapshotAfter, snapshotBefore, 'getHostCapabilities must not mutate legacy agent rows')
  } finally {
    rawDb.close()
  }
})

test('#141 fix 5e: build failover explicitly short-circuits HOST_CAPABILITY_MISSING without recording model cooldown', () => {
  const orchSrc = readFileSync(join(pkgRoot, 'src/server/orchestrator.mjs'), 'utf8')
  const matches = orchSrc.match(/err\?\.code === 'HOST_CAPABILITY_MISSING'/g) || []
  assert.ok(matches.length >= 2, `expected both chief and build failover to short-circuit HOST_CAPABILITY_MISSING, found ${matches.length}`)
})

test('#141 C: HostCapabilitiesCard renders all statuses, refresh action, error state, no fake host protocol label, and Chief engine compat line', async () => {
  const mod = await loadClient({
    HostCapabilitiesCard: 'components/SettingsPanel.jsx',
    chiefEngineCompatLine: 'components/SettingsPanel.jsx',
  })
  let refreshCount = 0
  const sampleReport = buildHostCapabilitiesReport(
    {
      identity: { userId: 1, profile: 'default' },
      host: {
        request() {},
        models: { list() {}, respond() {} },
        agents: { list() {}, models() {} },
        sessions: { create() {}, run() {}, get() {}, messages() {}, stop() {}, setModel() {}, setWorkspace() {}, connect() {}, archive() {} },
      },
    },
    {
      startupCheck: { pluginVersion: '0.9.86', hookRegistered: true, eventsOn: true, schedulerEvery: true, actionsRegister: true, toolsRegister: true, mcpToolCount: 34 },
      chiefEngine: 'hermes',
      pluginVersion: '0.9.86',
    },
  )

  const mounted = await mountElement(mod, mod.React.createElement(mod.HostCapabilitiesCard, {
    report: sampleReport,
    loading: false,
    error: '',
    onRefresh: () => { refreshCount += 1 },
  }))
  const card = mounted.q('host-capabilities-card')
  assert.ok(card, 'host-capabilities-card must render')
  assert.match(card.textContent, /与宿主的能力自检/)
  assert.doesNotMatch(card.textContent, /宿主协议/, 'UI must never display plugin manifest apiVersion as 宿主协议')
  assert.ok(mounted.q('host-caps-summary'))
  assert.ok(mounted.q('host-caps-meta'))
  assert.ok(mounted.q('host-caps-engine-notes'))
  assert.ok(mounted.q('host-cap-row-hooks_tool_before'))
  assert.ok(mounted.q('host-cap-row-sessions_read'))
  assert.equal(mounted.q('host-cap-row-hooks_tool_before').getAttribute('data-status'), 'degraded')

  // Refresh button triggers read-only re-check
  const refreshBtn = mounted.q('btn-refresh-host-capabilities')
  await mounted.click(refreshBtn)
  assert.equal(refreshCount, 1)

  // Error state renders retry button without crashing
  await mounted.rerender(mod.React.createElement(mod.HostCapabilitiesCard, {
    report: null,
    loading: false,
    error: '宿主暂未响应',
    onRefresh: () => { refreshCount += 1 },
  }))
  assert.ok(mounted.q('host-caps-error'))
  assert.match(mounted.q('host-caps-error').textContent, /宿主暂未响应/)
  await mounted.unmount()

  // Engine compatibility line distinguishes ekko-agent / hermes / external engines cleanly
  assert.match(mod.chiefEngineCompatLine('ekko-agent'), /事前钩子/)
  assert.match(mod.chiefEngineCompatLine('hermes'), /Hermes 引擎不触发事前钩子/)
  assert.match(mod.chiefEngineCompatLine('claude-code'), /外部引擎/)
  for (const eng of ['ekko-agent', 'hermes', 'claude-code']) {
    const line = mod.chiefEngineCompatLine(eng)
    assert.ok(line.length <= 25, `chiefEngineCompatLine(${eng}) too long: ${line}`)
    assert.doesNotMatch(line, AI_SLOP_RE)
  }

  // Verify SettingsPanel wires HostCapabilitiesCard & chief-engine-compat-note
  const settingsSrc = readFileSync(join(pkgRoot, 'src/client/components/SettingsPanel.jsx'), 'utf8')
  assert.match(settingsSrc, /<HostCapabilitiesCard/)
  assert.match(settingsSrc, /get-host-capabilities/)
  assert.match(settingsSrc, /data-testid="chief-engine-compat-note"/)
  assert.doesNotMatch(settingsSrc, /宿主协议/)
})
