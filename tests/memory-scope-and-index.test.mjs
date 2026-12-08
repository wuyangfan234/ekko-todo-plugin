// Todo #236: memory index in prompts (title + summary + length, full text through get_memory), the identity gate
// of manage_memory (a worker session writes only pending project memories of its own card's project), the
// review state (pending / approved / rejected; only approved enters a prompt) and the idempotent migration.
// The caller is identified by run.identity.sessionId only: every refusal below has a twin call with the same
// input from another session that passes (only the evidence changes, never the declaration).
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
import { buildChiefInstructions, buildWorkerPrompt, formatMemoryIndex, MEMORY_INDEX_SUMMARY_CHARS } from '../src/server/prompts.mjs'

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()
function makeRepo(root, name) {
  const repoPath = join(root, name)
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  return repoPath
}
const CONFIGS = [{ id: 'cfg-1', label: '主力', engine: 'codex', mode: 'global', provider: 'p1', model: 'model-one', reasoningEffort: 'high' }]

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-236-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, { maxConcurrentBuilds: 8 })
  const orch = createOrchestrator({ db, dataDir, config: { maxConcurrentBuilds: 8 }, log: { warn() {}, info() {}, error() {} }, settleDelaysMs: [0, 0, 0, 0] })
  let seq = 0
  const sessions = new Map()
  // Every prompt the host received: worker input text and Chief instructions, per session.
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
        prompts.push({ sessionId: id, text: `${typeof input === 'string' ? input : JSON.stringify(input)}\n${opts?.instructions || ''}` })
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
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {}, notify() {} } }
  const as = sessionId => ({ ...run, identity: { ...run.identity, sessionId } })
  const tools = new Map()
  registerMcpTools({ extensions: { tools: { register(d) { tools.set(d.name, d); return () => {} } } } }, { db, orchestrator: orch })
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  await orch.saveAgent(run, { name: '记忆测试 Agent', role: 'builder', engine: 'codex', autoFallback: false, modelConfigs: CONFIGS })
  const agent = db.listAgents(1, 'default').find(a => a.name === '记忆测试 Agent')
  const { project: projA } = await orch.addProject(run, { name: 'PA', repoPath: makeRepo(root, 'repo-a'), testCommand: 'true' })
  const { project: projB } = await orch.addProject(run, { name: 'PB', repoPath: makeRepo(root, 'repo-b'), testCommand: 'true' })
  const chiefTopic = (await orch.createTopic(run, { projectId: projA.id, autopilot: false })).topic
  db.updateTopic(1, 'default', chiefTopic.id, { chiefSessionId: 'sess-chief', isRunning: false })
  const startCard = async (title, projectId = projA.id) => {
    const { todo } = await orch.createTodo(run, { projectId, topicId: chiefTopic.id, title, agentId: agent.id })
    const built = await orch.startBuild(run, { todoId: todo.id, withPlan: false })
    assert.equal(built.phase, 'building')
    sessions.get(built.buildSessionId).is_running = false
    return built
  }
  const card = await startCard('记忆卡')
  const workerSid = card.buildSessionId
  assert.ok(workerSid && workerSid !== 'sess-chief')
  // A second card whose review session is 'sess-review' (and whose build session is its own).
  const reviewed = await startCard('审查卡')
  const raw = new DatabaseSync(join(dataDir, 'ekko-todo.sqlite'))
  await orch.saveAgent(run, { name: '另一个 Agent', role: 'builder', engine: 'codex', autoFallback: false, modelConfigs: CONFIGS })
  await orch.saveAgent(run, { name: '审查 Agent', role: 'reviewer', engine: 'codex', autoFallback: false, modelConfigs: CONFIGS })
  const otherAgent = db.listAgents(1, 'default').find(a => a.name === '另一个 Agent')
  const reviewerAgent = db.listAgents(1, 'default').find(a => a.name === '审查 Agent')
  // The reviewed card: review session 'sess-review', reviewer_id as the review dispatch writes it.
  try { raw.prepare("UPDATE todos SET review_session_id = 'sess-review', reviewer_id = ? WHERE id = ?").run(reviewerAgent.id, reviewed.id) } finally { raw.close() }
  const rawRead = fn => { const r = new DatabaseSync(join(dataDir, 'ekko-todo.sqlite'), { readOnly: true }); try { return fn(r) } finally { r.close() } }
  const rawWrite = fn => { const r = new DatabaseSync(join(dataDir, 'ekko-todo.sqlite')); try { return fn(r) } finally { r.close() } }
  const rows = () => rawRead(r => r.prepare('SELECT * FROM memories ORDER BY created_at').all())
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { root, dataDir, db, orch, run, as, tools, agent, otherAgent, reviewerAgent, projA, projB, chiefTopic, card, reviewed, workerSid, startCard, prompts, sessions, rows, rawRead, rawWrite, cleanup }
}

