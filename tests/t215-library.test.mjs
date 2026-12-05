// #215: 档案 (library) and 「记忆已更新」.
//  - documents table: plans and text deliverables archived per card + kind (updated in place), keyset pages newest
//    first without text, server-side search, single delete; never touched by retention.
//  - written by the settle paths (text deliverable with the full text, plan round), failures never reach the card.
//  - RPCs list-documents / get-document / delete-document checked against the contract.
//  - client: day groups in Asia/Shanghai, list query input, memory change detection with local-write suppression.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { normalizePosixPath, resolveMarkdownImageSrc, rewriteDocImages } from '../src/shared/doc-image-path.mjs'
import { effectiveDocumentBaseDir, pickDocumentBaseDir } from '../src/server/document-base.mjs'
import { readLocalFile } from '../src/server/local-file.mjs'
import { join } from 'node:path'
import { createDatabase, DOCUMENT_MAX_CHARS } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { registerAllRpcs } from '../src/server/rpc-handlers.mjs'
import { assertContracts } from '../sdk/harness/contracts.mjs'
import { shanghaiDayGroup, shanghaiDayKey } from '../src/shared/shanghai-time.mjs'
import { formatDocChars, groupDocuments, headingIds, libraryQueryInput, mergeDocumentPage, wantsToc, CODE_COPIED_MS, LIBRARY_EMPTY_TEXT, LIBRARY_KIND_FILTERS, LIBRARY_KIND_LABEL, LIBRARY_TOC_MIN_CHARS } from '../src/client/library-view.js'
import { diffMemoryUpdates, memoryNoticeTitle, memorySignature, recentMemoryIds, saveMemoryPayload, LOCAL_MEMORY_WRITE_WINDOW_MS } from '../src/client/memory-notice.js'
import { validateModel } from '../sdk/harness/contracts.mjs'
import { dangerCopy } from '../src/client/interaction.js'

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const contract = assertContracts(JSON.parse(read('contracts/plugin.json')))
const quiet = { warn() {}, info() {}, error() {} }

function freshDb() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t215-'))
  const db = createDatabase(join(root, 'data'), {})
  return { root, db, cleanup: () => { try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) } }
}

// ---- data layer --------------------------------------------------------------------------------------------

test('#215 ① same card + kind is updated in place: one row, created_at kept, updated_at / text / chars refreshed', () => {
  const { db, cleanup } = freshDb()
  try {
    const a = db.upsertDocument(1, 'default', { todoId: 'td-1', projectId: 'p1', agentId: 'ag', agentName: '主程', kind: 'plan', title: 'X（方案）', text: '第一版', now: 1000 })
    const b = db.upsertDocument(1, 'default', { todoId: 'td-1', projectId: 'p1', agentId: 'ag', agentName: '主程', kind: 'plan', title: 'X（方案）', text: '第二版更长', now: 5000 })
    const c = db.upsertDocument(1, 'default', { todoId: 'td-1', kind: 'deliverable', title: 'X', text: '报告', now: 6000 })
    assert.equal(a.id, b.id, 'same row')
    assert.notEqual(c.id, a.id, 'another kind is another row')
    assert.equal(b.createdAt, 1000)
    assert.equal(b.updatedAt, 5000)
    assert.equal(b.chars, '第二版更长'.length)
    assert.equal(db.getDocument(1, 'default', a.id).text, '第二版更长')
    assert.equal(db.listDocumentsPage(1, 'default').total, 2)
    // Another user / profile sees nothing of it and cannot read it.
    assert.equal(db.listDocumentsPage(2, 'default').total, 0)
    assert.equal(db.getDocument(1, 'other', a.id), null)
  } finally { cleanup() }
})

test('#215 ①b text over 200,000 characters is cut and flagged; chars keeps the full length', () => {
  const { db, cleanup } = freshDb()
  try {
    const long = 'a'.repeat(DOCUMENT_MAX_CHARS + 10)
    const d = db.upsertDocument(1, 'default', { todoId: 'td-9', kind: 'deliverable', title: 'big', text: long })
    assert.equal(DOCUMENT_MAX_CHARS, 200000)
    assert.equal(d.truncated, true)
    assert.equal(d.chars, DOCUMENT_MAX_CHARS + 10)
    assert.equal(db.getDocument(1, 'default', d.id).text.length, DOCUMENT_MAX_CHARS)
    const small = db.upsertDocument(1, 'default', { todoId: 'td-9', kind: 'deliverable', title: 'big', text: 'ok' })
    assert.equal(small.truncated, false, 'the flag follows the latest text')
  } finally { cleanup() }
})

test('#215 ②③ keyset pages: newest first, no row skipped or repeated across equal timestamps, items never carry text', () => {
  const { db, cleanup } = freshDb()
  try {
    for (let i = 0; i < 120; i++) db.upsertDocument(1, 'default', { kind: i % 2 ? 'plan' : 'deliverable', title: `doc ${i}`, text: `body ${i}`, now: 10_000 + Math.floor(i / 3) })
    const seen = []
    let cursor = {}
    let pages = 0
    for (;;) {
      const page = db.listDocumentsPage(1, 'default', { limit: 50, ...cursor })
      pages += 1
      assert.equal(page.total, 120)
      for (const it of page.items) assert.equal(Object.hasOwn(it, 'text'), false, 'no text in a list item')
      seen.push(...page.items)
      if (!page.nextBefore) break
      cursor = { before: page.nextBefore, beforeId: page.nextBeforeId }
    }
    assert.equal(pages, 3)
    assert.equal(seen.length, 120)
    assert.equal(new Set(seen.map(d => d.id)).size, 120)
    for (let i = 1; i < seen.length; i++) {
      const a = seen[i - 1]; const b = seen[i]
      assert.ok(a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && a.id > b.id), 'updatedAt DESC, id DESC')
    }
    // Default page size is 50, the ceiling 200.
    assert.equal(db.listDocumentsPage(1, 'default').items.length, 50)
    assert.equal(db.listDocumentsPage(1, 'default', { limit: 1000 }).items.length, 120)
  } finally { cleanup() }
})

test('#215 ④ search matches title or text on the server (Chinese fragments, % _ literal), kind and project filters', () => {
  const { db, cleanup } = freshDb()
  try {
    db.upsertDocument(1, 'default', { todoId: 't1', projectId: 'p1', kind: 'plan', title: '登录重构（方案）', text: '拆分 session 模块' })
    db.upsertDocument(1, 'default', { todoId: 't2', projectId: 'p2', kind: 'deliverable', title: '展会招商说明', text: '覆盖率 100% 的 a_b 指标' })
    db.upsertDocument(1, 'default', { todoId: 't3', projectId: 'p1', kind: 'deliverable', title: '周报', text: '无关内容' })
    const titles = f => db.listDocumentsPage(1, 'default', f).items.map(d => d.title).sort()
    assert.deepEqual(titles({ query: '登录' }), ['登录重构（方案）'], 'title hit')
    assert.deepEqual(titles({ query: 'session' }), ['登录重构（方案）'], 'text hit')
    assert.deepEqual(titles({ query: '招商' }), ['展会招商说明'])
    assert.deepEqual(titles({ query: '100%' }), ['展会招商说明'], '% is literal')
    assert.deepEqual(titles({ query: 'a_b' }), ['展会招商说明'], '_ is literal')
    assert.deepEqual(titles({ query: '1%0' }), [], 'no wildcard match')
    assert.deepEqual(titles({ kind: 'plan' }), ['登录重构（方案）'])
    assert.deepEqual(titles({ kind: 'deliverable' }), ['周报', '展会招商说明'])
    assert.deepEqual(titles({ projectId: 'p1' }), ['周报', '登录重构（方案）'])
    assert.deepEqual(titles({ projectId: 'p1', kind: 'deliverable' }), ['周报'])
    assert.equal(db.listDocumentsPage(1, 'default', { query: '内容' }).total, 1)
  } finally { cleanup() }
})

