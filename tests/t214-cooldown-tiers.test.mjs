// #214: cooldown tiers. A quota_spent failure freezes a config for the agent's quotaCooldownMinutes (default
// 10080 = 7 days, 0 = the normal window), every other failure for modelCooldownMinutes; both 0..43200. One config
// can be released by hand (RPC clear-agent-cooldowns with configId, MCP release_agent_cooldown), and a config that
// just succeeded (build round with output, review verdict, Chief turn with a reply) loses its own record.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { registerMcpTools } from '../src/server/mcp-tools.mjs'
import {
  agentCooldownMs,
  agentQuotaCooldownMs,
  annotateCooldowns,
  coolingConfigIds,
  describeStartPick,
  normalizeCooldownMinutes,
  normalizeQuotaCooldownMinutes,
  pickStartConfig,
  selectNextFallbackConfig,
} from '../src/server/failover.mjs'
import { formatShanghaiTime } from '../src/shared/shanghai-time.mjs'

const CONFIGS = [
  { id: 'cfg-fable', label: 'fable', engine: 'codex', mode: 'global', provider: 'p1', model: 'fable', reasoningEffort: 'high' },
  { id: 'cfg-opus', label: 'opus', engine: 'codex', mode: 'global', provider: 'p2', model: 'opus', reasoningEffort: 'high' },
  { id: 'cfg-third', label: 'third', engine: 'codex', mode: 'global', provider: 'p3', model: 'third', reasoningEffort: 'high' },
]
const NOW = 10_000_000_000
const MIN = 60_000
const agent = (extra = {}) => ({ engine: 'codex', modelConfigs: CONFIGS, ...extra })
const cd = (configId, minutesAgo, category = '') => ({ configId, failedAt: NOW - minutesAgo * MIN, category })

// ---- ① / ② / ③ the window follows the record's category ---------------------------------------------------