const call = (ctx, name, input, sid) => ctx.tools.get(name).execute(input, sid === undefined ? ctx.run : ctx.as(sid))
// A refusal answers ok: true too (#201): a read or write passes only with ok, no data.refused and the memory in data.
const readOk = (res, label = '') => {
  assert.equal(res.ok, true, `${label} ${JSON.stringify(res)}`)
  assert.notEqual(res.data?.refused, true, `${label} refused: ${res.content}`)
  assert.ok(res.data?.memory?.id, `${label} memory returned`)
  return res
}
const refusedWith = (res, code) => {
  assert.equal(res.data?.refused, true, `refused: ${JSON.stringify(res)}`)
  assert.equal(res.data?.code, code)
  assert.ok(String(res.content).startsWith(`[${code}] `), res.content)
}

/* ---------- 1. index ---------- */

test('#236 index: formatMemoryIndex shows id, title, an 80-character summary and the full length, never the whole content; pinned first', () => {
  const long = `开头${'忆'.repeat(2990)}TAIL-ONLY-IN-FULL-TEXT`
  const mems = [
    { id: 'mem-a', title: '长记忆', content: long, scope: 'project', category: 'pitfall' },
    { id: 'mem-p', title: '置顶记忆', content: '短\n  内容', scope: 'chief', pinned: true },
  ]
  const out = formatMemoryIndex(mems, { maxChars: 3200 })
  assert.ok(!out.includes('TAIL-ONLY-IN-FULL-TEXT'), 'the full content is not injected')
  assert.ok(out.includes(`（共 ${Array.from(long).length} 字）`), out)
  const summary = Array.from(long).slice(0, MEMORY_INDEX_SUMMARY_CHARS).join('')
  assert.ok(out.includes(`长记忆: ${summary}…（共`), out)
  assert.ok(out.indexOf('mem-p 置顶记忆') < out.indexOf('mem-a 长记忆'), 'pinned first')
  assert.ok(out.includes('置顶记忆: 短 内容（共 '), 'whitespace folded in the summary')
  assert.ok(out.includes('get_memory'), 'tells where the full text is')
  // The worker prompt carries the same index (buildWorkerPrompt is read only here).
  const prompt = buildWorkerPrompt({ todo: { id: 't', number: 1, title: 'x', spec: 's' }, project: { name: 'P', repoPath: '/r', defaultBranch: 'main' }, withPlan: false, memories: mems })
  assert.ok(!prompt.includes('TAIL-ONLY-IN-FULL-TEXT'))
  assert.ok(prompt.includes('（共 '))
})

/* ---------- 2. get_memory ---------- */

test('#236 get_memory: full text of an approved, enabled memory; disabled / pending / rejected / unknown are MEMORY_NOT_FOUND', async () => {
  const ctx = await setup()
  try {
    const full = `F${'文'.repeat(3500)}END`
    const ok = await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', scope_id: ctx.projA.id, title: '全文', content: full }, 'sess-chief')
    const id = ok.data.memory.id
    const got = readOk(await call(ctx, 'get_memory', { memory_id: id }, 'sess-chief'))
    assert.equal(got.data.memory.content, full)
    assert.ok(got.content.endsWith('END'))
    // disabled
    await call(ctx, 'manage_memory', { action: 'upsert', memory_id: id, enabled: false }, 'sess-chief')
    assert.equal((await call(ctx, 'get_memory', { memory_id: id }, 'sess-chief')).error, 'MEMORY_NOT_FOUND')
    await call(ctx, 'manage_memory', { action: 'upsert', memory_id: id, enabled: true }, 'sess-chief')
    readOk(await call(ctx, 'get_memory', { memory_id: id }, 'sess-chief'))
    // pending (worker-written)
    const pend = await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: '待审', content: '内容' }, ctx.workerSid)
    assert.equal(pend.data.memory.status, 'pending')
    assert.equal((await call(ctx, 'get_memory', { memory_id: pend.data.memory.id }, 'sess-chief')).error, 'MEMORY_NOT_FOUND')
    // rejected
    await call(ctx, 'manage_memory', { action: 'reject', memory_id: id }, 'sess-chief')
    assert.equal((await call(ctx, 'get_memory', { memory_id: id }, 'sess-chief')).error, 'MEMORY_NOT_FOUND')
    assert.equal((await call(ctx, 'get_memory', { memory_id: 'mem-nope' }, 'sess-chief')).error, 'MEMORY_NOT_FOUND')
    assert.equal(ctx.tools.get('get_memory').readOnly, true)
  } finally { ctx.cleanup() }
})