test('#215 ⑤⑥ delete removes one row; a retention run leaves every document as it is', async () => {
  const { db, cleanup } = freshDb()
  try {
    const old = Date.now() - 400 * 86_400_000
    const ids = []
    for (let i = 0; i < 5; i++) ids.push(db.upsertDocument(1, 'default', { todoId: `t${i}`, kind: 'deliverable', title: `d${i}`, text: 'x'.repeat(5000), now: old }).id)
    assert.equal(db.deleteDocument(1, 'default', ids[0]), true)
    assert.equal(db.deleteDocument(1, 'default', ids[0]), false, 'second delete changes nothing')
    assert.equal(db.deleteDocument(2, 'default', ids[1]), false, 'another user cannot delete it')
    assert.equal(db.listDocumentsPage(1, 'default').total, 4)
    const before = ids.slice(1).map(id => db.getDocument(1, 'default', id))
    await db.runRetention({ now: Date.now() + 400 * 86_400_000, log: quiet })
    assert.equal(db.listDocumentsPage(1, 'default').total, 4)
    assert.deepEqual(ids.slice(1).map(id => db.getDocument(1, 'default', id)), before)
  } finally { cleanup() }
})

test('#215: the library is not part of the board snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t215-'))
  const db = createDatabase(join(root, 'data'), {})
  const orch = createOrchestrator({ db, dataDir: join(root, 'data'), config: {}, log: quiet })
  try {
    db.upsertDocument(1, 'default', { todoId: 't1', kind: 'plan', title: 'SNAPSHOT-MARKER-215', text: 'BODY-MARKER-215' })
    const snap = await orch.getSnapshot({ identity: { userId: 1, profile: 'default' }, host: {} })
    const json = JSON.stringify(snap)
    assert.equal(json.includes('SNAPSHOT-MARKER-215'), false)
    assert.equal(json.includes('BODY-MARKER-215'), false)
    assert.equal(Object.hasOwn(snap, 'documents'), false)
  } finally { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
})

// ---- settle paths write the library ------------------------------------------------------------------------

function makeHost(state) {
  const { sessions, calls } = state
  return {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) { const id = `sess-${++state.seq}`; sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input) {
        calls.run += 1
        const s = sessions.get(id)
        if (s) { s.is_running = true; s.messages.push({ id: `u-${++state.seq}`, role: 'user', content: input, timestamp: Math.floor(Date.now() / 1000) }) }
        return { run_id: `run-${++state.seq}` }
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
}

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()
const ONE = [{ id: 'cfg-1', label: '主力', engine: 'codex', mode: 'global', provider: 'p1', model: 'model-one', reasoningEffort: 'high' }]
const REPORT = '## 结论\n选型推荐 A 方案：社区活跃、许可证 MIT、和现有栈兼容。\n\n## 依据\n- A：`git log --since=30.days --oneline | wc -l` 输出 120，来源 https://github.com/example/a\n- B：`package.json` 最后发布 0.3.1，已半年无发布\n\n## 风险\nA 的插件接口在 2.x 有破坏性变更，接入需锁版本。'

function setupOrch({ breakArchive = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t215-'))
  const dataDir = join(root, 'data')
  const state = { seq: 0, sessions: new Map(), calls: { run: 0 } }
  const warnings = []
  const db = createDatabase(dataDir, {})
  if (breakArchive) db.upsertDocument = () => { throw new Error('disk full') }
  const orch = createOrchestrator({ db, dataDir, config: {}, log: { warn: (m, d) => warnings.push([m, d]), info() {}, error() {} }, settleDelaysMs: [0, 0, 0, 0] })
  const run = { identity: { userId: 1, profile: 'default' }, host: makeHost(state), messages: { emit() {}, notify() {} } }
  return { root, db, orch, run, state, warnings, cleanup: () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) } }
}

async function buildingTodo(ctx, { kind = '', withPlan = false, title = '调研三个开源方案', seed = null } = {}) {
  const { root, db, orch, run } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  if (!db.listAgents(1, 'default').some(a => a.name === '档案测试主程')) {
    await orch.saveAgent(run, { name: '档案测试主程', role: 'builder', engine: 'codex', autoFallback: false, modelConfigs: ONE })
  }
  const agent = db.listAgents(1, 'default').find(a => a.name === '档案测试主程')
  ctx.repoSeq = (ctx.repoSeq || 0) + 1
  const repoPath = join(root, `repo-${ctx.repoSeq}`)
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n')
  seed?.(repoPath)
  git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  const { project } = await orch.addProject(run, { name: `P${ctx.repoSeq}`, repoPath })
  const { topic } = await orch.createTopic(run, { projectId: project.id })
  const { todo } = await orch.createTodo(run, { projectId: project.id, topicId: topic.id, title, agentId: agent.id, ...(kind ? { kind } : {}) })
  const built = await orch.startBuild(run, { todoId: todo.id, withPlan })
  assert.equal(built.phase, 'building')
  assert.ok(built.worktreePath && existsSync(built.worktreePath))
  return { todo: built, agent, project }
}

async function workerSays(ctx, todoId, text) {
  const todo = ctx.db.getTodo(1, 'default', todoId)
  const s = ctx.state.sessions.get(todo.buildSessionId)
  s.is_running = false
  s.messages.push({ id: `a-${s.messages.length}`, role: 'assistant', content: text, finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
  await ctx.orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: todo.buildSessionId, finish_reason: 'stop' } }, ctx.run)
  return ctx.db.getTodo(1, 'default', todoId)
}

test('#215 ① a text deliverable is archived with kind / title / agent / project / full length', async () => {
  const ctx = setupOrch()
  try {
    const { todo, agent, project } = await buildingTodo(ctx, { kind: 'question' })
    const after = await workerSays(ctx, todo.id, REPORT)
    assert.equal(after.gateKind, 'deliverable')
    const page = ctx.db.listDocumentsPage(1, 'default')
    assert.equal(page.total, 1)
    const d = page.items[0]
    assert.equal(d.kind, 'deliverable')
    assert.equal(d.title, '调研三个开源方案')
    assert.equal(d.todoId, todo.id)
    assert.equal(d.projectId, project.id)
    assert.equal(d.agentId, agent.id)
    assert.equal(d.agentName, '档案测试主程')
    assert.equal(d.chars, REPORT.length)
    assert.equal(ctx.db.getDocument(1, 'default', d.id).text, REPORT)
  } finally { ctx.cleanup() }
})