test('#214 ①: a quota_spent record uses the quota window (default 7 days), long after the normal window ended', () => {
  const a = agent() // 60 min / 10080 min
  assert.equal(agentQuotaCooldownMs(a), 10080 * MIN)
  const twoDays = [cd('cfg-fable', 2 * 1440, 'quota_spent')]
  assert.deepEqual([...coolingConfigIds(twoDays, NOW, agentCooldownMs(a), agentQuotaCooldownMs(a))], ['cfg-fable'])
  const pick = pickStartConfig({ agent: a, cooldowns: twoDays, nowMs: NOW })
  assert.equal(pick.config.id, 'cfg-opus')
  assert.equal(pick.reason, 'skipped')
  assert.match(describeStartPick(pick, agentCooldownMs(a)), /^首选（fable：fable · high） 处于额度耗尽冷却期（10080 分钟），直接从 备选 #1（opus：opus · high） 起跑$/)
  // After 7 days it is free again.
  assert.equal(pickStartConfig({ agent: a, cooldowns: [cd('cfg-fable', 10081, 'quota_spent')], nowMs: NOW }).config.id, 'cfg-fable')
  // Failover skips it too (default window from the agent, as the orchestrator calls it).
  const next = selectNextFallbackConfig({ agent: a, failedConfigId: 'cfg-opus', cooldowns: twoDays, nowMs: NOW, cooldownMs: agentCooldownMs(a) })
  assert.equal(next.config.id, 'cfg-third')
})

test('#214 ②: any other category uses the normal window; the quota window does not apply to it', () => {
  const a = agent({ modelCooldownMinutes: 10, quotaCooldownMinutes: 10080 })
  for (const category of ['rate_limited', 'auth_failed', 'model_unavailable', 'upstream_fault', 'network_cutoff', 'incompatible_request', 'empty_output', '']) {
    assert.equal(pickStartConfig({ agent: a, cooldowns: [cd('cfg-fable', 11, category)], nowMs: NOW }).config.id, 'cfg-fable', category)
    assert.equal(pickStartConfig({ agent: a, cooldowns: [cd('cfg-fable', 9, category)], nowMs: NOW }).config.id, 'cfg-opus', category)
  }
  // Two windows side by side on one agent: quota record 3 days old cools, rate record 30 minutes old does not.
  const both = [cd('cfg-fable', 3 * 1440, 'quota_spent'), cd('cfg-opus', 30, 'rate_limited')]
  const pick = pickStartConfig({ agent: a, cooldowns: both, nowMs: NOW })
  assert.equal(pick.config.id, 'cfg-opus')
  const both2 = [cd('cfg-fable', 3 * 1440, 'quota_spent'), cd('cfg-opus', 5, 'rate_limited')]
  assert.equal(pickStartConfig({ agent: a, cooldowns: both2, nowMs: NOW }).config.id, 'cfg-third')
  // Normal window 0 does not switch the quota window off.
  const a0 = agent({ modelCooldownMinutes: 0 })
  assert.deepEqual([...coolingConfigIds([cd('cfg-fable', 0, 'rate_limited'), cd('cfg-opus', 60, 'quota_spent')], NOW, agentCooldownMs(a0), agentQuotaCooldownMs(a0))], ['cfg-opus'])
})

test('#214 ③: quotaCooldownMinutes = 0 falls back to the normal window', () => {
  const a = agent({ modelCooldownMinutes: 30, quotaCooldownMinutes: 0 })
  assert.equal(agentQuotaCooldownMs(a), 30 * MIN)
  assert.equal(pickStartConfig({ agent: a, cooldowns: [cd('cfg-fable', 29, 'quota_spent')], nowMs: NOW }).config.id, 'cfg-opus')
  assert.equal(pickStartConfig({ agent: a, cooldowns: [cd('cfg-fable', 31, 'quota_spent')], nowMs: NOW }).config.id, 'cfg-fable')
  // Both 0: nothing cools.
  const off = agent({ modelCooldownMinutes: 0, quotaCooldownMinutes: 0 })
  assert.equal(pickStartConfig({ agent: off, cooldowns: [cd('cfg-fable', 0, 'quota_spent')], nowMs: NOW }).config.id, 'cfg-fable')
})

test('#214: without quotaCooldownMs the pure helper keeps one window (t212 callers unchanged)', () => {
  assert.deepEqual([...coolingConfigIds([cd('cfg-fable', 30, 'quota_spent')], NOW, 60 * MIN)], ['cfg-fable'])
  assert.deepEqual([...coolingConfigIds([cd('cfg-fable', 61, 'quota_spent')], NOW, 60 * MIN)], [])
})

test('#214: annotateCooldowns gives each record its window and end; the time is Asia/Shanghai, 24-hour', () => {
  const a = agent({ modelCooldownMinutes: 60, quotaCooldownMinutes: 10080 })
  const [q, r] = annotateCooldowns([cd('cfg-fable', 0, 'quota_spent'), cd('cfg-opus', 0, 'rate_limited')], a)
  assert.equal(q.windowMs, 10080 * MIN)
  assert.equal(q.untilMs, NOW + 10080 * MIN)
  assert.equal(r.windowMs, 60 * MIN)
  assert.equal(r.untilMs, NOW + 60 * MIN)
  // 2026-12-05T15:30:00Z = 12-05 23:30 in Shanghai; 16:30Z = next day 00:30 (24-hour, zone given explicitly).
  assert.equal(formatShanghaiTime(Date.UTC(2026, 11, 5, 15, 30)), '12-05 23:30')
  assert.equal(formatShanghaiTime(Date.UTC(2026, 11, 5, 16, 30)), '12-06 00:30')
})

// ---- ⑥ bounds -------------------------------------------------------------------------------------------------

test('#214 ⑥: both minutes are clamped to 0..43200; quota default 10080', () => {
  assert.equal(normalizeCooldownMinutes(43200), 43200)
  assert.equal(normalizeCooldownMinutes(43201), 43200)
  assert.equal(normalizeQuotaCooldownMinutes(undefined), 10080)
  assert.equal(normalizeQuotaCooldownMinutes('x'), 10080)
  assert.equal(normalizeQuotaCooldownMinutes(-3), 0)
  assert.equal(normalizeQuotaCooldownMinutes(99999), 43200)
  assert.equal(normalizeQuotaCooldownMinutes(20.4), 20)
  const root = mkdtempSync(join(tmpdir(), 'ekko-t214-db-'))
  const db = createDatabase(join(root, 'data'), {})
  try {
    const a = db.upsertAgent(1, 'default', { name: 'A', role: 'builder', engine: 'codex', modelConfigs: CONFIGS })
    assert.equal(a.quotaCooldownMinutes, 10080)
    assert.equal(a.modelCooldownMinutes, 60)
    const b = db.upsertAgent(1, 'default', { id: a.id, name: 'A', role: 'builder', engine: 'codex', modelCooldownMinutes: 43200, quotaCooldownMinutes: 0 })
    assert.deepEqual([b.modelCooldownMinutes, b.quotaCooldownMinutes], [43200, 0])
    const c = db.upsertAgent(1, 'default', { id: a.id, name: 'A2', role: 'builder', engine: 'codex' })
    assert.deepEqual([c.modelCooldownMinutes, c.quotaCooldownMinutes], [43200, 0], 'an update without the fields keeps them')
    const d = db.upsertAgent(1, 'default', { id: a.id, name: 'A', role: 'builder', engine: 'codex', modelCooldownMinutes: 50000, quotaCooldownMinutes: 99999 })
    assert.deepEqual([d.modelCooldownMinutes, d.quotaCooldownMinutes], [43200, 43200])
  } finally { try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
})

test('#214 ⑦: contract declares both fields (0..43200) and clearAgentCooldownsInput; models stay closed', () => {
  const contract = JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8'))
  for (const name of ['saveAgentInput', 'quickConfigureChiefInput']) {
    const m = contract.models[name]
    assert.equal(m.additionalProperties, false, name)
    for (const key of ['modelCooldownMinutes', 'quotaCooldownMinutes']) {
      assert.deepEqual([m.properties[key].type, m.properties[key].minimum, m.properties[key].maximum], ['integer', 0, 43200], `${name}.${key}`)
      assert.ok(m.properties[key].description.length > 40)
    }
  }
  const input = contract.models.clearAgentCooldownsInput
  assert.equal(input.additionalProperties, false)
  assert.deepEqual(input.required, ['id'])
  assert.deepEqual(Object.keys(input.properties).sort(), ['configId', 'id'])
  assert.equal(contract.rpc['clear-agent-cooldowns'].input, 'clearAgentCooldownsInput')
  assert.deepEqual(contract.models.idInput.properties, { id: contract.models.idInput.properties.id }, 'the shared idInput is unchanged')
  assert.ok(contract.tools.release_agent_cooldown)
})

// ---- orchestrator ---------------------------------------------------------------------------------------------

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t214-'))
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
const ids = (db, agentId) => db.listAgentCooldowns(agentId).map(c => c.configId).sort()

async function endBuild(ctx, built, { commit = true, text = 'done' } = {}) {
  if (commit) {
    writeFileSync(join(built.worktreePath, 'a.txt'), `work ${Math.random()}\n`)
    git(built.worktreePath, 'commit', '-am', 'work')
  }
  const s = ctx.sessions.get(built.buildSessionId)
  s.is_running = false
  s.messages.push({ id: `a-${Math.random()}`, role: 'assistant', content: text, finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
  await ctx.orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: built.buildSessionId, finish_reason: 'stop' } }, ctx.run)
  return ctx.db.getTodo(1, 'default', built.id)
}

test('#214 ④: clear-agent-cooldowns with configId releases only that config; the others stay and keep cooling', async () => {
  const ctx = setup()
  try {
    const { agent: a } = await cardFor(ctx, '单套解除 Agent')
    ctx.db.recordConfigFailure(a.id, 'cfg-fable', 'quota_spent', 'weekly usage limit')
    ctx.db.recordConfigFailure(a.id, 'cfg-opus', 'rate_limited', '429')
    const snap = await ctx.orch.clearAgentCooldowns(ctx.run, a.id, 'cfg-fable')
    assert.deepEqual(ids(ctx.db, a.id), ['cfg-opus'])
    const view = snap.agents.find(x => x.id === a.id)
    assert.deepEqual(view.cooldowns.map(c => c.configId), ['cfg-opus'], 'the receipt snapshot matches the store')
    assert.ok(view.cooldowns[0].untilMs > Date.now(), 'cfg-opus is still cooling')
    const fresh = ctx.db.getAgent(1, 'default', a.id)
    assert.equal(pickStartConfig({ agent: fresh, cooldowns: ctx.db.listAgentCooldowns(a.id) }).config.id, 'cfg-fable', 'released config is chosen again')
    assert.equal(pickStartConfig({ agent: fresh, preferredConfigId: 'cfg-opus', cooldowns: ctx.db.listAgentCooldowns(a.id) }).reason, 'skipped', 'the other one is still skipped')
    // A config without a record: nothing happens. Without configId: every record goes (as before).
    await ctx.orch.clearAgentCooldowns(ctx.run, a.id, 'cfg-third')
    assert.deepEqual(ids(ctx.db, a.id), ['cfg-opus'])
    await ctx.orch.clearAgentCooldowns(ctx.run, a.id)
    assert.deepEqual(ids(ctx.db, a.id), [])
  } finally { ctx.cleanup() }
})

test('#214: the agent view carries windowMs / untilMs per record from the server', async () => {
  const ctx = setup()
  try {
    const { agent: a } = await cardFor(ctx, '视图 Agent', { modelCooldownMinutes: 30, quotaCooldownMinutes: 2880 })
    ctx.db.recordConfigFailure(a.id, 'cfg-fable', 'quota_spent', 'quota')
    ctx.db.recordConfigFailure(a.id, 'cfg-opus', 'upstream_fault', '502')
    const view = ctx.orch.listAgentsView(ctx.run).agents.find(x => x.id === a.id)
    const by = Object.fromEntries(view.cooldowns.map(c => [c.configId, c]))
    assert.equal(by['cfg-fable'].windowMs, 2880 * MIN)
    assert.equal(by['cfg-fable'].untilMs, by['cfg-fable'].failedAt + 2880 * MIN)
    assert.equal(by['cfg-opus'].windowMs, 30 * MIN)
    assert.equal(view.quotaCooldownMinutes, 2880)
  } finally { ctx.cleanup() }
})

test('#214 ⑤: a build round with output releases the cooldown of the config it ran on (only that one)', async () => {
  const ctx = setup()
  try {
    const { agent: a, todo } = await cardFor(ctx, '成功解冻 Agent')
    ctx.db.recordConfigFailure(a.id, 'cfg-fable', 'quota_spent', 'weekly usage limit')
    ctx.db.recordConfigFailure(a.id, 'cfg-third', 'rate_limited', '429')
    // The user names the cooling config (e.g. after a reset card): explicit, so it runs on it.
    const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, configId: 'cfg-fable', explicitConfig: true })
    assert.equal(built.activeConfigId, 'cfg-fable')
    const settled = await endBuild(ctx, built)
    assert.equal(settled.phase, 'review')
    assert.deepEqual(ids(ctx.db, a.id), ['cfg-third'], 'cfg-fable released, cfg-third kept')
    assert.ok(events(settled).includes('failover|本轮 首选（fable：fable · high） 成功，解除其冷却记录'), JSON.stringify(events(settled)))
  } finally { ctx.cleanup() }
})