test('#236 get_memory scope: a worker reads what its prompt can be given (own project, project without id, its card\'s agent); chief / other project / other agent are refused, the Chief reads the same ids', async () => {
  const ctx = await setup()
  try {
    const mk = async input => (await call(ctx, 'manage_memory', { action: 'upsert', title: input.title, content: `${input.title} 正文`, ...input }, 'sess-chief')).data.memory.id
    const own = await mk({ scope: 'project', scope_id: ctx.projA.id, title: '本项目' })
    const noProjectId = await mk({ scope: 'project', title: '无项目 id' })
    assert.equal(ctx.db.getMemory(1, 'default', noProjectId).scopeId, '')
    const global = await mk({ scope: 'chief', title: '全局' })
    const other = await mk({ scope: 'project', scope_id: ctx.projB.id, title: '别项目' })
    const agentMem = await mk({ scope: 'agent', scope_id: ctx.agent.id, title: '本卡 Agent' })
    const otherAgentMem = await mk({ scope: 'agent', scope_id: ctx.otherAgent.id, title: '别的 Agent' })
    const reviewerMem = await mk({ scope: 'agent', scope_id: ctx.reviewerAgent.id, title: '审查 Agent' })
    assert.equal(ctx.card.agentId, ctx.agent.id, 'the card is assigned ctx.agent')
    for (const [id, title] of [[own, '本项目'], [noProjectId, '无项目 id'], [agentMem, '本卡 Agent']]) {
      const res = readOk(await call(ctx, 'get_memory', { memory_id: id }, ctx.workerSid), title)
      assert.equal(res.data.memory.content, `${title} 正文`)
    }
    for (const id of [global, other, otherAgentMem, reviewerMem]) {
      const res = await call(ctx, 'get_memory', { memory_id: id }, ctx.workerSid)
      refusedWith(res, 'MEMORY_SCOPE_DENIED')
      assert.ok(!JSON.stringify(res).includes('正文'), 'no content leaks in the refusal')
      // Same input, Chief session: passes.
      readOk(await call(ctx, 'get_memory', { memory_id: id }, 'sess-chief'))
    }
    // A session the plugin does not know.
    refusedWith(await call(ctx, 'get_memory', { memory_id: own }, 'sess-stranger'), 'MEMORY_CALLER_UNKNOWN')
    // list_memories keeps the caller's filters and intersects them with what the worker may read: no back door.
    assert.deepEqual((await call(ctx, 'list_memories', { scope: 'chief' }, ctx.workerSid)).data.memories.map(m => m.id), [])
    const all = await call(ctx, 'list_memories', {}, ctx.workerSid)
    assert.deepEqual(all.data.memories.map(m => m.id).sort(), [own, noProjectId, agentMem].sort())
    assert.ok(!all.data.memories.some(m => m.scope === 'chief'), 'no chief memory in a worker list')
    assert.ok(!all.content.includes('全局 正文') && !all.content.includes('别的 Agent 正文'))
    assert.deepEqual((await call(ctx, 'list_memories', { scope: 'agent' }, ctx.workerSid)).data.memories.map(m => m.id), [agentMem])
    assert.deepEqual((await call(ctx, 'list_memories', { scope: 'chief' }, 'sess-chief')).data.memories.map(m => m.id), [global])
  } finally { ctx.cleanup() }
})

