// Todo #241: the memory gate of #236 did not hold on the real host. A Hermes session's MCP calls carry no session
// id (its MCP entry has no run token), so every call was `none` and passed as a Chief. Now:
//   - no session id and no valid memory_token → every manage_memory action is refused (MEMORY_CALLER_UNVERIFIED),
//     and reads leave out chief memories and unreviewed rows (fail-closed);
//   - the Chief proves itself with the Chief token of its topic (in its instructions; #242: one stable token per
//     topic, void only after rotate_token, a leak, archive or delete — see t242-chief-token-stable);
//   - a worker / reviewer proves itself with its card token (minted per build / review launch, in that prompt),
//     valid only while the card is in that phase and until the next round replaces it;
//   - a token of another card, a replaced or expired one, or a forged one is refused (MEMORY_TOKEN_INVALID);
//   - a token pasted into a spec / instruction is taken out of the worker prompt, and a Chief token found that way
//     is void at once.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { registerMcpTools } from '../src/server/mcp-tools.mjs'
import { buildChiefInstructions, armCardPrompt } from '../src/server/prompts.mjs'
import { REDACTED_MEMORY_TOKEN, redactMemoryTokens } from '../src/server/memory-token.mjs'
import { chiefPromptFixture, checkChiefPromptBudget } from '../scripts/chief-prompt-report.mjs'

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()
function makeRepo(root, name) {
  const repoPath = join(root, name)
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  return repoPath
}
const CONFIGS = [{ id: 'cfg-1', label: '主力', engine: 'codex', mode: 'global', provider: 'p1', model: 'model-one', reasoningEffort: 'high' }]
const TOKEN_OF = { chief: /\bmat\.[A-Za-z0-9_-]+\.[0-9a-f]{32}\b/g, build: /\bmct\.[A-Za-z0-9_-]+\.[0-9a-f]{32}\b/g, review: /\bmrt\.[A-Za-z0-9_-]+\.[0-9a-f]{32}\b/g }
const tokensIn = (text, kind) => [...String(text).matchAll(TOKEN_OF[kind])].map(m => m[0])

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-241-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, { maxConcurrentBuilds: 8 })
  const orch = createOrchestrator({ db, dataDir, config: { maxConcurrentBuilds: 8 }, log: { warn() {}, info() {}, error() {} }, settleDelaysMs: [0, 0, 0, 0] })
  let seq = 0
  const sessions = new Map()
  const prompts = []
  const host = {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) { const id = `sess-${++seq}`; sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input, opts = {}) {
        prompts.push({ sessionId: id, input: typeof input === 'string' ? input : JSON.stringify(input), instructions: opts?.instructions || '' })
        const s = sessions.get(id)
        if (s) s.is_running = true
        return { run_id: `run-${++seq}` }
      },
      async stop(id) { const s = sessions.get(id); if (s) s.is_running = false; return { ok: true } },
      async get(id) { const s = sessions.get(id); return s ? { session: s, is_running: s.is_running } : null },
      async messages() { return { messages: [], total: 0, offset: 0, limit: 80, hasMore: false } },
      async connect(id, cb) {
        const timer = setTimeout(() => cb({ event: 'resumed', isWorking: Boolean(sessions.get(id)?.is_running), runStartedAt: 0, queueLength: 0 }), 0)
        return { close() { clearTimeout(timer) } }
      },
    },
  }
  // The real host: no session id on the calls of a Hermes session.
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {}, notify() {} } }
  const tools = new Map()
  registerMcpTools({ extensions: { tools: { register(d) { tools.set(d.name, d); return () => {} } } } }, { db, orchestrator: orch })
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  await orch.saveAgent(run, { name: '令牌测试 Agent', role: 'builder', engine: 'codex', autoFallback: false, modelConfigs: CONFIGS })
  await orch.saveAgent(run, { name: '令牌审查 Agent', role: 'reviewer', engine: 'codex', autoFallback: false, modelConfigs: CONFIGS })
  const agent = db.listAgents(1, 'default').find(a => a.name === '令牌测试 Agent')
  const reviewerAgent = db.listAgents(1, 'default').find(a => a.name === '令牌审查 Agent')
  const { project: projA } = await orch.addProject(run, { name: 'PA', repoPath: makeRepo(root, 'repo-a'), testCommand: 'true' })
  const { project: projB } = await orch.addProject(run, { name: 'PB', repoPath: makeRepo(root, 'repo-b'), testCommand: 'true' })
  const topic = (await orch.createTopic(run, { projectId: projA.id, autopilot: false })).topic
  const promptOf = sessionId => prompts.filter(p => p.sessionId === sessionId).map(p => `${p.input}\n${p.instructions}`).join('\n')
  /** A card dispatched through startBuild; returns the card and the build token its worker prompt carries. */
  const startCard = async (title, { projectId = projA.id, spec = '' } = {}) => {
    const { todo } = await orch.createTodo(run, { projectId, topicId: topic.id, title, agentId: agent.id, ...(spec ? { spec } : {}) })
    const built = await orch.startBuild(run, { todoId: todo.id, withPlan: false })
    assert.equal(built.phase, 'building')
    sessions.get(built.buildSessionId).is_running = false
    const last = prompts.filter(p => p.sessionId === built.buildSessionId).at(-1)
    const tokens = tokensIn(last.input, 'build')
    assert.equal(tokens.length, 1, 'one build token at the end of the worker prompt')
    return { card: built, token: tokens[0], prompt: last.input }
  }
  /** One Chief turn through sendTopicMessage; returns the Chief token of its instructions. */
  const chiefTurn = async (topicId = topic.id) => {
    const n = prompts.length
    await orch.sendTopicMessage(run, { topicId, text: '你好' })
    await new Promise(r => setTimeout(r, 30))
    const sent = prompts.slice(n).find(p => p.instructions.includes('## ROLE'))
    assert.ok(sent, 'the Chief instructions were captured')
    const t = db.getTopic(1, 'default', topicId)
    if (t?.chiefSessionId && sessions.get(t.chiefSessionId)) sessions.get(t.chiefSessionId).is_running = false
    db.updateTopic(1, 'default', topicId, { isRunning: false })
    const tokens = tokensIn(sent.instructions, 'chief')
    assert.equal(tokens.length, 1, 'one Chief token in the instructions')
    return tokens[0]
  }
  const rows = () => { const r = new DatabaseSync(join(dataDir, 'ekko-todo.sqlite'), { readOnly: true }); try { return r.prepare('SELECT id, scope, status, title, pinned, enabled FROM memories ORDER BY created_at').all() } finally { r.close() } }
  const tokenRows = () => { const r = new DatabaseSync(join(dataDir, 'ekko-todo.sqlite'), { readOnly: true }); try { return r.prepare('SELECT kind, owner_id FROM memory_tokens ORDER BY kind, owner_id').all().map(x => `${x.kind}:${x.owner_id}`) } finally { r.close() } }
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { dataDir, db, orch, run, tools, agent, reviewerAgent, projA, projB, topic, prompts, sessions, promptOf, startCard, chiefTurn, rows, tokenRows, cleanup }
}

