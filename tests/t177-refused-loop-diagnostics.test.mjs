// #177: two follow-ups of the #173 refused-tool loop stop (independent review, round 2).
// (1) After a review session is stopped and the card could not be moved, the timeline line 「…卡片正在结算或派发中，
//     状态未改，等卡住检测兜底」 is written only when the card, read again, is still `reviewing` in that very session;
//     a card that settled normally meanwhile, or whose review moved to another session, gets no line at all.
// (2) For a build / review session, `chat.message.created` reads the 60-row transcript tail only when the new row
//     is a tool result (role `tool`, or a call id / tool name on the event). Assistant text and human messages do
//     not cost a host call. An event that names no role at all is read as before (no detection is lost).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'

const BLOCK = 'memory 写入已禁用：Ekko ToDo 的会话不写宿主记忆（记忆照常注入，只能读）。记进度用 update_topic_brief，记团队规则用 manage_memory。不要再调用 memory。'
const blocked = message => JSON.stringify({ error: message })
const UNMOVED = '卡片正在结算或派发中，状态未改，等卡住检测兜底'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t177-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const log = { warn() {}, info() {}, error() {} }
  const hooks = { now: 0 }
  const orch = createOrchestrator({ db, dataDir, config: {}, log, settleDelaysMs: [0, 0, 0, 0], clock: () => hooks.now || Date.now() })
  let seq = 0
  const sessions = new Map()
  const stops = []
  const reads = new Map()
  const host = {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) {
        const id = `sess-${++seq}`
        sessions.set(id, { id, ...input, messages: [], is_running: false })
        return { session: { id } }
      },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input) {
        const s = sessions.get(id)
        if (s) { s.is_running = true; s.messages.push({ id: `u-${++seq}`, role: 'user', content: typeof input === 'string' ? input : JSON.stringify(input), timestamp: 1 }) }
        return { run_id: `run-${++seq}` }
      },
      async stop(id) { stops.push(id); const s = sessions.get(id); if (s) s.is_running = false; if (hooks.onStop) await hooks.onStop(id); return { ok: true } },
      async get(id) { const s = sessions.get(id); return s ? { session: s, is_running: s.is_running } : null },
      async messages(id, opts = {}) {
        reads.set(id, (reads.get(id) || 0) + 1)
        const list = sessions.get(id)?.messages || []
        return { messages: opts.limit ? list.slice(-opts.limit) : list, total: list.length, hasMore: false }
      },
    },
  }
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {}, notify() {} } }
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { root, db, orch, run, sessions, stops, reads, hooks, cleanup }
}

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()
function makeRepo(root) {
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  return repoPath
}
const CONFIGS = [{ id: 'cfg-1', label: '主力', engine: 'codex', mode: 'global', provider: 'p1', model: 'model-one', reasoningEffort: 'high' }]

async function buildingCard(ctx) {
  ctx.db.getSettings(1, 'default')
  ctx.db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0, maxConcurrentBuilds: 2 })
  await ctx.orch.saveAgent(ctx.run, { name: '诊断测试 Agent', role: 'builder', engine: 'codex', autoFallback: true, modelConfigs: CONFIGS })
  const agent = ctx.db.listAgents(1, 'default').find(a => a.name === '诊断测试 Agent')
  const { project } = await ctx.orch.addProject(ctx.run, { name: 'P', repoPath: makeRepo(ctx.root), testCommand: 'true' })
  const { topic } = await ctx.orch.createTopic(ctx.run, { projectId: project.id, autopilot: false })
  const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: project.id, topicId: topic.id, title: 'T', agentId: agent.id })
  const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, withPlan: false })
  assert.equal(built.phase, 'building')
  return ctx.db.getTodo(1, 'default', todo.id)
}

async function reviewingCard(ctx) {
  const card = await buildingCard(ctx)
  writeFileSync(join(card.worktreePath, 'a.txt'), 'work\n')
  git(card.worktreePath, 'commit', '-am', 'work')
  const s = ctx.sessions.get(card.buildSessionId)
  s.is_running = false
  s.messages.push({ id: 'a-done', role: 'assistant', content: '完成：改了 a.txt 并提交。', finish_reason: 'stop', timestamp: 2 })
  await hostEvent(ctx, card.buildSessionId, 'chat.run.completed', { finish_reason: 'stop' })
  const reviewing = await ctx.orch.runIndependentReview(ctx.run, { todoId: card.id })
  assert.equal(reviewing.phase, 'reviewing')
  return reviewing
}

const hostEvent = (ctx, sessionId, type, data = {}) => ctx.orch.handleHostEvent({ type, data: { session_id: sessionId, ...data } }, ctx.run)

