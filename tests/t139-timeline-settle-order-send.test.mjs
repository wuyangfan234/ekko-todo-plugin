// Todo #139: conversation timeline convergence (held reply never stuck in infinite pending),
// true conversation ordering (topic_messages.seq + numeric host_message_id + idempotent backfill),
// and send-immediately-visible (queued user messages render as 等待发送 instead of vanishing).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'

import {
  HELD_REPLY_MAX_RETRIES,
  HELD_REPLY_MAX_WAIT_MS,
  HELD_REPLY_PENDING_AFTER_MS,
  diagnoseHeldMismatch,
  loadHeldReply,
  normalizeForMatch,
  resolveHeldReply,
  saveHeldReply,
  unsavedStreamTail,
} from '../src/client/stream-settle.js'
import {
  createPendingSend,
  markPendingFailed,
  mergeOptimisticMessages,
  messageKey,
  prunePendingSends,
  sendStateOf,
} from '../src/client/optimistic-send.js'
import { computeStateFingerprint } from '../src/client/state-fingerprint.js'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { validateModel } from '../sdk/harness/contracts.mjs'

const pkgRoot = new URL('../', import.meta.url).pathname
const contract = JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8'))

class MemoryStorage {
  constructor() { this.map = new Map() }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null }
  setItem(k, v) { this.map.set(k, String(v)) }
  removeItem(k) { this.map.delete(k) }
}

let renderPane = null
let renderWorkDir = ''
async function loadRenderer() {
  if (renderPane) return renderPane
  renderWorkDir = mkdtempSync(join(tmpdir(), 'ekko-t139-'))
  const entry = join(renderWorkDir, 'entry.jsx')
  writeFileSync(entry, [
    `import React from 'react'`,
    `import { renderToStaticMarkup } from 'react-dom/server'`,
    `import { ChatPane } from ${JSON.stringify(join(pkgRoot, 'src/client/components/ChatPane.jsx'))}`,
    `export function render(props) { return renderToStaticMarkup(React.createElement(ChatPane, props)) }`,
  ].join('\n'))
  const out = join(renderWorkDir, 'bundle.mjs')
  const purifyStub = join(renderWorkDir, 'purify-stub.mjs')
  writeFileSync(purifyStub, 'export default { sanitize: html => html, addHook() {}, removeHook() {} }\n')
  await build({
    entryPoints: [entry],
    outfile: out,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    loader: { '.css': 'text' },
    nodePaths: [join(pkgRoot, 'node_modules')],
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
    alias: { dompurify: purifyStub },
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  })
  renderPane = (await import(pathToFileURL(out).href)).render
  return renderPane
}
after(() => { if (renderWorkDir) rmSync(renderWorkDir, { recursive: true, force: true }) })

const chief = (text, createdAt = 5000, hostMessageId = '') => ({
  id: `m-${createdAt}-${hostMessageId || 'x'}`,
  kind: 'chief',
  text,
  createdAt,
  hostMessageId,
  tools: [],
  attachments: [],
})

const topicOf = (messages = [], extra = {}) => ({
  id: 'topic-139',
  title: '时间线测试话题',
  messages,
  queuedItems: [],
  autopilot: true,
  projectId: '',
  createdAt: 1,
  updatedAt: 1,
  isRunning: false,
  ...extra,
})

const paneProps = (topic, extra = {}) => ({
  ctx: { ui: { notify() {} } },
  state: { agents: [], projects: [], todos: [], topics: [topic], settings: {} },
  topic,
  projects: [],
  todos: [],
  liveStream: { isWorking: false, tools: [], text: '', reasoning: '' },
  pendingSends: [],
  busy: false,
  composerFocusSeq: 0,
  onSendMessage() {},
  ...extra,
})

// ---------------- A. HeldReply convergence & resilient matching ----------------

test('#139 A1: saved text under 200 chars with extra trailing ellipsis counts as saved', () => {
  const shortReply = '已派工 #139 并完成初步排查，根因在同步分页早停。'
  assert.ok(shortReply.length < 200)
  // Saved copy has an extra trailing "…" and is shorter than 200 chars.
  assert.equal(unsavedStreamTail(shortReply, [chief(`${shortReply}…`, 5000, '10')], 1000, 5), '')
  // Clipped copy under 200 chars ending with "…" also counts as saved.
  assert.equal(unsavedStreamTail(shortReply, [chief(`${shortReply.slice(0, 14)}…`, 5000, '10')], 1000, 5), '')
  const held = { topicId: 't1', text: shortReply, startedAt: 1000, endedAt: 4000, hostBoundary: 5 }
  assert.equal(resolveHeldReply(held, [chief(`${shortReply}…`, 5000, '10')], 20000).status, 'saved')
})

