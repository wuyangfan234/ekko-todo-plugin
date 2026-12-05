// #213: the card's activeConfigId, a queued card's config and a failover / idle rerun config are preferences
// (a cooling one is skipped); only a config_id the caller named in this run_build call is explicit. Every config
// cooling writes no line: not on the card timeline, not on the Chief topic.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { registerMcpTools } from '../src/server/mcp-tools.mjs'

const CONFIGS = [
  { id: 'cfg-fable', label: 'fable', engine: 'codex', mode: 'global', provider: 'p1', model: 'fable', reasoningEffort: 'high' },
  { id: 'cfg-opus', label: 'opus', engine: 'codex', mode: 'global', provider: 'p2', model: 'opus', reasoningEffort: 'high' },
  { id: 'cfg-third', label: 'third', engine: 'codex', mode: 'global', provider: 'p3', model: 'third', reasoningEffort: 'high' },
]
const NOW = 10_000_000_000
const agent = (extra = {}) => ({ engine: 'codex', modelConfigs: CONFIGS, ...extra })
const cd = (configId, minutesAgo) => ({ configId, failedAt: NOW - minutesAgo * 60_000 })

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t213-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const orch = createOrchestrator({ db, dataDir, config: {}, log: { warn() {}, info() {}, error() {} }, settleDelaysMs: [0, 0, 0, 0] })
  let seq = 0
  const sessions = new Map()
  const runs = []
  const host = {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) { const id = `sess-${++seq}`; sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input, options) {
        runs.push({ id, options })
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
  return { root, db, orch, run, sessions, runs, cleanup }
}

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()
function makeRepo(root) {
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  return repoPath
}

async function cardFor(ctx, agentName, agentExtra = {}) {
  const { root, db, orch, run } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  await orch.saveAgent(run, { name: agentName, role: 'builder', engine: 'codex', autoFallback: true, modelConfigs: CONFIGS, ...agentExtra })
  const agentRow = db.listAgents(1, 'default').find(a => a.name === agentName)
  const { project } = await orch.addProject(run, { name: 'P', repoPath: makeRepo(root), testCommand: 'true' })
  const { topic } = await orch.createTopic(run, { projectId: project.id, autopilot: false })
  const { todo } = await orch.createTodo(run, { projectId: project.id, topicId: topic.id, title: 'T', agentId: agentRow.id })
  return { agent: agentRow, project, topic, todo }
}
const events = card => (card.timeline || []).map(e => `${e.actor}|${e.event}`)
const SKIP_LINE = /^failover\|首选（fable：fable · high） 处于故障冷却期（60 分钟），直接从 备选 #1（opus：opus · high） 起跑$/

test('#213 a: the card\'s own activeConfigId cooling -> skipped (no explicit-cooling), the card records the fallback', async () => {
  const ctx = setup()
  try {
    const { agent: a, todo } = await cardFor(ctx, '卡上配置 Agent')
    ctx.db.updateTodo(1, 'default', todo.id, { activeConfigId: 'cfg-fable' })
    ctx.db.recordConfigFailure(a.id, 'cfg-fable', 'rate_limited', '429')
    const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id })
    assert.equal(built.activeConfigId, 'cfg-opus')
    assert.ok(events(built).some(e => SKIP_LINE.test(e)), JSON.stringify(events(built)))
    assert.ok(!events(built).some(e => e.includes('仍按指定配置起跑')), JSON.stringify(events(built)))
    assert.equal(ctx.runs.length, 1)
  } finally { ctx.cleanup() }
})

test('#213 b: a configId passed without explicitConfig (failover / idle rerun / queue) is a preference', async () => {
  const ctx = setup()
  try {
    const { agent: a, todo } = await cardFor(ctx, '内部改派 Agent')
    ctx.db.recordConfigFailure(a.id, 'cfg-fable', 'rate_limited', '429')
    const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, configId: 'cfg-fable' })
    assert.equal(built.activeConfigId, 'cfg-opus')
    assert.ok(events(built).some(e => SKIP_LINE.test(e)), JSON.stringify(events(built)))
  } finally { ctx.cleanup() }
})