test('#215 ① a plan round is archived as kind plan with the （方案） title', async () => {
  const ctx = setupOrch()
  try {
    const { todo } = await buildingTodo(ctx, { kind: 'feature', withPlan: true, title: '实现登录' })
    const PLAN = '## 实施方案\n1. 新建 auth 模块\n2. 接入会话存储\n3. 补测试'
    const after = await workerSays(ctx, todo.id, PLAN)
    assert.equal(after.gateKind, 'plan')
    const items = ctx.db.listDocumentsPage(1, 'default').items
    assert.equal(items.length, 1)
    assert.equal(items[0].kind, 'plan')
    assert.equal(items[0].title, '实现登录（方案）')
    assert.equal(ctx.db.getDocument(1, 'default', items[0].id).text, PLAN)
  } finally { ctx.cleanup() }
})

test('#215: an archive failure is logged and the card still settles', async () => {
  const ctx = setupOrch({ breakArchive: true })
  try {
    const { todo } = await buildingTodo(ctx, { kind: 'question' })
    const after = await workerSays(ctx, todo.id, REPORT)
    assert.equal(after.gateKind, 'deliverable')
    assert.equal(after.evidence.deliverable, REPORT)
    assert.ok(ctx.warnings.some(([m]) => /Library archive failed/.test(m)), 'the failure is logged')
  } finally { ctx.cleanup() }
})

// ---- RPCs + contract -----------------------------------------------------------------------------------------

test('#215 ③ RPCs: list-documents has no text (contract and value), get-document has it plus card.exists, delete-document', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t215-'))
  const db = createDatabase(join(root, 'data'), {})
  const orch = createOrchestrator({ db, dataDir: join(root, 'data'), config: {}, log: quiet })
  const handlers = new Map()
  registerAllRpcs({ extensions: { rpc: { register: (n, f) => { handlers.set(n, f); return () => {} } } }, config: {} }, contract, orch)
  const run = { identity: { userId: 1, profile: 'default' }, host: {} }
  try {
    const summary = contract.models.documentsListOutput.properties.items.items
    assert.equal(summary.additionalProperties, false)
    assert.equal(Object.hasOwn(summary.properties, 'text'), false, 'the list item model has no text field')
    assert.equal(contract.rpc['list-documents'].input, 'documentsListInput')
    assert.equal(contract.rpc['get-document'].input, 'documentsGetInput')
    assert.equal(contract.rpc['delete-document'].input, 'documentsDeleteInput')
    assert.equal(contract.models.documentsListInput.additionalProperties, false)

    const p = db.createProject(1, 'default', { name: 'demo', repoPath: join(root, 'r') })
    const card = db.createTodo(1, 'default', { projectId: p.id, title: '真卡' })
    const withCard = db.upsertDocument(1, 'default', { todoId: card.id, projectId: p.id, kind: 'deliverable', title: '真卡', text: '# 标题\n正文' })
    const orphan = db.upsertDocument(1, 'default', { todoId: 'td-gone', kind: 'plan', title: '旧卡（方案）', text: 'x' })

    const list = await handlers.get('list-documents')(null, run)
    assert.equal(list.total, 2)
    assert.ok(list.items.every(i => !Object.hasOwn(i, 'text')))
    await assert.rejects(handlers.get('list-documents')({ limit: 500 }, run), /outside range/)
    await assert.rejects(handlers.get('list-documents')({ text: 'x' }, run), /unknown property/)
    assert.equal((await handlers.get('list-documents')({ query: '正文' }, run)).total, 1)
    assert.equal((await handlers.get('list-documents')({ kind: 'all', projectId: p.id }, run)).total, 1)

    const got = await handlers.get('get-document')({ id: withCard.id }, run)
    assert.equal(got.document.text, '# 标题\n正文')
    assert.equal(got.card.exists, true)
    assert.equal(got.card.title, '真卡')
    const gone = await handlers.get('get-document')({ id: orphan.id }, run)
    assert.deepEqual(gone.card, { exists: false })
    await assert.rejects(handlers.get('get-document')({ id: 'doc-nope' }, run), /Document not found/)
    await assert.rejects(handlers.get('get-document')({ id: withCard.id }, { ...run, identity: { userId: 2, profile: 'default' } }), /Document not found/)

    assert.deepEqual(await handlers.get('delete-document')({ id: orphan.id }, run), { deleted: true })
    assert.deepEqual(await handlers.get('delete-document')({ id: orphan.id }, run), { deleted: false })
    assert.equal((await handlers.get('list-documents')({}, run)).total, 1)
  } finally { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
})

test('#215: docs register the table and the three RPCs', () => {
  const contracts = read('docs/CONTRACTS.md')
  const fields = read('docs/FIELD_REFERENCE.md')
  for (const word of ['documents', 'list-documents', 'get-document', 'delete-document', '200,000']) assert.ok(contracts.includes(word), `CONTRACTS.md mentions ${word}`)
  for (const word of ['documents', 'list-documents', 'truncated', 'nextBefore']) assert.ok(fields.includes(word), `FIELD_REFERENCE.md mentions ${word}`)
})

// ---- client pure functions -----------------------------------------------------------------------------------

const SH = (y, m, d, hh = 12, mm = 0) => Date.UTC(y, m - 1, d, hh - 8, mm) // a wall-clock time in Asia/Shanghai

test('#215 ③ day groups follow Asia/Shanghai calendar days (today / yesterday / week from Monday / month / older)', () => {
  const now = SH(2026, 12, 20, 10) // Sunday
  assert.equal(shanghaiDayKey(SH(2026, 12, 20, 0, 0)), '2026-12-20')
  assert.equal(shanghaiDayGroup(SH(2026, 12, 20, 0, 0), now), 'today', 'Shanghai midnight starts today')
  assert.equal(shanghaiDayGroup(SH(2026, 12, 19, 23, 59), now), 'yesterday')
  assert.equal(shanghaiDayGroup(SH(2026, 12, 14, 8), now), 'week', 'Monday of this week')
  assert.equal(shanghaiDayGroup(SH(2026, 12, 13, 8), now), 'month', 'Sunday of last week, same month')
  assert.equal(shanghaiDayGroup(SH(2026, 12, 1, 8), now), 'month')
  assert.equal(shanghaiDayGroup(SH(2026, 11, 30, 8), now), 'older')
  assert.equal(shanghaiDayGroup(now + 3_600_000, now), 'today', 'a future time counts as today')
  // Monday: yesterday (Sunday) stays 昨天 although it was last week.
  assert.equal(shanghaiDayGroup(SH(2026, 12, 13, 9), SH(2026, 12, 14, 9)), 'yesterday')
  // 1st of the month: yesterday stays 昨天 although it was last month.
  assert.equal(shanghaiDayGroup(SH(2026, 11, 30, 9), SH(2026, 12, 1, 9)), 'yesterday')

  const items = [SH(2026, 12, 20, 9), SH(2026, 12, 19, 9), SH(2026, 12, 15, 9), SH(2026, 12, 2, 9), SH(2026, 10, 1, 9)].map((t, i) => ({ id: `d${i}`, updatedAt: t }))
  const groups = groupDocuments(items, now)
  assert.deepEqual(groups.map(g => g.label), ['今天', '昨天', '本周', '本月', '更早'])
  assert.deepEqual(groupDocuments(items.slice(0, 1), now).map(g => g.id), ['today'], 'empty groups are left out')
})