test('#236 get_memory scope: a reviewer reads its card\'s project (also without project id) and its reviewer agent; chief / other agent / the builder agent are refused', async () => {
  const ctx = await setup()
  try {
    const mk = async input => (await call(ctx, 'manage_memory', { action: 'upsert', title: input.title, content: `${input.title} 正文`, ...input }, 'sess-chief')).data.memory.id
    const own = await mk({ scope: 'project', scope_id: ctx.projA.id, title: '本项目' })
    const noProjectId = await mk({ scope: 'project', title: '无项目 id' })
    const reviewerMem = await mk({ scope: 'agent', scope_id: ctx.reviewerAgent.id, title: '审查 Agent' })
    const global = await mk({ scope: 'chief', title: '全局' })
    const otherAgentMem = await mk({ scope: 'agent', scope_id: ctx.otherAgent.id, title: '别的 Agent' })
    const builderMem = await mk({ scope: 'agent', scope_id: ctx.agent.id, title: '构建 Agent' })
    for (const id of [own, noProjectId, reviewerMem]) readOk(await call(ctx, 'get_memory', { memory_id: id }, 'sess-review'), id)
    for (const id of [global, otherAgentMem, builderMem]) refusedWith(await call(ctx, 'get_memory', { memory_id: id }, 'sess-review'), 'MEMORY_SCOPE_DENIED')
    // reviewer_id empty: no agent memory (fail-closed); project memories stay readable.
    ctx.rawWrite(r => r.prepare("UPDATE todos SET reviewer_id = '' WHERE id = ?").run(ctx.reviewed.id))
    refusedWith(await call(ctx, 'get_memory', { memory_id: reviewerMem }, 'sess-review'), 'MEMORY_SCOPE_DENIED')
    readOk(await call(ctx, 'get_memory', { memory_id: own }, 'sess-review'))
  } finally { ctx.cleanup() }
})

test('#236 get_memory scope: a worker of a card without agent reads the project owner agent\'s memories; with neither, no agent memory', async () => {
  const ctx = await setup()
  try {
    const ownerMem = (await call(ctx, 'manage_memory', { action: 'upsert', scope: 'agent', scope_id: ctx.otherAgent.id, title: '负责人', content: '负责人 正文' }, 'sess-chief')).data.memory.id
    ctx.rawWrite(r => r.prepare("UPDATE todos SET agent_id = '' WHERE id = ?").run(ctx.card.id))
    refusedWith(await call(ctx, 'get_memory', { memory_id: ownerMem }, ctx.workerSid), 'MEMORY_SCOPE_DENIED')
    ctx.rawWrite(r => r.prepare('UPDATE projects SET owner_agent_id = ? WHERE id = ?').run(ctx.otherAgent.id, ctx.projA.id))
    assert.equal(ctx.db.getProject(1, 'default', ctx.projA.id).ownerAgentId, ctx.otherAgent.id)
    readOk(await call(ctx, 'get_memory', { memory_id: ownerMem }, ctx.workerSid))
    // A card without project: a project memory without project id is not injected (collectRelevantMemories needs
    // a projectId), so it is not readable either.
    const noProjectId = (await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: '无项目 id', content: 'x' }, 'sess-chief')).data.memory.id
    readOk(await call(ctx, 'get_memory', { memory_id: noProjectId }, ctx.workerSid))
    ctx.rawWrite(r => r.prepare("UPDATE todos SET project_id = '' WHERE id = ?").run(ctx.card.id))
    refusedWith(await call(ctx, 'get_memory', { memory_id: noProjectId }, ctx.workerSid), 'MEMORY_SCOPE_DENIED')
  } finally { ctx.cleanup() }
})

/* ---------- 3. write scope ---------- */

test('#236 scope: the same scope=chief / scope=agent input is refused from the worker session and written from the Chief session', async () => {
  const ctx = await setup()
  try {
    for (const input of [
      { action: 'upsert', scope: 'chief', title: '全局规则', content: '卡内不得写全局' },
      { action: 'upsert', scope: 'agent', scope_id: ctx.agent.id, title: 'Agent 规则', content: '卡内不得写 Agent' },
    ]) {
      const before = ctx.rows().length
      refusedWith(await call(ctx, 'manage_memory', input, ctx.workerSid), 'MEMORY_SCOPE_DENIED')
      assert.equal(ctx.rows().length, before, 'nothing written')
      const ok = await call(ctx, 'manage_memory', input, 'sess-chief')
      readOk(ok, 'chief write')
      assert.equal(ok.data.memory.scope, input.scope)
      assert.equal(ok.data.memory.status, 'approved')
      assert.equal(ctx.rows().length, before + 1)
    }
  } finally { ctx.cleanup() }
})

