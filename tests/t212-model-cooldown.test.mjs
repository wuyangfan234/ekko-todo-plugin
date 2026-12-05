// #212: per-agent model failure cooldown (agents.model_cooldown_minutes, 0..1440, default 60) and starts that
// skip a config still in cooldown: build (startBuild), review (runIndependentReview), Chief topic turn.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import {
  agentCooldownMs,
  describeStartPick,
  normalizeCooldownMinutes,
  pickStartConfig,
  selectNextFallbackConfig,
} from '../src/server/failover.mjs'

const CONFIGS = [
  { id: 'cfg-fable', label: 'fable', engine: 'codex', mode: 'global', provider: 'p1', model: 'fable', reasoningEffort: 'high' },
  { id: 'cfg-opus', label: 'opus', engine: 'codex', mode: 'global', provider: 'p2', model: 'opus', reasoningEffort: 'high' },
  { id: 'cfg-third', label: 'third', engine: 'codex', mode: 'global', provider: 'p3', model: 'third', reasoningEffort: 'high' },
]
const NOW = 10_000_000_000
const agent = (extra = {}) => ({ engine: 'codex', modelConfigs: CONFIGS, ...extra })
const cd = (configId, minutesAgo) => ({ configId, failedAt: NOW - minutesAgo * 60_000 })

// ---- pure function: the four cases of the task ------------------------------------------------------------