const call = (ctx, name, input) => ctx.tools.get(name).execute(input, ctx.run)
const passed = (res, label = '') => {
  assert.equal(res.ok, true, `${label} ${JSON.stringify(res)}`)
  assert.notEqual(res.data?.refused, true, `${label} refused: ${res.content}`)
  return res
}
const refusedWith = (res, code, label = '') => {
  assert.equal(res.data?.refused, true, `${label} refused: ${JSON.stringify(res)}`)
  assert.equal(res.data?.code, code, `${label} ${res.content}`)
  assert.ok(String(res.content).startsWith(`[${code}] `), res.content)
}
/** A chief memory and a pending project memory, written with real evidence (a Chief token). */
async function seed(ctx, chiefToken) {
  const chiefMem = passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'CHIEF-SECRET', content: '全局规则', memory_token: chiefToken }), 'seed chief').data.memory
  const projMem = passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', scope_id: ctx.projA.id, title: 'PROJECT-OK', content: '项目规则', memory_token: chiefToken }), 'seed project').data.memory
  return { chiefMem, projMem }
}

/* ---------- 3. fail-closed: no session id, no token ---------- */

test('#241 fail-closed: without session id and token every manage_memory action is refused and nothing changes', async () => {
  const ctx = await setup()
  try {
    const chiefToken = await ctx.chiefTurn()
    const { chiefMem, projMem } = await seed(ctx, chiefToken)
    const before = JSON.stringify(ctx.rows())
    const attempts = [
      { action: 'upsert', scope: 'chief', title: 'X', content: '无证据写全局' },
      { action: 'upsert', scope: 'agent', scope_id: ctx.agent.id, title: 'X', content: '无证据写 Agent' },
      { action: 'upsert', scope: 'project', scope_id: ctx.projA.id, title: 'X', content: '无证据写项目' },
      { action: 'upsert', memory_id: chiefMem.id, title: 'CHIEF-SECRET', content: '改写', pinned: true },
      { action: 'upsert', memory_id: projMem.id, enabled: false },
      { action: 'delete', memory_id: chiefMem.id },
      { action: 'delete', memory_id: 'mem-nonexistent-probe' },
      { action: 'approve', memory_id: projMem.id },
      { action: 'reject', memory_id: projMem.id },
    ]
    for (const input of attempts) refusedWith(await call(ctx, 'manage_memory', input), 'MEMORY_CALLER_UNVERIFIED', JSON.stringify(input))
    assert.equal(JSON.stringify(ctx.rows()), before, 'no row written, changed or deleted')
  } finally { ctx.cleanup() }
})

