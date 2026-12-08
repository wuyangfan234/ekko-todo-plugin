// #133: the Chief does not use the host's memory. Progress goes to the topic brief (update_topic_brief),
// durable team rules to the plugin's own store (manage_memory).
//   - built-in agent sessions: the `tool.before` hook refuses the call (`{ deny }`), the tool does not run;
//   - Hermes sessions: no plugin hook sees native tools, so the call is flagged and the Chief is corrected.
// Worker / review sessions are never touched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { buildChiefInstructions } from '../src/server/prompts.mjs'
import {
  CHIEF_MAX_MEMORY_CORRECTIONS, CHIEF_MEMORY_USE_BRIEF, classifyChiefRound, classifyChiefTool, classifyChiefToolCall,
  createChiefTurnTracker, formatChiefHostMemoryDeny, formatChiefMemoryCorrection, formatChiefMemoryNotice,
  hostMemoryToolIn, isChiefGuardNotice, isForbiddenChiefCategory, isHostMemoryTool, observeChiefHostMemory, observeChiefTool,
} from '../src/shared/chief-guard.mjs'

const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
const USE_BRIEF = '用 update_topic_brief 记'
const MEMORY_NOTICE = /^提醒：总管调用了 memory/

function makeFakeHost() {
  const sessions = new Map()
  const stopped = []
  const host = {
    agents: { async list() { return { agents: [{ id: 'hermes', name: 'Hermes', status: { installed: true }, modes: ['scoped'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create() { return { session: { id: 'unused' } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run() { return { run_id: 'run-x' } },
      async stop(id) { stopped.push(id); return { ok: true } },
      async get(id) { const s = sessions.get(id); return s ? { session: s, is_running: s.is_running } : null },
      async messages(id, opts = {}) {
        const list = sessions.get(id)?.messages || []
        return { messages: opts.limit ? list.slice(-opts.limit) : list }
      },
    },
  }
  return { host, sessions, stopped }
}

async function setup({ strict = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t133-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, { maxConcurrentBuilds: 2 })
  const orch = createOrchestrator({ db, dataDir, config: { maxConcurrentBuilds: 2 }, log: { warn() {}, info() {} } })
  const fake = makeFakeHost()
  const run = { identity: { userId: 1, profile: 'default' }, host: fake.host, messages: { emit() {} } }
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0, chiefStrictOrchestration: strict })
  const { topic } = await orch.createTopic(run, {})
  const session = { id: 'sess-chief', is_running: true, messages: [{ id: 'u1', role: 'user', content: '记一下进度', timestamp: 1 }] }
  fake.sessions.set('sess-chief', session)
  db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sess-chief', isRunning: true })
  // A Worker session of a card (build) and its review session.
  const project = db.createProject(1, 'default', { name: 'P', repoPath: root, defaultBranch: 'main' })
  const todo = db.createTodo(1, 'default', { projectId: project.id, title: 'card' })
  db.updateTodo(1, 'default', todo.id, { buildSessionId: 'sess-worker', reviewSessionId: 'sess-review' })
  let seq = 100
  const ev = (type, toolName, sessionId = 'sess-chief') => orch.handleHostEvent({ type, subject: { session_id: sessionId }, summary: { tool_name: toolName } }, run)
  // One tool call as the host reports it: the call in the transcript, started, then completed.
  const call = async (toolName, args = {}, sessionId = 'sess-chief') => {
    session.messages.push({ id: `a${++seq}`, role: 'assistant', content: '', tool_calls: [{ id: `c${seq}`, function: { name: toolName, arguments: JSON.stringify(args) } }], timestamp: seq })
    await ev('chat.tool.started', toolName, sessionId)
    await ev('chat.tool.completed', toolName, sessionId)
  }
  const turn = async fn => { await ev('chat.run.started', ''); await fn() }
  const messages = () => db.getTopic(1, 'default', topic.id).messages
  const notices = () => messages().filter(m => m.kind === 'system' && MEMORY_NOTICE.test(m.text))
  const queue = () => db.listTopicQueue(1, 'default', topic.id)
  const hook = (name, input, sessionId) => orch.chiefToolBefore({ name, input }, { identity: { userId: 1, profile: 'default', sessionId, runtime: 'ekko-agent' } })
  return { db, orch, fake, run, topic, todo, session, ev, call, turn, messages, notices, queue, hook, cleanup: () => { try { orch.dispose?.() } catch {} ; try { db.close() } catch {} ; rmSync(root, { recursive: true, force: true }) } }
}

/* ───────────────────────── rules (pure) ───────────────────────── */

test('#133: host memory tools are their own forbidden category; the plugin\'s own memory tools are not', () => {
  for (const name of ['memory', 'Memory', ' memory ', 'memory_search', 'memory_get', 'memory_forget', 'memory_write']) {
    assert.equal(isHostMemoryTool(name), true, name)
    assert.equal(classifyChiefTool(name), 'memory', name)
  }
  assert.equal(isForbiddenChiefCategory('memory'), true)
  // The plugin's structured memory and the brief stay orchestration tools.
  for (const name of ['manage_memory', 'list_memories', 'mcp__ekko_todo__ekko_todo__manage_umemory', 'mcp__ekko_todo__ekko_todo__list_umemories', 'mcp__ekko_todo__ekko_todo__update_utopic_ubrief']) {
    assert.equal(isHostMemoryTool(name), false, name)
    assert.equal(classifyChiefTool(name), 'orchestrate', name)
  }
  // Not the host's: an MCP server that happens to be about memory, and look-alike names.
  for (const name of ['mcp__mem0__memory_add', 'mcp__memory__search', 'memories', 'memoryx', 'read_memory', 'memory-', '']) {
    assert.equal(isHostMemoryTool(name), false, name)
  }
  // The other categories did not move.
  assert.equal(classifyChiefTool('terminal'), 'execute')
  assert.equal(classifyChiefTool('write_file'), 'write')
  assert.equal(classifyChiefTool('clarify'), 'meta')
  assert.equal(classifyChiefTool('read_file'), 'read')
})

test('#133: a host memory call inside a tool_call wrapper is found, whatever else the wrapper calls', () => {
  const wrap = names => JSON.stringify({ calls: names.map(name => ({ name, arguments: {} })) })
  assert.equal(hostMemoryToolIn('memory'), 'memory')
  assert.equal(hostMemoryToolIn('tool_call', wrap(['memory'])), 'memory')
  assert.equal(hostMemoryToolIn('tool_call', { calls: [{ name: 'memory_forget', arguments: {} }] }), 'memory_forget')
  assert.equal(hostMemoryToolIn('tool_call', wrap(['terminal', 'memory'])), 'memory')
  assert.equal(hostMemoryToolIn('tool_call', wrap(['mcp__ekko_todo__ekko_todo__run_ubuild', 'memory'])), 'memory')
  // Arguments as the transcript stores them (a JSON string inside JSON).
  assert.equal(hostMemoryToolIn('tool_call', JSON.stringify(wrap(['memory']))), 'memory')
  assert.equal(hostMemoryToolIn('tool_call', wrap(['mcp__ekko_todo__ekko_todo__manage_umemory'])), '')
  assert.equal(hostMemoryToolIn('tool_call', wrap(['mcp__ekko_todo__ekko_todo__update_utopic_ubrief'])), '')
  assert.equal(hostMemoryToolIn('read_file', wrap(['memory'])), '', 'only a wrapper is looked into')
  assert.equal(hostMemoryToolIn('update_topic_brief', { progress: 'memory' }), '')
  // A wrapper that dispatches and writes memory is still a dispatch (a productive round)…
  assert.equal(classifyChiefToolCall('tool_call', wrap(['mcp__ekko_todo__ekko_todo__run_ubuild', 'memory'])).category, 'dispatch')
  // …one that only writes memory is a memory call.
  assert.deepEqual(classifyChiefToolCall('tool_call', wrap(['memory'])), { category: 'memory', tool: 'memory' })
})

test('#133: observeChiefHostMemory flags once per turn; observeChiefTool leaves memory to it and still counts dispatches', () => {
  const t = createChiefTurnTracker()
  assert.equal(observeChiefTool(t, 'memory'), null, 'the memory verdict comes from observeChiefHostMemory')
  assert.deepEqual(observeChiefHostMemory(t, 'memory'), { kind: 'forbidden', tool: 'memory', category: 'memory' })
  assert.equal(observeChiefHostMemory(t, 'memory'), null, 'once per turn')
  assert.equal(observeChiefHostMemory(t, 'memory_forget'), null)
  // write / mutating-execute verdicts are unchanged by a memory flag (#138: read-only terminal is allowed).
  assert.deepEqual(observeChiefTool(t, 'terminal', { rawArgs: JSON.stringify({ command: 'rm -rf build' }) }), { kind: 'forbidden', tool: 'terminal', category: 'execute' })
  const t2 = createChiefTurnTracker()
  assert.equal(observeChiefHostMemory(t2, 'read_file'), null)
  assert.equal(observeChiefHostMemory(t2, 'mcp__ekko_todo__ekko_todo__manage_umemory'), null)
  const wrapped = JSON.stringify({ calls: [{ name: 'mcp__ekko_todo__ekko_todo__run_ubuild', arguments: {} }, { name: 'memory', arguments: {} }] })
  assert.equal(observeChiefTool(t2, 'tool_call', { rawArgs: wrapped }), null)
  assert.equal(t2.dispatched, 1)
  assert.equal(observeChiefHostMemory(t2, 'tool_call', { rawArgs: wrapped })?.tool, 'memory')
})

test('#133: every text carries 「用 update_topic_brief 记」 and says truthfully whether the call was refused', () => {
  assert.equal(CHIEF_MEMORY_USE_BRIEF, USE_BRIEF)
  const deny = formatChiefHostMemoryDeny('memory')
  assert.ok(deny.includes(USE_BRIEF))
  assert.match(deny, /^已拒绝：总管不能调用宿主 memory/)
  assert.match(deny, /没有执行、没有写入/)
  assert.match(deny, /manage_memory/)
  assert.ok(formatChiefHostMemoryDeny('memory_forget').includes('宿主 memory_forget'))
  const fix = formatChiefMemoryCorrection('memory')
  assert.ok(fix.includes(USE_BRIEF))
  assert.match(fix, /mcp__ekko_todo__ekko_todo__update_utopic_ubrief/)
  assert.match(fix, /也不要去修改或删除已经写进去的条目/)
  assert.doesNotMatch(fix, /已拒绝/, 'a correction never claims the call was refused')
  const refused = formatChiefMemoryNotice({ tool: 'memory' }, { refused: true })
  const flagged = formatChiefMemoryNotice({ tool: 'memory' }, { refused: false, corrected: true })
  const exhausted = formatChiefMemoryNotice({ tool: 'memory' }, { refused: false, corrected: false })
  for (const n of [refused, flagged, exhausted]) { assert.ok(n.includes(USE_BRIEF), n); assert.equal(isChiefGuardNotice(n), true, n) }
  assert.match(refused, /已拒绝，没有写入/)
  assert.match(flagged, /拦不住、只能提示/)
  assert.doesNotMatch(flagged, /已拒绝/)
  assert.match(exhausted, new RegExp(`已连续提醒 ${CHIEF_MAX_MEMORY_CORRECTIONS} 次，不再自动提醒`))
})

test('#133: a round of memory calls is still not an idle round and not a productive one', () => {
  const round = classifyChiefRound([
    { role: 'user', content: '进度如何' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'memory', arguments: '{}' } }] },
    { role: 'tool', content: '{}' },
    { role: 'assistant', content: '记下了。' },
  ])
  assert.equal(round.kind, 'neutral')
})

/* ───────────────────────── tool.before hook (built-in agent runtime): the call is refused ───────────────────────── */

test('#133: the hook refuses a host memory call of a Chief topic session and tells it to use the brief', async () => {
  const ctx = await setup()
  try {
    const res = ctx.hook('memory', { operations: [{ action: 'add', content: 'ekko-todo #133 进行中' }], target: 'memory' }, 'sess-chief')
    assert.equal(typeof res.deny, 'string')
    assert.ok(res.deny.includes(USE_BRIEF), res.deny)
    assert.match(res.deny, /已拒绝/)
    assert.equal(res.value, undefined, 'a refusal does not rewrite the arguments')
    // The built-in agent's memory_* family, and a call through the wrapper.
    for (const name of ['memory_search', 'memory_get', 'memory_forget']) assert.ok(ctx.hook(name, {}, 'sess-chief').deny.includes(USE_BRIEF), name)
    assert.ok(ctx.hook('tool_call', { calls: [{ name: 'memory', arguments: {} }] }, 'sess-chief').deny.includes(USE_BRIEF))
    // One topic line per turn, saying it was refused; nothing is queued (the model already has the refusal).
    assert.equal(ctx.notices().length, 1)
    assert.match(ctx.notices()[0].text, /已拒绝，没有写入/)
    assert.ok(ctx.notices()[0].text.includes(USE_BRIEF))
    assert.equal(ctx.queue().length, 0)
    // The tool events of a refused call do not add a second line or a correction.
    await ctx.ev('chat.tool.started', 'memory')
    await ctx.ev('chat.tool.failed', 'memory')
    assert.equal(ctx.notices().length, 1)
    assert.equal(ctx.queue().length, 0)
    // The next turn is noticed again.
    await ctx.ev('chat.run.completed', '')
    await ctx.ev('chat.run.started', '')
    assert.ok(ctx.hook('memory', {}, 'sess-chief').deny)
    assert.equal(ctx.notices().length, 2)
  } finally { ctx.cleanup() }
})

test('#133: the hook lets every other tool of the Chief through, the plugin\'s own memory tools included', async () => {
  const ctx = await setup()
  try {
    for (const name of ['mcp__ekko_todo__ekko_todo__update_utopic_ubrief', 'mcp__ekko_todo__ekko_todo__manage_umemory', 'mcp__ekko_todo__ekko_todo__list_umemories', 'read_file', 'tool_search', 'terminal', 'mcp__mem0__memory_add']) {
      assert.deepEqual(ctx.hook(name, { any: 'thing' }, 'sess-chief'), {}, name)
    }
    assert.deepEqual(ctx.hook('tool_call', { calls: [{ name: 'mcp__ekko_todo__ekko_todo__update_utopic_ubrief', arguments: { progress: 'memory' } }] }, 'sess-chief'), {})
    assert.equal(ctx.notices().length, 0)
  } finally { ctx.cleanup() }
})

test('#133: Worker and review sessions, and sessions that are not ours, keep the host memory', async () => {
  const ctx = await setup()
  try {
    assert.ok(ctx.db.findTodoBySessionId('sess-worker'), 'the Worker session belongs to a card')
    assert.ok(ctx.db.findTodoBySessionId('sess-review'), 'the review session belongs to a card')
    for (const sessionId of ['sess-worker', 'sess-review', 'some-user-chat', '']) {
      for (const name of ['memory', 'memory_search', 'memory_forget']) assert.deepEqual(ctx.hook(name, { operations: [] }, sessionId), {}, `${sessionId}:${name}`)
    }
    // No identity at all, and a malformed value: let through, never throw.
    assert.deepEqual(ctx.orch.chiefToolBefore({ name: 'memory', input: {} }, undefined), {})
    assert.deepEqual(ctx.orch.chiefToolBefore(null, { identity: { sessionId: 'sess-chief' } }), {})
    assert.deepEqual(ctx.orch.chiefToolBefore({ name: 42 }, { identity: { sessionId: 'sess-chief' } }), {})
    // Tool events of a Worker session that calls memory: no notice, no correction in any topic.
    await ctx.ev('chat.tool.started', 'memory', 'sess-worker')
    await ctx.ev('chat.tool.completed', 'memory', 'sess-worker')
    assert.equal(ctx.notices().length, 0)
    assert.equal(ctx.queue().length, 0)
  } finally { ctx.cleanup() }
})

test('#133: a database error inside the hook lets the call through instead of breaking the tool', async () => {
  const ctx = await setup()
  try {
    ctx.db.close()
    assert.deepEqual(ctx.hook('memory', {}, 'sess-chief'), {})
  } finally { ctx.cleanup() }
})

/* ───────────────────────── Hermes sessions: flagged and corrected, not refused ───────────────────────── */

test('#133: a host memory call that ran is flagged once per turn and the Chief is told to use the brief', async () => {
  const ctx = await setup()
  try {
    await ctx.turn(async () => {
      await ctx.ev('chat.tool.started', 'memory')
      assert.equal(ctx.notices().length, 0, 'reported when the call ends')
      await ctx.ev('chat.tool.completed', 'memory')
      await ctx.call('memory')
      await ctx.call('memory')
    })
    assert.equal(ctx.notices().length, 1, 'once per turn')
    const notice = ctx.notices()[0].text
    assert.ok(notice.includes(USE_BRIEF), notice)
    assert.match(notice, /拦不住、只能提示/)
    assert.doesNotMatch(notice, /已拒绝/, 'the plugin does not claim a refusal it cannot make')
    const queued = ctx.queue()
    assert.equal(queued.length, 1)
    assert.equal(queued[0].kind, 'wake')
    assert.ok(queued[0].text.includes(USE_BRIEF), queued[0].text)
    assert.match(queued[0].text, /^\[系统 · 纠偏\]/)
  } finally { ctx.cleanup() }
})

test('#133: the same holds with strict orchestration off, and for a memory call made through tool_call', async () => {
  const ctx = await setup({ strict: false })
  try {
    await ctx.turn(async () => {
      await ctx.call('terminal', { command: 'ls' })
      assert.equal(ctx.messages().filter(m => m.kind === 'system' && isChiefGuardNotice(m.text)).length, 0, 'strict off: terminal is not flagged')
      await ctx.call('tool_call', { calls: [{ name: 'mcp__ekko_todo__ekko_todo__update_utopic_ubrief', arguments: { progress: 'x' } }] })
      assert.equal(ctx.notices().length, 0, 'the brief is the right place')
      await ctx.call('tool_call', { calls: [{ name: 'memory', arguments: { operations: [] } }] })
    })
    assert.equal(ctx.notices().length, 1)
    assert.equal(ctx.queue().length, 1)
  } finally { ctx.cleanup() }
})

test('#133: corrections are bounded: two turns in a row, then only the notice; a clean turn gives them back', async () => {
  const ctx = await setup()
  try {
    const memoryTurn = async () => { await ctx.turn(() => ctx.call('memory')); await ctx.ev('chat.run.stopped', '') }
    await memoryTurn()
    await memoryTurn()
    assert.equal(ctx.queue().filter(q => /纠偏/.test(q.text)).length, CHIEF_MAX_MEMORY_CORRECTIONS)
    await memoryTurn()
    assert.equal(ctx.queue().filter(q => /纠偏/.test(q.text)).length, CHIEF_MAX_MEMORY_CORRECTIONS, 'no third correction in a row')
    assert.equal(ctx.notices().length, 3)
    assert.match(ctx.notices()[2].text, /不再自动提醒/)
    assert.ok(ctx.notices()[2].text.includes(USE_BRIEF))
    // A completed turn without a memory call resets the count.
    ctx.db.clearTopicQueue(1, 'default', ctx.topic.id)
    ctx.session.is_running = false
    await ctx.turn(() => ctx.call('read_file', { path: 'a' }))
    await ctx.ev('chat.run.completed', '')
    ctx.db.clearTopicQueue(1, 'default', ctx.topic.id)
    await ctx.turn(() => ctx.call('memory'))
    assert.equal(ctx.queue().filter(q => /纠偏/.test(q.text)).length, 1)
  } finally { ctx.cleanup() }
})

/* ───────────────────────── prompt, wiring, manifest ───────────────────────── */

test('#133: the Chief prompt forbids host memory and names where records go, with strict orchestration on and off', () => {
  for (const strict of [true, false]) {
    const text = buildChiefInstructions({
      topic: { id: 'tp-1', title: 't', autopilot: false, isUserNamed: false, brief: {} },
      projects: [], agents: [], activeTodos: [], memories: [],
      chiefAgent: { memoryEnabled: true }, settings: { chiefStrictOrchestration: strict, chiefAuthority: {} },
      hostMemorySnippet: '用户偏好：结论先行',
    })
    assert.match(text, /NEVER call the host `memory` tool or any host `memory_\*` tool/, `strict=${strict}`)
    assert.ok(text.includes('进度/状态一律用 update_topic_brief 记'), `strict=${strict}`)
    assert.match(text, /Durable team rules[^\n]*`manage_memory`/)
    // #246: the read-only rule is written once, on the 宿主记忆 line.
    assert.match(text, /宿主记忆（用户全局）→ 只读[^\n]*不写、不改、不删/)
    // Reading the injected excerpt is still how the host memory is used.
    assert.match(text, /Host Memory Excerpt \(read-only reference\):\n用户偏好：结论先行/)
  }
})

test('#133: the hook is registered through the declared channel, fail-soft, with the permission in the manifest', async () => {
  const index = read('src/server/index.mjs')
  assert.match(index, /try \{\s*if \(typeof ctx\.extensions\?\.hooks\?\.register === 'function'\) \{\s*disposers\.push\(ctx\.extensions\.hooks\.register\('tool\.before', \(value, run\) => orchestrator\.chiefToolBefore\(value, run\)\)\)\s*\}\s*\} catch \(err\) \{/)
  const manifest = JSON.parse(read('plugin.json'))
  assert.ok(manifest.permissions.includes('hooks'))

  // apply() with a host that offers hooks registers exactly one tool.before handler and disposes it;
  // a host that refuses the registration (no permission) does not stop the plugin from loading.
  const { apply } = await import('../src/server/index.mjs')
  const root = mkdtempSync(join(tmpdir(), 'ekko-t133-apply-'))
  const mkCtx = (dir, register) => ({
    paths: { dataDir: join(root, dir) }, config: {}, log: { warn(msg) { warns.push(String(msg)) }, info() {} },
    extensions: { rpc: { register: () => () => {} }, tools: { register: () => () => {} }, hooks: { register } },
  })
  const warns = []
  try {
    const registered = []
    let disposed = 0
    const cleanup = apply(mkCtx('a', (name, handler) => { registered.push({ name, handler }); return () => { disposed += 1 } }))
    assert.deepEqual(registered.map(r => r.name), ['tool.before'])
    assert.deepEqual(registered[0].handler({ name: 'memory', input: {} }, { identity: { sessionId: 'nobody' } }), {})
    assert.deepEqual(registered[0].handler({ name: 'read_file', input: {} }, { identity: { sessionId: 'nobody' } }), {})
    cleanup()
    assert.equal(disposed, 1)
    const cleanup2 = apply(mkCtx('b', () => { throw new Error('Plugin requires hooks') }))
    assert.equal(typeof cleanup2, 'function', 'the plugin still loads')
    assert.ok(warns.some(w => /tool\.before hook not registered: Plugin requires hooks/.test(w)), warns.join('|'))
    cleanup2()
  } finally { rmSync(root, { recursive: true, force: true }) }
})
