// Todo #239: the approval loop of a worker's pending project memories (B-5).
//   - buildReviewPrompt lists the card's pending memories (status pending, sourceTodoId = the card) and asks one
//     `MEMORY: approve <id>` / `MEMORY: reject <id>` line per entry; it never tells the reviewer to call
//     manage_memory (the review token is read-only);
//   - the review settle reads those lines (parseMemoryVerdicts, independent of VERDICT): reject → rejected, approve →
//     approved, no line → stays pending; malformed lines, unknown ids, ids of another card and rows already
//     approved / rejected change nothing; several lines for one id: the last one counts;
//   - mergeBuild approves what is still pending (visible in the next prompt); closing, deleting, a cancel that
//     discards the work and a review that failed past its automatic retry reject it (rows kept, #243's promotion
//     columns untouched); a plain stop keeps it pending;
//   - the Chief prompt says how the pending queue drains and that workers write skills that enter main with the card.
// Every guard has a twin that passes with only the guarded condition changed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator, parseMemoryVerdicts, parseReviewVerdict } from '../src/server/orchestrator.mjs'
import { registerMcpTools } from '../src/server/mcp-tools.mjs'
import { buildReviewPrompt, buildChiefInstructions, formatPendingMemoryBlock, armCardPrompt, REVIEW_PENDING_MEMORY_MAX_CHARS } from '../src/server/prompts.mjs'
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
const BUILD_TOKEN = /\bmct\.[A-Za-z0-9_-]+\.[0-9a-f]{32}\b/g

async function setup({ autopilot = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-239-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, { maxConcurrentBuilds: 8 })
  const orch = createOrchestrator({ db, dataDir, config: { maxConcurrentBuilds: 8 }, log: { warn() {}, info() {}, error() {} }, settleDelaysMs: [0, 0, 0, 0] })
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
      async run(id, input) {
        runs.push({ id, input: String(input) })
        const s = sessions.get(id)
        if (s) { s.is_running = true; s.messages.push({ id: `u-${++seq}`, role: 'user', content: String(input), timestamp: Math.floor(Date.now() / 1000) }) }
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
  const tools = new Map()
  registerMcpTools({ extensions: { tools: { register(d) { tools.set(d.name, d); return () => {} } } } }, { db, orchestrator: orch })
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  await orch.saveAgent(run, { name: '记忆审批 Agent', role: 'builder', engine: 'codex', autoFallback: false, modelConfigs: CONFIGS })
  const agent = db.listAgents(1, 'default').find(a => a.name === '记忆审批 Agent')
  const { project } = await orch.addProject(run, { name: 'PA', repoPath: makeRepo(root, 'repo-a'), testCommand: 'true' })
  const topic = (await orch.createTopic(run, { projectId: project.id, autopilot })).topic
  const chief = await host.sessions.create({ title: 'chief' })
  db.updateTopic(1, 'default', topic.id, { chiefSessionId: chief.session.id, isRunning: false })
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { root, dataDir, db, orch, run, tools, sessions, runs, agent, project, topic, cleanup }
}

const get = (ctx, id) => ctx.db.getTodo(1, 'default', id)
const timeline = (ctx, id) => (get(ctx, id)?.timeline || []).map(e => String(e.event || ''))
const mem = (ctx, id) => ctx.db.getMemory(1, 'default', id)
const statusOf = (ctx, id) => mem(ctx, id)?.status

async function endRun(ctx, sessionId, text, type = 'chat.run.completed', data = {}) {
  const s = ctx.sessions.get(sessionId)
  s.is_running = false
  if (text) s.messages.push({ id: `a-${s.messages.length}-${Date.now()}`, role: 'assistant', content: text, finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
  await ctx.orch.handleHostEvent({ type, data: { session_id: sessionId, finish_reason: 'stop', ...data } }, ctx.run)
}

/** A card whose worker wrote `titles` as pending project memories through manage_memory (its build token), then
 * committed and ended the round: the card is at the review gate. */
async function cardWithMemories(ctx, titles, { title = '记忆卡' } = {}) {
  const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: ctx.project.id, topicId: ctx.topic.id, title, agentId: ctx.agent.id })
  const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, withPlan: false })
  assert.equal(built.phase, 'building')
  const prompt = ctx.runs.filter(r => r.id === built.buildSessionId).at(-1).input
  const [token] = prompt.match(BUILD_TOKEN) || []
  assert.ok(token, 'the worker prompt carries a build token')
  const ids = []
  for (const t of titles) {
    const res = await ctx.tools.get('manage_memory').execute({ action: 'upsert', scope: 'project', title: t, content: `${t} 的正文：可复用的项目约定。`, memory_token: token }, ctx.run)
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.data?.refused, undefined, JSON.stringify(res))
    const row = res.data.memory
    assert.equal(row.status, 'pending')
    assert.equal(row.sourceTodoId, todo.id)
    ids.push(row.id)
  }
  writeFileSync(join(built.worktreePath, `${todo.id}.txt`), 'feature\n')
  git(built.worktreePath, 'add', '-A'); git(built.worktreePath, 'commit', '-m', 'work')
  await endRun(ctx, built.buildSessionId, 'done')
  assert.equal(get(ctx, todo.id).phase, 'review')
  return { todo: get(ctx, todo.id), ids }
}

