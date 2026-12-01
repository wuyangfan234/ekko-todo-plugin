// Todo #183: a new reply always lands at the tail (A), the offline repair script never writes an unverifiable
// host id (B), and a topic whose last Chief reply was buried is re-sequenced once at load, with a strict no-op on
// normal topics (C).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

import { createDatabase, TOPIC_SEQ_APPEND_JITTER_MS, TOPIC_SEQ_HOST_ORDER_WINDOW_MS } from '../src/server/db.mjs'
import { registerAllRpcs } from '../src/server/rpc-handlers.mjs'
import { validateModel } from '../sdk/harness/contracts.mjs'

const pkgRoot = new URL('../', import.meta.url).pathname
const contract = JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8'))
const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))

const H = 3600 * 1000
const BASE = 1796000000000

function withDb(fn, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t183-'))
  const db = createDatabase(join(root, 'data'), options)
  try { return fn(db, root) } finally { try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
}

const seqMap = (db, topicId) => Object.fromEntries(db.getTopic(1, 'default', topicId).messages.map(m => [m.id, m.seq]))

// The production shape of topic-00000002: real host ids up to 462142, one row written by the offline repair with
// a state.db id (525887) hours earlier, then many newer rows (system notices and human messages).
function seedPollutedTopic(db) {
  const topic = db.createTopic(1, 'default', {})
  let t = BASE
  let hid = 462000
  for (let i = 0; i < 10; i += 1) {
    db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: `问${i}`, hostMessageId: String(hid++), createdAt: (t += 60000) })
    db.addTopicMessage(1, 'default', topic.id, { kind: 'chief', text: `答${i}`, hostMessageId: String(hid++), createdAt: (t += 60000) })
  }
  db.addTopicMessage(1, 'default', topic.id, { kind: 'chief', text: '离线修复写入的回复', hostMessageId: '525887', createdAt: (t += 60000) })
  for (let i = 0; i < 8; i += 1) {
    db.addTopicMessage(1, 'default', topic.id, { kind: 'system', text: `卡片进度 ${i}`, createdAt: (t += 10 * 60000) })
    db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: `后来的问题 ${i}`, hostMessageId: String(462100 + i * 5), createdAt: (t += 10 * 60000) })
  }
  db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: '最新问题', hostMessageId: '462142', createdAt: (t += 60000) })
  return { topic, lastAt: t }
}

test('#183 A1: a new reply (host 462200, newest createdAt) goes to max+1 and no row is shifted', () => withDb(db => {
  const { topic, lastAt } = seedPollutedTopic(db)
  const before = seqMap(db, topic.id)
  const maxBefore = Math.max(...Object.values(before))
  const id = db.addTopicMessage(1, 'default', topic.id, { kind: 'chief', text: '总管最新回复', hostMessageId: '462200', createdAt: lastAt + 30000 })
  const after = seqMap(db, topic.id)
  assert.equal(after[id], maxBefore + 1, 'new reply lands at the tail')
  for (const [mid, s] of Object.entries(before)) assert.equal(after[mid], s, `row ${mid} was not shifted`)
  const msgs = db.getTopic(1, 'default', topic.id).messages
  assert.equal(msgs[msgs.length - 1].text, '总管最新回复')
}))

test('#183 A1b: within the jitter a reply a little older than the newest row is still appended', () => withDb(db => {
  const { topic, lastAt } = seedPollutedTopic(db)
  const maxBefore = Math.max(...Object.values(seqMap(db, topic.id)))
  const id = db.addTopicMessage(1, 'default', topic.id, { kind: 'chief', text: '抖动内', hostMessageId: '462201', createdAt: lastAt - TOPIC_SEQ_APPEND_JITTER_MS + 1000 })
  assert.equal(seqMap(db, topic.id)[id], maxBefore + 1)
}))

test('#183 A2: backfilled history (older than the newest row, host id in the middle) is still inserted before', () => withDb(db => {
  const topic = db.createTopic(1, 'default', {})
  db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: 'Q1', hostMessageId: '100', createdAt: BASE })
  db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: 'Q2', hostMessageId: '102', createdAt: BASE + 2 * H })
  db.addTopicMessage(1, 'default', topic.id, { kind: 'chief', text: 'A2', hostMessageId: '103', createdAt: BASE + 3 * H })
  db.addTopicMessage(1, 'default', topic.id, { kind: 'chief', text: 'A1（补历史）', hostMessageId: '101', createdAt: BASE + H })
  const msgs = db.getTopic(1, 'default', topic.id).messages
  assert.deepEqual(msgs.map(m => m.text), ['Q1', 'A1（补历史）', 'Q2', 'A2'])
  assert.deepEqual(msgs.map(m => m.seq), [1, 2, 3, 4])
}))