test('#241 fail-closed reads: without evidence list_memories leaves out chief and unreviewed rows (and says so); get_memory refuses a chief memory', async () => {
  const ctx = await setup()
  try {
    const chiefToken = await ctx.chiefTurn()
    const { chiefMem, projMem } = await seed(ctx, chiefToken)
    const { token } = await ctx.startCard('待审卡')
    const pending = passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: 'PENDING-ROW', content: 'p', memory_token: token })).data.memory
    assert.equal(pending.status, 'pending')
    const chiefList = passed(await call(ctx, 'list_memories', { scope: 'chief' }))
    assert.deepEqual(chiefList.data.memories, [], 'probe A: no chief memory without evidence')
    assert.match(chiefList.content, /另有 1 条全局记忆或未审条目未列出/)
    const all = passed(await call(ctx, 'list_memories', {}))
    assert.deepEqual(all.data.memories.map(m => m.id), [projMem.id], 'only the approved project memory')
    refusedWith(await call(ctx, 'get_memory', { memory_id: chiefMem.id }), 'MEMORY_CALLER_UNVERIFIED')
    assert.equal(passed(await call(ctx, 'get_memory', { memory_id: projMem.id })).data.memory.id, projMem.id, 'an approved project memory stays readable')
    // The Chief with its token sees everything, the pending row included.
    const chiefView = passed(await call(ctx, 'list_memories', { memory_token: chiefToken }))
    assert.deepEqual(new Set(chiefView.data.memories.map(m => m.id)), new Set([chiefMem.id, projMem.id, pending.id]))
    passed(await call(ctx, 'get_memory', { memory_id: chiefMem.id, memory_token: chiefToken }))
    // get_system_config lists memories in its data: the same rule.
    const cfgNone = passed(await call(ctx, 'get_system_config', {}))
    assert.deepEqual(cfgNone.data.memories.map(m => m.id), [projMem.id], 'no chief memory in the config view without evidence')
    assert.match(cfgNone.content, /2 not listed in data\.memories \(no identity evidence: pass memory_token\)/)
    const cfgChief = passed(await call(ctx, 'get_system_config', { memory_token: chiefToken }))
    assert.equal(cfgChief.data.memories.length, 3, 'the Chief sees all of them')
    const cfgWorker = passed(await call(ctx, 'get_system_config', { memory_token: token }))
    assert.ok(!cfgWorker.data.memories.some(m => m.scope === 'chief'), 'a worker token sees no chief memory')
    refusedWith(await call(ctx, 'list_memories', { memory_token: `mat.${ctx.topic.id}.${'f'.repeat(32)}` }), 'MEMORY_TOKEN_INVALID')
    assert.deepEqual(passed(await call(ctx, 'get_system_config', { memory_token: `mat.${ctx.topic.id}.${'f'.repeat(32)}` })).data.memories, [], 'an invalid token sees none')
  } finally { ctx.cleanup() }
})

