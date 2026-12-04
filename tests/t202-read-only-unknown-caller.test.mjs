// Todo #202: two Chief topics of different projects were running (公文写作台 and demoapp项目派卡干活). The
// demoapp Chief read a card with get_todo_detail, without session id; the guard refused it CALLER_AMBIGUOUS
// three times, and with the earlier write refusals of the same run the host paused the ekko-todo MCP server, so
// every later call (reads too) was refused and the run was stopped for repeating the failed tool.
//
// Now the three read-only card queries (get_todo_detail / get_todo_diff / get_todo_conversation) are not refused
// because the caller is unknown: with several possible callers they pass when one of them is a topic of the card's
// project; caller_topic_id is accepted but ignored (no host query), except that an id of another account /
// profile, an unknown id and an archived topic are still refused. Writes keep the fail-closed rule.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { registerMcpTools } from '../src/server/mcp-tools.mjs'

const ROOT = new URL('..', import.meta.url).pathname
const READS = ['get_todo_detail', 'get_todo_diff', 'get_todo_conversation']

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

// What the host MCP bridge (hermes-web-ui/bin/plugins.mjs) and Hermes make of a plugin tool result.
const bridged = result => ({ isError: !result.ok, content: [{ type: 'text', text: result.content || result.error || JSON.stringify(result.data ?? null) }] })
// hostMode: 'socket' (connect answers resumed.isWorking), 'unsupported' (no connect; GET without a running flag),
// 'silent' (connect never answers: the probe deadline).
async function setup({ hostMode = 'socket' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t202-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, { maxConcurrentBuilds: 8 })
  const orch = createOrchestrator({ db, dataDir, config: { maxConcurrentBuilds: 8 }, log: { warn() {}, info() {}, error() {} } })
  const working = new Map()
  const probes = { connect: 0, get: 0 }
  let seq = 0
  const sessions = {
    async create(body) { return { session: { id: `s-${++seq}`, title: body?.title } } },
    async setWorkspace() { return { ok: true } },
    async setModel() { return { ok: true } },
    async get(sid) { probes.get += 1; return { session: { id: sid, ended_at: null } } },
    async run() { return { run_id: `r-${++seq}` } },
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
  const makeRun = (identity = { userId: 1, profile: 'default', surface: 'mcp' }) => ({ identity, host, messages: { emit() {}, notify() {} } })
  const run = makeRun()
  const tools = new Map()
  registerMcpTools({ extensions: { tools: { register(def) { tools.set(def.name, def); return () => {} } } } }, { db, orchestrator: orch })
  const call = async (name, input, runCtx = run) => tools.get(name).execute(input, runCtx)
  const project = async (name, runCtx = run) => {
    const repoPath = join(root, `${name}-${runCtx.identity.userId}-${runCtx.identity.profile}`)
    initRepo(repoPath)
    return (await orch.addProject(runCtx, { name, repoPath })).project
  }
  const gongwen = await project('gongwen-desk')
  const demoapp = await project('demoapp')
  // The two Chief topics of the incident: chief_session_id set, is_running = 1, no host chat event yet.
  const chiefTopic = async (title, sessionId, projectId, runCtx = run) => {
    const { userId, profile } = runCtx.identity
    const { topic } = await orch.createTopic(runCtx, { title })
    db.updateTopic(userId, profile, topic.id, { chiefSessionId: sessionId, isRunning: true, ...(projectId ? { projectId } : {}) })
    return db.getTopic(userId, profile, topic.id)
  }
  const topicG = await chiefTopic('公文写作台', 'sess-gongwen', gongwen.id)
  const topicZ = await chiefTopic('demoapp项目派卡干活', 'sess-demoapp', demoapp.id)
  // A topic of demoapp without a Chief: the card watch_todos takes over comes from it.
  const { topic: spare } = await orch.createTopic(run, { title: 'demoapp 旧话题' })
  db.updateTopic(1, 'default', spare.id, { projectId: demoapp.id })
  const card = async (title, topicId, extra = {}) => (await orch.createTodo(run, { projectId: demoapp.id, topicId, title, ...extra })).todo
  const cards = {
    build: await card('派工卡', topicZ.id),
    message: await card('追加要求卡', topicZ.id),
    done: await card('调研卡', topicZ.id, { kind: 'question' }),
    watch: await card('接管卡', spare.id),
    gongwen: (await orch.createTodo(run, { projectId: gongwen.id, topicId: topicG.id, title: '公文卡' })).todo,
  }
  const hostEvent = (type, sessionId, data = {}) => orch.handleHostEvent({ type, subject: { session_id: sessionId }, data }, run)
  // Everything the six tools could write: the cards, the topics and the watches.
  const fingerprint = () => JSON.stringify({
    todos: db.listTodosLight(1, 'default', {}).map(t => [t.id, t.phase, t.topicId, t.revision, t.updatedAt]).sort(),
    topics: [topicG, topicZ, spare].map(t => { const x = db.getTopic(1, 'default', t.id); return [x.id, x.projectId, (x.messages || []).length] }),
    watches: Object.values(cards).map(c => [c.id, db.getActiveWatchesForTodo(1, 'default', c.id).map(w => w.topicId).sort()]),
  })
  return {
    db, orch, run, makeRun, call, tools, working, probes, hostEvent, fingerprint, project, chiefTopic,
    gongwen, demoapp, topicG, topicZ, spare, cards,
    cleanup: () => { try { orch.dispose?.() } catch {}; try { db.close() } catch {}; rmSync(root, { recursive: true, force: true }) },
  }
}


const SHAPES = {
  // no host chat event yet (the CLI cold turn): no candidate, the call is no Chief call
  cold: async () => {},
  // both Chief runs known: active-run tier, two candidates of different projects
  'active-run': async ctx => { await ctx.hostEvent('chat.run.started', 'sess-gongwen'); await ctx.hostEvent('chat.run.started', 'sess-demoapp') },
  // both Chiefs hold a tool_call wrapper open: wrapper tier, two candidates
  wrapper: async ctx => {
    await ctx.hostEvent('chat.run.started', 'sess-gongwen'); await ctx.hostEvent('chat.run.started', 'sess-demoapp')
    await ctx.hostEvent('chat.tool.started', 'sess-gongwen', { name: 'tool_call' })
    await ctx.hostEvent('chat.tool.started', 'sess-demoapp', { name: 'tool_call' })
  },
}

const assertPasses = (res, label) => {
  assert.equal(res.ok, true, `${label}: ${res.content || res.error}`)
  assert.equal(res.data?.refused, undefined, `${label} is no refusal: ${res.content}`)
  assert.doesNotMatch(String(res.content || ''), /^\[(CALLER_AMBIGUOUS|TOPIC_PROJECT_MISMATCH)\]/, label)
  assert.equal(bridged(res).isError, false, `${label}: the bridge sees no error`)
}
const assertRefused = (res, code, label) => {
  assert.equal(res.ok, true, `${label}: a refusal is ok: true — ${res.content}`)
  assert.equal(res.data?.refused, true, `${label}: data.refused — ${res.content}`)
  assert.equal(res.data?.code, code, `${label}: data.code — ${res.content}`)
  assert.ok(String(res.content).startsWith(`[${code}] `), `${label}: ${res.content}`)
}
const readInputs = (ctx, todoId, extra = {}) => READS.map(name => [name, { todo_id: todoId, ...extra }])

// ── 1. two Chiefs of different projects, no session id, no caller_topic_id → the three reads pass ──────────

for (const [shape, prepare] of Object.entries(SHAPES)) {
  test(`#202 [${shape}]: two Chief topics of different projects, no session id, no caller_topic_id → get_todo_detail / get_todo_diff / get_todo_conversation pass on a card of either project`, async () => {
    const ctx = await setup()
    try {
      const { call, cards, orch, run, probes, fingerprint } = ctx
      await prepare(ctx)
      if (shape !== 'cold') {
        assert.equal(orch.resolveChiefCaller(run, 'get_todo_detail').ambiguous, true, `${shape}: the caller is not known`)
        assert.equal(orch.chiefTodoScopeCheck(run, 'run_build', cards.build.id)?.code, 'CALLER_AMBIGUOUS', `${shape}: a write is refused in the same shape`)
      }
      const before = fingerprint()
      for (const card of [cards.build, cards.gongwen]) {
        for (const [name, input] of readInputs(ctx, card.id)) {
          // The guard itself, called directly (no wrapper in between) …
          assert.equal(orch.chiefTodoScopeCheck(run, name, card.id), null, `${shape} ${name} ${card.title}: guard`)
          // … and the tool as the Chief calls it.
          assertPasses(await call(name, input), `${shape} ${name} ${card.title}`)
        }
      }
      assert.equal(fingerprint(), before, 'reading wrote nothing')
      assert.equal(probes.connect + probes.get, 0, 'the host was not asked who is calling')
    } finally { ctx.cleanup() }
  })
}

// ── 2. the same shape: the writes stay refused ────────────────────────────────────────────────────────────

for (const shape of ['active-run', 'wrapper']) {
  test(`#202 [${shape}] counter: message_todo / complete_todo / run_build / merge_build stay refused CALLER_AMBIGUOUS, nothing written`, async () => {
    const ctx = await setup()
    try {
      const { call, cards, fingerprint } = ctx
      await SHAPES[shape](ctx)
      const before = fingerprint()
      for (const [name, input] of [
        ['message_todo', { todo_id: cards.message.id, message: '补一条' }],
        ['complete_todo', { todo_id: cards.done.id }],
        ['run_build', { todo_id: cards.build.id }],
        ['merge_build', { todo_id: cards.build.id }],
        ['update_todo', { todo_id: cards.build.id, title: '被改' }],
        ['run_review', { todo_id: cards.build.id }],
        ['watch_todos', { topic_id: ctx.topicZ.id, todo_id: cards.watch.id, take_over: true, reason: '接管' }],
      ]) assertRefused(await call(name, input), 'CALLER_AMBIGUOUS', `${shape} ${name}`)
      assert.equal(fingerprint(), before)
    } finally { ctx.cleanup() }
  })
}

test('#202 counter: a caller_topic_id of another account or profile, an unknown id and an archived topic are still refused for the reads', async () => {
  const ctx = await setup()
  try {
    const { call, makeRun, topicZ, db, project, chiefTopic, orch, cards } = ctx
    await SHAPES['active-run'](ctx)
    for (const identity of [{ userId: 2, profile: 'default', surface: 'mcp' }, { userId: 1, profile: 'other', surface: 'mcp' }]) {
      const runCtx = makeRun(identity)
      db.getSettings(identity.userId, identity.profile)
      const own = await project(`own-${identity.userId}-${identity.profile}`, runCtx)
      const ownTopic = await chiefTopic('本区话题', `sess-own-${identity.userId}-${identity.profile}`, own.id, runCtx)
      const ownCard = (await orch.createTodo(runCtx, { projectId: own.id, topicId: ownTopic.id, title: '本区卡' })).todo
      const label = `${identity.userId}/${identity.profile}`
      for (const [name, input] of readInputs(ctx, ownCard.id, { caller_topic_id: topicZ.id })) {
        assertRefused(await call(name, input, runCtx), 'CALLER_AMBIGUOUS', `${label} ${name} declares a topic of user 1 / default`)
      }
      // The same read without the false declaration passes.
      for (const [name, input] of readInputs(ctx, ownCard.id)) assertPasses(await call(name, input, runCtx), `${label} ${name} no declaration`)
      // The writes, as before.
      assertRefused(await call('run_build', { todo_id: ownCard.id, caller_topic_id: topicZ.id }, runCtx), 'CALLER_AMBIGUOUS', `${label} run_build`)
      // A card of user 1 / default is not found from here at all.
      const foreign = await call('get_todo_detail', { todo_id: cards.build.id }, runCtx).catch(err => ({ ok: false, thrown: err.message }))
      assert.equal(foreign.ok, false, `${label}: the card of another account is not found`)
    }
    for (const [name, input] of readInputs(ctx, cards.build.id, { caller_topic_id: 'topic-nope' })) {
      const res = await call(name, input)
      assertRefused(res, 'CALLER_AMBIGUOUS', `unknown id ${name}`)
      assert.match(res.content, /caller_topic_id topic-nope 不是当前可能在调用的总管话题/)
    }
    db.updateTopic(1, 'default', topicZ.id, { archived: true })
    for (const [name, input] of readInputs(ctx, cards.build.id, { caller_topic_id: topicZ.id })) {
      assertRefused(await call(name, input), 'CALLER_AMBIGUOUS', `archived ${name}`)
    }
  } finally { ctx.cleanup() }
})

test('#202 counter: the project scope of a read stays — one known caller of another project, or several callers none of the card\'s project, is refused', async () => {
  const ctx = await setup()
  try {
    const { call, cards, hostEvent, orch, run, project, db } = ctx
    // Only the gongwen Chief runs: it is the caller, and a demoapp card is not of its project.
    await hostEvent('chat.run.started', 'sess-gongwen')
    for (const [name, input] of readInputs(ctx, cards.build.id)) assertRefused(await call(name, input), 'TOPIC_PROJECT_MISMATCH', `one caller ${name}`)
    // Both run; a card of a third project that neither Chief topic belongs to.
    await hostEvent('chat.run.started', 'sess-demoapp')
    const third = await project('third')
    const { topic } = await orch.createTopic(run, { title: '第三项目话题' })
    db.updateTopic(1, 'default', topic.id, { projectId: third.id })
    const card = (await orch.createTodo(run, { projectId: third.id, topicId: topic.id, title: '第三项目的卡' })).todo
    for (const [name, input] of readInputs(ctx, card.id)) assertRefused(await call(name, input), 'CALLER_AMBIGUOUS', `no candidate owns ${name}`)
  } finally { ctx.cleanup() }
})

// ── 3. caller_topic_id given but not verifiable → reads pass, writes refused ─────────────────────────────

for (const shape of ['cold', 'active-run', 'wrapper']) {
  test(`#202 [${shape}]: caller_topic_id of the own topic that cannot be verified (host says not working) → the reads pass, the writes are refused`, async () => {
    const ctx = await setup()
    try {
      const { call, cards, topicZ, working, probes, fingerprint, orch, run } = ctx
      await SHAPES[shape](ctx)
      working.set('sess-gongwen', true)
      working.set('sess-demoapp', false)
      if (shape !== 'cold') assert.ok(orch.resolveChiefCaller(run, 'get_todo_detail', topicZ.id).declaredUnknown, 'the declaration is not verified')
      const before = fingerprint()
      for (const card of [cards.build, cards.gongwen]) {
        for (const [name, input] of readInputs(ctx, card.id, { caller_topic_id: topicZ.id })) {
          assert.equal(orch.chiefTodoScopeCheck(run, name, card.id, topicZ.id), null, `${shape} ${name} guard`)
          assertPasses(await call(name, input), `${shape} ${name} ${card.title}`)
        }
      }
      assert.equal(probes.connect + probes.get, 0, 'a read does not ask the host about its declaration')
      for (const [name, input] of [
        ['run_build', { todo_id: cards.build.id, caller_topic_id: topicZ.id }],
        ['message_todo', { todo_id: cards.message.id, message: 'x', caller_topic_id: topicZ.id }],
        ['complete_todo', { todo_id: cards.done.id, caller_topic_id: topicZ.id }],
        ['merge_build', { todo_id: cards.build.id, caller_topic_id: topicZ.id }],
      ]) assertRefused(await call(name, input), 'CALLER_AMBIGUOUS', `${shape} ${name}`)
      assert.equal(fingerprint(), before)
    } finally { ctx.cleanup() }
  })
}

// ── 4. code, comment and docs say the same ───────────────────────────────────────────────────────────────

test('#202: the read-only set is exactly the readOnly tools that name a card; comment, contract docs and changelog say the rule', () => {
  const tools = new Map()
  registerMcpTools({ extensions: { tools: { register(def) { tools.set(def.name, def); return () => {} } } } }, { db: {}, orchestrator: {} })
  const readOnlyCard = [...tools.values()].filter(d => d.inputSchema?.properties?.todo_id && d.readOnly).map(d => d.name).sort()
  assert.deepEqual(readOnlyCard, [...READS].sort())
  const orchSrc = readFileSync(join(ROOT, 'src/server/orchestrator.mjs'), 'utf8')
  assert.match(orchSrc, /const READ_ONLY_TODO_TOOLS = new Set\(\['get_todo_conversation', 'get_todo_diff', 'get_todo_detail'\]\)/)
  assert.match(orchSrc, /if \(READ_ONLY_TODO_TOOLS\.has\(String\(toolName\)\)\) return readOnlyTodoScopeCheck\(/)
  const mcpSrc = readFileSync(join(ROOT, 'src/server/mcp-tools.mjs'), 'utf8')
  assert.match(mcpSrc, /#202: the three read-only ones/)
  for (const doc of ['CHANGELOG.md', 'docs/CONTRACTS.md', 'docs/FIELD_REFERENCE.md']) {
    assert.ok(readFileSync(join(ROOT, doc), 'utf8').includes('只读卡片查询不因调用方不明而拒绝'), doc)
  }
  const dist = readFileSync(join(ROOT, 'dist/server.mjs'), 'utf8')
  assert.ok(dist.includes('readOnlyTodoScopeCheck'), 'the server bundle carries the code')
})