test('#236 scope: a worker project write gets scope_id = the card\'s project, source worker, status pending, the card id, not pinned', async () => {
  const ctx = await setup()
  try {
    const res = await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: '坑', content: '构建前先 npm ci', pinned: true }, ctx.workerSid)
    readOk(res, 'worker write')
    const [row] = ctx.rows()
    assert.equal(row.scope, 'project')
    assert.equal(row.scope_id, ctx.projA.id)
    assert.equal(row.source, 'worker')
    assert.equal(row.status, 'pending')
    assert.equal(row.source_todo_id, ctx.card.id)
    assert.equal(row.pinned, 0)
    // Omitted scope is project for a worker too.
    assert.equal((await call(ctx, 'manage_memory', { action: 'upsert', title: '无 scope', content: 'x' }, ctx.workerSid)).data.memory.scope, 'project')
  } finally { ctx.cleanup() }
})

test('#236 caller: a reviewer session (checked before the build session) and an unknown session write nothing; the same input from the worker passes', async () => {
  const ctx = await setup()
  try {
    const input = { action: 'upsert', scope: 'project', title: '审查想写', content: 'x' }
    refusedWith(await call(ctx, 'manage_memory', input, 'sess-review'), 'MEMORY_CALLER_DENIED')
    refusedWith(await call(ctx, 'manage_memory', input, 'sess-stranger'), 'MEMORY_CALLER_UNKNOWN')
    // A session of another account / profile is unknown here.
    const otherProfile = { ...ctx.run, identity: { userId: 1, profile: 'other', sessionId: ctx.workerSid } }
    refusedWith(await ctx.tools.get('manage_memory').execute(input, otherProfile), 'MEMORY_CALLER_UNKNOWN')
    assert.equal(ctx.rows().length, 0)
    readOk(await call(ctx, 'manage_memory', input, ctx.workerSid), 'worker write')
    // The reviewed card's own build session is a worker (of that card): the review session is not.
    readOk(await call(ctx, 'manage_memory', input, ctx.reviewed.buildSessionId), 'other worker write')
    assert.equal(ctx.rows().length, 2)
  } finally { ctx.cleanup() }
})

/* ---------- 4. other project ---------- */

test('#236 project: a worker write to another project is refused; the same input from the Chief and the own project id pass', async () => {
  const ctx = await setup()
  try {
    const foreign = { action: 'upsert', scope: 'project', scope_id: ctx.projB.id, title: '越权', content: '写别人的项目' }
    refusedWith(await call(ctx, 'manage_memory', foreign, ctx.workerSid), 'MEMORY_PROJECT_DENIED')
    assert.equal(ctx.rows().length, 0)
    assert.equal((await call(ctx, 'manage_memory', foreign, 'sess-chief')).data.memory.scopeId, ctx.projB.id)
    const own = await call(ctx, 'manage_memory', { ...foreign, scope_id: ctx.projA.id }, ctx.workerSid)
    readOk(own, 'own project')
    assert.equal(own.data.memory.scopeId, ctx.projA.id)
  } finally { ctx.cleanup() }
})