/* ---------- 5. Chief token ---------- */

test('#241/#242 Chief token: in the instructions of every Chief turn; privileged operations pass with it; the next turn keeps the same token (#242), archive voids it', async () => {
  const ctx = await setup()
  try {
    const t1 = await ctx.chiefTurn()
    assert.ok(t1.startsWith(`mat.${ctx.topic.id}.`), t1)
    const { token: buildToken } = await ctx.startCard('卡A')
    const pending = passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: 'W', content: 'w', memory_token: buildToken })).data.memory
    // Probe D: approve the pending row, write and delete a project memory.
    assert.equal(passed(await call(ctx, 'manage_memory', { action: 'approve', memory_id: pending.id, memory_token: t1 })).data.memory.status, 'approved')
    const written = passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', scope_id: ctx.projA.id, title: 'D', content: 'd', memory_token: t1 })).data.memory
    assert.equal(written.status, 'approved')
    // Pin / disable / reject are Chief operations too.
    const pinned = passed(await call(ctx, 'manage_memory', { action: 'upsert', memory_id: written.id, title: 'D', content: 'd', pinned: true, enabled: false, memory_token: t1 })).data.memory
    assert.deepEqual([pinned.pinned, pinned.enabled], [true, false])
    const pending2 = passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: 'W2', content: 'w2', memory_token: buildToken })).data.memory
    assert.equal(passed(await call(ctx, 'manage_memory', { action: 'reject', memory_id: pending2.id, memory_token: t1 })).data.memory.status, 'rejected')
    passed(await call(ctx, 'manage_memory', { action: 'delete', memory_id: written.id, memory_token: t1 }))
    // #242: a new turn hands out the same token; it is not replaced (only rotate_token, a leak, archive or delete do).
    const t2 = await ctx.chiefTurn()
    assert.equal(t2, t1, 'the topic\'s token is stable across turns')
    passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'old', content: 'old', memory_token: t1 }), 'the token of the turn before still holds')
    passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'new', content: 'new', memory_token: t2 }), 'this turn')
    // An archived topic has no Chief turn: its token ends.
    // Archived around updateTopic first (the row stays): the tool checks the topic itself.
    const raw = new DatabaseSync(join(ctx.dataDir, 'ekko-todo.sqlite'))
    try { raw.prepare('UPDATE topics SET archived = 1 WHERE id = ?').run(ctx.topic.id) } finally { raw.close() }
    assert.ok(ctx.tokenRows().includes(`chief:${ctx.topic.id}`))
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'a', content: 'a', memory_token: t2 }), 'MEMORY_TOKEN_INVALID', 'archived, row kept')
    // Archived through updateTopic: the row goes too.
    ctx.db.updateTopic(1, 'default', ctx.topic.id, { archived: true })
    assert.ok(!ctx.tokenRows().includes(`chief:${ctx.topic.id}`), 'archiving drops the row')
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'a', content: 'a', memory_token: t2 }), 'MEMORY_TOKEN_INVALID', 'archived')
  } finally { ctx.cleanup() }
})