/** Dispatch the review of `todoId` and settle it with `text`; returns the review prompt that was sent. */
async function reviewWith(ctx, todoId, text) {
  const reviewing = await ctx.orch.runIndependentReview(ctx.run, { todoId })
  assert.equal(reviewing.phase, 'reviewing')
  const prompt = ctx.runs.filter(r => r.id === reviewing.reviewSessionId).map(r => r.input).filter(t => t.includes('Review Checklist:')).at(-1)
  await endRun(ctx, reviewing.reviewSessionId, text)
  return prompt
}

/** The worker prompt of a fresh card of the same project: what the next round is told. */
async function nextWorkerPrompt(ctx) {
  const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: ctx.project.id, topicId: ctx.topic.id, title: '下一张卡', agentId: ctx.agent.id })
  const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, withPlan: false })
  ctx.sessions.get(built.buildSessionId).is_running = false
  return ctx.runs.filter(r => r.id === built.buildSessionId).at(-1).input
}

const promotionColumns = (ctx, id) => {
  const r = new DatabaseSync(join(ctx.dataDir, 'ekko-todo.sqlite'), { readOnly: true })
  try { return r.prepare('SELECT promoted_from, promote_reason, promoted_by, promoted_at, title, content FROM memories WHERE id = ?').get(id) } finally { r.close() }
}

// ---- 1. the review prompt -------------------------------------------------------------------------------------

test('#239 review prompt: the card\'s pending memories are listed with id + title + summary and one MEMORY line asked per entry; manage_memory is not asked for', async () => {
  const ctx = await setup()
  try {
    const { todo, ids } = await cardWithMemories(ctx, ['约定甲', '约定乙'])
    const other = await cardWithMemories(ctx, ['别卡约定'], { title: '别的卡' })
    const prompt = await reviewWith(ctx, todo.id, 'ok\nVERDICT: APPROVED')
    assert.match(prompt, /Pending Memories of This Card \(project memories the worker wrote on this card, status=pending, 2\):/)
    for (const [i, id] of ids.entries()) assert.ok(prompt.includes(`- ${id} 约定${'甲乙'[i]}: 约定${'甲乙'[i]} 的正文：可复用的项目约定。`), id)
    assert.ok(!prompt.includes(other.ids[0]), 'a pending memory of another card is not listed')
    assert.match(prompt, /MEMORY: approve <memory_id> or MEMORY: reject <memory_id>/)
    assert.match(prompt, /do not call manage_memory \(your token is read-only\)/)
    // The only mention of manage_memory is the prohibition.
    assert.equal(prompt.split('manage_memory').length - 1, 1)
    // The block sits before the worker report and the verdict format is unchanged at the end.
    assert.ok(prompt.indexOf('Pending Memories of This Card') < prompt.indexOf("Worker's Final Report"))
    assert.ok(prompt.trimEnd().endsWith('VERDICT: CHANGES_REQUESTED') || prompt.includes('VERDICT: CHANGES_REQUESTED'))
  } finally { ctx.cleanup() }
})

