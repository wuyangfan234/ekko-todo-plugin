// C3 (#157) rework 2: the two remaining readers of topic messages read the cold table too.
//   - listTopicMessagesForTodo (#125): `total` = hot + cold, messages from both (cold by idx_topic_msgs_cold_todo).
//   - search-workspace topics group: a message hit in topic_messages_cold counts, with messageSource 'cold'.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { validateModel } from '../sdk/harness/contracts.mjs'

const U = 1
const PF = 'default'
const DAY = 86_400_000
const NOW = Date.now()
const quiet = { info() {}, warn() {}, error() {} }

function setup(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `ekko-todo-t157c-${prefix}-`))
  const db = createDatabase(dir, { log: quiet })
  const raw = new DatabaseSync(db.dbPath)
  raw.exec('PRAGMA busy_timeout = 5000')
  const project = db.createProject(U, PF, { name: 'Repo', repoPath: '/tmp/repo-t157c' })
  const n = (sql, ...a) => Number(Object.values(raw.prepare(sql).get(...a))[0])
  const cleanup = () => {
    try { raw.close() } catch {}
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, db, raw, project, n, cleanup }
}

function cardWithMessages(ctx, title, count) {
  const { db, project } = ctx
  const topic = db.createTopic(U, PF, { projectId: project.id, title })
  const todo = db.createTodo(U, PF, { projectId: project.id, topicId: topic.id, title: `卡 ${title}` })
  const ids = []
  // distinct, increasing created_at (one minute apart), so a test can age exactly the oldest ones
  const at = k => NOW - (2 * count + 2 - k) * 60_000
  for (let i = 0; i < count; i += 1) {
    ids.push(db.addTopicMessage(U, PF, topic.id, { kind: 'human', text: `关于这张卡 ${i}`, todoId: todo.id, createdAt: at(2 * i) }))
    db.addTopicMessage(U, PF, topic.id, { kind: 'chief', text: `回复 ${i}`, createdAt: at(2 * i + 1) })
  }
  db.addTopicMessage(U, PF, topic.id, { kind: 'chief', text: '最后一条（不属于卡）', createdAt: at(2 * count) })
  return { topic, todo, ids }
}

// ── #125 卡片关联消息 ─────────────────────────────────────────────────────────────────────────────────
test('C3 rework2 case 1: a card with 10 linked human messages, 5 hot and 5 cold -> total 10 and 10 messages, oldest first', async () => {
  const ctx = setup('todo-mixed')
  try {
    const { db, raw, n } = ctx
    const { topic, todo, ids } = cardWithMessages(ctx, '混合', 10)
    assert.equal(db.listTopicMessagesForTodo(U, PF, todo.id, 50).total, 10)
    // the 5 oldest linked messages (and their replies) are 70 days old -> retention moves them cold
    // the 5 oldest linked messages and their replies: everything up to the reply of message #4
    const old = raw.prepare('SELECT created_at FROM topic_messages WHERE id = ?').get(ids[4]).created_at
    raw.prepare('UPDATE topic_messages SET created_at = created_at - ? WHERE topic_id = ? AND created_at <= ?').run(70 * DAY, topic.id, old + 60_000)
    const report = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(report.ok, true, report.error)
    assert.equal(n("SELECT COUNT(*) FROM topic_messages_cold WHERE todo_id = ?", todo.id), 5, 'retention writes todo_id on the cold row')
    assert.equal(n("SELECT COUNT(*) FROM topic_messages WHERE todo_id = ?", todo.id), 5)
    const res = db.listTopicMessagesForTodo(U, PF, todo.id, 50)
    assert.equal(res.total, 10, `total ${res.total}`)
    assert.equal(res.messages.length, 10)
    assert.deepEqual(res.messages.map(m => m.id), ids, 'same 10 messages, oldest first')
    assert.ok(res.messages.every(m => m.todoId === todo.id && m.kind === 'human'))
    // the limit keeps the newest across both tables
    const three = db.listTopicMessagesForTodo(U, PF, todo.id, 3)
    assert.equal(three.total, 10)
    assert.deepEqual(three.messages.map(m => m.id), ids.slice(-3))
    const seven = db.listTopicMessagesForTodo(U, PF, todo.id, 7)
    assert.deepEqual(seven.messages.map(m => m.id), ids.slice(-7), 'limit across the hot/cold border')
  } finally { ctx.cleanup() }
})

test('C3 rework2 case 2: archived topic, all 10 linked messages cold -> total 10 and 10 messages', async () => {
  const ctx = setup('todo-archived')
  try {
    const { db, n } = ctx
    const { topic, todo, ids } = cardWithMessages(ctx, '归档', 10)
    db.updateTopic(U, PF, topic.id, { archived: true })
    const report = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(report.ok, true, report.error)
    assert.equal(n('SELECT COUNT(*) FROM topic_messages WHERE todo_id = ?', todo.id), 0, 'all hot rows of the card moved')
    const res = db.listTopicMessagesForTodo(U, PF, todo.id, 50)
    assert.equal(res.total, 10, `total ${res.total}`)
    assert.deepEqual(res.messages.map(m => m.id), ids)
    assert.deepEqual(res.messages.map(m => m.text), ids.map((_, i) => `关于这张卡 ${i}`))
  } finally { ctx.cleanup() }
})