test('#212 a: preferred (primary) in cooldown -> starts on the next healthy config', () => {
  const pick = pickStartConfig({ agent: agent(), cooldowns: [cd('cfg-fable', 5)], nowMs: NOW })
  assert.equal(pick.config.id, 'cfg-opus')
  assert.equal(pick.index, 1)
  assert.equal(pick.reason, 'skipped')
  assert.equal(pick.preferred.id, 'cfg-fable')
  const line = describeStartPick(pick, agentCooldownMs(agent()))
  assert.match(line, /首选（fable：fable · high） 处于故障冷却期（60 分钟），直接从 备选 #1（opus：opus · high） 起跑/)
})

test('#212 a2: primary and first fallback cooling -> the third config', () => {
  const pick = pickStartConfig({ agent: agent(), cooldowns: [cd('cfg-fable', 5), cd('cfg-opus', 1)], nowMs: NOW })
  assert.equal(pick.config.id, 'cfg-third')
})

test('#212 b: every config cooling -> back to the primary (as before), never blocked', () => {
  const pick = pickStartConfig({ agent: agent(), cooldowns: CONFIGS.map(c => cd(c.id, 1)), nowMs: NOW })
  assert.equal(pick.config.id, 'cfg-fable')
  assert.equal(pick.index, 0)
  assert.equal(pick.reason, 'all-cooling')
  assert.match(describeStartPick(pick, 3_600_000), /全部配置都处于故障冷却期（60 分钟），按原顺序从 首选/)
})

test('#212 c: explicit config not cooling -> the explicit one', () => {
  const pick = pickStartConfig({ agent: agent(), preferredConfigId: 'cfg-third', explicit: true, cooldowns: [cd('cfg-fable', 1)], nowMs: NOW })
  assert.equal(pick.config.id, 'cfg-third')
  assert.equal(pick.reason, '')
  assert.equal(describeStartPick(pick, 3_600_000), '')
})

test('#212 d: explicit config cooling -> still the explicit one, with a reason', () => {
  const pick = pickStartConfig({ agent: agent(), preferredConfigId: 'cfg-fable', explicit: true, cooldowns: [cd('cfg-fable', 1)], nowMs: NOW })
  assert.equal(pick.config.id, 'cfg-fable')
  assert.equal(pick.reason, 'explicit-cooling')
  assert.match(describeStartPick(pick, 3_600_000), /但它是本卡指定的配置，仍按指定配置起跑/)
})

test('#212 d2: an explicit id the agent does not have is not explicit (another agent\'s config)', () => {
  const pick = pickStartConfig({ agent: agent(), preferredConfigId: 'cfg-gone', explicit: true, cooldowns: [cd('cfg-fable', 1)], nowMs: NOW })
  assert.equal(pick.config.id, 'cfg-opus')
  assert.equal(pick.reason, 'skipped')
})

test('#212 e: the window is the agent\'s minutes: expired -> primary again; 0 -> no cooldown', () => {
  const a10 = agent({ modelCooldownMinutes: 10 })
  assert.equal(pickStartConfig({ agent: a10, cooldowns: [cd('cfg-fable', 11)], nowMs: NOW }).config.id, 'cfg-fable')
  assert.equal(pickStartConfig({ agent: a10, cooldowns: [cd('cfg-fable', 9)], nowMs: NOW }).config.id, 'cfg-opus')
  const a0 = agent({ modelCooldownMinutes: 0 })
  assert.equal(agentCooldownMs(a0), 0)
  assert.equal(pickStartConfig({ agent: a0, cooldowns: [cd('cfg-fable', 0)], nowMs: NOW }).config.id, 'cfg-fable')
  // Failover with the agent's window: 0 skips only the config that just failed.
  const next = selectNextFallbackConfig({ agent: a0, failedConfigId: 'cfg-opus', cooldowns: [cd('cfg-fable', 0)], nowMs: NOW, cooldownMs: agentCooldownMs(a0) })
  assert.equal(next.config.id, 'cfg-fable')
  const next60 = selectNextFallbackConfig({ agent: agent(), failedConfigId: 'cfg-opus', cooldowns: [cd('cfg-fable', 30)], nowMs: NOW, cooldownMs: agentCooldownMs(agent()) })
  assert.equal(next60.config.id, 'cfg-third')
})

test('#212 f: minutes are normalized: missing/garbage -> 60, clamped 0..43200 (#214), rounded', () => {
  assert.equal(normalizeCooldownMinutes(undefined), 60)
  assert.equal(normalizeCooldownMinutes(null), 60)
  assert.equal(normalizeCooldownMinutes('x'), 60)
  assert.equal(normalizeCooldownMinutes(0), 0)
  assert.equal(normalizeCooldownMinutes(-5), 0)
  assert.equal(normalizeCooldownMinutes(99999), 43200)
  assert.equal(normalizeCooldownMinutes(12.6), 13)
  assert.equal(agentCooldownMs({}), 3_600_000)
})

// ---- storage and contract ---------------------------------------------------------------------------------

test('#212 g: the column is stored: default 60, saved value kept, omitted on update = unchanged', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t212-db-'))
  const db = createDatabase(join(root, 'data'), {})
  try {
    const a = db.upsertAgent(1, 'default', { name: 'A', role: 'builder', engine: 'codex', modelConfigs: CONFIGS })
    assert.equal(a.modelCooldownMinutes, 60)
    const b = db.upsertAgent(1, 'default', { id: a.id, name: 'A', role: 'builder', engine: 'codex', modelCooldownMinutes: 15 })
    assert.equal(b.modelCooldownMinutes, 15)
    const c = db.upsertAgent(1, 'default', { id: a.id, name: 'A2', role: 'builder', engine: 'codex' })
    assert.equal(c.modelCooldownMinutes, 15, 'an update without the field keeps it')
    assert.equal(db.upsertAgent(1, 'default', { id: a.id, name: 'A', role: 'builder', engine: 'codex', modelCooldownMinutes: 0 }).modelCooldownMinutes, 0)
    assert.equal(db.upsertAgent(1, 'default', { id: a.id, name: 'A', role: 'builder', engine: 'codex', modelCooldownMinutes: 99999 }).modelCooldownMinutes, 43200)
  } finally { try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
})

test('#212 h: saveAgentInput declares modelCooldownMinutes (0..43200 since #214) and stays closed; MCP tools take model_cooldown_minutes', () => {
  const contract = JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8'))
  const model = contract.models.saveAgentInput
  assert.equal(model.additionalProperties, false)
  assert.deepEqual([model.properties.modelCooldownMinutes.type, model.properties.modelCooldownMinutes.minimum, model.properties.modelCooldownMinutes.maximum], ['integer', 0, 43200])
  assert.ok(model.properties.modelCooldownMinutes.description.length > 40)
  assert.equal(contract.models.quickConfigureChiefInput.additionalProperties, false)
  assert.equal(contract.models.quickConfigureChiefInput.properties.modelCooldownMinutes.maximum, 43200)
  const rpc = JSON.stringify(contract.rpc?.['clear-agent-cooldowns'] || contract.operations?.['clear-agent-cooldowns'] || '')
  assert.ok(!/1-hour/.test(rpc), rpc)
  const mcp = readFileSync(new URL('../src/server/mcp-tools.mjs', import.meta.url), 'utf8')
  assert.equal((mcp.match(/model_cooldown_minutes: \{ type: 'integer', minimum: 0, maximum: 43200/g) || []).length, 2)
  assert.equal((mcp.match(/modelCooldownMinutes: input\.model_cooldown_minutes/g) || []).length, 2)
  assert.match(mcp, /失败冷却=\$\{agent\.modelCooldownMinutes \?\? 60\}分钟/)
})

test('#212 i: the UI reads the agent\'s minutes, no fixed 1-hour check left', () => {
  const src = readFileSync(new URL('../src/client/components/AgentManager.jsx', import.meta.url), 'utf8')
  assert.ok(!src.includes('3600000'))
  assert.ok(!src.includes('1 小时故障冷却期'))
  assert.match(src, /data-testid="agent-cooldown-minutes"/)
})

// ---- orchestrator: the three starts -----------------------------------------------------------------------

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t212-'))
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

test('#212 j: build start with the primary cooling starts on the fallback, records it and says why', async () => {
  const ctx = setup()
  try {
    const { agent: a, todo } = await cardFor(ctx, '冷却构建 Agent')
    ctx.db.recordConfigFailure(a.id, 'cfg-fable', 'rate_limited', '429')
    const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id })
    assert.equal(built.activeConfigId, 'cfg-opus')
    const line = events(built).find(e => e.includes('处于故障冷却期'))
    assert.ok(line, JSON.stringify(events(built)))
    assert.match(line, /^failover\|首选（fable：fable · high） 处于故障冷却期（60 分钟），直接从 备选 #1（opus：opus · high） 起跑$/)
    assert.ok(events(built).some(e => e.includes('派发构建至 冷却构建 Agent · 备选 #1（opus')), JSON.stringify(events(built)))
    assert.equal(ctx.runs.length, 1, 'one launch, no attempt on the cooling config')
  } finally { ctx.cleanup() }
})

test('#212 k: build start, cooldown expired for the agent\'s minutes -> primary, no line', async () => {
  const ctx = setup()
  try {
    const { agent: a, todo } = await cardFor(ctx, '短冷却 Agent', { modelCooldownMinutes: 0 })
    ctx.db.recordConfigFailure(a.id, 'cfg-fable', 'rate_limited', '429')
    const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id })
    assert.equal(built.activeConfigId, 'cfg-fable')
    assert.ok(!events(built).some(e => e.includes('故障冷却期')))
  } finally { ctx.cleanup() }
})