test('#183 A3: a recent larger host id (one turn, #139) still places a new reply ahead of it', () => withDb(db => {
  const topic = db.createTopic(1, 'default', {})
  db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: 'Q1', hostMessageId: '300', createdAt: BASE })
  db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: 'Q2', hostMessageId: '302', createdAt: BASE + 60000 })
  // A1 is newer by wall clock but older by host id, inside the window: host order wins (unchanged #139 semantics).
  db.addTopicMessage(1, 'default', topic.id, { kind: 'chief', text: 'A1', hostMessageId: '301', createdAt: BASE + 120000 })
  assert.deepEqual(db.getTopic(1, 'default', topic.id).messages.map(m => m.text), ['Q1', 'A1', 'Q2'])
  assert.ok(TOPIC_SEQ_HOST_ORDER_WINDOW_MS >= 10 * 60000)
}))

// ---------------- B. offline repair script ----------------

function seedHostDb(path, sessionId, rows) {
  const h = new DatabaseSync(path)
  h.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL, finish_reason TEXT)')
  const ins = h.prepare('INSERT INTO messages (id, session_id, role, content, timestamp, finish_reason) VALUES (?, ?, ?, ?, ?, ?)')
  for (const r of rows) ins.run(r.id, sessionId, r.role, r.content, r.ts / 1000, 'stop')
  h.close()
}

function runRepair(args) {
  const res = spawnSync(process.execPath, [join(pkgRoot, 'scripts/repair-topic-transcript.mjs'), ...args], { encoding: 'utf8' })
  return { status: res.status, stdout: res.stdout, stderr: res.stderr }
}

test('#183 B: repair dry-run plans hostMessageId "" for state.db ids (52xxxx); --apply writes no id > 500000 and no duplicate', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t183-repair-'))
  try {
    const dataDir = join(root, 'data')
    const db = createDatabase(dataDir)
    const topic = db.createTopic(1, 'default', {})
    db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sess-183' })
    db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: '第一问', hostMessageId: '457970', createdAt: BASE })
    // Stored by the plugin's own sync with the Studio id; the host row has the same text with extra whitespace.
    db.addTopicMessage(1, 'default', topic.id, { kind: 'chief', text: '#104 已合入 main。\n\n实测通过', hostMessageId: '457979', createdAt: BASE + 60000 })
    db.close()
    const hostDb = join(root, 'state.db')
    seedHostDb(hostDb, 'sess-183', [
      { id: 525970, role: 'user', content: '第一问', ts: BASE + 200 },
      { id: 525981, role: 'assistant', content: '#104 已合入 main。  \r\n\r\n实测通过 ', ts: BASE + 60183 },
      { id: 525987, role: 'assistant', content: '漏同步的真实回复', ts: BASE + 120000 },
    ])
    const common = ['--topic', topic.id, '--host-db', hostDb, '--plugin-data', dataDir]
    const dry = runRepair([...common, '--json'])
    assert.equal(dry.status, 0, dry.stderr)
    const plan = JSON.parse(dry.stdout.trim().split('\n').pop())
    assert.equal(plan.planned.length, 1, 'whitespace-only differences dedupe; only the missing reply is planned')
    assert.equal(plan.planned[0].text, '漏同步的真实回复')
    assert.equal(plan.planned[0].hostMessageId, '')

    const applied = runRepair([...common, '--apply'])
    assert.equal(applied.status, 0, applied.stderr)
    assert.match(applied.stdout, /写入后话题尾部 5 行/)
    const check = new DatabaseSync(join(dataDir, 'ekko-todo.sqlite'), { readOnly: true })
    const big = check.prepare("SELECT COUNT(*) AS n FROM topic_messages WHERE topic_id = ? AND host_message_id != '' AND CAST(host_message_id AS INTEGER) > 500000").get(topic.id)
    const rows = check.prepare('SELECT kind, text, host_message_id FROM topic_messages WHERE topic_id = ? ORDER BY seq').all(topic.id)
    check.close()
    assert.equal(Number(big.n), 0)
    assert.deepEqual(rows.map(r => r.text), ['第一问', '#104 已合入 main。\n\n实测通过', '漏同步的真实回复'])
    assert.equal(rows[2].host_message_id, '')

    // --trust-host-ids with an id from the other space is refused (id above the time-later topic row bound).
    const db2 = createDatabase(dataDir)
    db2.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: '之后的问题', hostMessageId: '458000', createdAt: BASE + 5 * H })
    db2.close()
    seedHostDb(join(root, 'state2.db'), 'sess-183', [{ id: 526061, role: 'assistant', content: '另一条漏掉的回复', ts: BASE + 2 * H }])
    const refused = runRepair(['--topic', topic.id, '--host-db', join(root, 'state2.db'), '--plugin-data', dataDir, '--trust-host-ids', '--apply'])
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /拒绝写入/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------- C. self-heal + audit ----------------