test('#215 ③④ list input: filters omitted when empty, cursor only with before, page size 50; page merge drops duplicates', () => {
  assert.deepEqual(libraryQueryInput({}), { limit: 50 })
  assert.deepEqual(libraryQueryInput({ query: '  登录 ', kind: 'plan', projectId: 'p1', before: 1234, beforeId: 'doc-1' }), { query: '登录', kind: 'plan', projectId: 'p1', before: 1234, beforeId: 'doc-1', limit: 50 })
  assert.deepEqual(libraryQueryInput({ kind: 'all', beforeId: 'doc-1' }), { limit: 50 })
  for (const v of Object.values(libraryQueryInput({ query: 'x' }))) assert.notEqual(v, undefined)
  assert.deepEqual(mergeDocumentPage([{ id: 'a' }, { id: 'b' }], { items: [{ id: 'b' }, { id: 'c' }] }).map(i => i.id), ['a', 'b', 'c'])
  assert.equal(formatDocChars(980), '980 字')
  assert.equal(formatDocChars(12_345), '1.2 万字')
  assert.equal(LIBRARY_EMPTY_TEXT, '还没有归档的文档：Agent 交付方案或文档后会出现在这里')
  const copy = dangerCopy('document', { title: '登录方案' })
  assert.equal(copy.name, '登录方案')
  assert.ok(copy.body.some(l => /无法恢复/.test(l)))
})

test('#215 ⑦ memory notice: remote add / edit announced, one title or N 条, local writes within 2 s suppressed, baseline silent', () => {
  const m = (id, updatedAt, extra = {}) => ({ id, title: `记忆 ${id}`, scope: 'chief', enabled: true, updatedAt, ...extra })
  const prev = [m('a', 1), m('b', 1)]
  assert.equal(memorySignature(prev), 'a:1:1|b:1:1')
  // First real snapshot: baseline only.
  assert.deepEqual(diffMemoryUpdates(null, prev).changed, [])
  // Nothing changed.
  assert.deepEqual(diffMemoryUpdates(prev, prev.map(x => ({ ...x }))).changed, [])
  // The Chief edits one: announced with its title and scope.
  const edited = diffMemoryUpdates(prev, [m('a', 2), m('b', 1)], { now: 10_000, localWriteAt: 0 })
  assert.deepEqual(edited.changed.map(x => x.id), ['a'])
  assert.equal(memoryNoticeTitle(edited.changed), '记忆已更新：记忆 a（总管全局）')
  assert.equal(memoryNoticeTitle([m('p', 1, { scope: 'project', title: '发版口径' })]), '记忆已更新：发版口径（项目专属）')
  // Two new ones at once: merged.
  const added = diffMemoryUpdates(prev, [...prev, m('c', 3), m('d', 3, { scope: 'agent' })], { now: 10_000 })
  assert.equal(memoryNoticeTitle(added.changed), '记忆已更新：2 条')
  // Switching one off counts as a change.
  assert.equal(diffMemoryUpdates(prev, [m('a', 1, { enabled: false }), m('b', 1)]).changed.length, 1)
  // A removal alone is not announced.
  assert.deepEqual(diffMemoryUpdates(prev, [m('a', 1)]).changed, [])
  // The user saved from this page 1.5 s ago: suppressed. 2.5 s ago: announced.
  const local = diffMemoryUpdates(prev, [m('a', 2), m('b', 1)], { now: 10_000, localWriteAt: 8_500 })
  assert.equal(local.suppressed, true)
  assert.deepEqual(local.changed, [])
  assert.equal(LOCAL_MEMORY_WRITE_WINDOW_MS, 2000)
  assert.equal(diffMemoryUpdates(prev, [m('a', 2), m('b', 1)], { now: 10_000, localWriteAt: 7_500 }).changed.length, 1)
  // Badge window 10 minutes.
  assert.deepEqual(recentMemoryIds({ a: 1_000, b: 1_000 + 9 * 60_000 }, 1_000 + 10 * 60_000 + 1), ['b'])
})