// #213: only a config_id the caller named in this call (explicitConfig, as run_build / todo-action pass it) is
// explicit; a bare configId (queued / failover dispatch) is a preference (covered in t213-config-preference).
test('#212 l: build start with an explicit config_id that is cooling keeps it, with a line', async () => {
  const ctx = setup()
  try {
    const { agent: a, todo } = await cardFor(ctx, '指定配置 Agent')
    ctx.db.recordConfigFailure(a.id, 'cfg-fable', 'quota_spent', 'quota exceeded')
    const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, configId: 'cfg-fable', explicitConfig: true })
    assert.equal(built.activeConfigId, 'cfg-fable')
    assert.ok(events(built).some(e => e.startsWith('failover|') && e.includes('仍按指定配置起跑')), JSON.stringify(events(built)))
  } finally { ctx.cleanup() }
})

test('#212 m: review start skips the reviewer\'s cooling primary', async () => {
  const ctx = setup()
  try {
    const { todo } = await cardFor(ctx, '审查前构建 Agent')
    await ctx.orch.saveAgent(ctx.run, { name: '冷却审查 Agent', role: 'reviewer', engine: 'codex', modelConfigs: CONFIGS, modelCooldownMinutes: 30 })
    const reviewer = ctx.db.listAgents(1, 'default').find(a => a.name === '冷却审查 Agent')
    const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id })
    writeFileSync(join(built.worktreePath, 'a.txt'), 'work\n')
    git(built.worktreePath, 'commit', '-am', 'work')
    const s = ctx.sessions.get(built.buildSessionId)
    s.is_running = false
    s.messages.push({ id: 'a-1', role: 'assistant', content: 'done', finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
    await ctx.orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: built.buildSessionId, finish_reason: 'stop' } }, ctx.run)
    ctx.db.recordConfigFailure(reviewer.id, 'cfg-fable', 'rate_limited', '429')
    const reviewing = await ctx.orch.runIndependentReview(ctx.run, { todoId: todo.id, reviewerAgentId: reviewer.id })
    assert.equal(reviewing.phase, 'reviewing')
    const line = events(reviewing).find(e => e.includes('审查：'))
    assert.match(line || '', /^failover\|审查：首选（fable：fable · high） 处于故障冷却期（30 分钟），直接从 备选 #1（opus：opus · high） 起跑$/, JSON.stringify(events(reviewing)))
    const reviewSession = ctx.sessions.get(reviewing.reviewSessionId)
    assert.ok(JSON.stringify(reviewSession).includes('opus') || JSON.stringify(ctx.runs.at(-1)).includes('opus'),
      `review launched on opus: ${JSON.stringify({ reviewSession, last: ctx.runs.at(-1) })}`)
  } finally { ctx.cleanup() }
})

test('#212 n: Chief topic turn skips the Chief\'s cooling primary and records the config on the topic', async () => {
  const ctx = setup()
  try {
    ctx.db.getSettings(1, 'default')
    ctx.db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
    const { topic } = await ctx.orch.createTopic(ctx.run, {})
    const chiefId = ctx.db.getSettings(1, 'default').chiefAgentId
    const chief = ctx.db.getAgent(1, 'default', chiefId)
    await ctx.orch.saveAgent(ctx.run, { ...chief, cooldowns: undefined, modelConfigs: CONFIGS, modelCooldownMinutes: 120 })
    ctx.db.recordConfigFailure(chiefId, 'cfg-fable', 'rate_limited', '429')
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: 'hi' })
    const after = ctx.db.getTopic(1, 'default', topic.id)
    assert.equal(after.activeConfigId, 'cfg-opus')
    const note = after.messages.find(m => m.kind === 'system' && m.text.includes('故障冷却期'))
    assert.match(note?.text || '', /首选（fable：fable · high） 处于故障冷却期（120 分钟），直接从 备选 #1（opus：opus · high） 起跑/)
  } finally { ctx.cleanup() }
})
