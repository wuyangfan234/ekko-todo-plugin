// C3 (#157) rework: (1) list-topic-messages reads the cold table on every page, also when the hot page is full;
// (2) a topic's seq space is hot ∪ cold for allocation, shifts and renumbering; (3) the cold move checks counts
// inside a SAVEPOINT before the COMMIT and rolls the batch back on a mismatch.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { decodeColdRow } from '../src/server/retention.mjs'

const U = 1
const PF = 'default'
const DAY = 86_400_000
const NOW = Date.now()
const quiet = { info() {}, warn() {}, error() {} }
// TOPIC_MESSAGE_COLUMNS of db.mjs, the columns every page item is mapped from.
const PAGE_COLUMNS = ['id', 'topic_id', 'kind', 'text', 'attachments_json', 'duration_ms', 'todo_id', 'question_todo_id', 'progress_notice', 'tools_json', 'host_message_id', 'created_at', 'seq', 'client_nonce', 'send_error']

function setup(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `ekko-todo-t157r-${prefix}-`))
  const db = createDatabase(dir, { log: quiet })
  const raw = new DatabaseSync(db.dbPath)
  raw.exec('PRAGMA busy_timeout = 5000')
  const project = db.createProject(U, PF, { name: 'Repo', repoPath: '/tmp/repo-t157r' })
  const n = (sql, ...a) => Number(Object.values(raw.prepare(sql).get(...a))[0])
  const cleanup = () => {
    try { raw.close() } catch {}
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, db, raw, project, n, cleanup }
}