test('#214 ⑤ counter: a failed round and an idle round keep the record', async () => {
  const ctx = setup()
  try {
    const { agent: a, todo } = await cardFor(ctx, '失败不解冻 Agent', { autoFallback: false })
    ctx.db.recordConfigFailure(a.id, 'cfg-fable', 'quota_spent', 'weekly usage limit')
    const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, configId: 'cfg-fable', explicitConfig: true })
    ctx.sessions.get(built.buildSessionId).is_running = false
    await ctx.orch.handleHostEvent({ type: 'chat.run.failed', data: { session_id: built.buildSessionId, error: 'git merge conflict' } }, ctx.run)
    assert.equal(ctx.db.getTodo(1, 'default', todo.id).phase, 'failed')
    assert.deepEqual(ids(ctx.db, a.id), ['cfg-fable'])
    const again = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, configId: 'cfg-fable', explicitConfig: true })
    const idle = await endBuild(ctx, again, { commit: false, text: '' })
    assert.notEqual(idle.phase, 'review')
    assert.deepEqual(ids(ctx.db, a.id), ['cfg-fable'], 'no output, no release')
    assert.ok(!events(idle).some(e => e.includes('解除其冷却记录')))
  } finally { ctx.cleanup() }
})

test('#214 ⑤: a review verdict releases the reviewer config it ran on', async () => {
  const ctx = setup()
  try {
    const { todo } = await cardFor(ctx, '审查前构建 Agent')
    await ctx.orch.saveAgent(ctx.run, { name: '解冻审查 Agent', role: 'reviewer', engine: 'codex', modelConfigs: CONFIGS })
    const reviewer = ctx.db.listAgents(1, 'default').find(x => x.name === '解冻审查 Agent')
    const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id })
    await endBuild(ctx, built)
    // Every reviewer config cooling: the review starts on the primary (as before), the others keep theirs.
    for (const c of CONFIGS) ctx.db.recordConfigFailure(reviewer.id, c.id, 'quota_spent', 'quota')
    const reviewing = await ctx.orch.runIndependentReview(ctx.run, { todoId: todo.id, reviewerAgentId: reviewer.id })
    const rs = ctx.sessions.get(reviewing.reviewSessionId)
    rs.is_running = false
    rs.messages.push({ id: 'rv-1', role: 'assistant', content: '有一处要改。\nVERDICT: CHANGES_REQUESTED', timestamp: Math.floor(Date.now() / 1000) })
    await ctx.orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: reviewing.reviewSessionId, finish_reason: 'stop' } }, ctx.run)
    const after = ctx.db.getTodo(1, 'default', todo.id)
    assert.equal(after.evidence.reviewVerdict, 'changes_requested')
    assert.deepEqual(ids(ctx.db, reviewer.id), ['cfg-opus', 'cfg-third'])
    assert.ok(events(after).includes('failover|审查：本轮 首选（fable：fable · high） 成功，解除其冷却记录'), JSON.stringify(events(after)))
  } finally { ctx.cleanup() }
})