test('#139 A2: saved text missing a space in the middle or with markdown normalized counts as saved', () => {
  const streamed = '结论：**#139 根因** 已经确认，在 `readHostTranscriptTail` 里。'
  // Missing space in middle + markdown markers stripped
  const savedMissingSpace = '结论：#139根因已经确认，在readHostTranscriptTail里。'
  assert.equal(normalizeForMatch(streamed), normalizeForMatch(savedMissingSpace))
  assert.equal(unsavedStreamTail(streamed, [chief(savedMissingSpace, 5000, '11')], 1000, 5), '')
  // Plain text missing a single space in the middle
  assert.equal(unsavedStreamTail('第一段 第二段 第三段', [chief('第一段第二段 第三段', 5000, '12')], 1000, 5), '')
  // Prefix match covering >= 80% of remaining stream (minor trailing tail difference)
  const full = '已经完成了第一项和核心检查，所有单元测试全部通过。'
  assert.equal(unsavedStreamTail(full, [chief(full.slice(0, 21), 5000, '13')], 1000, 5), '')
  // Short interim note ending with "…" that literally appears in stream still leaves the tail unsaved.
  assert.equal(unsavedStreamTail('稍等…这是后面的正式回答', [chief('稍等…', 5000, '14')], 1000, 5), '这是后面的正式回答')
})

test('#139 A6: 80% prefix relaxation never swallows an unsaved short final reply after a long interim narration', () => {
  const longInterim = '正在逐项核对仓库里的改动记录、数据库迁移脚本、测试门禁输出以及截图路径，目前已经确认了前两步的全部状态，马上整理最终结论。'
  const shortFinal = '已完成合并。'
  assert.ok(longInterim.length / (longInterim.length + shortFinal.length) > 0.8, 'interim is >80% of combined stream')
  // Paragraph-separated (\n\n): unsaved short final reply must be preserved
  assert.equal(
    unsavedStreamTail(`${longInterim}\n\n${shortFinal}`, [chief(longInterim, 5000, '15')], 1000, 5),
    shortFinal,
  )
  // Single-newline-separated (\n): unsaved short final reply must also be preserved
  assert.equal(
    unsavedStreamTail(`${longInterim}\n${shortFinal}`, [chief(longInterim, 5000, '16')], 1000, 5),
    shortFinal,
  )
})

test('#139 A3: host lacks reply -> converges to unmatched after 90s or 3 retries instead of infinite pending', () => {
  assert.equal(HELD_REPLY_PENDING_AFTER_MS, 8000)
  assert.equal(HELD_REPLY_MAX_WAIT_MS, 90000)
  assert.equal(HELD_REPLY_MAX_RETRIES, 3)

  const held = { topicId: 't1', text: '服务端丢失的回复', startedAt: 1000, endedAt: 10000, hostBoundary: 5 }
  // At 8s..89.9s -> pending
  assert.equal(resolveHeldReply(held, [], 18000).status, 'pending')
  assert.equal(resolveHeldReply(held, [], 10000 + HELD_REPLY_MAX_WAIT_MS - 1).status, 'pending')

  // At 90s -> terminal 'unmatched' with explicit missing-on-server fact
  const timedOut = resolveHeldReply(held, [], 10000 + HELD_REPLY_MAX_WAIT_MS)
  assert.equal(timedOut.status, 'unmatched')
  assert.equal(timedOut.diagnosis, 'missing-on-server')
  assert.match(timedOut.reason, /服务端没有这条回复/)

  // After 3 manual sync failures (even before 90s) -> terminal 'unmatched'
  const retriedOut = resolveHeldReply({ ...held, failedSyncs: 3 }, [], 20000)
  assert.equal(retriedOut.status, 'unmatched')
  assert.equal(retriedOut.diagnosis, 'missing-on-server')

  // When server HAS a new reply for this turn whose text does not match -> 'text-mismatch'
  const mismatch = resolveHeldReply(held, [chief('完全不同的另一段内容', 11000, '9')], 10000 + HELD_REPLY_MAX_WAIT_MS)
  assert.equal(mismatch.status, 'unmatched')
  assert.equal(mismatch.diagnosis, 'text-mismatch')
  assert.match(mismatch.reason, /文本对不上/)
  assert.equal(diagnoseHeldMismatch(held, []).diagnosis, 'missing-on-server')

  // failedSyncs survives reload in storage
  const storage = new MemoryStorage()
  saveHeldReply(storage, { ...held, failedSyncs: 3 })
  assert.equal(loadHeldReply(storage, 't1', 20000).failedSyncs, 3)
})