/** Moves hot rows to the cold table in the exact format retention.mjs writes (full row JSON, gzip). */
function moveCold(raw, ids) {
  const read = raw.prepare('SELECT * FROM topic_messages WHERE id = ?')
  const put = raw.prepare(`INSERT INTO topic_messages_cold (id, topic_id, user_id, profile, kind, seq, created_at, host_message_id, client_nonce, todo_id, raw_bytes, payload, moved_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const del = raw.prepare('DELETE FROM topic_messages WHERE id = ?')
  raw.exec('BEGIN')
  for (const id of ids) {
    const row = { ...read.get(id) }
    const json = JSON.stringify(row)
    put.run(row.id, row.topic_id, row.user_id, row.profile, row.kind, row.seq, row.created_at, row.host_message_id, row.client_nonce, row.todo_id, json.length, gzipSync(Buffer.from(json)), NOW)
    del.run(id)
  }
  raw.exec('COMMIT')
}

/** Pages back from the newest message with `limit` until hasMore is false; returns the pages (each ascending). */
function pageAll(db, topicId, limit = 40) {
  const pages = []
  let cursor = null
  for (let guard = 0; guard < 1000; guard += 1) {
    const page = db.listTopicMessagesPage(U, PF, topicId, cursor ? { cursor, limit } : { limit })
    pages.push(page.items)
    if (!page.hasMore) break
    cursor = page.nextCursor
  }
  return pages
}

/** Pages come newest-first; this is the whole topic in display order (oldest first). */
const chrono = pages => pages.slice().reverse().flat()

function assertPaging(pages, allIds) {
  const seen = new Set()
  for (const page of pages) {
    for (let i = 1; i < page.length; i += 1) assert.ok(page[i - 1].seq < page[i].seq, 'each page is shown in ascending seq')
    for (const m of page) {
      assert.equal(seen.has(m.id), false, `page id sets are disjoint (${m.id} twice)`)
      seen.add(m.id)
    }
  }
  for (let i = 1; i < pages.length; i += 1) {
    if (pages[i].length && pages[i - 1].length) assert.ok(pages[i].at(-1).seq < pages[i - 1][0].seq, 'every next page is older')
  }
  assert.deepEqual([...seen].sort(), [...allIds].sort(), 'union of the pages is the whole topic')
  const seqs = pages.flat().map(m => m.seq)
  assert.equal(new Set(seqs).size, seqs.length, 'seq values are unique')
}

// ── 必改 1 ───────────────────────────────────────────────────────────────────────────────────────────
test('C3 rework 1a (interleaved): archived topic with 45 human + 45 system alternating; after retention every human is cold and paging with limit 40 shows all 45', async () => {
  const ctx = setup('interleave')
  try {
    const { db, raw, n, project } = ctx
    const topic = db.createTopic(U, PF, { projectId: project.id, title: '交错' })
    const ids = []
    for (let i = 0; i < 45; i += 1) {
      ids.push(db.addTopicMessage(U, PF, topic.id, { kind: 'human', text: `问 ${i}` }))
      ids.push(db.addTopicMessage(U, PF, topic.id, { kind: 'system', text: `回执 ${i}` }))
    }
    raw.prepare('UPDATE topic_messages SET created_at = ? WHERE topic_id = ?').run(NOW - 5 * DAY, topic.id)
    db.updateTopic(U, PF, topic.id, { archived: true })
    const report = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(report.ok, true, report.error)
    assert.equal(n("SELECT COUNT(*) FROM topic_messages_cold WHERE topic_id = ? AND kind = 'human'", topic.id), 45, 'every human moved cold')
    assert.equal(n("SELECT COUNT(*) FROM topic_messages WHERE topic_id = ? AND kind = 'system'", topic.id), 45, 'system receipts (5 days old) stay hot')
    const pages = pageAll(db, topic.id, 40)
    const humans = pages.flat().filter(m => m.kind === 'human').length
    assert.equal(humans, 45, `human messages seen by paging: ${humans}`)
    assertPaging(pages, ids)
    assert.deepEqual(chrono(pages).map(m => m.text).slice(0, 4), ['问 0', '回执 0', '问 1', '回执 1'])
  } finally { ctx.cleanup() }
})

test('C3 rework 1b (all cold): hot table empty for the topic, 45 cold rows; paging reads all 45', () => {
  const ctx = setup('allcold')
  try {
    const { db, raw, n, project } = ctx
    const topic = db.createTopic(U, PF, { projectId: project.id, title: '全冷' })
    const ids = []
    for (let i = 0; i < 45; i += 1) ids.push(db.addTopicMessage(U, PF, topic.id, { kind: i % 2 ? 'chief' : 'human', text: `正文 ${i}` }))
    moveCold(raw, ids)
    assert.equal(n('SELECT COUNT(*) FROM topic_messages WHERE topic_id = ?', topic.id), 0)
    const pages = pageAll(db, topic.id, 40)
    assert.equal(pages.flat().filter(m => m.kind === 'human').length, 23)
    assert.equal(pages.flat().length, 45)
    assertPaging(pages, ids)
  } finally { ctx.cleanup() }
})

test('C3 rework 1c (mixed, full hot page): cold rows between hot rows of a full hot page are all shown, fields equal to the hot row', () => {
  const ctx = setup('mixed')
  try {
    const { db, raw, project } = ctx
    const topic = db.createTopic(U, PF, { projectId: project.id, title: '混合' })
    const ids = []
    for (let i = 0; i < 120; i += 1) {
      ids.push(db.addTopicMessage(U, PF, topic.id, { kind: ['human', 'chief', 'system'][i % 3], text: `第 ${i} 条`, todoId: i % 7 === 0 ? 'td-x' : '', progressNotice: i % 5 === 0 ? `进展 ${i}` : '' }))
    }
    const before = chrono(pageAll(db, topic.id, 100))
    // every 4th message cold, including some inside the newest 41 (the first hot page stays full)
    const coldIds = ids.filter((_, i) => i % 4 === 1 && i < 119)
    moveCold(raw, coldIds)
    const first = db.listTopicMessagesPage(U, PF, topic.id, { limit: 40 })
    assert.ok(first.items.some(m => coldIds.includes(m.id)), 'the newest page already carries cold rows')
    const pages = pageAll(db, topic.id, 40)
    assertPaging(pages, ids)
    assert.deepEqual(chrono(pages), before, 'every field of every message is unchanged')
    // decodeColdRow carries every page column with the stored values
    const coldRow = raw.prepare('SELECT seq, payload FROM topic_messages_cold WHERE id = ?').get(coldIds[0])
    const decoded = decodeColdRow(coldRow)
    for (const col of PAGE_COLUMNS) assert.ok(Object.hasOwn(decoded, col), `decoded cold row has ${col}`)
  } finally { ctx.cleanup() }
})

test('C3 rework 1d: the cold page query uses idx_topic_msgs_cold_seq without a temp b-tree', () => {
  const ctx = setup('plan')
  try {
    const plan = sql => ctx.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(1, 'default', 't', 10, 41).map(r => r.detail).join(' | ')
    const p1 = plan('SELECT seq, payload FROM topic_messages_cold WHERE user_id = ? AND profile = ? AND topic_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
    assert.match(p1, /USING INDEX idx_topic_msgs_cold_seq/)
    assert.doesNotMatch(p1, /TEMP B-TREE/)
  } finally { ctx.cleanup() }
})

// ── 必改 2 ───────────────────────────────────────────────────────────────────────────────────────────
test('C3 rework 2a (collision): hot max seq 100 and a cold row with seq 150 -> the next message gets 151', () => {
  const ctx = setup('collide')
  try {
    const { db, raw, n, project } = ctx
    const topic = db.createTopic(U, PF, { projectId: project.id, title: '撞号' })
    for (let i = 0; i < 101; i += 1) db.addTopicMessage(U, PF, topic.id, { kind: 'chief', text: `m ${i}` })
    const top = raw.prepare('SELECT id FROM topic_messages WHERE topic_id = ? ORDER BY seq DESC LIMIT 1').get(topic.id).id
    moveCold(raw, [top])
    raw.prepare('UPDATE topic_messages_cold SET seq = 150 WHERE id = ?').run(top)
    assert.equal(n('SELECT MAX(seq) FROM topic_messages WHERE topic_id = ?', topic.id), 100)
    const id = db.addTopicMessage(U, PF, topic.id, { kind: 'human', text: '新消息' })
    const seq = n('SELECT seq FROM topic_messages WHERE id = ?', id)
    assert.equal(seq, 151, `allocated seq ${seq}`)
    const pages = pageAll(db, topic.id, 40)
    assert.equal(chrono(pages).at(-1).id, id, 'the new message is the newest')
    const seqs = chrono(pages).map(m => m.seq).reverse()
    for (let i = 1; i < seqs.length; i += 1) assert.ok(seqs[i] < seqs[i - 1], 'seq strictly decreasing from newest to oldest')
  } finally { ctx.cleanup() }
})

test('C3 rework 2b (shift): an anchored insert shifts hot and cold seqs together; seqs stay unique and paging keeps one order', () => {
  const ctx = setup('shift')
  try {
    const { db, raw, project } = ctx
    const topic = db.createTopic(U, PF, { projectId: project.id, title: '移位' })
    const ids = []
    for (let i = 0; i < 60; i += 1) ids.push(db.addTopicMessage(U, PF, topic.id, { kind: i % 2 ? 'chief' : 'human', text: `t ${i}`, createdAt: NOW - (60 - i) * 60_000 }))
    moveCold(raw, ids.filter((_, i) => i % 3 === 0 && i < 59))
    // anchored before message #10 (cold): it and everything after move up by one, in both tables
    const anchor = NOW - (60 - 10) * 60_000 - 1
    const added = db.addTopicMessage(U, PF, topic.id, { kind: 'system', text: '插入', anchorBeforeTs: anchor })
    const pages = pageAll(db, topic.id, 40)
    assertPaging(pages, [...ids, added])
    const flat = chrono(pages)
    const at = flat.findIndex(m => m.id === added)
    assert.equal(flat[at + 1].id, ids[10], 'inserted right before message #10 (a cold row)')
    assert.equal(flat[at - 1].id, ids[9])
  } finally { ctx.cleanup() }
})

test('C3 rework 2c: hasUnansweredPriorTurn sees a cold human after a cold chief (pending follow-up is bound)', () => {
  const ctx = setup('unanswered')
  try {
    const { db, raw, n, project } = ctx
    const topic = db.createTopic(U, PF, { projectId: project.id, title: '未答' })
    const c = db.addTopicMessage(U, PF, topic.id, { kind: 'chief', text: '答' })
    const h = db.addTopicMessage(U, PF, topic.id, { kind: 'human', text: '问（未答）' })
    db.addTopicMessage(U, PF, topic.id, { kind: 'system', text: '回执' })
    moveCold(raw, [c, h])
    const follow = db.addTopicMessage(U, PF, topic.id, { kind: 'human', text: '追问', pendingBind: true })
    assert.equal(n('SELECT pending_bind FROM topic_messages WHERE id = ?', follow), 1, 'the prior turn (cold human) has no answer')
  } finally { ctx.cleanup() }
})

// ── 收紧：转冷 savepoint 校验 ───────────────────────────────────────────────────────────────────────
test('C3 rework 3: a cold batch whose counts do not match is rolled back to the savepoint before the commit; nothing is lost', async () => {
  const ctx = setup('savepoint')
  try {
    const { db, raw, n, project } = ctx
    const topic = db.createTopic(U, PF, { projectId: project.id, title: '回滚' })
    for (let i = 0; i < 6; i += 1) db.addTopicMessage(U, PF, topic.id, { kind: i % 2 ? 'chief' : 'human', text: `正文 ${i}` })
    raw.prepare('UPDATE topic_messages SET created_at = ?').run(NOW - 90 * DAY)
    // Simulated fault: the cold insert silently vanishes (top-level changes still report 1).
    raw.exec('CREATE TRIGGER t157_lose_cold AFTER INSERT ON topic_messages_cold BEGIN DELETE FROM topic_messages_cold WHERE id = NEW.id; END')
    const report = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(report.ok, false)
    assert.match(report.error, /cold move check failed, batch rolled back/)
    assert.equal(report.messages.coldBatchRolledBack, 1)
    assert.equal(n("SELECT COUNT(*) FROM topic_messages WHERE kind IN ('human','chief')"), 6, 'every hot row is back')
    assert.equal(n('SELECT COUNT(*) FROM topic_messages_cold'), 0)
    raw.exec('DROP TRIGGER t157_lose_cold')
    const ok = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(ok.ok, true, ok.error)
    assert.equal(ok.messages.movedCold, 5)
    assert.equal(db.countHumanChiefMessages().human + db.countHumanChiefMessages().chief, 6)
  } finally { ctx.cleanup() }
})