test('#239 review prompt: a card without pending memories (control) has no block; the formatter drops rows of another card or not pending', () => {
  const todo = { id: 'td-1', number: 1, title: 'T', branch: 'b', spec: 's' }
  const project = { name: 'P', defaultBranch: 'main' }
  assert.doesNotMatch(buildReviewPrompt({ todo, project }), /Pending Memories/)
  const rows = [
    { id: 'mem-a', title: 'A', content: 'a', status: 'pending', sourceTodoId: 'td-1' },
    { id: 'mem-b', title: 'B', content: 'b', status: 'approved', sourceTodoId: 'td-1' },
    { id: 'mem-c', title: 'C', content: 'c', status: 'pending', sourceTodoId: 'td-2' },
  ]
  const block = formatPendingMemoryBlock(todo, rows)
  assert.ok(block.includes('- mem-a A: a'))
  assert.ok(!block.includes('mem-b') && !block.includes('mem-c'))
  assert.equal(formatPendingMemoryBlock(todo, rows.slice(1)), '')
  assert.match(buildReviewPrompt({ todo, project, pendingMemories: rows }), /Pending Memories of This Card[^\n]*1\):\n- mem-a A: a/)
})

test('#239 review prompt: the list stops at the character cap and names the ids left out', () => {
  const todo = { id: 'td-1' }
  const rows = Array.from({ length: 20 }, (_, i) => ({ id: `mem-${String(i).padStart(4, '0')}`, title: `标题${i}`, content: '长'.repeat(200), status: 'pending', sourceTodoId: 'td-1' }))
  const block = formatPendingMemoryBlock(todo, rows)
  const entries = block.split('\n').filter(l => /^- mem-\d{4} /.test(l))
  assert.ok(entries.join('\n').length <= REVIEW_PENDING_MEMORY_MAX_CHARS)
  assert.ok(entries.length > 0 && entries.length < 20)
  const rest = block.split('\n').find(l => l.startsWith('- ('))
  assert.ok(rest.includes(`${20 - entries.length} more`) && rest.includes('mem-0019'))
  // #239 M1: get_memory answers MEMORY_NOT_FOUND for a pending row; the path that reads it in full is list_memories.
  assert.ok(rest.includes('read them in full with list_memories status=pending and your memory_token'), rest)
  assert.ok(!block.includes('get_memory'), 'no pointer to get_memory, which cannot read a pending row')
  assert.match(block, /Read the full text with list_memories status=pending\./)
})