test('#236 worker updates: only its own pending rows; approved rows, other cards\' rows, delete and approve / reject are refused', async () => {
  const ctx = await setup()
  try {
    const approved = (await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', scope_id: ctx.projA.id, title: '已批', content: '原文' }, 'sess-chief')).data.memory
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', memory_id: approved.id, scope: 'project', title: '已批', content: '改掉' }, ctx.workerSid), 'MEMORY_ACTION_DENIED')
    assert.equal(ctx.db.getMemory(1, 'default', approved.id).content, '原文')
    const mine = (await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: '我的', content: 'v1' }, ctx.workerSid)).data.memory
    const updated = await call(ctx, 'manage_memory', { action: 'upsert', memory_id: mine.id, scope: 'project', title: '我的', content: 'v2' }, ctx.workerSid)
    assert.equal(updated.data.memory.content, 'v2')
    assert.equal(updated.data.memory.status, 'pending')
    // Another card's worker cannot touch it.
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', memory_id: mine.id, scope: 'project', title: '我的', content: 'v3' }, ctx.reviewed.buildSessionId), 'MEMORY_ACTION_DENIED')
    for (const action of ['delete', 'approve', 'reject']) {
      refusedWith(await call(ctx, 'manage_memory', { action, memory_id: mine.id }, ctx.workerSid), 'MEMORY_ACTION_DENIED')
    }
    assert.equal(ctx.db.getMemory(1, 'default', mine.id).status, 'pending')
    // Same approve from the Chief: passes. A Chief update without status keeps the status.
    await call(ctx, 'manage_memory', { action: 'upsert', memory_id: mine.id, content: 'v3' }, 'sess-chief')
    assert.equal(ctx.db.getMemory(1, 'default', mine.id).status, 'pending', 'saving does not approve')
    assert.equal((await call(ctx, 'manage_memory', { action: 'approve', memory_id: mine.id }, 'sess-chief')).data.memory.status, 'approved')
    // Approved now: the worker can no longer change it.
    refusedWith(await call(ctx, 'manage_memory', { action: 'upsert', memory_id: mine.id, scope: 'project', title: '我的', content: 'v4' }, ctx.workerSid), 'MEMORY_ACTION_DENIED')
  } finally { ctx.cleanup() }
})

test('#236 worker update without category keeps the stored category; a new row defaults to convention', async () => {
  const ctx = await setup()
  try {
    const m = (await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', category: 'pitfall', title: '坑', content: 'v1' }, ctx.workerSid)).data.memory
    assert.equal(m.category, 'pitfall')
    const up = await call(ctx, 'manage_memory', { action: 'upsert', memory_id: m.id, scope: 'project', content: 'v2' }, ctx.workerSid)
    assert.equal(up.data.memory.content, 'v2')
    assert.equal(up.data.memory.category, 'pitfall')
    assert.equal((await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: '新', content: 'x' }, ctx.workerSid)).data.memory.category, 'convention')
  } finally { ctx.cleanup() }
})

test('#236 reject keeps the row (not deleted) and hides it; list_memories tags pending and rejected rows for the Chief', async () => {
  const ctx = await setup()
  try {
    const a = (await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: '甲', content: '甲文' }, ctx.workerSid)).data.memory
    const b = (await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: '乙', content: '乙文' }, ctx.workerSid)).data.memory
    await call(ctx, 'manage_memory', { action: 'reject', memory_id: b.id }, 'sess-chief')
    const row = ctx.rows().find(r => r.id === b.id)
    assert.equal(row.status, 'rejected')
    assert.equal(row.content, '乙文')
    const list = await call(ctx, 'list_memories', {}, 'sess-chief')
    assert.ok(list.content.includes(`${a.id} | [待审]`), list.content)
    assert.ok(list.content.includes(`${b.id} | [已驳回]`), list.content)
    assert.deepEqual((await call(ctx, 'list_memories', { status: 'pending' }, 'sess-chief')).data.memories.map(m => m.id), [a.id])
    // The worker's list never shows the rejected row.
    assert.deepEqual((await call(ctx, 'list_memories', {}, ctx.workerSid)).data.memories.map(m => m.id), [a.id])
  } finally { ctx.cleanup() }
})

/* ---------- 5. pending / rejected never reach a prompt ---------- */