// A chief reply buried 63 rows before the tail (the production offset), with one cold row in the topic.
function seedBuried(dataDir) {
  const db = createDatabase(dataDir)
  const topic = db.createTopic(1, 'default', {})
  const normal = db.createTopic(1, 'default', {})
  let t = BASE
  db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: '老问题', createdAt: (t += 1000) })
  db.addTopicMessage(1, 'default', topic.id, { kind: 'chief', text: '老回答', createdAt: (t += 1000) })
  for (let i = 0; i < 60; i += 1) db.addTopicMessage(1, 'default', topic.id, { kind: i % 10 === 0 ? 'human' : 'system', text: `行${i}`, createdAt: (t += 1000) })
  db.addTopicMessage(1, 'default', topic.id, { kind: 'human', text: '最新的问题', createdAt: (t += 1000) })
  const buriedId = db.addTopicMessage(1, 'default', topic.id, { kind: 'chief', text: '最新的回答', createdAt: (t += 1000) })
  for (let i = 0; i < 2; i += 1) db.addTopicMessage(1, 'default', normal.id, { kind: 'human', text: `n${i}`, createdAt: BASE + i * 10 })
  db.addTopicMessage(1, 'default', normal.id, { kind: 'chief', text: 'n-answer', createdAt: BASE + 100 })
  db.addTopicMessage(1, 'default', normal.id, { kind: 'system', text: 'n-notice', createdAt: BASE + 200 })
  db.close()
  // Bury the newest chief at seq 3 (what the insert-before bug produced), shifting the rest up.
  const raw = new DatabaseSync(join(dataDir, 'ekko-todo.sqlite'))
  raw.prepare('UPDATE topic_messages SET seq = -(seq + 1) WHERE topic_id = ? AND seq >= 3 AND id != ?').run(topic.id, buriedId)
  raw.prepare('UPDATE topic_messages SET seq = 3 WHERE id = ?').run(buriedId)
  raw.prepare('UPDATE topic_messages SET seq = -seq WHERE topic_id = ? AND seq < 0').run(topic.id)
  // Move one system row (行5: seq 9 after the bury, 8 in time order) to the cold table (same seq space).
  const old = raw.prepare("SELECT * FROM topic_messages WHERE topic_id = ? AND text = '行5'").get(topic.id)
  raw.prepare("INSERT INTO topic_messages_cold (id, topic_id, user_id, profile, kind, seq, created_at, host_message_id, client_nonce, todo_id, raw_bytes, payload, moved_at) VALUES (?, ?, 1, 'default', 'system', ?, ?, '', '', '', 0, x'00', ?)")
    .run(old.id, topic.id, old.seq, old.created_at, BASE)
  raw.prepare('DELETE FROM topic_messages WHERE id = ?').run(old.id)
  raw.close()
  return { topic, normal, buriedId }
}

