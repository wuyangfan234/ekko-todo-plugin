// Todo #242: after #241 the Chief could not write memories in a turn the user typed straight into its session (no
// instructions, no wake, so no token of that turn), and every Chief launch voided the token the session had.
//   - the Chief token is the topic's and stable: every launch (instructions, failover, wake) hands out the same one;
//     only rotate_token, a leak found in a worker prompt, archive or delete void it (then the next launch mints);
//   - a turn without a session id that only has a token an earlier launch brought still writes and approves;
//   - a context rotation carries the same token into the fresh session (carry pack and instructions);
//   - rotate_token (Chief only) voids it at once; the new one comes with the next launch, not in the answer;
//   - no session id and no token stays MEMORY_CALLER_UNVERIFIED (#241).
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
import { buildChiefCarryPack, CHIEF_CARRY_PACK_HEADER } from '../src/server/prompts.mjs'

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()
function makeRepo(root, name) {
  const repoPath = join(root, name)
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  return repoPath
}
const CONFIGS = [{ id: 'cfg-1', label: '主力', engine: 'codex', mode: 'global', provider: 'p1', model: 'model-one', reasoningEffort: 'high' }]
const CHIEF_TOKEN = /\bmat\.[A-Za-z0-9_-]+\.[0-9a-f]{32}\b/g
const BUILD_TOKEN = /\bmct\.[A-Za-z0-9_-]+\.[0-9a-f]{32}\b/g
const chiefTokensIn = text => [...String(text).matchAll(CHIEF_TOKEN)].map(m => m[0])
const TOKEN_LINE = 'Memory Token（话题令牌，换前一直有效）: '

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-242-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, { maxConcurrentBuilds: 8 })
  const orch = createOrchestrator({ db, dataDir, config: { maxConcurrentBuilds: 8, chiefGateResweepMinutes: 0 }, log: { warn() {}, info() {}, error() {} }, settleDelaysMs: [0, 0, 0, 0] })
  let seq = 0
  const sessions = new Map()
  const prompts = []
  const host = {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    // A declared context window, so a context rotation can be due (#178).
    async request(path) { return path === '/api/studio/sessions/context-length' ? { context_length: 100000 } : null },
    sessions: {
      async create(input) { const id = `sess-${++seq}`; sessions.set(id, { id, ...input, model: 'm-test', messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async archive() { return { ok: true } },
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
  const agent = db.listAgents(1, 'default').find(a => a.name === '令牌测试 Agent')
  const { project: projA } = await orch.addProject(run, { name: 'PA', repoPath: makeRepo(root, 'repo-a'), testCommand: 'true' })
  const topic = (await orch.createTopic(run, { projectId: projA.id, autopilot: false })).topic
  /** The Chief turn ends: the host session idles and its run-end event reaches the plugin. */
  const idle = async () => {
    const t = db.getTopic(1, 'default', topic.id)
    if (t?.chiefSessionId && sessions.get(t.chiefSessionId)) {
      sessions.get(t.chiefSessionId).is_running = false
      await orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: t.chiefSessionId } }, run)
    }
    db.updateTopic(1, 'default', topic.id, { isRunning: false })
    // Queued items (none expected) are dropped so the next launch is direct.
    db.clearTopicQueue(1, 'default', topic.id)
  }
  /** One Chief turn through sendTopicMessage; returns { token, sent } (the Chief token of its instructions). */
  const chiefTurn = async (text = '你好') => {
    const n = prompts.length
    await orch.sendTopicMessage(run, { topicId: topic.id, text })
    await new Promise(r => setTimeout(r, 30))
    const sent = prompts.slice(n).find(p => p.instructions.includes('## ROLE'))
    assert.ok(sent, 'the Chief instructions were captured')
    await idle()
    const tokens = chiefTokensIn(sent.instructions)
    assert.equal(tokens.length, 1, 'one Chief token in the instructions')
    return { token: tokens[0], sent }
  }
  /** A wake of the topic's idle Chief session (a card at its merge gate); returns the wake prompt. */
  const wake = async () => {
    const { todo } = await orch.createTodo(run, { projectId: projA.id, topicId: topic.id, title: `关口卡 ${seq}`, kind: 'feature' })
    db.updateTodo(1, 'default', todo.id, { phase: 'review', gateOwner: 'chief', gateKind: 'merge' })
    if (!db.getActiveWatchesForTodo(1, 'default', todo.id).some(w => w.topicId === topic.id)) db.watchTodo(1, 'default', topic.id, todo.id, 'manager')
    db.updateTopic(1, 'default', topic.id, { autopilot: true, isRunning: false })
    const sid = db.getTopic(1, 'default', topic.id).chiefSessionId
    sessions.get(sid).is_running = false
    const n = prompts.length
    await orch.maybeWakeChief(run, 1, 'default', db.getTodo(1, 'default', todo.id), projA, 'review_approved')
    const sent = prompts.slice(n).find(p => p.sessionId === sid)
    assert.ok(sent, 'the wake was launched')
    assert.equal(sent.instructions, '', 'a wake has no instructions')
    await idle()
    db.updateTopic(1, 'default', topic.id, { autopilot: false })
    return sent.input
  }
  /** A card dispatched through startBuild; returns the card and its build token. */
  const startCard = async title => {
    const { todo } = await orch.createTodo(run, { projectId: projA.id, topicId: topic.id, title, agentId: agent.id })
    const built = await orch.startBuild(run, { todoId: todo.id, withPlan: false })
    assert.equal(built.phase, 'building')
    sessions.get(built.buildSessionId).is_running = false
    const last = prompts.filter(p => p.sessionId === built.buildSessionId).at(-1)
    return { card: built, token: [...last.input.matchAll(BUILD_TOKEN)].map(m => m[0])[0], prompt: last.input }
  }
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { dataDir, db, orch, run, tools, agent, projA, topic, prompts, sessions, chiefTurn, wake, startCard, idle, cleanup }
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
}

test('#242 stable: the same topic hands out one Chief token across turns, failover and wakes; it holds for two operations in a row', async () => {
  const ctx = await setup()
  try {
    const { token: t1 } = await ctx.chiefTurn()
    const { token: t2 } = await ctx.chiefTurn('第二轮')
    assert.equal(t2, t1, 'turn 2 gets the token of turn 1')
    const wakeInput = await ctx.wake()
    assert.deepEqual(chiefTokensIn(wakeInput), [t1], 'the wake prompt carries the same token')
    assert.ok(wakeInput.includes(`${TOKEN_LINE}${t1}`))
    // The store gives it out again rather than minting (failover retry and any other launch call the same).
    assert.equal(ctx.db.issueMemoryToken(1, 'default', 'chief', ctx.topic.id), t1)
    // Two Chief operations in a row with the one token.
    const a = passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'A', content: 'a', memory_token: t1 }), 'op 1').data.memory
    passed(await call(ctx, 'manage_memory', { action: 'upsert', memory_id: a.id, title: 'A', content: 'a2', pinned: true, memory_token: t1 }), 'op 2')
    // Card tokens keep their per-round rule: a new build round replaces the build token.
    const { card, token: b1 } = await ctx.startCard('卡1')
    assert.ok(b1)
    assert.notEqual(ctx.db.issueMemoryToken(1, 'default', 'build', card.id), b1, 'a build token is still new every call')
  } finally { ctx.cleanup() }
})