test('#213 c: MCP run_build with config_id of a cooling config keeps it, with the explicit line', async () => {
  const ctx = setup()
  try {
    const tools = new Map()
    registerMcpTools({ extensions: { tools: { register(d) { tools.set(d.name, d); return () => {} } } } }, { db: ctx.db, orchestrator: ctx.orch })
    const { agent: a, todo } = await cardFor(ctx, 'MCP 指定 Agent')
    ctx.db.recordConfigFailure(a.id, 'cfg-fable', 'rate_limited', '429')
    const res = await tools.get('run_build').execute({ todo_id: todo.id, config_id: 'cfg-fable' }, ctx.run)
    assert.equal(res.ok, true, JSON.stringify(res))
    const card = ctx.db.getTodo(1, 'default', todo.id)
    assert.equal(card.activeConfigId, 'cfg-fable')
    assert.ok(events(card).some(e => e.startsWith('failover|') && e.includes('但它是本卡指定的配置，仍按指定配置起跑')), JSON.stringify(events(card)))
  } finally { ctx.cleanup() }
})

test('#213 c2: run_build and todo-action pass explicitConfig only from the caller\'s config_id', () => {
  const mcp = readFileSync(new URL('../src/server/mcp-tools.mjs', import.meta.url), 'utf8')
  assert.match(mcp, /configId: input\.config_id,\s*\n\s*\/\/[^\n]*\n\s*explicitConfig: Boolean\(input\.config_id\)/)
  const rpc = readFileSync(new URL('../src/server/rpc-handlers.mjs', import.meta.url), 'utf8')
  assert.equal((rpc.match(/configId: input\.configId, explicitConfig: Boolean\(input\.configId\)/g) || []).length, 3)
  const orch = readFileSync(new URL('../src/server/orchestrator.mjs', import.meta.url), 'utf8')
  // Internal dispatches never claim an explicit config.
  assert.equal((orch.match(/explicitConfig: true/g) || []).length, 0)
})

test('#213 d: a queued card whose stored config cools is started on the fallback by the drain', async () => {
  const ctx = setup()
  try {
    const { agent: a, todo } = await cardFor(ctx, '排队 Agent')
    ctx.db.updateTodo(1, 'default', todo.id, { phase: 'queued', gateOwner: 'chief', gateKind: 'queued', agentId: a.id, activeConfigId: 'cfg-fable' })
    ctx.db.recordConfigFailure(a.id, 'cfg-fable', 'rate_limited', '429')
    await ctx.orch.reconcileActiveRuns(ctx.run)
    const card = ctx.db.getTodo(1, 'default', todo.id)
    assert.notEqual(card.phase, 'queued', JSON.stringify(events(card)))
    assert.equal(card.activeConfigId, 'cfg-opus')
    assert.ok(events(card).some(e => SKIP_LINE.test(e)), JSON.stringify(events(card)))
    assert.ok(!events(card).some(e => e.includes('仍按指定配置起跑')))
  } finally { ctx.cleanup() }
})

test('#213 e: every config cooling -> the build starts on the preferred config and writes no cooldown line', async () => {
  const ctx = setup()
  try {
    const { agent: a, todo } = await cardFor(ctx, '全冷却构建 Agent')
    for (const c of CONFIGS) ctx.db.recordConfigFailure(a.id, c.id, 'quota_spent', 'quota exceeded')
    const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id })
    assert.equal(built.activeConfigId, 'cfg-fable')
    assert.ok(!events(built).some(e => e.includes('故障冷却期')), JSON.stringify(events(built)))
  } finally { ctx.cleanup() }
})

test('#213 f: every config cooling -> the Chief topic gets no system message on each turn', async () => {
  const ctx = setup()
  try {
    ctx.db.getSettings(1, 'default')
    ctx.db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
    const { topic } = await ctx.orch.createTopic(ctx.run, {})
    const chiefId = ctx.db.getSettings(1, 'default').chiefAgentId
    const chief = ctx.db.getAgent(1, 'default', chiefId)
    await ctx.orch.saveAgent(ctx.run, { ...chief, cooldowns: undefined, modelConfigs: CONFIGS })
    for (const c of CONFIGS) ctx.db.recordConfigFailure(chiefId, c.id, 'quota_spent', 'quota exceeded')
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: 'hi' })
    const after = ctx.db.getTopic(1, 'default', topic.id)
    assert.equal(after.activeConfigId, 'cfg-fable')
    assert.ok(!after.messages.some(m => m.kind === 'system' && /故障冷却期/.test(m.text || '')), JSON.stringify(after.messages.map(m => [m.kind, m.text])))
  } finally { ctx.cleanup() }
})