test('#139 A4: unmatched HeldReplyBlock stops claiming auto-retry, shows factual reason and both recovery buttons', async () => {
  globalThis.localStorage = new MemoryStorage()
  try {
    const render = await loadRenderer()
    const held = resolveHeldReply(
      { topicId: 'topic-139', text: '失联的第一轮回复', startedAt: 1000, endedAt: 10000, hostBoundary: 5 },
      [],
      10000 + HELD_REPLY_MAX_WAIT_MS,
    )
    const html = render(paneProps(topicOf([]), { heldReply: held }))
    assert.match(html, /data-status="unmatched"/)
    assert.match(html, /服务端没有这条回复/)
    assert.doesNotMatch(html, /页面会自动重试/)
    assert.doesNotMatch(html, /data-testid="held-reply-retry"/)
    assert.match(html, /data-testid="held-reply-keep-local"[^>]*>保留为此话题的本地记录</)
    assert.match(html, /data-testid="held-reply-refresh"[^>]*>刷新对话</)
  } finally {
    delete globalThis.localStorage
  }
})

test('#139 A5: deep sync backfills orphaned reply behind >80 tool rows + known later reply; save-local-chief-reply validates & anchors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t139-deep-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const orch = createOrchestrator({ db, dataDir, config: {}, log: { warn() {}, info() {} }, settleDelaysMs: [0, 0, 0, 0] })
  try {
    let seq = 428689
    const hostMsgs = []
    const pushHost = (role, content, ts) => {
      const id = String(++seq)
      hostMsgs.push({ id, role, content, timestamp: ts })
      return id
    }
    const host = {
      agents: { async list() { return { agents: [] } }, async models() { return { models: [] } } },
      models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
      async request() { return null },
      sessions: {
        async get(id) { return { session: { id }, is_running: false } },
        async messages(_id, query = {}) {
          const limit = Math.max(1, Number(query.limit) || 80)
          const offset = Math.max(0, Number(query.offset) || 0)
          const end = Math.max(0, hostMsgs.length - offset)
          const page = hostMsgs.slice(Math.max(0, end - limit), end)
          return { messages: page, total: hostMsgs.length, offset, limit, hasMore: offset + page.length < hostMsgs.length }
        },
      },
    }
    const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {} } }
    const topic = db.createTopic(1, 'default', { title: 'ekkotodo' })
    db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sess-orphan' })

    // Reconstruct exact topic-07ced673 failure shape:
    // Turn 1 user + Turn 1 assistant (orphaned) + Turn 2 user + >80 tool rows + Turn 2 assistant (already synced)
    pushHost('user', '第一轮需求', 1795946836)
    db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: '第一轮需求', createdAt: 1795946836250 })
    const orphanHid = pushHost('assistant', '已派工 #136（被挤出首屏的回复）', 1795947219)
    pushHost('user', '发现问题：运行记录总管会话看不了了', 1795947268)
    db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: '发现问题：运行记录总管会话看不了了', createdAt: 1795947268026 })
    for (let i = 0; i < 95; i += 1) pushHost('tool', `tool-${i}`, 1795947300 + i)
    const laterHid = pushHost('assistant', '两个问题都已落到卡上', 1795947571)
    db.addTopicMessage(1, 'default', topic.id, { kind: 'chief', text: '两个问题都已落到卡上', hostMessageId: laterHid, createdAt: 1795947571000 })

    // Normal shallow sync stops at known laterHid on page 0 -> orphan still missing.
    await orch.syncTopicSession(run, { topicId: topic.id })
    assert.equal(db.getTopic(1, 'default', topic.id).messages.some(m => m.hostMessageId === orphanHid), false)

    // Deep sync (manual retry / refresh) scans past page 0, recovers orphanHid AND places it BEFORE Turn 2 user!
    validateModel(contract, 'syncTopicSessionInput', { topicId: topic.id, deep: true })
    await orch.syncTopicSession(run, { topicId: topic.id, deep: true })
    const msgs = db.getTopic(1, 'default', topic.id).messages
    const idxU1 = msgs.findIndex(m => m.text === '第一轮需求')
    const idxA1 = msgs.findIndex(m => m.hostMessageId === orphanHid)
    const idxU2 = msgs.findIndex(m => m.text === '发现问题：运行记录总管会话看不了了')
    const idxA2 = msgs.findIndex(m => m.hostMessageId === laterHid)
    assert.ok(idxA1 >= 0, 'orphaned assistant reply recovered')
    assert.ok(idxU1 < idxA1 && idxA1 < idxU2 && idxU2 < idxA2, `expected U1(${idxU1}) < A1(${idxA1}) < U2(${idxU2}) < A2(${idxA2})`)

    // save-local-chief-reply contract validation, anchoring, and nonce idempotency
    const localInput = { topicId: topic.id, text: '本地保留的兜底回复', createdAt: 1795947225000, clientNonce: 'keep-139-1' }
    validateModel(contract, 'saveLocalChiefReplyInput', localInput)
    await orch.saveLocalChiefReply(run, localInput)
    await orch.saveLocalChiefReply(run, localInput) // duplicate click must not double-insert
    const afterKeep = db.getTopic(1, 'default', topic.id).messages
    const kept = afterKeep.filter(m => m.text === '本地保留的兜底回复')
    assert.equal(kept.length, 1, 'idempotent by clientNonce')
    assert.ok(afterKeep.indexOf(kept[0]) < afterKeep.findIndex(m => m.text === '发现问题：运行记录总管会话看不了了'), 'anchored before Turn 2 user')
  } finally {
    orch.dispose?.()
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------- B. Conversation order (seq + numeric host id + idempotent backfill) ----------------

test('#139 B1: user message with created_at earlier than preceding assistant host timestamp still sorts AFTER assistant', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t139-order-'))
  const db = createDatabase(join(root, 'data'), {})
  try {
    const topic = db.createTopic(1, 'default', {})
    // Case 1: assistant stored first (host ts = 20000), then user message arrives with earlier wall-clock created_at = 15000
    db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: '第一问', createdAt: 10000, hostMessageId: '100' })
    db.addTopicMessage(1, 'default', topic.id, { kind: 'chief', text: '第一答', createdAt: 20000, hostMessageId: '101' })
    db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: '第二问（时钟更早）', createdAt: 15000 })
    const msgs1 = db.getTopic(1, 'default', topic.id).messages
    assert.deepEqual(msgs1.map(m => m.text), ['第一问', '第一答', '第二问（时钟更早）'])
    assert.deepEqual(msgs1.map(m => m.seq), [1, 2, 3])

    // Case 2: even when Turn 2 user (hid=202, ts=15000) was inserted before Turn 1 assistant (hid=201, ts=20000) arrived
    const topic2 = db.createTopic(1, 'default', {})
    db.addTopicMessage(1, 'default', topic2.id, { kind: 'human', text: 'T2用户消息', createdAt: 15000, hostMessageId: '202' })
    db.addTopicMessage(1, 'default', topic2.id, { kind: 'chief', text: 'T1助手回复', createdAt: 20000, hostMessageId: '201' })
    const msgs2 = db.getTopic(1, 'default', topic2.id).messages
    assert.deepEqual(msgs2.map(m => m.text), ['T1助手回复', 'T2用户消息'])
    assert.deepEqual(msgs2.map(m => m.seq), [1, 2])
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#139 B2: two messages with identical timestamp keep stable order and never swap', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t139-tie-'))
  const db = createDatabase(join(root, 'data'), {})
  try {
    const topic = db.createTopic(1, 'default', {})
    const sameTs = 1795950000000
    db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: '同秒第一条', createdAt: sameTs })
    db.addTopicMessage(1, 'default', topic.id, { kind: 'chief', text: '同秒第二条', createdAt: sameTs })
    db.addTopicMessage(1, 'default', topic.id, { kind: 'system', text: '同秒第三条', createdAt: sameTs })
    for (let i = 0; i < 3; i += 1) {
      const texts = db.getTopic(1, 'default', topic.id).messages.map(m => m.text)
      assert.deepEqual(texts, ['同秒第一条', '同秒第二条', '同秒第三条'])
    }
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#139 B3: legacy backfill repairs same-second .000 and host-id inversions and is strictly idempotent', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t139-bf-'))
  const dataDir = join(root, 'data')
  try {
    let db = createDatabase(dataDir, {})
    const topicId = db.createTopic(1, 'default', {}).id
    db.close()

    // Inject legacy rows with seq = 0, containing both a same-second .000 truncation inversion and a host-id inversion.
    const raw = new DatabaseSync(join(dataDir, 'ekko-todo.sqlite'))
    raw.prepare("INSERT INTO topic_messages (id, topic_id, user_id, profile, kind, text, host_message_id, created_at, seq) VALUES (?, ?, 1, 'default', ?, ?, ?, ?, 0)")
      .run('m-sys', topicId, 'system', '先插入的提醒', '', 1795508697495)
    raw.prepare("INSERT INTO topic_messages (id, topic_id, user_id, profile, kind, text, host_message_id, created_at, seq) VALUES (?, ?, 1, 'default', ?, ?, ?, ?, 0)")
      .run('m-chief-same-sec', topicId, 'chief', '同秒后插入的宿主回复', '351197', 1795508697000)
    raw.prepare("INSERT INTO topic_messages (id, topic_id, user_id, profile, kind, text, host_message_id, created_at, seq) VALUES (?, ?, 1, 'default', ?, ?, ?, ?, 0)")
      .run('m-hid-late', topicId, 'human', '宿主ID更大但时间早', '351205', 1795508700000)
    raw.prepare("INSERT INTO topic_messages (id, topic_id, user_id, profile, kind, text, host_message_id, created_at, seq) VALUES (?, ?, 1, 'default', ?, ?, ?, ?, 0)")
      .run('m-hid-early', topicId, 'chief', '宿主ID更小但时间晚', '351201', 1795508705000)
    raw.close()

    // First open runs backfill automatically
    db = createDatabase(dataDir, {})
    const pass1 = db.getTopic(1, 'default', topicId).messages.map(m => ({ id: m.id, seq: m.seq }))
    assert.deepEqual(pass1, [
      { id: 'm-sys', seq: 1 },
      { id: 'm-chief-same-sec', seq: 2 },
      { id: 'm-hid-early', seq: 3 },
      { id: 'm-hid-late', seq: 4 },
    ])

    // Second pass must be an exact no-op
    const res2 = db.backfillTopicMessageSeq()
    assert.deepEqual(res2, { topicsUpdated: 0, rowsUpdated: 0 })
    const pass2 = db.getTopic(1, 'default', topicId).messages.map(m => ({ id: m.id, seq: m.seq }))
    assert.deepEqual(pass2, pass1)
    db.close()

    // Re-opening DB must also keep identical order & seq
    db = createDatabase(dataDir, {})
    assert.deepEqual(db.getTopic(1, 'default', topicId).messages.map(m => ({ id: m.id, seq: m.seq })), pass1)
    db.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#139 B4: ChatPane anchors HeldReplyBlock BEFORE newer/queued messages so follow-ups never jump ahead of it', async () => {
  globalThis.localStorage = new MemoryStorage()
  try {
    const render = await loadRenderer()
    const topic = topicOf([
      { id: 'm1', kind: 'human', text: '第一轮问题', createdAt: 1000, seq: 1 },
      { id: 'm2', kind: 'human', text: '第二轮问题（发在第一轮之后）', createdAt: 20000, seq: 2 },
    ])
    const held = { text: '第一轮未同步完的回复', status: 'pending' }
    const html = render(paneProps(topic, { heldReply: held, heldReplyEndedAt: 10000 }))
    const posU1 = html.indexOf('第一轮问题')
    const posHeld = html.indexOf('第一轮未同步完的回复')
    const posU2 = html.indexOf('第二轮问题（发在第一轮之后）')
    assert.ok(posU1 > 0 && posHeld > posU1 && posU2 > posHeld, `expected U1(${posU1}) < Held(${posHeld}) < U2(${posU2})`)
  } finally {
    delete globalThis.localStorage
  }
})