test('#239 M1: the review token line names list_memories only (get_memory cannot read pending rows); the build line is unchanged', () => {
  const review = armCardPrompt('p', `mrt.td-1.${'a'.repeat(32)}`, 'review').text
  assert.match(review, /pass it as memory_token to list_memories of the ekko-todo server/)
  assert.ok(!review.includes('get_memory'), review)
  const build = armCardPrompt('p', `mct.td-1.${'a'.repeat(32)}`, 'build').text
  assert.match(build, /list_memories \/ get_memory read this card's project and agent memories/)
})

// ---- 2. the settle: approve / reject / none --------------------------------------------------------------------

test('#239 settle: reject → rejected at once and out of the next prompt; approve → approved at once and in the next prompt; no line → stays pending', async () => {
  const ctx = await setup()
  try {
    const { todo, ids: [a, b, c] } = await cardWithMemories(ctx, ['批准的', '驳回的', '未判的'])
    await reviewWith(ctx, todo.id, `逐条看过。\nMEMORY: approve ${a}\nMEMORY: reject ${b}\nVERDICT: APPROVED`)
    const card = get(ctx, todo.id)
    assert.equal(card.evidence.reviewVerdict, 'approved', 'the MEMORY lines do not touch the verdict')
    assert.equal(statusOf(ctx, a), 'approved')
    assert.equal(statusOf(ctx, b), 'rejected')
    assert.equal(statusOf(ctx, c), 'pending')
    assert.ok(mem(ctx, b).content.includes('驳回的 的正文'), 'a rejected row keeps its text')
    assert.ok(timeline(ctx, todo.id).some(e => e.startsWith('审查判定本卡待审记忆：转正 1 条') && e.includes(a) && e.includes(`驳回 1 条（数据保留）：${b}`)))
    const next = await nextWorkerPrompt(ctx)
    assert.ok(next.includes(a), 'approved: in the next prompt')
    assert.ok(!next.includes(b), 'rejected: not in a prompt')
    assert.ok(!next.includes(c), 'pending: not in a prompt yet')
  } finally { ctx.cleanup() }
})

test('#239 settle: a CHANGES_REQUESTED review applies its MEMORY lines the same way (independent of the verdict)', async () => {
  const ctx = await setup()
  try {
    const { todo, ids: [a] } = await cardWithMemories(ctx, ['需改卡的记忆'])
    await reviewWith(ctx, todo.id, `MEMORY: reject ${a}\n必改：x\nVERDICT: CHANGES_REQUESTED`)
    assert.equal(get(ctx, todo.id).evidence.reviewVerdict, 'changes_requested')
    assert.equal(statusOf(ctx, a), 'rejected')
  } finally { ctx.cleanup() }
})

test('#239 R1: a review turn with MEMORY lines but no VERDICT (nudged for its verdict) already applies them', async () => {
  const ctx = await setup()
  try {
    const { todo, ids: [a, b] } = await cardWithMemories(ctx, ['催轮批准', '催轮未判'])
    const reviewing = await ctx.orch.runIndependentReview(ctx.run, { todoId: todo.id })
    const runsBefore = ctx.runs.filter(r => r.id === reviewing.reviewSessionId).length
    await endRun(ctx, reviewing.reviewSessionId, `看过两条。\nMEMORY: approve ${a}`)
    const card = get(ctx, todo.id)
    assert.equal(card.phase, 'reviewing', 'nudged, not settled')
    assert.equal(ctx.runs.filter(r => r.id === reviewing.reviewSessionId).length, runsBefore + 1, 'the nudge was sent')
    assert.equal(statusOf(ctx, a), 'approved', 'the MEMORY line of the nudged turn counts')
    assert.equal(statusOf(ctx, b), 'pending')
  } finally { ctx.cleanup() }
})

test('#239 R2: across replies the first judgement applied stands (approve, then reject after the nudge → still approved); within one reply the last line counts', async () => {
  const ctx = await setup()
  try {
    const { todo, ids: [a, b] } = await cardWithMemories(ctx, ['跨轮首判', '同条末行'])
    const reviewing = await ctx.orch.runIndependentReview(ctx.run, { todoId: todo.id })
    await endRun(ctx, reviewing.reviewSessionId, `MEMORY: approve ${a}`)
    assert.equal(get(ctx, todo.id).phase, 'reviewing')
    assert.equal(statusOf(ctx, a), 'approved')
    await endRun(ctx, reviewing.reviewSessionId, `MEMORY: reject ${a}\nMEMORY: approve ${b}\nMEMORY: reject ${b}\nVERDICT: APPROVED`)
    assert.equal(get(ctx, todo.id).evidence.reviewVerdict, 'approved')
    assert.equal(statusOf(ctx, a), 'approved', 'a row already approved by an earlier reply does not change')
    assert.equal(statusOf(ctx, b), 'rejected', 'same reply: the last line counts')
  } finally { ctx.cleanup() }
})

// ---- 3. merge approves what is left -----------------------------------------------------------------------------

test('#239 end to end: worker writes → review gives no judgement → merge → approved and in the next prompt', async () => {
  const ctx = await setup()
  try {
    const { todo, ids: [a] } = await cardWithMemories(ctx, ['合并转正的记忆'])
    await reviewWith(ctx, todo.id, 'ok\nVERDICT: APPROVED')
    assert.equal(statusOf(ctx, a), 'pending')
    assert.ok(!(await nextWorkerPrompt(ctx)).includes(a), 'before the merge: not in a prompt')
    const done = await ctx.orch.mergeBuild(ctx.run, { todoId: todo.id, caller: 'user' })
    assert.equal(done.phase, 'done')
    assert.equal(statusOf(ctx, a), 'approved')
    assert.ok(timeline(ctx, todo.id).some(e => e === `合并：本卡 1 条待审记忆转正：${a}「合并转正的记忆」`))
    assert.ok((await nextWorkerPrompt(ctx)).includes(a), 'after the merge: in the next prompt')
  } finally { ctx.cleanup() }
})

test('#239 merge: a memory the review rejected stays rejected; one of another card stays pending', async () => {
  const ctx = await setup()
  try {
    const { todo, ids: [a, b] } = await cardWithMemories(ctx, ['留', '弃'])
    const other = await cardWithMemories(ctx, ['别卡'], { title: '别的卡' })
    await reviewWith(ctx, todo.id, `MEMORY: reject ${b}\nVERDICT: APPROVED`)
    await ctx.orch.mergeBuild(ctx.run, { todoId: todo.id, caller: 'user' })
    assert.equal(statusOf(ctx, a), 'approved')
    assert.equal(statusOf(ctx, b), 'rejected')
    assert.equal(statusOf(ctx, other.ids[0]), 'pending')
  } finally { ctx.cleanup() }
})

// ---- 4. close / delete / cancel-discard / review failed past the retry → rejected -----------------------------

test('#239 R3: complete_todo (a card done without merge_build) approves its pending memories; #243 columns untouched', async () => {
  const ctx = await setup()
  try {
    const { todo, ids: [a] } = await cardWithMemories(ctx, ['标记完成转正'])
    const before = promotionColumns(ctx, a)
    // The branch is in main (merged by hand), so complete_todo is allowed (#104).
    git(ctx.project.repoPath, 'merge', '--no-ff', '-m', 'merge by hand', todo.branch)
    const done = await ctx.orch.completeTodo(ctx.run, { todoId: todo.id, caller: 'user' })
    assert.equal(done.phase, 'done')
    assert.equal(statusOf(ctx, a), 'approved')
    assert.deepEqual(promotionColumns(ctx, a), before)
    assert.ok(timeline(ctx, todo.id).includes(`标记完成：本卡 1 条待审记忆转正：${a}「标记完成转正」`))
    assert.ok((await nextWorkerPrompt(ctx)).includes(a), 'in the next prompt')
  } finally { ctx.cleanup() }
})

test('#239 close: the card\'s pending memories → rejected, rows kept, #243 promotion columns untouched', async () => {
  const ctx = await setup()
  try {
    const { todo, ids: [a] } = await cardWithMemories(ctx, ['关卡驳回'])
    const before = promotionColumns(ctx, a)
    await ctx.orch.closeTodo(ctx.run, { todoId: todo.id })
    assert.equal(statusOf(ctx, a), 'rejected')
    assert.deepEqual(promotionColumns(ctx, a), before, 'title, content and promoted_* unchanged')
    assert.ok(timeline(ctx, todo.id).includes(`卡已关闭：本卡 1 条待审记忆驳回（数据保留）：${a}「关卡驳回」`))
  } finally { ctx.cleanup() }
})

test('#239 cancel: cancel_build discard=true rejects; a plain stop (control) keeps them pending', async () => {
  const ctx = await setup()
  try {
    const { todo, ids: [a] } = await cardWithMemories(ctx, ['取消驳回'])
    const plain = await cardWithMemories(ctx, ['停止保留'], { title: '停止卡' })
    // Both cards back into a running review, then stopped.
    await ctx.orch.runIndependentReview(ctx.run, { todoId: todo.id })
    await ctx.orch.runIndependentReview(ctx.run, { todoId: plain.todo.id })
    await ctx.tools.get('cancel_build').execute({ todo_id: todo.id, discard: true }, ctx.run)
    await ctx.tools.get('cancel_build').execute({ todo_id: plain.todo.id }, ctx.run)
    assert.equal(statusOf(ctx, a), 'rejected')
    assert.ok(mem(ctx, a), 'row kept')
    assert.equal(statusOf(ctx, plain.ids[0]), 'pending')
  } finally { ctx.cleanup() }
})

test('#239 delete: the card is gone, its memories are rejected and kept', async () => {
  const ctx = await setup()
  try {
    const { todo, ids: [a] } = await cardWithMemories(ctx, ['删卡驳回'])
    await ctx.orch.deleteTodo(ctx.run, { todoId: todo.id })
    assert.equal(get(ctx, todo.id), null)
    assert.equal(statusOf(ctx, a), 'rejected')
  } finally { ctx.cleanup() }
})

test('#239 review failed: the first failure (auto retry follows) keeps them pending; the second (超限) rejects them', async () => {
  const ctx = await setup({ autopilot: true })
  try {
    const { todo, ids: [a] } = await cardWithMemories(ctx, ['审查失败驳回'])
    const reviewing = await ctx.orch.runIndependentReview(ctx.run, { todoId: todo.id })
    await endRun(ctx, reviewing.reviewSessionId, '', 'chat.run.failed', { error: 'HTTP 529 overloaded' })
    const again = get(ctx, todo.id)
    assert.equal(again.phase, 'reviewing', 'redispatched once')
    assert.equal(statusOf(ctx, a), 'pending', 'one failure is not the limit')
    await endRun(ctx, again.reviewSessionId, '', 'chat.run.failed', { error: 'HTTP 529 overloaded' })
    assert.equal(get(ctx, todo.id).gateKind, 'review_failed')
    assert.equal(statusOf(ctx, a), 'rejected')
    assert.ok(timeline(ctx, todo.id).some(e => e.startsWith('审查运行失败超过自动重派上限：本卡 1 条待审记忆驳回')))
  } finally { ctx.cleanup() }
})

// ---- 5. fail-safe parsing ----------------------------------------------------------------------------------------

test('#239 parser: line format, fences, placeholders, last line wins; VERDICT parsing is not affected', () => {
  const text = [
    'MEMORY: approve mem-1',
    '- MEMORY：Reject mem-2',
    '`MEMORY: approve mem-3`',
    'MEMORY: approve',
    'MEMORY: approve <memory_id>',
    'MEMORY: approve mem-4 mem-5',
    'MEMORY: keep mem-6',
    'see MEMORY: approve mem-7 above',
    '```',
    'MEMORY: approve mem-8',
    '```',
    'MEMORY: reject mem-1',
    'VERDICT: APPROVED',
  ].join('\n')
  const { verdicts, malformed } = parseMemoryVerdicts(text)
  assert.deepEqual(verdicts.sort((x, y) => x.id.localeCompare(y.id)), [
    { id: 'mem-1', action: 'reject' }, // last line for the id
    { id: 'mem-2', action: 'reject' },
    { id: 'mem-3', action: 'approve' },
  ])
  assert.equal(malformed, 4, 'no id, placeholder, two ids, unknown action')
  assert.equal(parseReviewVerdict(text), 'approved', 'the verdict is read as before')
  assert.deepEqual(parseMemoryVerdicts('VERDICT: APPROVED').verdicts, [])
})

test('#239 settle fail-safe: no id, unknown id, another card\'s id, a row already approved — nothing changes; the twin pending row of this card does', async () => {
  const ctx = await setup()
  try {
    const { todo, ids: [a, twin] } = await cardWithMemories(ctx, ['已批准', '孪生待审'])
    const other = await cardWithMemories(ctx, ['别卡待审'], { title: '别的卡' })
    ctx.db.upsertMemory(1, 'default', { id: a, status: 'approved' })
    const otherReviewed = ctx.db.listMemories(1, 'default', { status: 'all' }).map(m => `${m.id}:${m.status}`).sort()
    await reviewWith(ctx, todo.id, [
      'MEMORY: approve',
      'MEMORY: approve mem-doesnotexist',
      `MEMORY: approve ${other.ids[0]}`,
      `MEMORY: reject ${a}`,
      `MEMORY: reject ${twin}`,
      'VERDICT: APPROVED',
    ].join('\n'))
    const card = get(ctx, todo.id)
    assert.equal(card.evidence.reviewVerdict, 'approved', 'the settle went through')
    assert.equal(card.phase, 'review')
    assert.equal(statusOf(ctx, a), 'approved', 'already approved: unchanged')
    assert.equal(statusOf(ctx, other.ids[0]), 'pending', 'another card: unchanged')
    assert.equal(mem(ctx, 'mem-doesnotexist'), null, 'nothing created')
    assert.equal(statusOf(ctx, twin), 'rejected', 'the twin: this card, pending → changed')
    const after = ctx.db.listMemories(1, 'default', { status: 'all' }).map(m => `${m.id}:${m.status}`).sort()
    assert.deepEqual(after, otherReviewed.map(r => r === `${twin}:pending` ? `${twin}:rejected` : r), 'only the twin changed')
    const line = timeline(ctx, todo.id).find(e => e.startsWith('审查判定本卡待审记忆：'))
    assert.ok(line.includes(`忽略 2 条（不存在或不属于本卡）：mem-doesnotexist、${other.ids[0]}`), line)
    assert.ok(line.includes('1 行 MEMORY 格式不对'), line)
  } finally { ctx.cleanup() }
})

// ---- 6. the Chief knows -----------------------------------------------------------------------------------------

test('#239 Chief prompt: manage_memory names the pending queue and approve/reject, RECORD says to drain it first, workers\' skills enter main with the card; budgets hold', () => {
  const text = buildChiefInstructions(chiefPromptFixture())
  assert.ok(text.includes('`manage_memory`（approve/reject 待审队列；未判的随合并转正）。'))
  assert.ok(text.includes('worker 会在卡内自写技能，技能随卡提交进入 main。'))
  const record = text.slice(text.indexOf('## RECORD'), text.indexOf('## SCOPE'))
  assert.ok(record.includes('每轮醒来若有待审记忆先处理。'))
  assert.deepEqual(checkChiefPromptBudget(text), [])
  // With a real-length Chief token line (what a launch sends) the budgets still hold.
  const withToken = buildChiefInstructions({ ...chiefPromptFixture(), memoryToken: `mat.topic-1a2b3c4d.${'e'.repeat(32)}` })
  assert.deepEqual(checkChiefPromptBudget(withToken), [])
})

test('#239 docs: CONTRACTS and INFINITE-MODE describe the MEMORY line and the transitions', () => {
  const contracts = readFileSync(new URL('../docs/CONTRACTS.md', import.meta.url), 'utf8')
  const overview = readFileSync(new URL('../docs/INFINITE-MODE.md', import.meta.url), 'utf8')
  for (const doc of [contracts, overview]) {
    assert.match(doc, /MEMORY: approve <id>/)
    assert.match(doc, /#239/)
  }
  assert.match(contracts, /最后一行为准/)
  // R2: the scope of「last line counts」and the cross-reply rule; R4 / R5: known limits.
  assert.match(contracts, /末行为准仅限同一条回复内；跨回复以首次生效为准（已终态的行不再变更）/)
  assert.match(contracts, /驳回不可自动恢复[^\n]*总管手动 `approve`/)
  assert.match(contracts, /用户中途停止[^\n]*MEMORY 行[^\n]*也会被应用/)
  assert.match(contracts, /`completeTodo`[^\n]*`标记完成`/)
})