test('#214 ⑤: a Chief turn that ends with a reply releases the topic config it ran on', async () => {
  const ctx = setup()
  try {
    ctx.db.getSettings(1, 'default')
    ctx.db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
    const { topic } = await ctx.orch.createTopic(ctx.run, {})
    const chiefId = ctx.db.getSettings(1, 'default').chiefAgentId
    const chief = ctx.db.getAgent(1, 'default', chiefId)
    await ctx.orch.saveAgent(ctx.run, { ...chief, cooldowns: undefined, modelConfigs: CONFIGS })
    for (const c of CONFIGS) ctx.db.recordConfigFailure(chiefId, c.id, 'quota_spent', 'quota')
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: 'hi' })
    const t = ctx.db.getTopic(1, 'default', topic.id)
    assert.equal(t.activeConfigId, 'cfg-fable')
    const s = ctx.sessions.get(t.chiefSessionId)
    s.is_running = false
    s.messages.push({ id: 'c-1', role: 'assistant', content: '收到，已处理。', timestamp: Math.floor(Date.now() / 1000) })
    await ctx.orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: t.chiefSessionId, finish_reason: 'stop' } }, ctx.run)
    assert.deepEqual(ids(ctx.db, chiefId), ['cfg-opus', 'cfg-third'])
    const after = ctx.db.getTopic(1, 'default', topic.id)
    assert.ok(after.messages.some(m => m.kind === 'system' && m.text === '本轮 首选（fable：fable · high） 成功，解除其冷却记录'),
      JSON.stringify(after.messages.map(m => [m.kind, m.text])))
  } finally { ctx.cleanup() }
})