test('#139 B5: promoted human without host_message_id never jumps ahead of late Turn-1 chief reply (before & after bind, no wall-clock fallback)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t139-b5-'))
  try {
    const dataDir = join(root, 'data')
    const db = createDatabase(dataDir, {})
    const t1 = db.createTopic(1, 'default', { title: 'B5-db' })

    // Subcase 1: Q1(hid=100) -> Q2 promoted with host_message_id='' and createdAt EARLIER than A1 -> late A1(hid=101) -> bind Q2(hid=102) -> A2(hid=103)
    db.addTopicMessage(1, 'default', t1.id, { kind: 'human', text: 'Q1', hostMessageId: '100', createdAt: 10000 })
    const q2Id = db.addTopicMessage(1, 'default', t1.id, { kind: 'human', text: 'Q2', hostMessageId: '', createdAt: 10500, pendingBind: true })
    db.addTopicMessage(1, 'default', t1.id, { kind: 'chief', text: 'A1', hostMessageId: '101', createdAt: 11000 })

    // CRITICAL: BEFORE binding Q2, order MUST already be Q1 | A1 | Q2 (no intermediate Q1 | Q2 | A1 window!)
    const beforeBind = db.getTopic(1, 'default', t1.id).messages.map(m => m.text)
    assert.deepEqual(beforeBind, ['Q1', 'A1', 'Q2'], `expected Q1|A1|Q2 BEFORE bind, got ${beforeBind.join('|')}`)

    const bound = db.bindTopicMessageHostId(1, 'default', t1.id, q2Id, '102')
    assert.equal(bound, true)
    const afterBind = db.getTopic(1, 'default', t1.id).messages.map(m => m.text)
    assert.deepEqual(afterBind, ['Q1', 'A1', 'Q2'], `expected Q1|A1|Q2 AFTER bind, got ${afterBind.join('|')}`)

    db.addTopicMessage(1, 'default', t1.id, { kind: 'chief', text: 'A2', hostMessageId: '103', createdAt: 12000 })
    assert.deepEqual(db.getTopic(1, 'default', t1.id).messages.map(m => m.text), ['Q1', 'A1', 'Q2', 'A2'])

    // Subcase 2: Turn 1 already has A1a(301), Q2 is promoted (pendingBind: true), late A1b(302) arrives before Q2 binds to 303.
    // Before bind, Q2 stays in place (does not assume A1b belongs before Q2, which would break Scenario 1 when Q2 stays unbound);
    // once Q2 binds to 303 (or Pass 1 of syncChiefTranscriptDetailed binds it first), numeric host id order gives Q1|A1a|A1b|Q2.
    const t2 = db.createTopic(1, 'default', { title: 'B5-interim' })
    db.addTopicMessage(1, 'default', t2.id, { kind: 'human', text: 'Q1', hostMessageId: '300', createdAt: 30000 })
    db.addTopicMessage(1, 'default', t2.id, { kind: 'chief', text: 'A1a', hostMessageId: '301', createdAt: 30500 })
    const q2bId = db.addTopicMessage(1, 'default', t2.id, { kind: 'human', text: 'Q2', hostMessageId: '', createdAt: 31200, pendingBind: true })
    db.addTopicMessage(1, 'default', t2.id, { kind: 'chief', text: 'A1b', hostMessageId: '302', createdAt: 31000 })
    assert.deepEqual(db.getTopic(1, 'default', t2.id).messages.map(m => m.text), ['Q1', 'A1a', 'Q2', 'A1b'])
    assert.equal(db.bindTopicMessageHostId(1, 'default', t2.id, q2bId, '303'), true)
    assert.deepEqual(db.getTopic(1, 'default', t2.id).messages.map(m => m.text), ['Q1', 'A1a', 'A1b', 'Q2'])

    // Subcase 3: syncChiefTranscriptDetailed when Q2 has <2s delta AND host user text carries BOTH prefix & suffix (so endsWith fails)
    const t3 = db.createTopic(1, 'default', { title: 'B5-sync-prefix-suffix' })
    db.updateTopic(1, 'default', t3.id, { chiefSessionId: 'sess-b5' })
    db.addTopicMessage(1, 'default', t3.id, { kind: 'human', text: '第一轮', hostMessageId: '200', createdAt: 20000 })
    db.addTopicMessage(1, 'default', t3.id, { kind: 'human', text: '追问：排班表怎么看？', hostMessageId: '', createdAt: 20500, pendingBind: true })
    const hostMsgs = [
      { id: '200', role: 'user', content: '第一轮', timestamp: 20 },
      { id: '201', role: 'assistant', content: 'A1 回复', timestamp: 21 },
      { id: '202', role: 'user', content: '[上下文前缀] 追问：排班表怎么看？ [附件摘要]', timestamp: 21 },
      { id: '203', role: 'assistant', content: 'A2 回复', timestamp: 22 },
    ]
    const orch = createOrchestrator({ db, dataDir, config: {}, log: { warn() {}, info() {} } })
    const run = {
      identity: { userId: 1, profile: 'default' },
      messages: { emit() {} },
      host: {
        sessions: {
          async messages() { return { messages: hostMsgs, total: hostMsgs.length, hasMore: false } },
          async get() { return { session: { id: 'sess-b5' }, is_running: false } },
        },
      },
    }
    await orch.syncTopicSession(run, { topicId: t3.id })
    const synced = db.getTopic(1, 'default', t3.id).messages
    assert.deepEqual(synced.map(m => m.text), ['第一轮', 'A1 回复', '追问：排班表怎么看？', 'A2 回复'])
    assert.equal(synced[2].hostMessageId, '202', 'Q2 binds host id 202 even with both prefix and suffix')
    db.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#139 B6: scenario 1 — unbound pendingBind Q2 after Q1|A1 stays in place and never pulls A2/A3/A4 ahead of Q2/Q3/Q4', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t139-b6-'))
  try {
    const db = createDatabase(join(root, 'data'), {})
    const t1 = db.createTopic(1, 'default', { title: 'B6-scenario1' })
    db.addTopicMessage(1, 'default', t1.id, { kind: 'human', text: 'Q1', hostMessageId: '100', createdAt: 1000 })
    db.addTopicMessage(1, 'default', t1.id, { kind: 'chief', text: 'A1', hostMessageId: '101', createdAt: 2000 })
    db.addTopicMessage(1, 'default', t1.id, { kind: 'human', text: 'Q2', hostMessageId: '', createdAt: 3000, pendingBind: true })
    db.addTopicMessage(1, 'default', t1.id, { kind: 'chief', text: 'A2', hostMessageId: '103', createdAt: 4000 })
    db.addTopicMessage(1, 'default', t1.id, { kind: 'human', text: 'Q3', hostMessageId: '104', createdAt: 5000 })
    db.addTopicMessage(1, 'default', t1.id, { kind: 'chief', text: 'A3', hostMessageId: '105', createdAt: 6000 })
    db.addTopicMessage(1, 'default', t1.id, { kind: 'human', text: 'Q4', hostMessageId: '106', createdAt: 7000 })
    db.addTopicMessage(1, 'default', t1.id, { kind: 'chief', text: 'A4', hostMessageId: '107', createdAt: 8000 })

    const actual = db.getTopic(1, 'default', t1.id).messages.map(m => m.text)
    assert.deepEqual(actual, ['Q1', 'A1', 'Q2', 'A2', 'Q3', 'A3', 'Q4', 'A4'], `scenario 1 regression: got ${actual.join(' | ')}`)

    // Subcase: Q2 genuinely waited on missing A1, A1 arrives (placed before Q2), Q2 never binds, then A2/Q3/A3 arrive
    const t2 = db.createTopic(1, 'default', { title: 'B6-consumed-anchor' })
    db.addTopicMessage(1, 'default', t2.id, { kind: 'human', text: 'Q1', hostMessageId: '100', createdAt: 1000 })
    db.addTopicMessage(1, 'default', t2.id, { kind: 'human', text: 'Q2', hostMessageId: '', createdAt: 1500, pendingBind: true })
    db.addTopicMessage(1, 'default', t2.id, { kind: 'chief', text: 'A1', hostMessageId: '101', createdAt: 2000 })
    assert.deepEqual(db.getTopic(1, 'default', t2.id).messages.map(m => m.text), ['Q1', 'A1', 'Q2'])
    db.addTopicMessage(1, 'default', t2.id, { kind: 'chief', text: 'A2', hostMessageId: '103', createdAt: 4000 })
    db.addTopicMessage(1, 'default', t2.id, { kind: 'human', text: 'Q3', hostMessageId: '104', createdAt: 5000 })
    db.addTopicMessage(1, 'default', t2.id, { kind: 'chief', text: 'A3', hostMessageId: '105', createdAt: 6000 })
    assert.deepEqual(db.getTopic(1, 'default', t2.id).messages.map(m => m.text), ['Q1', 'A1', 'Q2', 'A2', 'Q3', 'A3'])

    // Subcase: newer human binds a host id -> clears any earlier stale pending_bind row
    const t3 = db.createTopic(1, 'default', { title: 'B6-newer-bind-clears-older' })
    db.addTopicMessage(1, 'default', t3.id, { kind: 'human', text: 'Q1', hostMessageId: '200', createdAt: 1000 })
    db.addTopicMessage(1, 'default', t3.id, { kind: 'human', text: 'Q2', hostMessageId: '', createdAt: 1500, pendingBind: true })
    const q3Id = db.addTopicMessage(1, 'default', t3.id, { kind: 'human', text: 'Q3', hostMessageId: '', createdAt: 3000 })
    assert.equal(db.bindTopicMessageHostId(1, 'default', t3.id, q3Id, '204'), true)
    db.addTopicMessage(1, 'default', t3.id, { kind: 'chief', text: 'A3', hostMessageId: '205', createdAt: 4000 })
    assert.deepEqual(db.getTopic(1, 'default', t3.id).messages.map(m => m.text), ['Q1', 'Q2', 'Q3', 'A3'])
    db.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#139 B7: failed pendingBind message clears pending_bind via setTopicMessageSendError so next-turn reply never jumps ahead', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t139-b7-'))
  try {
    const db = createDatabase(join(root, 'data'), {})
    const t1 = db.createTopic(1, 'default', { title: 'B7-failed-pending' })
    db.addTopicMessage(1, 'default', t1.id, { kind: 'human', text: 'Q1', hostMessageId: '100', createdAt: 1000 })
    const q2Id = db.addTopicMessage(1, 'default', t1.id, { kind: 'human', text: 'Q2-failed', hostMessageId: '', createdAt: 1500, pendingBind: true })
    assert.equal(db.setTopicMessageSendError(1, 'default', t1.id, q2Id, '大总管启动失败：运行时未就绪'), true)

    // Next turn: Q3 sent normally (unbound yet) and its reply A3 arrives -> must stay AFTER Q2-failed & Q3
    db.addTopicMessage(1, 'default', t1.id, { kind: 'human', text: 'Q3', hostMessageId: '', createdAt: 3000 })
    db.addTopicMessage(1, 'default', t1.id, { kind: 'chief', text: 'A3', hostMessageId: '105', createdAt: 4000 })
    const actual = db.getTopic(1, 'default', t1.id).messages.map(m => m.text)
    assert.deepEqual(actual, ['Q1', 'Q2-failed', 'Q3', 'A3'], `failed pendingBind hijacked reply: got ${actual.join(' | ')}`)
    db.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#139 B8: scenario 2 — orphaned Turn-1 reply + normal Q2 send -> A2 arriving before Q2 binds never precedes Q2', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t139-b8-'))
  try {
    const db = createDatabase(join(root, 'data'), {})
    const t1 = db.createTopic(1, 'default', { title: 'B8-scenario2-orphan' })
    // Turn 1: Q1 stored, A1 never saved (orphaned reply).
    db.addTopicMessage(1, 'default', t1.id, { kind: 'human', text: 'Q1', hostMessageId: '100', createdAt: 1000 })
    // Turn 2: normal user send Q2 (NOT promoted), and its reply A2 arrives before Q2 binds.
    const q2Id = db.addTopicMessage(1, 'default', t1.id, { kind: 'human', text: 'Q2', hostMessageId: '', createdAt: 5000 })
    db.addTopicMessage(1, 'default', t1.id, { kind: 'chief', text: 'A2', hostMessageId: '103', createdAt: 6000 })

    const beforeBind = db.getTopic(1, 'default', t1.id).messages.map(m => m.text)
    assert.deepEqual(beforeBind, ['Q1', 'Q2', 'A2'], `scenario 2 regression (answer before question): got ${beforeBind.join(' | ')}`)

    // Binding Q2 -> 102 and later deep-syncing orphaned A1 -> 101 yields full Q1 | A1 | Q2 | A2
    assert.equal(db.bindTopicMessageHostId(1, 'default', t1.id, q2Id, '102'), true)
    db.addTopicMessage(1, 'default', t1.id, { kind: 'chief', text: 'A1', hostMessageId: '101', createdAt: 2000 })
    assert.deepEqual(db.getTopic(1, 'default', t1.id).messages.map(m => m.text), ['Q1', 'A1', 'Q2', 'A2'])
    db.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------- C. Send immediately visible, queued shows 等待发送, failure stays in-place ----------------

test('#139 C1: queued user message renders in ChatPane with 等待发送, transitions sending -> queued -> stored with same key', async () => {
  globalThis.localStorage = new MemoryStorage()
  try {
    const render = await loadRenderer()
    const nonce = 'cn-139-q1'
    const pending = [createPendingSend({ nonce, topicId: 'topic-139', text: '总管运行中发出的排队消息', now: 1000, seq: 1 })]

    // 1. Optimistic sending state (before snapshot arrives)
    const tSending = topicOf([], { isRunning: true })
    const mergedSending = mergeOptimisticMessages(tSending, pending)
    assert.equal(mergedSending.length, 1)
    assert.equal(sendStateOf(mergedSending[0]), 'sending')
    assert.equal(prunePendingSends(pending, [tSending]).length, 1, 'optimistic bubble is never dropped before snapshot holds it')

    // 2. Queued state (server accepted into topic_queue)
    const tQueued = topicOf([], {
      isRunning: true,
      queuedItems: [
        { id: 'tq-1', kind: 'user', text: '总管运行中发出的排队消息', clientNonce: nonce, createdAt: 1005 },
        { id: 'tq-w', kind: 'wake', text: '内部进度唤醒', createdAt: 1006 },
      ],
    })
    const mergedQueued = mergeOptimisticMessages(tQueued, pending)
    assert.equal(mergedQueued.length, 1, 'user queued item shown, internal wake excluded, never doubled')
    assert.equal(sendStateOf(mergedQueued[0]), 'queued')
    assert.equal(messageKey(mergedQueued[0]), messageKey(mergedSending[0]), 'stable React key across sending -> queued')
    const queuedHtml = render(paneProps(tQueued, { pendingSends: [] }))
    const visibleText = queuedHtml.replace(/<[^>]+>/g, '')
    assert.equal(visibleText.split('总管运行中发出的排队消息').length - 1, 1, 'queued user text must appear visibly exactly once (in timeline bubble, not duplicated in tray)')
    assert.match(queuedHtml, /class="ot-queue-text" title="总管运行中发出的排队消息">待发送消息<\/span>/, 'queue tray keeps compact label with full text tooltip')
    assert.match(queuedHtml, /data-send-state="queued"/)
    assert.match(queuedHtml, /data-testid="msg-send-queued"[^>]*>等待发送/)
    assert.match(queuedHtml, /data-testid="btn-queue-promote-tq-1"/)
    assert.match(queuedHtml, /data-testid="btn-queue-cancel-tq-1"/)
    assert.doesNotMatch(visibleText, /内部进度唤醒/, 'internal wake text never renders as visible message body')
    const posLive = queuedHtml.indexOf('data-testid="live-stream-block"')
    const posQueued = queuedHtml.indexOf('data-send-state="queued"')
    assert.ok(posLive > 0 && posQueued > posLive, `queued bubble (${posQueued}) must render AFTER active turn live stream (${posLive})`)

    // 3. Failed send stays in-place with error reason
    const failedPending = markPendingFailed(pending, nonce, '网络断开（HTTP 502）')
    const failedHtml = render(paneProps(tSending, { pendingSends: failedPending }))
    assert.match(failedHtml, /总管运行中发出的排队消息/)
    assert.match(failedHtml, /data-send-state="failed"/)
    assert.match(failedHtml, /未发送：网络断开（HTTP 502）/)

    // 4. Fingerprint detects order/seq changes and queued item replacement even at equal lengths
    const fpA = computeStateFingerprint({ topics: [topicOf([{ id: 'm1', seq: 1 }, { id: 'm2', seq: 2 }], { queuedItems: [{ id: 'q1' }] })] })
    const fpReordered = computeStateFingerprint({ topics: [topicOf([{ id: 'm2', seq: 1 }, { id: 'm1', seq: 2 }], { queuedItems: [{ id: 'q1' }] })] })
    const fpQueueSwapped = computeStateFingerprint({ topics: [topicOf([{ id: 'm1', seq: 1 }, { id: 'm2', seq: 2 }], { queuedItems: [{ id: 'q2' }] })] })
    assert.notEqual(fpA, fpReordered)
    assert.notEqual(fpA, fpQueueSwapped)
  } finally {
    delete globalThis.localStorage
  }
})