test('#236 prompts: a pending memory is in no worker prompt and no Chief instructions (real dispatch paths); approved it is, rejected it is gone again', async () => {
  const ctx = await setup()
  try {
    const marker = 'PENDING-MARKER-236'
    const mem = (await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', title: marker, content: '只有批准后才能注入' }, ctx.workerSid)).data.memory
    assert.equal(mem.status, 'pending')
    const workerPrompt = async label => {
      const built = await ctx.startCard(label)
      const p = ctx.prompts.filter(x => x.sessionId === built.buildSessionId).map(x => x.text).join('\n')
      assert.ok(p.includes(label), `${label}: the worker prompt was captured`)
      return p
    }
    const chiefPrompt = async () => {
      const topic = (await ctx.orch.createTopic(ctx.run, { projectId: ctx.projA.id, autopilot: false })).topic
      const n = ctx.prompts.length
      await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '你好' })
      await new Promise(r => setTimeout(r, 50))
      const p = ctx.prompts.slice(n).map(x => x.text).join('\n')
      assert.ok(p.includes('## ROLE'), 'the Chief instructions were captured')
      return p
    }
    assert.ok(!(await workerPrompt('卡-待审')).includes(marker), 'pending: not in the worker prompt')
    assert.ok(!(await chiefPrompt()).includes(marker), 'pending: not in the Chief instructions')
    await call(ctx, 'manage_memory', { action: 'approve', memory_id: mem.id }, 'sess-chief')
    assert.ok((await workerPrompt('卡-已批')).includes(marker), 'approved: in the worker prompt')
    assert.ok((await chiefPrompt()).includes(marker), 'approved: in the Chief instructions')
    await call(ctx, 'manage_memory', { action: 'reject', memory_id: mem.id }, 'sess-chief')
    assert.ok(!(await workerPrompt('卡-驳回')).includes(marker), 'rejected: not in the worker prompt')
    assert.ok(!(await chiefPrompt()).includes(marker), 'rejected: not in the Chief instructions')
  } finally { ctx.cleanup() }
})

test('#236 prompts: buildWorkerPrompt and buildChiefInstructions drop a pending / rejected entry handed to them directly; an approved twin is kept', () => {
  const base = { scope: 'project', category: 'convention', enabled: true }
  const mems = [
    { ...base, id: 'm1', title: 'PENDING-DIRECT', content: 'p', status: 'pending' },
    { ...base, id: 'm2', title: 'REJECTED-DIRECT', content: 'r', status: 'rejected' },
    { ...base, id: 'm3', title: 'APPROVED-DIRECT', content: 'a', status: 'approved' },
  ]
  const worker = buildWorkerPrompt({ todo: { id: 't', number: 1, title: 'x', spec: 's' }, project: { name: 'P', repoPath: '/r', defaultBranch: 'main' }, withPlan: false, memories: mems })
  const chief = buildChiefInstructions({ topic: { id: 'tp', title: 'T' }, projects: [], agents: [], activeTodos: [], chiefAgent: { id: 'c', name: 'C', memoryEnabled: true }, settings: {}, memories: mems })
  for (const [name, text] of [['worker', worker], ['chief', chief]]) {
    assert.ok(!text.includes('PENDING-DIRECT'), `${name}: pending dropped`)
    assert.ok(!text.includes('REJECTED-DIRECT'), `${name}: rejected dropped`)
    assert.ok(text.includes('APPROVED-DIRECT'), `${name}: approved kept`)
  }
})

