// AUTO hands-off: a review run that FAILED (the session ended abnormally, nobody read the code) is dispatched
// again once on an AUTO topic instead of waiting at the user's gate.
//  - evidence.reviewFailRetries (0–1) / config.reviewFailAutoRetry (default on, false = rollback).
//  - Not for: a topic that is not AUTO, a stopped review, a second failure in a row.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'

function setup({ config = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-hands-off-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const log = { warn() {}, info() {}, error() {} }
  const orch = createOrchestrator({ db, dataDir, config, log, settleDelaysMs: [0, 0, 0, 0], clock: () => Date.now() })
  let seq = 0
  const sessions = new Map()
  const calls = { run: 0, runs: [] }
  const flags = { runError: null }
  const host = {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) { const id = `sess-${++seq}`; sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input) {
        if (flags.runError) { const err = flags.runError; flags.runError = null; throw err }
        calls.run += 1
        calls.runs.push({ id, input: String(input) })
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
  return { root, db, orch, run, calls, flags, sessions, cleanup }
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
const RETRY_LINE = '已自动重派一次独立审查'
const NOT_SENT_LINE = '自动重派审查没有发出'
const get = (ctx, id) => ctx.db.getTodo(1, 'default', id)
const timeline = (ctx, id) => (get(ctx, id).timeline || []).map(e => String(e.event || ''))
const runsOf = (ctx, sessionId) => ctx.calls.runs.filter(r => r.id === sessionId)
const chiefWakes = (ctx, { topic, chiefSessionId }) => runsOf(ctx, chiefSessionId).length
  + ctx.db.listTopicQueue(1, 'default', topic.id).filter(q => q.kind === 'wake').length

async function endRun(ctx, sessionId, text, type = 'chat.run.completed', data = {}) {
  const s = ctx.sessions.get(sessionId)
  s.is_running = false
  if (text) s.messages.push({ id: `a-${s.messages.length}`, role: 'assistant', content: text, finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
  await ctx.orch.handleHostEvent({ type, data: { session_id: sessionId, finish_reason: 'stop', ...data } }, ctx.run)
}
const failReview = (ctx, todo) => endRun(ctx, todo.reviewSessionId, '', 'chat.run.failed', { error: 'HTTP 529 overloaded' })

async function reviewingCard(ctx, { autopilot = true } = {}) {
  const { root, db, orch, run } = ctx
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  await orch.saveAgent(run, { name: '值守测试 Agent', role: 'builder', engine: 'codex', autoFallback: true, modelConfigs: CONFIGS })
  const agent = db.listAgents(1, 'default').find(a => a.name === '值守测试 Agent')
  const { project } = await orch.addProject(run, { name: 'P', repoPath: makeRepo(root), testCommand: 'true' })
  const { topic } = await orch.createTopic(run, { projectId: project.id, autopilot })
  const chief = await run.host.sessions.create({ title: 'chief' })
  db.updateTopic(1, 'default', topic.id, { chiefSessionId: chief.session.id })
  const { todo } = await orch.createTodo(run, { projectId: project.id, topicId: topic.id, title: 'T', agentId: agent.id })
  const built = await orch.startBuild(run, { todoId: todo.id, withPlan: false })
  writeFileSync(join(built.worktreePath, 'a.txt'), 'feature side\n')
  git(built.worktreePath, 'commit', '-am', 'work')
  await endRun(ctx, built.buildSessionId, 'done')
  assert.equal(get(ctx, todo.id).phase, 'review')
  const reviewing = await orch.runIndependentReview(run, { todoId: todo.id })
  assert.equal(reviewing.phase, 'reviewing')
  const card = { todo: get(ctx, todo.id), project, topic, chiefSessionId: chief.session.id }
  return { ...card, wakesBefore: chiefWakes(ctx, card) }
}

test('review auto retry: on an AUTO topic a failed review run is dispatched again once and the card stays reviewing', async () => {
  const ctx = setup()
  try {
    const card = await reviewingCard(ctx)
    const { todo } = card
    const reviewRunsBefore = runsOf(ctx, todo.reviewSessionId).length
    await failReview(ctx, todo)
    const cur = get(ctx, todo.id)
    assert.equal(cur.phase, 'reviewing', 'the card is under review again, not at the user gate')
    assert.equal(cur.gateOwner, 'chief')
    assert.equal(cur.evidence.reviewFailRetries, 1)
    assert.equal(cur.evidence.reviewVerdict, 'pending')
    assert.equal(runsOf(ctx, cur.reviewSessionId).length + (cur.reviewSessionId === todo.reviewSessionId ? 0 : reviewRunsBefore), reviewRunsBefore + 1, 'exactly one new review run')
    assert.equal(chiefWakes(ctx, card), card.wakesBefore, 'the Chief is not run for a failure the platform handles')
    const lines = timeline(ctx, todo.id)
    assert.ok(lines.some(e => e.startsWith('审查运行失败：')), 'the failure itself is on the timeline')
    assert.equal(lines.filter(e => e.includes(RETRY_LINE)).length, 1)
    assert.ok(lines.filter(e => e.startsWith('派发独立只读审查')).length >= 2, 'a second dispatch line')
  } finally { ctx.cleanup() }
})

test('review auto retry: a second failure in a row stops at the user gate; nothing more is dispatched', async () => {
  const ctx = setup()
  try {
    const card = await reviewingCard(ctx)
    await failReview(ctx, card.todo)
    const second = get(ctx, card.todo.id)
    const runsBefore = ctx.calls.run
    await failReview(ctx, second)
    const cur = get(ctx, card.todo.id)
    assert.equal(cur.phase, 'review')
    assert.equal(cur.gateOwner, 'human')
    assert.equal(cur.gateKind, 'review_failed')
    assert.equal(cur.evidence.reviewVerdict, 'review_failed')
    assert.equal(cur.evidence.reviewFailRetries, 1, 'not raised past the limit')
    assert.equal(ctx.calls.run, runsBefore, 'no third review run and no Chief run')
    assert.equal(timeline(ctx, card.todo.id).filter(e => e.includes(RETRY_LINE)).length, 1)
  } finally { ctx.cleanup() }
})

test('review auto retry: a verdict from the redispatched review settles as usual and gives the one retry back', async () => {
  const ctx = setup()
  try {
    const card = await reviewingCard(ctx)
    await failReview(ctx, card.todo)
    const again = get(ctx, card.todo.id)
    await endRun(ctx, again.reviewSessionId, '逐项核对过，没有问题。\n\nVERDICT: APPROVED')
    const cur = get(ctx, card.todo.id)
    assert.equal(cur.phase, 'review')
    assert.equal(cur.evidence.reviewVerdict, 'approved')
    assert.equal(cur.evidence.reviewFailRetries, 0, 'the failure streak ended')
    assert.equal(cur.gateKind, 'merge')
  } finally { ctx.cleanup() }
})

test('review auto retry: a topic that is not AUTO is left at the user gate (no key, nothing dispatched)', async () => {
  const ctx = setup()
  try {
    const card = await reviewingCard(ctx, { autopilot: false })
    const runsBefore = ctx.calls.run
    await failReview(ctx, card.todo)
    const cur = get(ctx, card.todo.id)
    assert.equal(cur.phase, 'review')
    assert.equal(cur.gateOwner, 'human')
    assert.equal(cur.gateKind, 'review_failed')
    assert.ok(!('reviewFailRetries' in cur.evidence), 'no key written')
    assert.equal(ctx.calls.run, runsBefore)
    assert.ok(!timeline(ctx, card.todo.id).some(e => e.includes(RETRY_LINE)))
  } finally { ctx.cleanup() }
})

test('review auto retry: a failure of a review somebody stopped is not answered with a new run', async () => {
  const ctx = setup()
  try {
    const card = await reviewingCard(ctx)
    const runsBefore = ctx.calls.run
    await endRun(ctx, card.todo.reviewSessionId, '', 'chat.run.stopped')
    const cur = get(ctx, card.todo.id)
    assert.notEqual(cur.phase, 'reviewing')
    assert.equal(cur.gateOwner, 'human')
    assert.ok(!('reviewFailRetries' in cur.evidence), 'no key written')
    assert.equal(ctx.calls.run, runsBefore)
  } finally { ctx.cleanup() }
})

// The three exclusions of the redispatch condition, each on a card that is otherwise the positive case of the
// first test (AUTO topic, first failure, switch on): only the excluded condition differs.
function assertNotRedispatched(ctx, card, runsBefore) {
  const cur = get(ctx, card.todo.id)
  assert.equal(cur.phase, 'review', 'not under review again')
  assert.equal(cur.gateOwner, 'human')
  assert.equal(cur.gateKind, 'review_failed')
  assert.equal(cur.evidence.reviewVerdict, 'review_failed')
  assert.ok(!('reviewFailRetries' in cur.evidence), 'no key written')
  assert.equal(cur.reviewSessionId, card.todo.reviewSessionId, 'no new review session')
  assert.equal(ctx.calls.run, runsBefore, 'no review run and no Chief run')
  assert.deepEqual(ctx.calls.runs.slice(runsBefore), [])
  const lines = timeline(ctx, card.todo.id)
  assert.ok(lines.some(e => e.startsWith('审查运行失败：')), 'the failure itself is on the timeline')
  assert.ok(!lines.some(e => e.includes(RETRY_LINE)))
  assert.ok(!lines.some(e => e.includes(NOT_SENT_LINE)), 'nothing was tried')
  assert.equal(lines.filter(e => e.startsWith('派发独立只读审查')).length, 1, 'no second dispatch line')
}

test('review auto retry: a review run settled as failed and stopped is not dispatched again (review_failed gate, no key)', async () => {
  const ctx = setup()
  try {
    const card = await reviewingCard(ctx)
    const runsBefore = ctx.calls.run
    // A host event never carries both (chat.run.stopped settles as completed, the test above); the settle
    // itself takes them together, and a stop somebody asked for must win over the automatic redispatch.
    ctx.sessions.get(card.todo.reviewSessionId).is_running = false
    await ctx.orch.settleWorkerRun(ctx.run, 1, 'default', card.todo.id, {
      sessionId: card.todo.reviewSessionId, outcome: 'failed', errorText: 'HTTP 529 overloaded', stopped: true,
    })
    assertNotRedispatched(ctx, card, runsBefore)
  } finally { ctx.cleanup() }
})

test('review auto retry: a card with an unanswered question is not dispatched again (review_failed gate, no key)', async () => {
  const ctx = setup()
  try {
    const card = await reviewingCard(ctx)
    ctx.db.updateTodo(1, 'default', card.todo.id, {
      question: { active: true, version: 1, title: '要不要改接口？', why: '', options: [{ id: 'a', label: '改', recommended: true }], answeredText: '', askedFrom: { phase: 'reviewing', gateKind: 'none', gateOwner: 'chief' } },
    })
    assert.equal(get(ctx, card.todo.id).question.active, true)
    assert.equal(get(ctx, card.todo.id).phase, 'reviewing')
    const runsBefore = ctx.calls.run
    await failReview(ctx, card.todo)
    assertNotRedispatched(ctx, card, runsBefore)
    assert.equal(get(ctx, card.todo.id).question.active, true, 'the question still waits for its answer')
  } finally { ctx.cleanup() }
})

test('review auto retry: a card of an archived topic is not dispatched again (review_failed gate, no key)', async () => {
  const ctx = setup()
  try {
    const card = await reviewingCard(ctx)
    ctx.db.updateTopic(1, 'default', card.topic.id, { archived: true })
    const topic = ctx.db.getTopic(1, 'default', card.topic.id)
    assert.equal(topic.archived, true)
    assert.equal(topic.autopilot, true, 'still AUTO: only the archive keeps the redispatch away')
    const runsBefore = ctx.calls.run
    await failReview(ctx, card.todo)
    assertNotRedispatched(ctx, card, runsBefore)
  } finally { ctx.cleanup() }
})

test('review auto retry: config.reviewFailAutoRetry === false turns it off (user gate, no key, nothing dispatched)', async () => {
  const ctx = setup({ config: { reviewFailAutoRetry: false } })
  try {
    const card = await reviewingCard(ctx)
    const runsBefore = ctx.calls.run
    await failReview(ctx, card.todo)
    const cur = get(ctx, card.todo.id)
    assert.equal(cur.phase, 'review')
    assert.equal(cur.gateOwner, 'human')
    assert.equal(cur.gateKind, 'review_failed')
    assert.ok(!('reviewFailRetries' in cur.evidence), 'no key written')
    assert.equal(ctx.calls.run, runsBefore)
    assert.ok(!timeline(ctx, card.todo.id).some(e => e.includes(RETRY_LINE)))
  } finally { ctx.cleanup() }
})

test('review auto retry: when the redispatch cannot be sent the card stays at the user gate and the attempt is given back', async () => {
  const ctx = setup()
  try {
    const card = await reviewingCard(ctx)
    ctx.flags.runError = new Error('host refused the run')
    await failReview(ctx, card.todo)
    const cur = get(ctx, card.todo.id)
    assert.equal(cur.phase, 'review')
    assert.equal(cur.gateOwner, 'human')
    assert.equal(cur.gateKind, 'review_failed')
    assert.equal(cur.evidence.reviewVerdict, 'review_failed')
    assert.equal(cur.evidence.reviewFailRetries, 0, 'nothing ran, so the attempt is not spent')
    const lines = timeline(ctx, card.todo.id)
    assert.ok(lines.some(e => e.includes(NOT_SENT_LINE) && e.includes('host refused the run')))
  } finally { ctx.cleanup() }
})

test('review auto retry: the switch is declared in the manifest and documented', () => {
  const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))
  const prop = manifest.configSchema.properties.reviewFailAutoRetry
  assert.equal(prop?.type, 'boolean')
  assert.equal(prop.default, true)
  assert.match(prop.description, /false = rollback/)
  for (const doc of ['../docs/FIELD_REFERENCE.md', '../docs/CONTRACTS.md']) {
    const text = readFileSync(new URL(doc, import.meta.url), 'utf8')
    assert.ok(text.includes('reviewFailAutoRetry'), doc)
    assert.ok(text.includes('reviewFailRetries'), doc)
  }
})

// ---- board: the AUTO line, the folded attention lane, finished cards ----------------------------------------

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
const css = read('../src/client/styles.css')
const layerRaw = css.slice(css.indexOf('/* ---------- Hands-off polish layer'))
const layer = layerRaw.replace(/\/\*[\s\S]*?\*\//g, '')

test('AUTO line: no active topic → nothing; something waits for the user → attention, in both AUTO states', async () => {
  const { autoWatchSummary } = await import('../src/client/trust-view.js')
  assert.equal(autoWatchSummary({ autopilot: null, human: 3 }), null)
  assert.equal(autoWatchSummary({}), null)
  for (const autopilot of [true, false]) {
    const s = autoWatchSummary({ autopilot, human: 2, chief: 1, running: 3 })
    assert.equal(s.mode, 'attention')
    assert.equal(s.label, '等你 2')
    assert.match(s.title, /有 2 项在等你处理/)
    assert.match(s.title, /3 个在执行，1 个由总管跟进/)
  }
})

test('AUTO line: AUTO on and nothing waits → calm, and it says the user is not needed', async () => {
  const { autoWatchSummary } = await import('../src/client/trust-view.js')
  const busy = autoWatchSummary({ autopilot: true, human: 0, chief: 2, running: 1 })
  assert.deepEqual([busy.mode, busy.label, busy.detail], ['calm', 'AUTO 值守中', '无需你处理'])
  assert.match(busy.title, /1 个在执行，2 个由总管跟进/)
  assert.match(busy.title, /部署放行/, 'says which gates still come to the user')
  const idle = autoWatchSummary({ autopilot: true })
  assert.deepEqual([idle.mode, idle.detail], ['calm', '暂无任务在跑'])
  // Garbage counts are read as 0, never as "something waits".
  assert.equal(autoWatchSummary({ autopilot: true, human: -1, chief: 'x', running: undefined }).mode, 'calm')
})

test('AUTO line: AUTO off and nothing waits → manual, and it says where to switch AUTO on', async () => {
  const { autoWatchSummary } = await import('../src/client/trust-view.js')
  const s = autoWatchSummary({ autopilot: false, human: 0, chief: 0, running: 4 })
  assert.deepEqual([s.mode, s.label], ['manual', 'AUTO 关'])
  assert.match(s.title, /输入框工具条打开 AUTO/)
})

test('AUTO line: the board renders it from the active topic and the lane counts; the attention form opens a folded lane', () => {
  const board = read('../src/client/components/KanbanBoard.jsx')
  assert.match(board, /autopilot: activeBoardTopic \? Boolean\(activeBoardTopic\.autopilot\) : null/)
  assert.match(board, /human: attentionCounts\.confirm/)
  assert.equal(board.split('data-testid="board-auto-watch"').length - 1, 2, 'one button form, one status form')
  assert.match(board, /if \(laneModes\.confirm === 'rail'\) toggleCol\('confirm'\)/)
  // On a narrow board the amber jump pill already says it: the attention form is not shown twice.
  // Todo 225: the narrow test (boardWidth < 880, never at 0) moved into boardHeadNarrow() with a 24px hysteresis band.
  assert.match(board, /autoWatch && !\(autoWatch\.mode === 'attention' && headNarrow\)/)
  assert.match(board, /data-attention=\{col\.id === 'confirm' && humanCount > 0 \? 'true' : undefined\}/)
})

test('polish layer: token colours only, calm tone readable in both schemes, finished cards carry no stripe', () => {
  assert.ok(layer.length > 500, 'layer found')
  assert.doesNotMatch(layer, /#[0-9a-fA-F]{3,8}\b/, 'no hex')
  assert.doesNotMatch(layer, /rgba?\(/, 'no rgb() / rgba()')
  assert.match(layer, /\.ot-auto-watch\.is-calm \{ color: var\(--ot-calm-fg\); background: var\(--ot-calm-bg\); border-color: var\(--ot-calm-border\); \}/)
  assert.match(layer, /\.ot-board-grid \.ot-card\.is-done \{ border-left-color: transparent;/)
  assert.match(layer, /\.ot-board-grid \.ot-lane--collapsed\[data-attention="true"\] \{ background: var\(--ot-amber-bg\)/)
  // The breathing dot runs only for users who did not ask for reduced motion, and animates opacity alone.
  assert.match(layer, /@media \(prefers-reduced-motion: no-preference\) \{\s*\.ot-auto-watch\.is-calm \.ot-auto-watch-dot \{ animation: otAutoWatchBreath/)
  const kf = /@keyframes otAutoWatchBreath \{([\s\S]*?)\n\}/.exec(layer)
  assert.ok(kf && !/box-shadow|transform|width|height/.test(kf[1]), 'opacity only')

  // --ot-calm-fg on --ot-calm-bg (9% teal over the canvas), light and dark host canvas: WCAG AA for small text.
  const mixPct = Number(/--ot-calm-bg: color-mix\(in srgb, var\(--ek-teal\) ([\d.]+)%, var\(--ot-canvas\)\)/.exec(layer)?.[1])
  assert.ok(mixPct > 0 && mixPct <= 14, `calm fill stays a tint (${mixPct}%)`)
  const teals = [...css.matchAll(/--ek-teal:\s*(#[0-9A-Fa-f]{6})/g)].map(m => m[1])
  assert.equal(teals.length, 2, 'one teal per scheme')
  const rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16))
  const lum = c => { const [r, g, b] = c.map(v => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
  const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05) }
  for (const [name, teal, canvas] of [['light', teals[0], '#ffffff'], ['dark', teals[1], '#2a2a2a']]) {
    const fg = rgb(teal)
    const bg = rgb(canvas).map((v, i) => v + (fg[i] - v) * mixPct / 100)
    assert.ok(ratio(fg, bg) >= 4.5, `${name}: calm text ${ratio(fg, bg).toFixed(2)}:1 on its chip, needs >= 4.5:1`)
  }
})