test('C3 rework2: the cold card query uses idx_topic_msgs_cold_todo; an older cold table gets todo_id backfilled from the payload', () => {
  const ctx = setup('todo-index')
  try {
    const plan = ctx.raw.prepare("EXPLAIN QUERY PLAN SELECT seq, payload FROM topic_messages_cold WHERE user_id = ? AND profile = ? AND todo_id = ? AND todo_id != '' ORDER BY created_at DESC, seq DESC LIMIT ?").all(1, 'default', 'td', 20).map(r => r.detail).join(' | ')
    assert.match(plan, /USING INDEX idx_topic_msgs_cold_todo/)
    const cnt = ctx.raw.prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) AS n FROM topic_messages_cold WHERE user_id = ? AND profile = ? AND todo_id = ? AND todo_id != ''").all(1, 'default', 'td').map(r => r.detail).join(' | ')
    assert.match(cnt, /USING COVERING INDEX idx_topic_msgs_cold_todo/)
  } finally { ctx.cleanup() }
  // A cold table made by the earlier build (no todo_id column)
  const dir = mkdtempSync(join(tmpdir(), 'ekko-todo-t157c-backfill-'))
  try {
    const db0 = createDatabase(dir, { log: quiet })
    const project = db0.createProject(U, PF, { name: 'R', repoPath: '/tmp/r' })
    const topic = db0.createTopic(U, PF, { projectId: project.id, title: 't' })
    const path = db0.dbPath
    db0.close()
    const raw = new DatabaseSync(path)
    raw.exec('DROP INDEX idx_topic_msgs_cold_todo; ALTER TABLE topic_messages_cold DROP COLUMN todo_id')
    const row = { id: 'msg-old', topic_id: topic.id, user_id: 1, profile: 'default', kind: 'human', text: '旧冷消息', todo_id: 'td-legacy', seq: 1, created_at: 1 }
    raw.prepare(`INSERT INTO topic_messages_cold (id, topic_id, user_id, profile, kind, seq, created_at, host_message_id, client_nonce, raw_bytes, payload, moved_at)
      VALUES (?, ?, 1, 'default', 'human', 1, 1, '', '', 0, ?, 1)`).run(row.id, topic.id, gzipSync(Buffer.from(JSON.stringify(row))))
    raw.close()
    const db1 = createDatabase(dir, { log: quiet })
    try {
      const res = db1.listTopicMessagesForTodo(U, PF, 'td-legacy', 10)
      assert.equal(res.total, 1)
      assert.equal(res.messages[0].text, '旧冷消息')
    } finally { db1.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ── 全文搜索 ──────────────────────────────────────────────────────────────────────────────────────────
test('C3 rework2 case 3: the same keyword in a hot message of one topic and a cold message of another -> 2 topic results, source hot / cold', async () => {
  const ctx = setup('search')
  try {
    const { db, project, n } = ctx
    const hot = db.createTopic(U, PF, { projectId: project.id, title: '甲' })
    db.addTopicMessage(U, PF, hot.id, { kind: 'human', text: '这里提到琥珀钥匙一次' })
    const cold = db.createTopic(U, PF, { projectId: project.id, title: '乙' })
    db.addTopicMessage(U, PF, cold.id, { kind: 'human', text: '归档前说过：琥珀钥匙放在抽屉里' })
    db.addTopicMessage(U, PF, cold.id, { kind: 'chief', text: '好的' })
    db.updateTopic(U, PF, cold.id, { archived: true })
    const report = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(report.ok, true, report.error)
    assert.equal(n("SELECT COUNT(*) FROM topic_messages WHERE topic_id = ? AND kind = 'human'", cold.id), 0, 'the hit of 乙 is cold')
    const out = db.searchWorkspace(U, PF, { query: '琥珀钥匙', scope: 'topics' })
    const g = out.groups[0]
    assert.equal(g.total, 2, `topics total ${g.total}`)
    const byId = Object.fromEntries(g.items.map(i => [i.id, i]))
    assert.deepEqual([byId[hot.id]?.messageSource, byId[cold.id]?.messageSource], ['hot', 'cold'])
    assert.equal(byId[cold.id].matchedField, 'messages')
    assert.match(byId[cold.id].snippet, /琥珀钥匙放在抽屉里/, 'snippet cut from the cold text')
    assert.equal(byId[cold.id].archived, true)
    const contract = JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8'))
    validateModel(contract, contract.rpc['search-workspace'].output, out)
    // scope 'all' carries the same topics group
    assert.equal(db.searchWorkspace(U, PF, { query: '琥珀钥匙' }).groups.find(x => x.type === 'topics').total, 2)
  } finally { ctx.cleanup() }
})

test('C3 rework2 case 4: a topic with the keyword in hot and cold messages (and the same id in both tables) is one result, not two', () => {
  const ctx = setup('dedupe')
  try {
    const { db, raw, project } = ctx
    const topic = db.createTopic(U, PF, { projectId: project.id, title: '丙' })
    const a = db.addTopicMessage(U, PF, topic.id, { kind: 'human', text: '翡翠门第一次' })
    db.addTopicMessage(U, PF, topic.id, { kind: 'human', text: '翡翠门第二次' })
    // a's row copied to the cold table while still hot (never made by retention; worst case for a UNION)
    const row = { ...raw.prepare('SELECT * FROM topic_messages WHERE id = ?').get(a) }
    raw.prepare(`INSERT INTO topic_messages_cold (id, topic_id, user_id, profile, kind, seq, created_at, host_message_id, client_nonce, todo_id, raw_bytes, payload, moved_at)
      VALUES (?, ?, 1, 'default', 'human', ?, ?, '', '', '', 0, ?, 1)`).run(a, topic.id, row.seq, row.created_at, gzipSync(Buffer.from(JSON.stringify(row))))
    const g = db.searchWorkspace(U, PF, { query: '翡翠门', scope: 'topics' }).groups[0]
    assert.equal(g.total, 1)
    assert.deepEqual(g.items.map(i => i.id), [topic.id])
    assert.equal(g.items[0].messageSource, 'hot', 'hot wins when both have a hit')
    assert.equal(db.searchWorkspace(U, PF, { query: '翡翠门' }).total, 1)
  } finally { ctx.cleanup() }
})