test('#236 prompts: listMemories onlyEnabled (the source of every prompt injection) returns approved, enabled rows only', async () => {
  const ctx = await setup()
  try {
    const mk = async (title, sid) => (await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', ...(sid === 'sess-chief' ? { scope_id: ctx.projA.id } : {}), title, content: title }, sid)).data.memory.id
    const approved = await mk('批准的', 'sess-chief')
    const pending = await mk('待审的', ctx.workerSid)
    const rejected = await mk('驳回的', ctx.workerSid)
    await call(ctx, 'manage_memory', { action: 'reject', memory_id: rejected }, 'sess-chief')
    const ids = ctx.db.listMemories(1, 'default', { onlyEnabled: true }).map(m => m.id)
    assert.deepEqual(ids, [approved])
    // Without onlyEnabled (the board / list view) all three are there.
    assert.deepEqual(ctx.db.listMemories(1, 'default').map(m => m.id).sort(), [approved, pending, rejected].sort())
  } finally { ctx.cleanup() }
})

test('#236 Chief TOOLS: group 1 (read only) names get_memory, as docs/CONTRACTS.md says', () => {
  const chief = buildChiefInstructions({ topic: { id: 'tp', title: 'T' }, projects: [], agents: [], activeTodos: [], chiefAgent: { id: 'c', name: 'C', memoryEnabled: true }, settings: {}, memories: [] })
  const line = chief.split('\n').find(l => l.startsWith('1. 查看（只读）：'))
  assert.ok(line, 'group 1 line present')
  assert.ok(line.includes('`get_memory`'), line)
})

/* ---------- 6. migration ---------- */

test('#236 migration: memories of an older database become approved, a second start writes nothing, a pending row stays pending', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-236-mig-'))
  const dataDir = join(root, 'data')
  try {
    mkdirSync(dataDir, { recursive: true })
    const file = join(dataDir, 'ekko-todo.sqlite')
    const legacy = new DatabaseSync(file)
    legacy.exec(`CREATE TABLE memories (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, profile TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'chief',
      scope_id TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'convention', title TEXT NOT NULL, content TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'user',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`)
    legacy.prepare('INSERT INTO memories (id, user_id, profile, scope, title, content, created_at, updated_at) VALUES (?, 1, ?, ?, ?, ?, 100, 200)').run('mem-old1', 'default', 'chief', '老规则', '老内容')
    legacy.prepare('INSERT INTO memories (id, user_id, profile, scope, scope_id, title, content, enabled, created_at, updated_at) VALUES (?, 1, ?, ?, ?, ?, ?, 0, 100, 300)').run('mem-old2', 'default', 'project', 'p1', '停用的', '停用内容')
    legacy.close()
    const read = () => { const r = new DatabaseSync(file, { readOnly: true }); try { return { rows: r.prepare('SELECT * FROM memories ORDER BY id').all(), cols: r.prepare('PRAGMA table_info(memories)').all().map(c => c.name) } } finally { r.close() } }

    let db = createDatabase(dataDir, {})
    assert.deepEqual(db.listMemories(1, 'default').map(m => [m.id, m.status, m.sourceTodoId]).sort(), [['mem-old1', 'approved', ''], ['mem-old2', 'approved', '']])
    assert.deepEqual(db.listMemories(1, 'default', { onlyEnabled: true }).map(m => m.id), ['mem-old1'], 'enabled still decides')
    db.close()
    const first = read()
    assert.equal(first.cols.filter(c => c === 'status').length, 1)
    assert.equal(first.cols.filter(c => c === 'source_todo_id').length, 1)
    assert.deepEqual(first.rows.map(r => [r.id, r.title, r.content, r.status, r.updated_at]), [['mem-old1', '老规则', '老内容', 'approved', 200], ['mem-old2', '停用的', '停用内容', 'approved', 300]])
    // A row that is pending after the upgrade is not reset by the next start.
    const w = new DatabaseSync(file); try { w.prepare("UPDATE memories SET status = 'pending' WHERE id = 'mem-old2'").run() } finally { w.close() }
    db = createDatabase(dataDir, {})
    db.close()
    db = createDatabase(dataDir, {})
    db.close()
    const again = read()
    assert.deepEqual(again.cols, first.cols, 'no column added twice')
    assert.equal(again.rows.length, 2, 'no row added or lost')
    assert.deepEqual(again.rows.map(r => [r.id, r.content, r.status, r.updated_at]), [['mem-old1', '老内容', 'approved', 200], ['mem-old2', '停用内容', 'pending', 300]])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

/* ---------- no session id (#241 closed the #236 residual limit) ---------- */

test('#241 (was the #236 residual): a call without a session id or memory token is refused, a Chief token passes', async () => {
  const ctx = await setup()
  try {
    // The same input a worker session is refused with (see the scope test).
    const input = { action: 'upsert', scope: 'chief', title: '无会话', content: '无 sessionId 的调用' }
    refusedWith(await call(ctx, 'manage_memory', input, ctx.workerSid), 'MEMORY_SCOPE_DENIED')
    refusedWith(await call(ctx, 'manage_memory', input), 'MEMORY_CALLER_UNVERIFIED')
    assert.equal(ctx.rows().filter(r => r.title === '无会话').length, 0, 'nothing written')
    const memory_token = ctx.db.issueMemoryToken(1, 'default', 'chief', ctx.chiefTopic.id)
    const res = readOk(await call(ctx, 'manage_memory', { ...input, memory_token }), 'Chief token')
    assert.equal(res.data.memory.scope, 'chief')
    assert.equal(res.data.memory.status, 'approved')
    assert.equal(res.data.memory.source, 'chief')
  } finally { ctx.cleanup() }
})