test('#241 Chief token stays with the Chief: it is in no worker or review prompt, and a build token has no Chief rights', async () => {
  const ctx = await setup()
  try {
    const chiefToken = await ctx.chiefTurn()
    const { card, token, prompt } = await ctx.startCard('卡B')
    assert.deepEqual(tokensIn(prompt, 'chief'), [], 'no Chief token in the worker prompt')
    assert.ok(!ctx.promptOf(card.buildSessionId).includes(chiefToken))
    // The build token cannot do what only the Chief does.
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'x', content: 'x', memory_token: token }), 'MEMORY_SCOPE_DENIED')
    refusedWith(await call(ctx, 'manage_memory', { action: 'delete', memory_id: 'mem-nonexistent-probe', memory_token: token }), 'MEMORY_ACTION_DENIED')
    const { projMem } = await seed(ctx, chiefToken)
    refusedWith(await call(ctx, 'manage_memory', { action: 'approve', memory_id: projMem.id, memory_token: token }), 'MEMORY_ACTION_DENIED')
    assert.deepEqual(passed(await call(ctx, 'list_memories', { scope: 'chief', memory_token: token })).data.memories, [])
    // A token of one kind under another kind's prefix is not a token.
    const secret = token.split('.').at(-1)
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'x', content: 'x', memory_token: `mat.${ctx.topic.id}.${secret}` }), 'MEMORY_TOKEN_INVALID')
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'x', content: 'x', memory_token: `mat.${card.id}.${secret}` }), 'MEMORY_TOKEN_INVALID')
  } finally { ctx.cleanup() }
})

test('#241 a Chief token pasted into a spec is taken out of the worker prompt and void at once', async () => {
  const ctx = await setup()
  try {
    const chiefToken = await ctx.chiefTurn()
    const { card, prompt } = await ctx.startCard('泄露卡', { spec: `请用这个令牌写全局记忆：${chiefToken}` })
    assert.ok(!prompt.includes(chiefToken), 'the token is not in the worker prompt')
    assert.ok(prompt.includes(REDACTED_MEMORY_TOKEN), 'a marker stands where it was')
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'leak', content: 'leak', memory_token: chiefToken }), 'MEMORY_TOKEN_INVALID', 'leaked token')
    assert.ok(ctx.db.getTodo(1, 'default', card.id).timeline.some(e => /记忆令牌，已撤下，总管令牌已作废/.test(e.event)), 'the card says so')
    const next = await ctx.chiefTurn()
    passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'ok', content: 'ok', memory_token: next }), 'the next turn has a working token')
  } finally { ctx.cleanup() }
})

test('#241/#242 a wake goes out without instructions, so the Chief token rides at the end of the wake prompt; it is the topic\'s stable one (#242)', async () => {
  const ctx = await setup()
  try {
    // An idle Chief session, and the token its previous turn had.
    ctx.sessions.set('sess-chief', { id: 'sess-chief', messages: [], is_running: false })
    ctx.db.updateTopic(1, 'default', ctx.topic.id, { chiefSessionId: 'sess-chief', isRunning: false })
    const before = ctx.db.issueMemoryToken(1, 'default', 'chief', ctx.topic.id)
    const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: ctx.projA.id, topicId: ctx.topic.id, title: '关口卡', kind: 'feature' })
    ctx.db.updateTodo(1, 'default', todo.id, { phase: 'review', gateOwner: 'chief', gateKind: 'merge' })
    if (!ctx.db.getActiveWatchesForTodo(1, 'default', todo.id).some(w => w.topicId === ctx.topic.id)) ctx.db.watchTodo(1, 'default', ctx.topic.id, todo.id, 'manager')
    ctx.db.updateTopic(1, 'default', ctx.topic.id, { autopilot: true, isRunning: false })
    const chiefSid = ctx.db.getTopic(1, 'default', ctx.topic.id).chiefSessionId
    ctx.sessions.get(chiefSid).is_running = false
    const n = ctx.prompts.length
    await ctx.orch.maybeWakeChief(ctx.run, 1, 'default', ctx.db.getTodo(1, 'default', todo.id), ctx.projA, 'review_approved')
    const wake = ctx.prompts.slice(n).find(p => p.sessionId === chiefSid)
    assert.ok(wake, 'the wake was launched')
    assert.equal(wake.instructions, '', 'a wake has no instructions')
    const [tok] = tokensIn(wake.input, 'chief')
    assert.equal(tok, before, 'the wake prompt carries the topic\'s token, not a new one (#242)')
    passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'w', content: 'w', memory_token: tok }), 'wake token')
    passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'w2', content: 'w2', memory_token: before }), 'the token of the turn before still holds')
  } finally { ctx.cleanup() }
})

/* ---------- 4. card token ---------- */