// The shape Studio publishes for a chat event: subject + the raw run payload + its own `chat` summary, whose role
// folds `tool` into `user` (so only the raw payload role and the call id tell a tool row apart).
function studioMessageEvent(sessionId, row) {
  const folded = row.role === 'assistant' ? 'assistant' : (row.role === 'command' ? 'command' : 'user')
  return {
    subject: { session_id: sessionId, message_id: row.id, ...(row.tool_call_id ? { tool_call_id: row.tool_call_id } : {}) },
    payload: { event: 'message.created', message_id: row.id, role: row.role, content: row.content, ...(row.tool_call_id ? { tool_call_id: row.tool_call_id } : {}), ...(row.tool_name ? { tool_name: row.tool_name } : {}) },
    chat: { summary: { status: 'created', role: folded, ...(row.tool_name ? { tool_name: row.tool_name } : {}) }, content: row.content, content_role: folded },
  }
}
const sendRow = (ctx, sessionId, row) => ctx.orch.handleHostEvent({ type: 'chat.message.created', data: studioMessageEvent(sessionId, row) }, ctx.run)

// One model step: an assistant call row, then its tool row; one message event per row, as the host emits them.
async function toolStep(ctx, sid, name, args, result) {
  const s = ctx.sessions.get(sid)
  const n = s.messages.length + 1
  const call = { id: `a${sid}-${n}`, role: 'assistant', content: '', tool_calls: [{ id: `c${sid}-${n}`, function: { name, arguments: JSON.stringify(args) } }] }
  const row = { id: `t${sid}-${n}`, role: 'tool', tool_call_id: `c${sid}-${n}`, tool_name: name, content: result }
  s.messages.push(call)
  await sendRow(ctx, sid, call)
  s.messages.push(row)
  await sendRow(ctx, sid, row)
}
const refused = (ctx, sid) => toolStep(ctx, sid, 'memory', { action: 'list' }, blocked(BLOCK))
const timeline = (ctx, id) => (ctx.db.getTodo(1, 'default', id).timeline || []).map(e => String(e.event || ''))
const unmoved = (ctx, id) => timeline(ctx, id).filter(e => e.includes(UNMOVED))
// A bare refused step (event with no role, the shape the #173 tests send).
async function bareRefused(ctx, sid) {
  const s = ctx.sessions.get(sid)
  const n = s.messages.length + 1
  s.messages.push({ id: `a${sid}-${n}`, role: 'assistant', content: '', tool_calls: [{ id: `c${sid}-${n}`, function: { name: 'memory', arguments: '{}' } }] })
  s.messages.push({ id: `t${sid}-${n}`, role: 'tool', tool_call_id: `c${sid}-${n}`, tool_name: 'memory', content: blocked(BLOCK) })
  await hostEvent(ctx, sid, 'chat.message.created')
}

// ── (1) timeline line only while the card is still in this review ───────────────────────────────────────────

test('#177 unmoved line: card still reviewing in the stopped session (write lock held) → exactly one line, and one for repeated triggers', async () => {
  const ctx = setup()
  try {
    const card = await reviewingCard(ctx)
    const sid = card.reviewSessionId
    // When the plugin stops the review session, a user stop of the card takes its write lock and holds it.
    let release
    const held = new Promise(resolve => { release = resolve })
    let reviewStops = 0
    let userStop = null
    ctx.hooks.onStop = async id => {
      if (id !== sid) return
      reviewStops += 1
      if (reviewStops === 1) userStop = ctx.orch.cancelBuild(ctx.run, { todoId: card.id }).catch(() => null)
      else if (reviewStops === 2) await held
    }
    await bareRefused(ctx, sid); await bareRefused(ctx, sid); await bareRefused(ctx, sid)
    const now = ctx.db.getTodo(1, 'default', card.id)
    assert.equal(now.phase, 'reviewing')
    assert.equal(now.reviewSessionId, sid)
    assert.equal(unmoved(ctx, card.id).length, 1, 'one line while the card is still in this review')
    // Same card, same session, another streak after the cooldown: still one line.
    ctx.hooks.now = Date.now() + 61 * 1000
    await bareRefused(ctx, sid); await bareRefused(ctx, sid); await bareRefused(ctx, sid)
    assert.ok(reviewStops >= 3, 'the second streak was acted on')
    assert.equal(unmoved(ctx, card.id).length, 1, 'no second line for the same card and session')
    release()
    await userStop
  } finally { ctx.cleanup() }
})