test('#242 a turn the user types straight in (no session id, no instructions, only a token an earlier launch brought) writes scope=project and approves', async () => {
  const ctx = await setup()
  try {
    // An earlier plugin launch brought the token into the session; later launches happen (they used to void it).
    const { token: fromHistory } = await ctx.chiefTurn()
    await ctx.chiefTurn('又一轮')
    await ctx.wake()
    const { token: buildToken } = await ctx.startCard('待审卡')
    const pending = passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: 'P', content: 'p', memory_token: buildToken })).data.memory
    assert.equal(pending.status, 'pending')
    // The user's own turn: the call carries no session id (ctx.run has none) and only the token from history.
    assert.equal(ctx.run.identity.sessionId, undefined)
    const written = passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', scope_id: ctx.projA.id, title: 'U', content: 'u', memory_token: fromHistory }), 'write scope=project').data.memory
    assert.deepEqual([written.scope, written.status], ['project', 'approved'])
    assert.equal(passed(await call(ctx, 'manage_memory', { action: 'approve', memory_id: pending.id, memory_token: fromHistory }), 'approve').data.memory.status, 'approved')
    // #241 unchanged: without any token the same calls are refused.
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', scope_id: ctx.projA.id, title: 'X', content: 'x' }), 'MEMORY_CALLER_UNVERIFIED')
    refusedWith(await call(ctx, 'manage_memory', { action: 'approve', memory_id: pending.id }), 'MEMORY_CALLER_UNVERIFIED')
    refusedWith(await call(ctx, 'manage_memory', { action: 'rotate_token' }), 'MEMORY_CALLER_UNVERIFIED')
  } finally { ctx.cleanup() }
})