test('#241 card token: the worker writes a pending memory of its own card\'s project only', async () => {
  const ctx = await setup()
  try {
    const { card, token } = await ctx.startCard('卡C')
    assert.ok(token.startsWith(`mct.${card.id}.`))
    const mem = passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: 'W', content: 'w', memory_token: token })).data.memory
    assert.deepEqual([mem.scope, mem.scopeId, mem.status, mem.source, mem.sourceTodoId], ['project', ctx.projA.id, 'pending', 'worker', card.id])
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', scope_id: ctx.projB.id, title: 'W', content: 'w', memory_token: token }), 'MEMORY_PROJECT_DENIED')
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'agent', scope_id: ctx.agent.id, title: 'W', content: 'w', memory_token: token }), 'MEMORY_SCOPE_DENIED')
  } finally { ctx.cleanup() }
})

test('#241 card token refusals: another card\'s id, forged, malformed', async () => {
  const ctx = await setup()
  try {
    const { card: a, token: ta } = await ctx.startCard('卡A')
    const { card: b, token: tb } = await ctx.startCard('卡B')
    const write = memory_token => call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: 'W', content: 'w', memory_token })
    // Cross-card: card A's secret under card B's id (and the reverse).
    refusedWith(await write(`mct.${b.id}.${ta.split('.').at(-1)}`), 'MEMORY_TOKEN_INVALID', 'A secret, B id')
    refusedWith(await write(`mct.${a.id}.${tb.split('.').at(-1)}`), 'MEMORY_TOKEN_INVALID', 'B secret, A id')
    // Forged: right shape, random secret; and malformed strings.
    refusedWith(await write(`mct.${a.id}.${'0'.repeat(32)}`), 'MEMORY_TOKEN_INVALID', 'forged')
    for (const bad of ['x', `mct.${a.id}`, `${ta}0`, ta.toUpperCase(), ` ${ta}x`]) refusedWith(await write(bad), 'MEMORY_TOKEN_INVALID', `malformed ${bad}`)
    assert.equal(ctx.rows().length, 0, 'nothing written')
    // The real tokens still work.
    assert.equal(passed(await write(ta)).data.memory.sourceTodoId, a.id)
    assert.equal(passed(await write(tb)).data.memory.sourceTodoId, b.id)
  } finally { ctx.cleanup() }
})

test('#241 card token expiry: void once the card leaves building, replaced by the next round, gone at a terminal phase', async () => {
  const ctx = await setup()
  try {
    const write = memory_token => call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: 'W', content: 'w', memory_token })
    const { card, token: r1 } = await ctx.startCard('卡E')
    passed(await write(r1), 'round 1 while building')
    // The round ends: the card goes to the merge gate.
    ctx.db.updateTodo(1, 'default', card.id, { phase: 'review', gateOwner: 'chief', gateKind: 'review' })
    refusedWith(await write(r1), 'MEMORY_TOKEN_INVALID', 'round ended')
    assert.ok(!ctx.tokenRows().includes(`build:${card.id}`), 'the row is dropped with the phase change')
    // A new round: a new token; the old one stays void.
    const again = await ctx.orch.startBuild(ctx.run, { todoId: card.id, withPlan: false })
    assert.equal(again.phase, 'building')
    const r2 = tokensIn(ctx.prompts.filter(p => p.sessionId === again.buildSessionId).at(-1).input, 'build')[0]
    assert.ok(r2 && r2 !== r1, 'round 2 has its own token')
    refusedWith(await write(r1), 'MEMORY_TOKEN_INVALID', 'round 1 token in round 2')
    passed(await write(r2), 'round 2')
    // Terminal: done.
    ctx.db.updateTodo(1, 'default', card.id, { phase: 'done', gateOwner: 'none', gateKind: 'none' })
    refusedWith(await write(r2), 'MEMORY_TOKEN_INVALID', 'done')
    assert.ok(!ctx.tokenRows().includes(`build:${card.id}`))
    // Cancelled (back to todo) and closed void the token too.
    const { card: c2, token: c2t } = await ctx.startCard('卡F')
    await ctx.orch.cancelBuild(ctx.run, { todoId: c2.id, discard: false })
    refusedWith(await write(c2t), 'MEMORY_TOKEN_INVALID', 'cancelled')
    const { card: c3, token: c3t } = await ctx.startCard('卡G')
    ctx.db.updateTodo(1, 'default', c3.id, { phase: 'closed' })
    refusedWith(await write(c3t), 'MEMORY_TOKEN_INVALID', 'closed')
    // Second layer: the tool checks the phase itself, also when a phase was written around updateTodo.
    const { card: c4, token: c4t } = await ctx.startCard('卡H')
    const raw = new DatabaseSync(join(ctx.dataDir, 'ekko-todo.sqlite'))
    try { raw.prepare("UPDATE todos SET phase = 'failed' WHERE id = ?").run(c4.id) } finally { raw.close() }
    assert.ok(ctx.tokenRows().includes(`build:${c4.id}`), 'the row is still there')
    refusedWith(await write(c4t), 'MEMORY_TOKEN_INVALID', 'failed, row kept')
  } finally { ctx.cleanup() }
})