test('#183 C1: load re-sequences a buried topic; the last rows are the chief reply then the notice; cold rows move too', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t183-heal-'))
  try {
    const dataDir = join(root, 'data')
    const { topic, normal, buriedId } = seedBuried(dataDir)
    const normalBefore = (() => { const d = createDatabase(dataDir, { topicSeqSelfHeal: false }); try { return { seqs: seqMap(d, normal.id), audit: d.auditTopicSeq({ userId: 1, profile: 'default' }) } } finally { d.close() } })()
    const buried = normalBefore.audit.topics.find(x => x.topicId === topic.id)
    assert.ok(buried && buried.buried, 'audit lists the buried topic')
    assert.equal(buried.lastChiefSeq, 3)
    assert.equal(buried.offset, 61, 'max seq 64, last chief at 3')

    const logs = []
    const db = createDatabase(dataDir, { log: { warn: (...a) => logs.push(a) } })
    try {
      const heal = db.getLastTopicSeqSelfHeal()
      assert.equal(heal.healed.length, 1)
      assert.equal(heal.healed[0].topicId, topic.id)
      const msgs = db.getTopic(1, 'default', topic.id).messages
      assert.equal(msgs[msgs.length - 2].id, buriedId, 'the buried chief reply is now right before the notice')
      assert.equal(msgs[msgs.length - 1].kind, 'system')
      assert.match(msgs[msgs.length - 1].text, /已修正消息顺序/)
      assert.deepEqual(msgs.map(m => m.seq), Array.from({ length: 65 }, (_, i) => i + 1).filter(n => n !== 8), 'hot seqs 1..65 except the cold row at 8')
      assert.ok(logs.some(a => String(a[0]).includes('[topic-seq] self-heal')))
      assert.deepEqual(seqMap(db, normal.id), normalBefore.seqs, 'the normal topic is untouched')
      assert.equal(db.auditTopicSeq({ userId: 1, profile: 'default' }).topics.length, 0, 'audit is empty after the heal')
      // Second pass: strict no-op.
      assert.equal(db.selfHealTopicSeq().writes, 0)
    } finally { db.close() }
    const raw = new DatabaseSync(join(dataDir, 'ekko-todo.sqlite'), { readOnly: true })
    assert.equal(Number(raw.prepare("SELECT seq FROM topic_messages_cold WHERE topic_id = ?").get(topic.id).seq), 8, 'cold row renumbered with the topic (9 → 8)')
    raw.close()
    // Reload: nothing more is written.
    const again = createDatabase(dataDir)
    try { assert.equal(again.getLastTopicSeqSelfHeal().writes, 0) } finally { again.close() }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#183 C2: normal topics (and a time-ordered topic with a trailing human) get zero writes', () => withDb((db, root) => {
  const a = db.createTopic(1, 'default', {})
  let t = BASE
  for (let i = 0; i < 5; i += 1) {
    db.addTopicMessage(1, 'default', a.id, { kind: 'human', text: `q${i}`, createdAt: (t += 1000) })
    db.addTopicMessage(1, 'default', a.id, { kind: 'chief', text: `a${i}`, createdAt: (t += 1000) })
  }
  // A trailing human after 30 notices, all in time order: listed by the audit, never rewritten.
  for (let i = 0; i < 30; i += 1) db.addTopicMessage(1, 'default', a.id, { kind: 'system', text: `s${i}`, createdAt: (t += 1000) })
  db.addTopicMessage(1, 'default', a.id, { kind: 'human', text: '还没回答', createdAt: (t += 1000) })
  const before = seqMap(db, a.id)
  const res = db.selfHealTopicSeq()
  assert.equal(res.writes, 0)
  assert.deepEqual(res.healed, [])
  assert.deepEqual(seqMap(db, a.id), before)
  const audit = db.auditTopicSeq({ userId: 1, profile: 'default' })
  assert.equal(audit.topics.length, 1)
  assert.equal(audit.topics[0].buried, true)
  // Load-time heal on this database: 0 writes.
  db.close()
  const reopened = createDatabase(join(root, 'data'))
  try {
    assert.equal(reopened.getLastTopicSeqSelfHeal().writes, 0)
    assert.deepEqual(seqMap(reopened, a.id), before)
  } finally { reopened.close() }
}))

test('#183 C3: topicSeqSelfHeal false skips the load-time heal; audit-topic-seq is read-only and scoped to run.identity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t183-rpc-'))
  try {
    const dataDir = join(root, 'data')
    const { topic } = seedBuried(dataDir)
    const db = createDatabase(dataDir, { topicSeqSelfHeal: false })
    try {
      assert.equal(db.getLastTopicSeqSelfHeal().enabled, false)
      assert.equal(db.getLastTopicSeqSelfHeal().writes, 0)
      const rpcs = new Map()
      const ctx = { extensions: { rpc: { register: (name, fn) => { rpcs.set(name, fn); return () => {} } } }, config: {} }
      const orchestrator = { auditTopicSeq: run => ({ ...db.auditTopicSeq(run.identity), selfHeal: { enabled: false, healedTopics: 0, writes: 0 } }) }
      registerAllRpcs(ctx, contract, orchestrator)
      const before = seqMap(db, topic.id)
      const out = await rpcs.get('audit-topic-seq')(null, { identity: { userId: 1, profile: 'default' } })
      validateModel(contract, 'auditTopicSeqOutput', out)
      assert.equal(out.topics[0].topicId, topic.id)
      assert.equal(out.topics[0].buried, true)
      assert.deepEqual(seqMap(db, topic.id), before, 'audit wrote nothing')
      const other = await rpcs.get('audit-topic-seq')(null, { identity: { userId: 2, profile: 'default' } })
      assert.deepEqual(other.topics, [])
    } finally { db.close() }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#183: plugin.json declares topicSeqSelfHeal (boolean, default true) and the contract declares audit-topic-seq', () => {
  const prop = manifest.configSchema.properties.topicSeqSelfHeal
  assert.equal(prop.type, 'boolean')
  assert.equal(prop.default, true)
  assert.equal(contract.rpc['audit-topic-seq'].input, 'empty')
  assert.equal(contract.rpc['audit-topic-seq'].output, 'auditTopicSeqOutput')
})