test('#215 wiring: sidebar entry, library view, memory notice and badge are connected; no workbench placeholder', () => {
  const sidebar = read('src/client/components/Sidebar.jsx')
  const app = read('src/client/App.jsx')
  const settings = read('src/client/components/SettingsPanel.jsx')
  assert.match(sidebar, /data-testid="btn-open-library"/)
  assert.match(sidebar, /<RailTip enabled=\{isRail\} label="档案">/)
  assert.ok(sidebar.indexOf('btn-open-trace') < sidebar.indexOf('btn-open-library'), 'right under 运行记录')
  assert.match(app, /activeView === 'library' \? \(\s*<LibraryView/)
  assert.equal((app.match(/onOpenLibrary=/g) || []).length, 2, 'desktop sidebar and phone drawer')
  assert.equal((app.match(/<LibraryView/g) || []).length, 1, 'rendered only as its own view')
  assert.match(app, /diffMemoryUpdates\(memoriesSeenRef\.current, next\.memories/)
  assert.match(app, /onSaveMemory: input => localMemoryWrite\(/)
  assert.match(app, /onDeleteMemory: id => localMemoryWrite\(/)
  assert.match(settings, /data-testid="memory-updated-badge"/)
  // The board, chat and home strip know nothing about the library.
  for (const f of ['src/client/components/KanbanBoard.jsx', 'src/client/components/ChatPane.jsx', 'src/client/components/HomeQuotaStrip.jsx']) {
    assert.equal(/library|档案/.test(read(f)), false, `${f} has no library placeholder`)
  }
})

test('#215: a memory row from the snapshot (with createdAt / updatedAt) becomes a valid save-memory input', () => {
  const row = { id: 'mem-1', scope: 'project', scopeId: 'p1', category: 'convention', title: '发版口径', content: '合并进 main 不等于上线', pinned: false, enabled: true, source: 'chief', createdAt: 1, updatedAt: 2 }
  assert.throws(() => validateModel(contract, 'saveMemoryInput', { ...row, enabled: false }), /unknown property createdAt/, 'the row as it is was refused')
  const payload = saveMemoryPayload({ ...row, enabled: false })
  assert.deepEqual(Object.keys(payload).sort(), ['category', 'content', 'enabled', 'id', 'pinned', 'scope', 'scopeId', 'source', 'title'])
  assert.equal(payload.enabled, false)
  validateModel(contract, 'saveMemoryInput', payload)
  validateModel(contract, 'saveMemoryInput', saveMemoryPayload({ title: 't', content: 'c', scope: 'chief', id: undefined }))
  assert.match(read('src/client/App.jsx'), /callQuickRpc\('save-memory', saveMemoryPayload\(input\)/)
})

// ---- 补充规格 A: every text an agent writes is indexed ---------------------------------------------------------

test('#215 A: the six archive points stay in the orchestrator (source anchors)', () => {
  const orch = read('src/server/orchestrator.mjs')
  const calls = orch.match(/(?<!function )archiveDocument\(\{[^\n]*\}\)/g) || []
  const kinds = calls.map(c => /kind: '(\w+)'/.exec(c)?.[1])
  // deliverable twice (settleTextDeliverable + deliverableNote), then plan, report, review, draft.
  assert.deepEqual([...kinds].sort(), ['deliverable', 'deliverable', 'draft', 'plan', 'report', 'review'], calls.join('\n'))
  const body = name => { const i = orch.indexOf(`async function ${name}(`); assert.ok(i > 0, name); return orch.slice(i, orch.indexOf('\n  }\n', i)) }
  assert.match(body('settleTextDeliverable'), /archiveDocument\(\{ userId, profile, todo, kind: 'deliverable', text \}\)/, 'the full text, not the capped card copy')
  assert.match(orch, /if \(deliverableNote\) archiveDocument\(\{ userId, profile, todo, kind: 'deliverable', text: deliverableNote \}\)/)
  assert.match(orch, /if \(workerOutput\) archiveDocument\(\{ userId, profile, todo, kind: 'plan', text: workerOutput \}\)/)
  assert.match(orch, /if \(evidencePatch\.workerReport\) archiveDocument\(\{ userId, profile, todo, kind: 'report', text: evidencePatch\.workerReport \}\)/)
  assert.match(orch, /archiveDocument\(\{ userId, profile, todo, kind: 'review', agentId: todo\.reviewerId \|\| '', text: `\*\*审查结论：\$\{verdictLabel\}\*\*\\n\\n\$\{workerOutput\}` \}\)/)
  assert.match(body('settleIdleBuild'), /hasTextDeliverable\(turnOutput\) && String\(turnOutput\)\.replace\(\/\\s\+\/g, ''\)\.length >= DRAFT_MIN_CHARS\) \{\s*archiveDocument\(\{ userId, profile, todo, kind: 'draft', text: turnOutput \}\)/)
  // The draft is archived before the automatic idle rerun (which returns early).
  const idle = body('settleIdleBuild')
  assert.ok(idle.indexOf("kind: 'draft'") < idle.indexOf('return await startBuild('))
  // The helper never lets a failure out.
  const helper = orch.slice(orch.indexOf('function archiveDocument('), orch.indexOf('const DRAFT_MIN_CHARS'))
  assert.match(helper, /try \{[\s\S]*\} catch \(err\) \{\s*log\?\.warn\?\.\('Library archive failed/)
  assert.deepEqual(contract.models.documentsListInput.properties.kind.enum, ['all', 'plan', 'deliverable', 'report', 'review', 'draft'])
})

test('#215 A: unknown kinds are refused by the data layer; status is derived (draft / final)', () => {
  const { db, cleanup } = freshDb()
  try {
    assert.throws(() => db.upsertDocument(1, 'default', { todoId: 't', kind: 'memo', title: 'x', text: 'y' }), /Unknown document kind/)
    const d = db.upsertDocument(1, 'default', { todoId: 't', kind: 'draft', title: 'x', text: 'y' })
    const r = db.upsertDocument(1, 'default', { todoId: 't', kind: 'review', title: 'x', text: 'y' })
    assert.equal(d.status, 'draft')
    assert.equal(r.status, 'final')
    assert.deepEqual(db.listDocumentsPage(1, 'default', { kind: 'draft' }).items.map(i => i.id), [d.id])
  } finally { cleanup() }
})

// Real rounds: plan, question deliverable, code round + its review. Texts are longer than the card caps.
const LONG = (head, n) => `${head}\n${'依据：`npm test` 退出码 0，见 src/a.mjs。'.repeat(n)}\n结论：完成。`

test('#215 A: a plan round, a question deliverable, a code round and its review each leave their row, full length', async () => {
  const ctx = setupOrch()
  try {
    // 1) plan round
    const plan = await buildingTodo(ctx, { kind: 'feature', withPlan: true, title: '方案卡' })
    const PLAN = LONG('## 实施方案', 50)
    assert.equal((await workerSays(ctx, plan.todo.id, PLAN)).gateKind, 'plan')
    // 2) question deliverable longer than MAX_DELIVERABLE_CHARS (20000)
    const q = await buildingTodo(ctx, { kind: 'question', title: '调研卡' })
    const REP = LONG('## 结论', 1200)
    assert.ok(REP.length > 20000)
    const qDone = await workerSays(ctx, q.todo.id, REP)
    assert.equal(qDone.gateKind, 'deliverable')
    assert.ok(qDone.evidence.deliverable.length < REP.length, 'the card copy is capped')
    // 3) code round with a commit; its closing report is longer than 3000
    const c = await buildingTodo(ctx, { kind: 'feature', title: '代码卡' })
    writeFileSync(join(c.todo.worktreePath, 'a.txt'), 'changed\n')
    git(c.todo.worktreePath, 'commit', '-am', 'work')
    const CODE_REPORT = LONG('改动已提交。', 200)
    assert.ok(CODE_REPORT.length > 3000)
    const cDone = await workerSays(ctx, c.todo.id, CODE_REPORT)
    assert.equal(cDone.phase, 'review', JSON.stringify(cDone.timeline.map(e => e.event)))
    // 4) its review
    await ctx.orch.saveAgent(ctx.run, { name: '档案审查员', role: 'reviewer', engine: 'codex', autoFallback: false, modelConfigs: ONE })
    const reviewer = ctx.db.listAgents(1, 'default').find(a => a.name === '档案审查员')
    const reviewing = await ctx.orch.runIndependentReview(ctx.run, { todoId: c.todo.id, reviewerAgentId: reviewer.id })
    assert.equal(reviewing.phase, 'reviewing')
    const REVIEW = `${'审查意见：逻辑正确，测试覆盖到位。'.repeat(900)}\nVERDICT: APPROVED`
    const s = ctx.state.sessions.get(reviewing.reviewSessionId)
    s.is_running = false
    s.messages.push({ id: 'rv-final', role: 'assistant', content: REVIEW, finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
    await ctx.orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: reviewing.reviewSessionId, finish_reason: 'stop' } }, ctx.run)
    const reviewed = ctx.db.getTodo(1, 'default', c.todo.id)
    assert.equal(reviewed.evidence.reviewVerdict, 'approved')
    assert.ok(reviewed.evidence.reviewSummary.length <= 1200, 'the card copy of the review is capped')

    const items = ctx.db.listDocumentsPage(1, 'default', { limit: 200 }).items
    const row = (todoId, kind) => { const it = items.find(i => i.todoId === todoId && i.kind === kind); assert.ok(it, `${kind} of ${todoId}: ${JSON.stringify(items)}`); return { ...it, text: ctx.db.getDocument(1, 'default', it.id).text } }
    const p = row(plan.todo.id, 'plan')
    assert.equal(p.text, PLAN); assert.equal(p.title, '方案卡（方案）')
    const d = row(q.todo.id, 'deliverable')
    assert.equal(d.text, REP); assert.equal(d.chars, REP.length); assert.equal(d.truncated, false)
    const r = row(c.todo.id, 'report')
    assert.equal(r.text, CODE_REPORT.slice(0, 3000), 'the report keeps the existing 3000 cap'); assert.equal(r.title, '代码卡（收尾报告）')
    const v = row(c.todo.id, 'review')
    assert.equal(v.text, `**审查结论：通过**\n\n${REVIEW}`); assert.equal(v.agentId, reviewer.id); assert.equal(v.agentName, '档案审查员'); assert.equal(v.title, '代码卡（审查）')
    assert.equal(items.filter(i => i.kind !== 'draft').length, 4)
  } finally { ctx.cleanup() }
})

test('#215 A: an idle round that left a substantial text keeps it as a draft; a short one or plain chatter does not', async () => {
  const ctx = setupOrch()
  try {
    const a = await buildingTodo(ctx, { kind: 'feature', title: '空转卡' })
    const DRAFT = LONG('## 分析', 20)
    // The idle round is first nudged in the same session (up to 3 times), then settled as failed.
    let idle = await workerSays(ctx, a.todo.id, DRAFT)
    for (let i = 0; i < 4 && idle.phase === 'building'; i++) idle = await workerSays(ctx, a.todo.id, DRAFT)
    assert.equal(idle.gateKind, 'failed', JSON.stringify(idle.timeline.map(e => e.event)))
    const drafts = ctx.db.listDocumentsPage(1, 'default', { kind: 'draft' }).items
    assert.equal(drafts.length, 1)
    assert.equal(drafts[0].status, 'draft')
    assert.equal(drafts[0].title, '空转卡（草稿）')
    assert.equal(ctx.db.getDocument(1, 'default', drafts[0].id).text, DRAFT)

    const b = await buildingTodo(ctx, { kind: 'feature', title: '短回复卡' })
    let shortRound = await workerSays(ctx, b.todo.id, '好的，我先看看代码。')
    for (let i = 0; i < 4 && shortRound.phase === 'building'; i++) shortRound = await workerSays(ctx, b.todo.id, '好的，我先看看代码。')
    assert.equal(shortRound.gateKind, 'failed')
    assert.equal(ctx.db.listDocumentsPage(1, 'default', { kind: 'draft' }).total, 1, 'a short reply is not archived')

    // Long enough for hasTextDeliverable (>= 40) but under the 200 draft threshold: not archived either.
    const MID = '本轮读了 src/a.mjs 与 tests 目录，确认问题出在缓存失效判断，下一步准备改成按版本号比较。'.repeat(2)
    const mid = MID.replace(/\s+/g, '').length
    assert.ok(mid >= 40 && mid < 200, String(mid))
    const m = await buildingTodo(ctx, { kind: 'feature', title: '中等回复卡' })
    let midRound = await workerSays(ctx, m.todo.id, MID)
    for (let i = 0; i < 4 && midRound.phase === 'building'; i++) midRound = await workerSays(ctx, m.todo.id, MID)
    assert.equal(midRound.gateKind, 'failed')
    assert.equal(ctx.db.listDocumentsPage(1, 'default', { kind: 'draft' }).total, 1, 'under 200 non-blank characters is not a draft')
  } finally { ctx.cleanup() }
})

// ---- 补充规格 B / C: reading pane ------------------------------------------------------------------------------

test('#215 B/C: TOC threshold, heading anchors, six type filters, draft label, list input for the new kinds', () => {
  assert.equal(LIBRARY_TOC_MIN_CHARS, 3000)
  assert.equal(wantsToc('字'.repeat(2999) + '   \n'), false)
  assert.equal(wantsToc(' 字'.repeat(3000)), true, 'blank characters are not counted')
  assert.deepEqual(headingIds(['第 1 节：实现细节', '第 1 节：实现细节', 'API & 接口', '', '!!']), ['doc-h-第-1-节-实现细节', 'doc-h-第-1-节-实现细节-2', 'doc-h-api-接口', 'doc-h-4', 'doc-h-5'])
  assert.equal(CODE_COPIED_MS, 1500)
  assert.deepEqual(LIBRARY_KIND_FILTERS.map(([, l]) => l), ['全部', '方案', '交付', '收尾报告', '审查', '草稿'])
  assert.equal(LIBRARY_KIND_LABEL.draft, '未交付草稿')
  for (const k of ['report', 'review', 'draft']) assert.deepEqual(libraryQueryInput({ kind: k }), { kind: k, limit: 50 })
  assert.deepEqual(libraryQueryInput({ kind: 'memo' }), { limit: 50 })
})

test('#215 B: the reader renders through renderChatMarkdown (DOMPurify) into .ot-doc-md, never the chat clamp; CSS covers the document elements', () => {
  const view = read('src/client/components/LibraryView.jsx')
  const css = read('src/client/styles.css')
  assert.equal((view.match(/dangerouslySetInnerHTML|innerHTML\s*=/g) || []).length, 0, 'no raw HTML writes in the view')
  assert.match(view, /renderChatMarkdown\(text \|\| '（空文档）'\)/)
  assert.match(view, /<LocalAwareHtml className="ot-md ot-doc-md"/)
  assert.doesNotMatch(view, /is-clamped|ot-md-wrap/)
  assert.match(view, /btn\.textContent = '复制'/)
  assert.match(view, /copyText\(pre\.querySelector\('code'\)/)
  assert.match(view, /btn\.textContent = ok \? '已复制' : '复制失败'/)
  assert.match(view, /setTimeout\(\(\) => \{ btn\.textContent = '复制' \}, CODE_COPIED_MS\)/, 'the label goes back after 1.5 s')
  assert.match(view, /window\.addEventListener\('keydown', onKey, true\)/, 'Esc closes the reader')
  assert.match(view, /readerBodyRef\.current\.scrollTop = 0/, 'opening a document starts at its top')
  for (const rule of [
    /\.ot-lib-doc \.ot-doc-md h1 \{ font-size: 1\.35rem;/, /\.ot-lib-doc \.ot-doc-md h2 \{ font-size: 1\.15rem;/, /\.ot-lib-doc \.ot-doc-md h3 \{ font-size: 1rem;/,
    /\.ot-lib-doc \.ot-doc-md h5, \.ot-lib-doc \.ot-doc-md h6 \{/, /\.ot-lib-doc \.ot-doc-md blockquote \{[^}]*border-left: 3px solid/, /\.ot-lib-doc \.ot-doc-md hr \{/,
    /\.ot-lib-doc \.ot-doc-md thead th \{ background:/, /\.ot-lib-doc \.ot-doc-md tbody tr:nth-child\(even\) td \{ background:/,
    /\.ot-lib-doc \.ot-doc-md li > input\[type="checkbox"\]/, /\.ot-lib-doc \.ot-doc-md \{ max-width: 76ch; margin: 0 auto; line-height: 1\.7;/,
    /\.ot-lib-doc \.ot-doc-md \.ot-doc-code pre \{[^}]*overflow-x: auto;/, /\.ot-lib-doc \.ot-doc-md \.ot-doc-code pre code \{ white-space: pre;/,
  ]) assert.match(css, rule)
  assert.match(css, /@media \(max-width: 780px\) \{[^@]*\.ot-lib-doc \.ot-doc-md \{ max-width: 100%; \}/)
  // The chat Markdown rules stay the only `.ot-md` rules (tests of #27 / #79 hold every .ot-md margin to them).
  const libCss = css.slice(css.indexOf('/* Todo 215: 档案')).replace(/\/\*[\s\S]*?\*\//g, '')
  assert.equal((libCss.match(/\.ot-md\b/g) || []).length, 0)
})

// ---- 第四条补充: relative image paths ------------------------------------------------------------------------

test('#215 images: remote / data stay, absolute stays, file:// loses its prefix, relative joins baseDir', () => {
  const base = '/repo/docs/design'
  assert.deepEqual(resolveMarkdownImageSrc('https://x.io/a.png', base), { kind: 'remote', src: 'https://x.io/a.png' })
  assert.deepEqual(resolveMarkdownImageSrc('data:image/png;base64,AAAA', base), { kind: 'remote', src: 'data:image/png;base64,AAAA' })
  assert.deepEqual(resolveMarkdownImageSrc('/abs/shot.png', base), { kind: 'absolute', src: '/abs/shot.png' })
  assert.deepEqual(resolveMarkdownImageSrc('file:///tmp/a%20b.png', base), { kind: 'absolute', src: '/tmp/a b.png' })
  assert.deepEqual(resolveMarkdownImageSrc('./A-desktop-dark.png', base), { kind: 'relative', src: '/repo/docs/design/A-desktop-dark.png' })
  assert.deepEqual(resolveMarkdownImageSrc('A.png?v=2#x', base), { kind: 'relative', src: '/repo/docs/design/A.png' })
  assert.deepEqual(resolveMarkdownImageSrc('shots/x%20y.png', base), { kind: 'relative', src: '/repo/docs/design/shots/x y.png' })
  assert.deepEqual(resolveMarkdownImageSrc('a/../../design/b.png', base), { kind: 'relative', src: '/repo/docs/design/b.png' }, '.. that stays inside')
  assert.deepEqual(resolveMarkdownImageSrc('./a/./b/../c.png', `${base}/`), { kind: 'relative', src: '/repo/docs/design/a/c.png' })
  assert.deepEqual(resolveMarkdownImageSrc('x.png', ''), { kind: 'unresolved', src: 'x.png' })
  assert.equal(normalizePosixPath('/a/../..'), '')
})

test('#215 images: a relative path that leaves baseDir is not resolved (../../etc/passwd)', () => {
  const base = '/repo/docs'
  for (const evil of ['../../etc/passwd', '../../../../../etc/passwd', '../docs-other/x.png', './../../x.png', '%2E%2E/%2E%2E/etc/passwd']) {
    assert.deepEqual(resolveMarkdownImageSrc(evil, base), { kind: 'outside', src: evil }, evil)
  }
  assert.equal(resolveMarkdownImageSrc('../x.png', '/repo/docs/sub').kind, 'outside', 'one level up is already outside')
  assert.equal(resolveMarkdownImageSrc('sub/../x.png', '/repo/docs').kind, 'relative', 'inside the base is fine')
  assert.equal(resolveMarkdownImageSrc('../docs2/x.png', '/repo/docs').kind, 'outside', 'a sibling with the same prefix is outside')
  const { html, images } = rewriteDocImages('<p><img src="../../etc/passwd" alt="p"></p>', base)
  assert.doesNotMatch(html, /<img/)
  assert.match(html, /class="ot-local-img-error"[^>]*>图片无法显示：\.\.\/\.\.\/etc\/passwd（路径越出文档目录）/)
  assert.deepEqual(images.map(i => i.kind), ['outside'])
})

test('#215 images: rewriteDocImages turns relative / file:// into data-local-src once and leaves the rest', () => {
  const html = [
    '<img src="./a.png" alt="A">', '<img alt="B" src="b%20c.png">', '<img src="https://x.io/r.png" alt="R">',
    '<img src="data:image/png;base64,AA" alt="D">', '<img data-local-src="/abs/l.png" alt="L">', '<img src="file:///tmp/f.png" alt="F">',
    '<img src="&quot;onerror=&quot;x.png" alt="Q">',
  ].join('')
  const { html: out, images } = rewriteDocImages(html, '/repo/docs')
  assert.match(out, /<img data-local-src="\/repo\/docs\/a\.png" alt="A">/)
  assert.match(out, /<img data-local-src="\/repo\/docs\/b c\.png" alt="B">/)
  assert.match(out, /<img src="https:\/\/x\.io\/r\.png" alt="R">/)
  assert.match(out, /<img src="data:image\/png;base64,AA" alt="D">/)
  assert.match(out, /<img data-local-src="\/abs\/l\.png" alt="L">/)
  assert.match(out, /<img data-local-src="\/tmp\/f\.png" alt="F">/)
  assert.match(out, /<img data-local-src="\/repo\/docs\/&quot;onerror=&quot;x\.png" alt="Q">/, 'quotes stay escaped')
  assert.equal((out.match(/\ssrc="(?!https|data)/g) || []).length, 0, 'no fetchable relative src is left')
  assert.deepEqual(images.map(i => i.kind), ['relative', 'relative', 'remote', 'remote', 'absolute', 'relative'])
  assert.equal(rewriteDocImages(out, '/repo/docs').html, out, 'idempotent')
})

// Real marked output (DOMPurify stubbed as in chat-code-block-wraps), a real png in a temp repo, read back through
// the real read-local-file policy.
let mdWork = ''
let mdRenderer = null
async function realMarkdown(text) {
  if (!mdRenderer) {
    const pkg = new URL('../', import.meta.url).pathname
    mdWork = mkdtempSync(join(tmpdir(), 'ekko-t215-md-'))
    writeFileSync(join(mdWork, 'purify.mjs'), 'export default { addHook() {}, sanitize: html => String(html) }\n')
    writeFileSync(join(mdWork, 'entry.jsx'), `export { renderChatMarkdown } from ${JSON.stringify(join(pkg, 'src/client/components/LocalFilePreview.jsx'))}\n`)
    await build({
      entryPoints: [join(mdWork, 'entry.jsx')], outfile: join(mdWork, 'b.mjs'), bundle: true, format: 'esm', platform: 'node', jsx: 'automatic',
      loader: { '.css': 'text' }, alias: { dompurify: join(mdWork, 'purify.mjs') }, nodePaths: [join(pkg, 'node_modules')],
      define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
      banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
    })
    mdRenderer = (await import(pathToFileURL(join(mdWork, 'b.mjs')).href)).renderChatMarkdown
  }
  return mdRenderer(text)
}
after(() => { if (mdWork) rmSync(mdWork, { recursive: true, force: true }) })
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

test('#215 images: a document with relative images in a temp repo renders one loadable data-local-src per picture', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'ekko-t215-repo-'))
  try {
    mkdirSync(join(repo, 'docs/design'), { recursive: true })
    writeFileSync(join(repo, 'docs/design/A-desktop-dark.png'), PNG_1PX)
    writeFileSync(join(repo, 'docs/design/B phone.png'), PNG_1PX)
    writeFileSync(join(repo, 'docs/design/REPORT.md'), '# r')
    const text = '方案报告见 `docs/design/REPORT.md`。\n\n![A](./A-desktop-dark.png)\n\n![B](<B phone.png>)\n\n![远端](https://x.io/r.png)\n\n![越界](../../../etc/passwd)'
    const baseDir = pickDocumentBaseDir({ text, repoPath: repo, worktreePath: '' })
    assert.equal(baseDir, join(repo, 'docs/design'), 'the directory of the named .md')
    const { html, images } = rewriteDocImages(await realMarkdown(text), baseDir)
    const local = [...html.matchAll(/<img data-local-src="([^"]+)"/g)].map(m => m[1].replace(/&amp;/g, '&'))
    assert.deepEqual(local, [join(repo, 'docs/design/A-desktop-dark.png'), join(repo, 'docs/design/B phone.png')])
    assert.equal((html.match(/<img\b/g) || []).length, 3, 'two local + one remote image; the escaping one is a placeholder')
    assert.equal((html.match(/data-testid="doc-image-unresolved"/g) || []).length, 1)
    assert.deepEqual(images.map(i => i.kind), ['relative', 'relative', 'remote', 'outside'])
    for (const p of local) {
      const r = readLocalFile({ path: p, mode: 'meta' }, { allowRoots: [realpathSync(repo)] })
      assert.equal(r.mime, 'image/png', p)
      assert.equal(r.size, PNG_1PX.length)
    }
  } finally { rmSync(repo, { recursive: true, force: true }) }
})

test('#215 images: base_dir is recorded on archive (repoPath fallback, named .md dir) and the worktree copy is used before the merge', async () => {
  // pickDocumentBaseDir: repoPath fallback; worktree file counts; absolute worktree path; '' without a project.
  const has = set => p => set.has(p)
  assert.equal(pickDocumentBaseDir({ text: '没有提到文件', repoPath: '/r', worktreePath: '/w' }, has(new Set())), '/r')
  assert.equal(pickDocumentBaseDir({ text: '见 docs/x/A.md', repoPath: '/r', worktreePath: '/w' }, has(new Set(['/w/docs/x/A.md']))), '/r/docs/x')
  assert.equal(pickDocumentBaseDir({ text: '见 /w/docs/y/B.md', repoPath: '/r', worktreePath: '/w' }, has(new Set(['/w/docs/y/B.md']))), '/r/docs/y')
  assert.equal(pickDocumentBaseDir({ text: '见 docs/none.md', repoPath: '/r', worktreePath: '/w' }, has(new Set())), '/r', 'a .md that does not exist is ignored')
  assert.equal(pickDocumentBaseDir({ text: '见 ../../etc/x.md', repoPath: '/r' }, () => true), '/r')
  assert.equal(pickDocumentBaseDir({ text: 'x', repoPath: '' }), '')
  // effectiveDocumentBaseDir
  assert.equal(effectiveDocumentBaseDir({ baseDir: '/r/docs/x', repoPath: '/r', worktreePath: '/w' }, has(new Set(['/w/docs/x']))), '/w/docs/x')
  assert.equal(effectiveDocumentBaseDir({ baseDir: '/r/docs/x', repoPath: '/r', worktreePath: '/w' }, has(new Set(['/r/docs/x', '/w/docs/x']))), '/r/docs/x')
  assert.equal(effectiveDocumentBaseDir({ baseDir: '/r', repoPath: '/r', worktreePath: '/w' }, () => false), '/r')

  // End to end: a question card names a .md written in its worktree; get-document returns the worktree directory
  // while unmerged, the repository directory once the file is there.
  const ctx = setupOrch()
  try {
    // The design doc is on the card's branch (so its worktree has it) and the round answers in text only.
    const q = await buildingTodo(ctx, { kind: 'question', title: '视觉方案', seed: repo => {
      mkdirSync(join(repo, 'docs/v'), { recursive: true })
      writeFileSync(join(repo, 'docs/v/V.md'), '![A](./A.png)')
      writeFileSync(join(repo, 'docs/v/A.png'), PNG_1PX)
    } })
    assert.ok(existsSync(join(q.todo.worktreePath, 'docs/v/A.png')))
    const REP = `## 结论\n方案写在 \`docs/v/V.md\`，含截图 \`npm test\` 退出码 0。\n\n![A](./A.png)\n${'依据：见 src/a.mjs。'.repeat(20)}`
    assert.equal((await workerSays(ctx, q.todo.id, REP)).gateKind, 'deliverable')
    const project = ctx.db.getProject(1, 'default', q.project.id)
    const item = ctx.db.listDocumentsPage(1, 'default').items.find(i => i.todoId === q.todo.id)
    assert.equal(ctx.db.getDocument(1, 'default', item.id).baseDir, join(project.repoPath, 'docs/v'), 'stored repository-relative')
    assert.equal(ctx.orch.getDocumentView(ctx.run, { id: item.id }).document.baseDir, join(project.repoPath, 'docs/v'), 'present in the repository: used')
    // Not merged yet = the directory is only in the worktree (removed from the repository checkout here).
    rmSync(join(project.repoPath, 'docs/v'), { recursive: true, force: true })
    assert.equal(ctx.orch.getDocumentView(ctx.run, { id: item.id }).document.baseDir, join(q.todo.worktreePath, 'docs/v'), 'unmerged: the worktree copy')
    mkdirSync(join(project.repoPath, 'docs/v'), { recursive: true })
    assert.equal(ctx.orch.getDocumentView(ctx.run, { id: item.id }).document.baseDir, join(project.repoPath, 'docs/v'), 'merged: the repository')
    validateModel(contract, 'documentsGetOutput', ctx.orch.getDocumentView(ctx.run, { id: item.id }))
  } finally { ctx.cleanup() }
})

test('#215 images: base_dir column exists and old rows read as \'\'; the reader resolves through rewriteDocImages only', () => {
  const { db, cleanup } = freshDb()
  try {
    const d = db.upsertDocument(1, 'default', { todoId: 'x', kind: 'plan', title: 't', text: 'y' })
    assert.equal(db.getDocument(1, 'default', d.id).baseDir, '')
    assert.equal(Object.hasOwn(db.listDocumentsPage(1, 'default').items[0], 'baseDir'), false, 'list items stay metadata only')
  } finally { cleanup() }
  const view = read('src/client/components/LibraryView.jsx')
  assert.match(view, /rewriteDocImages\(renderChatMarkdown\(text \|\| '（空文档）'\), baseDir\)\.html/)
  assert.match(view, /<DocBody key=\{doc\.id\} text=\{doc\.text\} baseDir=\{doc\.baseDir \|\| ''\}/)
  assert.equal((view.match(/resolveMarkdownImageSrc|baseDir \+|`\$\{baseDir\}/g) || []).length, 0, 'no second join anywhere in the view')
})