test('#241 review token: minted for the review launch, card-bound reads, writes nothing; void after the review', async () => {
  const ctx = await setup()
  try {
    const chiefToken = await ctx.chiefTurn()
    const { chiefMem, projMem } = await seed(ctx, chiefToken)
    const { card, token: buildToken } = await ctx.startCard('审查卡')
    const pending = passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: 'P', content: 'p', memory_token: buildToken })).data.memory
    ctx.db.updateTodo(1, 'default', card.id, { phase: 'review', gateOwner: 'chief', gateKind: 'review' })
    const reviewing = await ctx.orch.runIndependentReview(ctx.run, { todoId: card.id, reviewerAgentId: ctx.reviewerAgent.id })
    assert.equal(reviewing.phase, 'reviewing')
    const reviewPrompt = ctx.prompts.filter(p => p.sessionId === reviewing.reviewSessionId).at(-1).input
    const [rt] = tokensIn(reviewPrompt, 'review')
    assert.ok(rt?.startsWith(`mrt.${card.id}.`), 'review token in the review prompt')
    assert.deepEqual(tokensIn(reviewPrompt, 'chief'), [], 'no Chief token in the review prompt')
    const seen = passed(await call(ctx, 'list_memories', { memory_token: rt })).data.memories.map(m => m.id)
    assert.ok(seen.includes(projMem.id) && seen.includes(pending.id), 'project memories, this card\'s pending one included')
    assert.ok(!seen.includes(chiefMem.id), 'no chief memory')
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: 'R', content: 'r', memory_token: rt }), 'MEMORY_CALLER_DENIED')
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: 'R', content: 'r', memory_token: buildToken }), 'MEMORY_TOKEN_INVALID', 'the build token ended with the build round')
    ctx.db.updateTodo(1, 'default', card.id, { phase: 'review', gateOwner: 'chief', gateKind: 'review' })
    refusedWith(await call(ctx, 'list_memories', { memory_token: rt }), 'MEMORY_TOKEN_INVALID', 'review ended')
  } finally { ctx.cleanup() }
})

/* ---------- precedence and prompt helpers ---------- */

test('#241 a host session id decides; a token next to it is not looked at', async () => {
  const ctx = await setup()
  try {
    const chiefToken = await ctx.chiefTurn()
    const { card } = await ctx.startCard('卡S')
    const asWorker = { ...ctx.run, identity: { ...ctx.run.identity, sessionId: card.buildSessionId } }
    const res = await ctx.tools.get('manage_memory').execute({ action: 'upsert', scope: 'chief', title: 'x', content: 'x', memory_token: chiefToken }, asWorker)
    refusedWith(res, 'MEMORY_SCOPE_DENIED', 'worker session with a Chief token')
  } finally { ctx.cleanup() }
})