test('#214 ⑥ MCP: release_agent_cooldown (agent + optional config_id) and list_agents show config ids and end times', async () => {
  const ctx = setup()
  try {
    const { agent: a } = await cardFor(ctx, 'MCP 冷却 Agent')
    const tools = new Map()
    registerMcpTools({ extensions: { tools: { register(d) { tools.set(d.name, d); return () => {} } } } }, { db: ctx.db, orchestrator: ctx.orch })
    const schema = tools.get('release_agent_cooldown').inputSchema
    assert.deepEqual(schema.required, ['agent'])
    assert.equal(schema.additionalProperties, false)
    assert.ok(!/oneOf|anyOf|\$ref/.test(JSON.stringify(schema)))
    ctx.db.recordConfigFailure(a.id, 'cfg-fable', 'quota_spent', 'weekly usage limit')
    ctx.db.recordConfigFailure(a.id, 'cfg-opus', 'rate_limited', '429')
    const until = annotateCooldowns(ctx.db.listAgentCooldowns(a.id), ctx.db.getAgent(1, 'default', a.id)).find(c => c.configId === 'cfg-fable').untilMs
    const listed = await tools.get('list_agents').execute({}, ctx.run)
    const lines = listed.content.split('\n')
    assert.ok(lines.includes(`  - config_id=cfg-fable | 首选 | model=p1/fable | 额度耗尽冷却至 ${formatShanghaiTime(until)}`), listed.content)
    assert.ok(lines.some(l => l.startsWith('  - config_id=cfg-opus | 备选#1 | model=p2/opus | 失败冷却至 ')), listed.content)
    assert.ok(lines.includes('  - config_id=cfg-third | 备选#2 | model=p3/third'), 'no cooldown -> no end time')
    const one = await tools.get('release_agent_cooldown').execute({ agent: 'MCP 冷却 Agent', config_id: 'cfg-fable' }, ctx.run)
    assert.equal(one.ok, true)
    assert.match(one.content, /已解除 Agent「MCP 冷却 Agent」1 套配置的冷却：首选（fable：fable · high）（config_id=cfg-fable，原冷却至 \d\d-\d\d \d\d:\d\d）/)
    assert.deepEqual(one.data.released.map(r => r.configId), ['cfg-fable'])
    assert.deepEqual(ids(ctx.db, a.id), ['cfg-opus'])
    const none = await tools.get('release_agent_cooldown').execute({ agent: a.id, config_id: 'cfg-third' }, ctx.run)
    assert.match(none.content, /没有冷却记录，无需解除/)
    const bad = await tools.get('release_agent_cooldown').execute({ agent: a.id, config_id: 'cfg-nope' }, ctx.run)
    assert.equal(bad.ok, false)
    const all = await tools.get('release_agent_cooldown').execute({ agent: a.id }, ctx.run)
    assert.deepEqual(all.data.released.map(r => r.configId), ['cfg-opus'])
    assert.deepEqual(ids(ctx.db, a.id), [])
  } finally { ctx.cleanup() }
})