test('#242 a context rotation carries the topic\'s token (not a new one) into the fresh session: carry pack and instructions', async () => {
  const ctx = await setup()
  try {
    const { token: t1 } = await ctx.chiefTurn()
    const oldSid = ctx.db.getTopic(1, 'default', ctx.topic.id).chiefSessionId
    // The old session's context is at 70 % of the declared window: the next turn rotates (#178).
    ctx.db.setTopicChiefContext(1, 'default', ctx.topic.id, { sessionId: oldSid, contextTokens: 70000, contextLimit: 100000, updatedAt: Date.now() })
    const { token: t2, sent } = await ctx.chiefTurn('继续推进')
    const newSid = ctx.db.getTopic(1, 'default', ctx.topic.id).chiefSessionId
    assert.notEqual(newSid, oldSid, 'rotated to a fresh session')
    assert.equal(sent.sessionId, newSid)
    assert.ok(sent.input.startsWith(CHIEF_CARRY_PACK_HEADER), 'the turn input starts with the carry pack')
    assert.deepEqual(chiefTokensIn(sent.input), [t1], 'the carry pack (in the fresh session\'s history) has the same token')
    assert.ok(sent.input.includes(`${TOKEN_LINE}${t1}`), 'as the memory token line')
    assert.ok(sent.input.indexOf(TOKEN_LINE) < sent.input.indexOf('继续推进'))
    assert.equal(t2, t1, 'the instructions of the rotated turn have it too')
    assert.ok(sent.instructions.includes(`${TOKEN_LINE}${t1}`))
    passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'R', content: 'r', memory_token: t1 }), 'the carried token holds')
    // The pack builder alone: a line only when given a token.
    assert.ok(!buildChiefCarryPack({}).includes('Memory Token'))
    assert.ok(buildChiefCarryPack({ memoryToken: t1 }).includes(`${TOKEN_LINE}${t1}`))
  } finally { ctx.cleanup() }
})