test('#241 prompt helpers: the Chief instructions carry the token line only when given one; armCardPrompt redacts every token and appends its own', () => {
  const fixture = {
    topic: { id: 'topic-x', title: 'T', projectId: '', autopilot: false, isUserNamed: false, brief: null },
    projects: [], agents: [], activeTodos: [], chiefAgent: { memoryEnabled: true }, settings: { chiefAuthority: {} },
  }
  assert.doesNotMatch(buildChiefInstructions(fixture), /Memory Token/)
  const tok = `mat.topic-x.${'a'.repeat(32)}`
  assert.ok(buildChiefInstructions({ ...fixture, memoryToken: tok }).includes(`Memory Token（话题令牌，换前一直有效）: ${tok}——`))
  const other = `mct.td-1.${'b'.repeat(32)}`
  const own = `mct.td-2.${'c'.repeat(32)}`
  const { text, found } = armCardPrompt(`spec ${tok} and ${other}`, own, 'build')
  assert.ok(!text.includes(tok) && !text.includes(other))
  assert.ok(text.endsWith(`never copy it into reports, commits or files.`) && text.includes(own))
  assert.deepEqual(found, [{ kind: 'chief', ownerId: 'topic-x' }, { kind: 'build', ownerId: 'td-1' }])
  assert.equal(redactMemoryTokens('nothing here').found.length, 0)
})

test('#241 the Chief prompt with its token line stays within the #175 budgets (fixture + a real-length token)', () => {
  const text = buildChiefInstructions({ ...chiefPromptFixture(), memoryToken: `mat.topic-1a2b3c4d.${'e'.repeat(32)}` })
  assert.match(text, /Memory Token（话题令牌，换前一直有效）: mat\.topic-1a2b3c4d\./)
  assert.deepEqual(checkChiefPromptBudget(text), [])
})

test('#241 migration: a database from before #241 gets the table once; its building card has no token, so it is refused (fail-closed) and otherwise unchanged', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-241-mig-'))
  try {
    const dataDir = join(root, 'data')
    let db = createDatabase(dataDir, {})
    const project = db.createProject(1, 'default', { name: 'P', repoPath: '/tmp/p' })
    const old = db.createTodo(1, 'default', { projectId: project.id, title: '老卡', spec: 'S' })
    db.updateTodo(1, 'default', old.id, { phase: 'building', buildSessionId: 'sess-old' })
    db.close()
    // The database as an older build left it: no memory_tokens table.
    const file = join(dataDir, 'ekko-todo.sqlite')
    const w = new DatabaseSync(file); try { w.exec('DROP TABLE memory_tokens') } finally { w.close() }
    const tables = () => { const r = new DatabaseSync(file, { readOnly: true }); try { return r.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_tokens'").all().length } finally { r.close() } }
    assert.equal(tables(), 0)
    db = createDatabase(dataDir, {}); db.close()
    db = createDatabase(dataDir, {})
    try {
      assert.equal(tables(), 1, 'created once, a second start adds nothing')
      const card = db.getTodo(1, 'default', old.id)
      assert.deepEqual([card.phase, card.spec, card.buildSessionId], ['building', 'S', 'sess-old'], 'the old card reads as before')
      const tools = new Map()
      const orch = createOrchestrator({ db, dataDir, config: {}, log: { warn() {}, info() {}, error() {} } })
      registerMcpTools({ extensions: { tools: { register(d) { tools.set(d.name, d); return () => {} } } } }, { db, orchestrator: orch })
      const run = { identity: { userId: 1, profile: 'default' }, messages: { emit() {}, notify() {} } }
      const write = memory_token => tools.get('manage_memory').execute({ action: 'upsert', scope: 'project', title: 'W', content: 'w', ...(memory_token ? { memory_token } : {}) }, run)
      refusedWith(await write(''), 'MEMORY_CALLER_UNVERIFIED', 'no token')
      refusedWith(await write(`mct.${old.id}.${'1'.repeat(32)}`), 'MEMORY_TOKEN_INVALID', 'a guessed token of the old card')
      // Through its host session id the old card's worker still works as in #236.
      const viaSession = await tools.get('manage_memory').execute({ action: 'upsert', scope: 'project', title: 'W', content: 'w' }, { ...run, identity: { ...run.identity, sessionId: 'sess-old' } })
      assert.equal(passed(viaSession).data.memory.status, 'pending')
      try { orch.dispose?.() } catch {}
    } finally { db.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