for (const [label, patch] of [
  ['settled normally to review', { phase: 'review' }],
  ['settled normally to done', { phase: 'done' }],
  ['still reviewing but in another session', { reviewSessionId: 'sess-other-review' }],
]) {
  test(`#177 unmoved line: card ${label} while the stop was in flight → no line at all`, async () => {
    const ctx = setup()
    try {
      const card = await reviewingCard(ctx)
      const sid = card.reviewSessionId
      // The card is settled (or its review re-launched) while the host confirms the stop of the looping session.
      ctx.hooks.onStop = async id => { if (id === sid) ctx.db.updateTodo(1, 'default', card.id, patch) }
      const before = timeline(ctx, card.id).length
      await bareRefused(ctx, sid); await bareRefused(ctx, sid); await bareRefused(ctx, sid)
      assert.deepEqual(ctx.stops.filter(id => id === sid), [sid], 'the looping session was stopped')
      assert.equal(unmoved(ctx, card.id).length, 0, 'no line that misstates the card')
      assert.equal(timeline(ctx, card.id).length, before, 'no replacement line either')
      const after = ctx.db.getTodo(1, 'default', card.id)
      for (const [k, v] of Object.entries(patch)) assert.equal(after[k], v, 'the card is left as the settle wrote it')
    } finally { ctx.cleanup() }
  })
}

// ── (2) the 60-row read only for tool result rows ───────────────────────────────────────────────────────────

test('#177 read gate: an assistant text row or a human message of a build session reads no transcript', async () => {
  const ctx = setup()
  try {
    const card = await buildingCard(ctx)
    const sid = card.buildSessionId
    const s = ctx.sessions.get(sid)
    const base = ctx.reads.get(sid) || 0
    for (let i = 0; i < 5; i += 1) {
      const row = { id: `x${i}`, role: 'assistant', content: `正在分析第 ${i} 段代码……` }
      s.messages.push(row)
      await sendRow(ctx, sid, row)
    }
    const human = { id: 'h1', role: 'user', content: '补一条测试' }
    s.messages.push(human)
    await sendRow(ctx, sid, human)
    // A flat event naming the role directly counts too.
    await hostEvent(ctx, sid, 'chat.message.created', { role: 'assistant', content: '继续' })
    assert.equal((ctx.reads.get(sid) || 0) - base, 0, 'no host read for rows that cannot extend a streak')
  } finally { ctx.cleanup() }
})

test('#177 read gate: a tool result row is read — a call that ran and a refused call alike', async () => {
  const ctx = setup()
  try {
    const card = await buildingCard(ctx)
    const sid = card.buildSessionId
    let base = ctx.reads.get(sid) || 0
    await toolStep(ctx, sid, 'read_file', { path: 'a.txt' }, JSON.stringify({ content: '1|x' }))
    assert.equal((ctx.reads.get(sid) || 0) - base, 1, 'direct call: only its tool row is read (the assistant call row is not)')
    base = ctx.reads.get(sid) || 0
    await refused(ctx, sid)
    assert.equal((ctx.reads.get(sid) || 0) - base, 1, 'refused call: its tool row is read')
    // Markers alone are enough: a call id with the folded summary role `user`, or a tool name only.
    base = ctx.reads.get(sid) || 0
    await ctx.orch.handleHostEvent({ type: 'chat.message.created', data: { subject: { session_id: sid, tool_call_id: 'c-x' }, chat: { summary: { role: 'user' }, content_role: 'user' } } }, ctx.run)
    await hostEvent(ctx, sid, 'chat.message.created', { tool_name: 'memory' })
    await hostEvent(ctx, sid, 'chat.message.created', { role: 'tool' })
    assert.equal((ctx.reads.get(sid) || 0) - base, 3)
    // An event naming no role and no tool marker keeps the #173 behaviour (read).
    base = ctx.reads.get(sid) || 0
    await hostEvent(ctx, sid, 'chat.message.created')
    assert.equal((ctx.reads.get(sid) || 0) - base, 1)
  } finally { ctx.cleanup() }
})

test('#177 read gate: three refusals in a row still stop the build (assistant call rows interleaved)', async () => {
  const ctx = setup()
  try {
    const card = await buildingCard(ctx)
    const sid = card.buildSessionId
    await refused(ctx, sid); await refused(ctx, sid)
    assert.deepEqual(ctx.stops, [])
    await refused(ctx, sid)
    assert.deepEqual(ctx.stops, [sid])
    const after = ctx.db.getTodo(1, 'default', card.id)
    assert.equal(after.phase, 'todo')
    assert.match(after.lastError, /工具 memory 连续 3 次被拒绝执行/)
  } finally { ctx.cleanup() }
})

test('#177 read gate: three refusals in a row still stop a review session', async () => {
  const ctx = setup()
  try {
    const card = await reviewingCard(ctx)
    const sid = card.reviewSessionId
    const before = ctx.stops.length
    await refused(ctx, sid); await refused(ctx, sid)
    assert.equal(ctx.stops.length, before)
    await refused(ctx, sid)
    assert.deepEqual(ctx.stops.slice(before), [sid])
    assert.equal(ctx.db.getTodo(1, 'default', card.id).phase, 'review')
  } finally { ctx.cleanup() }
})