test('#242 rotate_token: Chief only; the old token is void at once, the answer carries no token, the next launch brings a new one', async () => {
  const ctx = await setup()
  try {
    const { token: old } = await ctx.chiefTurn()
    const { card, token: buildToken } = await ctx.startCard('卡R')
    // A worker cannot rotate (neither with its token nor from its session); the Chief token is untouched.
    refusedWith(await call(ctx, 'manage_memory', { action: 'rotate_token', memory_token: buildToken }), 'MEMORY_ACTION_DENIED', 'worker token')
    const asWorker = { ...ctx.run, identity: { ...ctx.run.identity, sessionId: card.buildSessionId } }
    refusedWith(await ctx.tools.get('manage_memory').execute({ action: 'rotate_token' }, asWorker), 'MEMORY_ACTION_DENIED', 'worker session')
    passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'still', content: 's', memory_token: old }), 'not rotated by a worker')
    // The Chief rotates.
    const res = passed(await call(ctx, 'manage_memory', { action: 'rotate_token', memory_token: old }), 'rotate')
    assert.deepEqual(res.data, { rotated: true, topicId: ctx.topic.id, nextDelivery: 'next_chief_launch' })
    assert.deepEqual(chiefTokensIn(JSON.stringify(res)), [], 'no token in the answer')
    assert.ok(ctx.db.getTopic(1, 'default', ctx.topic.id).messages.some(m => m.kind === 'system' && /总管记忆令牌已作废换新/.test(m.text)), 'the topic says so')
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'old', content: 'o', memory_token: old }), 'MEMORY_TOKEN_INVALID', 'old token after rotate')
    refusedWith(await call(ctx, 'manage_memory', { action: 'rotate_token', memory_token: old }), 'MEMORY_TOKEN_INVALID', 'rotating again with the old one')
    // The next launch brings a new token, and it is stable again.
    const { token: fresh } = await ctx.chiefTurn()
    assert.notEqual(fresh, old)
    passed(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'new', content: 'n', memory_token: fresh }), 'new token')
    const wakeInput = await ctx.wake()
    assert.deepEqual(chiefTokensIn(wakeInput), [fresh], 'the following wake carries the new one')
    // From the Chief's own session (tier 1) rotation works as well.
    const chiefSid = ctx.db.getTopic(1, 'default', ctx.topic.id).chiefSessionId
    const asChief = { ...ctx.run, identity: { ...ctx.run.identity, sessionId: chiefSid } }
    passed(await ctx.tools.get('manage_memory').execute({ action: 'rotate_token' }, asChief), 'rotate from the Chief session')
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: 'x', content: 'x', memory_token: fresh }), 'MEMORY_TOKEN_INVALID')
  } finally { ctx.cleanup() }
})

test('#242 migration: a #241 memory_tokens table (no token_value) gets the column once; its hash-only Chief row is replaced at the next launch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-242-mig-'))
  try {
    const dataDir = join(root, 'data')
    const file = join(dataDir, 'ekko-todo.sqlite')
    let db = createDatabase(dataDir, {})
    db.close()
    // The table as #241 made it, with one Chief row (hash only).
    const w = new DatabaseSync(file)
    try {
      w.exec('DROP TABLE memory_tokens')
      w.exec('CREATE TABLE memory_tokens (kind TEXT NOT NULL, owner_id TEXT NOT NULL, user_id INTEGER NOT NULL, profile TEXT NOT NULL, token_hash BLOB NOT NULL, issued_at INTEGER NOT NULL, PRIMARY KEY (kind, owner_id))')
      w.prepare('INSERT INTO memory_tokens VALUES (?, ?, ?, ?, ?, ?)').run('chief', 'topic-old', 1, 'default', Buffer.alloc(32, 7), 1)
    } finally { w.close() }
    const cols = () => { const r = new DatabaseSync(file, { readOnly: true }); try { return r.prepare('PRAGMA table_info(memory_tokens)').all().map(c => c.name) } finally { r.close() } }
    assert.ok(!cols().includes('token_value'))
    db = createDatabase(dataDir, {}); db.close()
    db = createDatabase(dataDir, {})
    try {
      assert.equal(cols().filter(c => c === 'token_value').length, 1, 'added once')
      const t = db.issueMemoryToken(1, 'default', 'chief', 'topic-old')
      assert.ok(t.startsWith('mat.topic-old.'))
      assert.deepEqual(db.verifyMemoryToken(1, 'default', t), { kind: 'chief', ownerId: 'topic-old' }, 'the new row holds')
      assert.equal(db.issueMemoryToken(1, 'default', 'chief', 'topic-old'), t, 'and is stable from then on')
      // A row of another account is not handed out to this one.
      assert.notEqual(db.issueMemoryToken(2, 'default', 'chief', 'topic-old'), t)
      assert.equal(db.verifyMemoryToken(1, 'default', t), null, 'taken over by the other account, the old value is void')
      // Build / review rows keep no value.
      db.issueMemoryToken(1, 'default', 'build', 'td-x')
      const r = new DatabaseSync(file, { readOnly: true })
      try { assert.equal(r.prepare("SELECT token_value FROM memory_tokens WHERE kind = 'build'").get().token_value, '') } finally { r.close() }
    } finally { db.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
