// C3 (#157): retention of wake_log / todo_watches / topic_messages / todos, the move of the topic-adopt
// sentinels out of wake_log, the VACUUM INTO backup gate and auto_vacuum = INCREMENTAL.
// Cases 1–6 are the six cases of the card; each one is red when its guard is removed (see the C3 report:
// mutations "no sentinel exclusion", "no terminal condition", "no kind condition", "no date condition").
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { RETENTION_SQL, normalizeRetentionConfig, runRetention, trimBuildChat, trimDiffEntries } from '../src/server/retention.mjs'
import { retentionView } from '../src/client/retention-view.js'
import { validateModel } from '../sdk/harness/contracts.mjs'

const U = 1
const PF = 'default'
const DAY = 86_400_000
const NOW = Date.now()
const quiet = { info() {}, warn() {}, error() {} }

function setup(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `ekko-todo-t157-${prefix}-`))
  const db = createDatabase(dir, { log: quiet })
  const raw = new DatabaseSync(db.dbPath)
  raw.exec('PRAGMA busy_timeout = 5000')
  const project = db.createProject(U, PF, { name: 'Repo', repoPath: '/tmp/repo-t157' })
  const topic = db.createTopic(U, PF, { projectId: project.id, title: '话题' })
  const q = (sql, ...a) => raw.prepare(sql).all(...a)
  const one = (sql, ...a) => raw.prepare(sql).get(...a)
  const n = (sql, ...a) => Number(Object.values(raw.prepare(sql).get(...a))[0])
  const card = (phase, ageDays, extra = {}) => {
    const t = db.createTodo(U, PF, { projectId: project.id, topicId: topic.id, title: `卡 ${phase} ${ageDays}`, spec: `任务书 ${phase} ${ageDays}`, ...extra })
    raw.prepare('UPDATE todos SET phase = ?, updated_at = ? WHERE id = ?').run(phase, NOW - ageDays * DAY, t.id)
    return t.id
  }
  const cleanup = () => {
    try { raw.close() } catch {}
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, db, raw, project, topic, q, one, n, card, cleanup }
}

// ── 1. wake_log 30-day TTL; topic-adopt:* always kept ────────────────────────────────────────────────
test('C3 (#157) case 1: wake_log keeps 20-day rows and drops 40-day rows; topic-adopt:* is kept even at 40 days; keys of unfinished cards stay', async () => {
  const ctx = setup('wake')
  try {
    const { db, raw, n, card } = ctx
    const done = card('done', 50)
    const active = card('building', 50)
    const ins = raw.prepare('INSERT INTO wake_log (wake_key, todo_id, topic_id, fired_at) VALUES (?, ?, ?, ?)')
    ins.run('wake:old-40', done, 't', NOW - 40 * DAY)
    ins.run('wake:new-20', done, 't', NOW - 20 * DAY)
    ins.run('wake:active-40', active, 't', NOW - 40 * DAY)
    // A sentinel still in wake_log (a move that could not be verified, or a row written by an old copy).
    ins.run('topic-adopt:legacy-40', '', 'legacy', NOW - 40 * DAY)
    // A moved sentinel, 40 days old, in its own table.
    raw.prepare('INSERT INTO topic_adopt_keys (wake_key, topic_id, fired_at) VALUES (?, ?, ?)').run('topic-adopt:moved-40', 'moved', NOW - 40 * DAY)

    const report = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(report.ok, true, report.error)
    const keys = ctx.q('SELECT wake_key FROM wake_log ORDER BY wake_key').map(r => r.wake_key)
    assert.deepEqual(keys, ['topic-adopt:legacy-40', 'wake:active-40', 'wake:new-20'], 'only the 40-day key of a finished card is gone')
    assert.equal(n("SELECT COUNT(*) FROM topic_adopt_keys WHERE wake_key = 'topic-adopt:moved-40'"), 1)
    assert.equal(report.wakeLog.deleted, 1)
    assert.equal(db.hasWakeKey('topic-adopt:legacy-40'), true)
    assert.equal(db.hasWakeKey('topic-adopt:moved-40'), true)
  } finally { ctx.cleanup() }
})

test('C3 (#157) case 1b: the topic-adopt sentinels move out of wake_log at open, none lost, and still block a second claim', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ekko-todo-t157-adopt-'))
  try {
    const db0 = createDatabase(dir, { log: quiet })
    const path = db0.dbPath
    db0.close()
    const raw = new DatabaseSync(path)
    const ins = raw.prepare('INSERT INTO wake_log (wake_key, todo_id, topic_id, fired_at) VALUES (?, ?, ?, ?)')
    for (let i = 0; i < 25; i += 1) ins.run(`topic-adopt:topic-${i}`, '', `topic-${i}`, NOW - (i + 1) * DAY)
    ins.run('wake:td-1:1:done:done', 'td-1', 'topic-0', NOW)
    const before = raw.prepare("SELECT wake_key, topic_id, fired_at FROM wake_log WHERE wake_key LIKE 'topic-adopt:%' ORDER BY wake_key").all()
    raw.close()

    const db = createDatabase(dir, { log: quiet })
    try {
      const st = db.getRetentionStatus()
      assert.deepEqual({ ...st.adoptMigration }, { found: 25, moved: 25, missing: 0, verified: true, adoptKeysTotal: 25, error: '' })
      const r2 = new DatabaseSync(path, { readOnly: true })
      const after = r2.prepare('SELECT wake_key, topic_id, fired_at FROM topic_adopt_keys ORDER BY wake_key').all()
      const left = r2.prepare("SELECT COUNT(*) AS n FROM wake_log WHERE wake_key LIKE 'topic-adopt:%'").get().n
      const other = r2.prepare('SELECT COUNT(*) AS n FROM wake_log').get().n
      r2.close()
      assert.deepEqual(after.map(r => ({ ...r })), before.map(r => ({ ...r })), 'same 25 keys, topics and times')
      assert.equal(left, 0)
      assert.equal(other, 1, 'ordinary wake keys stay in wake_log')
      // Dedup still blocks: the same key cannot be claimed again, a new key can.
      assert.equal(db.hasWakeKey('topic-adopt:topic-3'), true)
      assert.equal(db.claimWakeKey('topic-adopt:topic-3', '', 'topic-3'), false, 'a repeated wake_key is still refused')
      assert.equal(db.claimWakeKey('topic-adopt:topic-new', '', 'topic-new'), true)
      assert.equal(db.claimWakeKey('topic-adopt:topic-new', '', 'topic-new'), false)
      assert.equal(db.getRetentionStatus().adoptKeys, 26)
    } finally { db.close() }
    // Opening again moves nothing and loses nothing.
    const db2 = createDatabase(dir, { log: quiet })
    try {
      assert.equal(db2.getRetentionStatus().adoptMigration.found, 0)
      assert.equal(db2.getRetentionStatus().adoptKeys, 26)
    } finally { db2.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ── 2. todo_watches zombies ───────────────────────────────────────────────────────────────────────────
test('C3 (#157) case 2: 55 zombie watches of finished cards go to 0; watches of unfinished cards are not touched', async () => {
  const ctx = setup('watch')
  try {
    const { db, raw, n, card, topic } = ctx
    const put = raw.prepare("INSERT INTO todo_watches (id, user_id, profile, topic_id, todo_id, reason, active, created_at) VALUES (?, 1, 'default', ?, ?, '', ?, ?)")
    for (let i = 0; i < 55; i += 1) put.run(`wz-${i}`, topic.id, card(i % 2 ? 'done' : 'closed', 1), 1, NOW)
    const live = [card('building', 1), card('review', 1)]
    for (const id of live) put.run(`wl-${id}`, topic.id, id, 1, NOW)
    // Dead rows: finished 10 days ago (deleted), finished 3 days ago (kept), card gone (deleted).
    put.run('wd-old', topic.id, card('done', 10), 0, NOW)
    put.run('wd-new', topic.id, card('done', 3), 0, NOW)
    put.run('wd-orphan', topic.id, 'td-missing', 0, NOW)
    const zombies = () => n("SELECT COUNT(*) FROM todo_watches w JOIN todos t ON t.id = w.todo_id WHERE w.active = 1 AND t.phase IN ('done','closed')")
    assert.equal(zombies(), 55)

    const report = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(report.ok, true, report.error)
    assert.equal(zombies(), 0)
    assert.equal(report.watches.deactivated, 55)
    for (const id of live) assert.equal(n('SELECT active FROM todo_watches WHERE todo_id = ?', id), 1, 'watch of an unfinished card stays active')
    assert.equal(n("SELECT COUNT(*) FROM todo_watches WHERE id IN ('wd-old', 'wd-orphan')"), 0)
    assert.equal(n("SELECT COUNT(*) FROM todo_watches WHERE id = 'wd-new'"), 1)
    assert.equal(n("SELECT COUNT(*) FROM todo_watches WHERE id LIKE 'wz-%'"), 55, 'zombies of cards finished 1 day ago are turned off, not yet deleted')
  } finally { ctx.cleanup() }
})

// ── 3. topic_messages: system receipts go, human/chief never ─────────────────────────────────────────
test('C3 (#157) case 3: 35-day system receipts are deleted, 35-day human/chief messages are all kept', async () => {
  const ctx = setup('msg')
  try {
    const { db, raw, n, topic } = ctx
    const add = (kind, i) => db.addTopicMessage(U, PF, topic.id, { kind, text: `${kind} ${i}` })
    for (let i = 0; i < 6; i += 1) { add('human', i); add('chief', i); add('system', i) }
    add('chief', 'latest')
    raw.prepare('UPDATE topic_messages SET created_at = ?').run(NOW - 35 * DAY)
    const hc = () => n("SELECT COUNT(*) FROM topic_messages WHERE kind IN ('human','chief')")
    const before = { hc: hc(), system: n("SELECT COUNT(*) FROM topic_messages WHERE kind = 'system'") }
    const report = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(report.ok, true, report.error)
    assert.equal(before.system, 6)
    assert.equal(n("SELECT COUNT(*) FROM topic_messages WHERE kind = 'system'"), 1, 'system receipts deleted, the last one kept')
    assert.equal(hc(), before.hc, 'human/chief rows: not one fewer')
    assert.deepEqual(report.messages.humanChiefBefore, report.messages.humanChiefAfter)
  } finally { ctx.cleanup() }
})

test('C3 (#157) case 3b: messages older than 60 days and of archived topics move to the gzip cold table and are still read by paging back', async () => {
  const ctx = setup('cold')
  try {
    const { db, raw, n, topic } = ctx
    for (let i = 0; i < 8; i += 1) db.addTopicMessage(U, PF, topic.id, { kind: i % 2 ? 'chief' : 'human', text: `正文 ${i} ${'长'.repeat(200)}` })
    raw.prepare('UPDATE topic_messages SET created_at = ?').run(NOW - 70 * DAY)
    const archived = db.createTopic(U, PF, { projectId: ctx.project.id, title: '已归档' })
    for (let i = 0; i < 3; i += 1) db.addTopicMessage(U, PF, archived.id, { kind: 'human', text: `归档 ${i}` })
    db.updateTopic(U, PF, archived.id, { archived: true })
    const full = db.listTopicMessagesPage(U, PF, topic.id, { limit: 100 }).items.map(m => [m.id, m.kind, m.text, m.seq])

    const report = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(report.ok, true, report.error)
    assert.equal(report.messages.movedCold, 7 + 2, 'all but the last message of each topic')
    assert.equal(n('SELECT COUNT(*) FROM topic_messages WHERE topic_id = ?', topic.id), 1)
    assert.ok(report.messages.gzBytes < report.messages.rawBytes, 'compressed')
    const paged = db.listTopicMessagesPage(U, PF, topic.id, { limit: 100 }).items.map(m => [m.id, m.kind, m.text, m.seq])
    assert.deepEqual(paged, full, 'same messages, same order, same text')
    // keyset paging across the hot/cold border
    const p1 = db.listTopicMessagesPage(U, PF, topic.id, { limit: 3 })
    const p2 = db.listTopicMessagesPage(U, PF, topic.id, { limit: 3, cursor: p1.nextCursor })
    assert.deepEqual([...p2.items, ...p1.items].map(m => m.id), full.slice(-6).map(m => m[0]))
    assert.equal(db.countHumanChiefMessages().human + db.countHumanChiefMessages().chief, 8 + 3)
  } finally { ctx.cleanup() }
})

// ── 4. todos: only finished cards past 30 days, only diff hunks / long chat ──────────────────────────
test('C3 (#157) case 4: a 40-day finished card loses its diff hunks; spec, plan, timeline, evidence and metadata are unchanged', async () => {
  const ctx = setup('todo')
  try {
    const { db, raw, card } = ctx
    const diffs = [{ path: 'src/a.mjs', additions: 3, deletions: 1, hunk: '@@ -1,2 +1,4 @@\n-a\n+b\n+c\n+d' }, { path: 'README.md', additions: 1, deletions: 0, hunk: '@@ -1 +1,2 @@\n+x' }]
    const chat = Array.from({ length: 12 }, (_, i) => ({ role: i ? '核心主程' : '任务指令', time: '10:00 AM', text: `第 ${i} 条 ${'字'.repeat(1500)}` }))
    const mk = (phase, age) => {
      const id = card(phase, 0)
      db.updateTodo(U, PF, id, { diffs, buildChat: chat, plan: `计划 ${id}`, evidence: { testSummary: '通过 12/12', reviewVerdict: 'approved' } })
      db.appendTimeline(U, PF, id, '已合并', 'system')
      raw.prepare('UPDATE todos SET phase = ?, updated_at = ? WHERE id = ?').run(phase, NOW - age * DAY, id)
      return id
    }
    const old = mk('done', 40)
    const recent = mk('done', 20)
    const activeOld = mk('review', 40)
    const keep = 'id, user_id, profile, project_id, topic_id, number, title, kind, phase, gate_owner, gate_kind, branch, spec, plan, evidence_json, question_json, timeline_json, last_error, revision, created_at, updated_at, tags_json'
    const snap = id => ({ ...raw.prepare(`SELECT ${keep} FROM todos WHERE id = ?`).get(id) })
    const heavy = id => ({ ...raw.prepare('SELECT diffs_json, build_chat_json FROM todos WHERE id = ?').get(id) })
    const before = { old: snap(old), recent: heavy(recent), activeOld: heavy(activeOld), oldHeavy: heavy(old) }

    const report = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(report.ok, true, report.error)
    assert.equal(report.todos.trimmed, 1)
    assert.deepEqual(snap(old), before.old, 'row, metadata, spec, plan, evidence, timeline unchanged')
    const trimmed = JSON.parse(heavy(old).diffs_json)
    assert.deepEqual(trimmed.map(d => [d.path, d.additions, d.deletions, d.hunk, d.hunkTrimmed]), [['src/a.mjs', 3, 1, '', true], ['README.md', 1, 0, '', true]])
    assert.ok(heavy(old).build_chat_json.length < before.oldHeavy.build_chat_json.length)
    assert.deepEqual(heavy(recent), before.recent, 'finished 20 days ago: untouched')
    assert.deepEqual(heavy(activeOld), before.activeOld, 'unfinished card: untouched')
    // A second run finds nothing more to do.
    const again = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(again.todos.trimmed, 0)
    assert.equal(ctx.n('SELECT COUNT(*) FROM todos'), 3, 'no row deleted')
  } finally { ctx.cleanup() }
})

// ── 5. batches ────────────────────────────────────────────────────────────────────────────────────────
test('C3 (#157) case 5: 1200 rows to delete go in batches of at most 500, every batch its own transaction, the loop yields between them (lock ms logged; 3000 ms only guards against a hang)', async t => {
  const ctx = setup('batch')
  try {
    const { db, raw, n, card } = ctx
    const done = card('done', 60)
    const ins = raw.prepare('INSERT INTO wake_log (wake_key, todo_id, topic_id, fired_at) VALUES (?, ?, ?, ?)')
    raw.exec('BEGIN')
    for (let i = 0; i < 1200; i += 1) ins.run(`wake:bulk:${i}`, done, 't', NOW - 45 * DAY)
    raw.exec('COMMIT')
    let yields = 0
    const report = await db.runRetention({ now: NOW, log: quiet, yieldFn: () => { yields += 1; return new Promise(r => setImmediate(r)) } })
    assert.equal(report.ok, true, report.error)
    assert.equal(report.wakeLog.deleted, 1200)
    assert.equal(report.wakeLog.batches, 3)
    assert.equal(report.wakeLog.maxBatchRows, 500)
    assert.equal(report.wakeLog.lockSamplesMs.length, 4, '3 batches + the empty one that ends the loop')
    assert.ok(yields >= 3)
    assert.equal(n('SELECT COUNT(*) FROM wake_log'), 0)
    // #161: per-batch lock time depends on machine speed (a shared CI runner can be 5-10x slower), so it is logged,
    // not gated. Bounded locks are proven by the structure above (<= 500 rows per transaction, yields between them);
    // 3000 ms only turns a stuck transaction red and is not a perf budget.
    t.diagnostic(`[#157 lock] wakeLog lockSamplesMs=[${report.wakeLog.lockSamplesMs.join(',')}] maxLockMs=${report.maxLockMs}`)
    for (const ms of report.wakeLog.lockSamplesMs) assert.ok(ms <= 3000, `batch lock ${ms} ms exceeds the 3000 ms hang guard (not a perf budget)`)
  } finally { ctx.cleanup() }
})

// ── 6. per-topic floor ────────────────────────────────────────────────────────────────────────────────
test('C3 (#157) case 6: a topic with only very old system receipts keeps its last one', async () => {
  const ctx = setup('floor')
  try {
    const { db, raw, q, topic } = ctx
    const ids = []
    for (let i = 0; i < 5; i += 1) ids.push(db.addTopicMessage(U, PF, topic.id, { kind: 'system', text: `回执 ${i}` }))
    raw.prepare('UPDATE topic_messages SET created_at = ?').run(NOW - 200 * DAY)
    const last = q("SELECT id FROM topic_messages WHERE kind = 'system' ORDER BY seq DESC, rowid DESC LIMIT 1")[0].id
    const report = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(report.ok, true, report.error)
    assert.deepEqual(q('SELECT id FROM topic_messages').map(r => r.id), [last])
  } finally { ctx.cleanup() }
})

// ── backup gate, space reclamation, PRAGMAs ───────────────────────────────────────────────────────────
test('C3 (#157): a backup that cannot be made aborts the whole run before any row is touched', async () => {
  const ctx = setup('nobackup')
  try {
    const { raw, n, card } = ctx
    raw.prepare('INSERT INTO wake_log (wake_key, todo_id, topic_id, fired_at) VALUES (?, ?, ?, ?)').run('wake:x', card('done', 60), 't', NOW - 45 * DAY)
    const blocker = join(ctx.dir, 'not-a-dir')
    writeFileSync(blocker, 'x')
    const report = await runRetention(raw, { now: NOW, backupDir: join(blocker, 'sub'), log: quiet })
    assert.equal(report.ok, false)
    assert.ok(report.error)
    assert.equal(n('SELECT COUNT(*) FROM wake_log'), 1, 'nothing deleted')
    assert.equal(n('PRAGMA auto_vacuum'), 0, 'auto_vacuum not switched')
    const noDir = await runRetention(raw, { now: NOW, log: quiet })
    assert.equal(noDir.ok, false, 'no backupDir = no run')
  } finally { ctx.cleanup() }
})

test('C3 (#157): verified backup, auto_vacuum INCREMENTAL, freelist reclaimed by incremental_vacuum, synchronous stays NORMAL', async () => {
  const ctx = setup('vacuum')
  try {
    const { db, raw, n, card, topic } = ctx
    const done = card('done', 60)
    const ins = raw.prepare('INSERT INTO wake_log (wake_key, todo_id, topic_id, fired_at) VALUES (?, ?, ?, ?)')
    raw.exec('BEGIN')
    for (let i = 0; i < 3000; i += 1) ins.run(`wake:pad:${i}:${'p'.repeat(200)}`, done, topic.id, NOW - 45 * DAY)
    raw.exec('COMMIT')
    assert.equal(n('PRAGMA auto_vacuum'), 0)
    const report = await db.runRetention({ now: NOW, log: quiet })
    assert.equal(report.ok, true, report.error)
    assert.equal(report.backup.integrity, 'ok')
    const copy = new DatabaseSync(report.backup.path, { readOnly: true })
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM wake_log').get().n, 3000, 'backup taken before the delete')
    copy.close()
    assert.deepEqual([report.autoVacuum.before, report.autoVacuum.after, report.autoVacuum.migrated], [0, 2, true])
    assert.ok(report.vacuum.freelistBefore > 0)
    assert.ok(report.vacuum.freelistAfter < report.vacuum.freelistBefore, 'freelist goes down')
    assert.equal(report.synchronous, 1)
    assert.equal(report.synchronousAfter, 1, 'NORMAL, never OFF')
    assert.equal(db.getPragmaState().synchronous, 1)
    const last = db.getRetentionStatus().lastRun
    assert.equal(last.wakeLogDeleted, 3000)
    assert.equal(last.backupIntegrity, 'ok')
  } finally { ctx.cleanup() }
})

test('C3 (#157): a table with 0 days is skipped; the SQL carries the four guards', async () => {
  const cfg = normalizeRetentionConfig({ retentionWakeLogDays: 0, retentionTodoTrimDays: 0 })
  assert.equal(cfg.wakeLogDays, 0)
  assert.equal(normalizeRetentionConfig({}).watchesDays, 7)
  assert.equal(normalizeRetentionConfig({}).coldMessageDays, 60)
  const ctx = setup('skip')
  try {
    const { db, raw, n, card } = ctx
    raw.prepare('INSERT INTO wake_log (wake_key, todo_id, topic_id, fired_at) VALUES (?, ?, ?, ?)').run('wake:y', card('done', 60), 't', NOW - 45 * DAY)
    const report = await db.runRetention({ now: NOW, log: quiet, config: { retentionWakeLogDays: 0 } })
    assert.ok(report.skipped.includes('wake_log'))
    assert.equal(n('SELECT COUNT(*) FROM wake_log'), 1)
  } finally { ctx.cleanup() }
  assert.match(RETENTION_SQL.wakeLog, /wake_key NOT LIKE 'topic-adopt:%'/)
  assert.match(RETENTION_SQL.watchZombies, /t\.phase IN \('done', 'closed'\)/)
  assert.match(RETENTION_SQL.systemMessages, /m\.kind = 'system'/)
  assert.match(RETENTION_SQL.todoCandidates, /updated_at < :cutoff/)
  for (const sql of Object.values(RETENTION_SQL)) assert.doesNotMatch(sql, /^\s*DELETE[^(]*\bLIMIT\b(?![^(]*\))/s, 'no DELETE … LIMIT (node:sqlite)')
})

test('C3 (#157): trim helpers keep file list and counts, and a trimmed chat is not trimmed again', () => {
  const d = trimDiffEntries([{ path: 'a', additions: 1, deletions: 2, hunk: '+x' }, { path: 'b', hunk: '' }])
  assert.equal(d.changed, true)
  assert.deepEqual(d.value[1], { path: 'b', hunk: '' })
  assert.equal(trimDiffEntries(d.value).changed, false)
  const chat = Array.from({ length: 10 }, (_, i) => ({ role: 'r', time: '', text: 'x'.repeat(3000) + i }))
  const c = trimBuildChat(chat)
  assert.equal(c.changed, true)
  assert.equal(c.value.length, 7)
  assert.equal(trimBuildChat(c.value).changed, false)
})

test('C3 (#157): get-retention-status answers the declared contract and the card text follows it', async () => {
  const contract = JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8'))
  const ctx = setup('status')
  try {
    const orch = createOrchestrator({ db: ctx.db, dataDir: ctx.dir, config: {}, log: quiet })
    const empty = orch.getRetentionStatus({ identity: { userId: U, profile: PF } })
    validateModel(contract, 'retentionStatusOutput', empty)
    assert.equal('lastRun' in empty, false)
    assert.equal(retentionView(empty).lastLine, '上次清理：尚未运行')
    const res = await orch.runRetentionIfDue({ identity: { userId: U, profile: PF } }, { force: true })
    validateModel(contract, 'retentionRunResult', res)
    assert.equal(res.ran, true)
    const st = orch.getRetentionStatus({ identity: { userId: U, profile: PF } })
    validateModel(contract, 'retentionStatusOutput', st)
    const v = retentionView(st)
    assert.match(v.lastLine, /^上次清理：\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
    assert.deepEqual(v.counts.map(c => c.label), ['wake_log', 'todo_watches', 'topic_messages', 'todos'])
    assert.equal(v.policy, '每日 04:00 低峰运行 · 唤醒记录 30 天 · 关注订阅 7 天 · 系统回执 30 天 · 消息转冷 60 天 · 卡片裁剪 30 天')
    // Outside the low-peak hour nothing runs; a second run the same day neither.
    const notNow = new Date(); notNow.setHours(13, 0, 0, 0)
    assert.equal((await orch.runRetentionIfDue({}, { now: notNow.getTime() })).reason, 'not-low-peak')
    orch.dispose()
    // Inside the low-peak hour, but a run started less than 20 h ago: not again.
    const soon = st.lastRun.startedAt + 60_000
    const orch2 = createOrchestrator({ db: ctx.db, dataDir: ctx.dir, config: { retentionHourLocal: new Date(soon).getHours() }, log: quiet })
    assert.deepEqual(await orch2.runRetentionIfDue({}, { now: soon }), { ran: false, reason: 'ran-today' })
    orch2.dispose()
  } finally { ctx.cleanup() }
  const off = createOrchestrator({ db: { getRetentionStatus: () => ({}) }, dataDir: tmpdir(), config: { retentionEnabled: false }, log: quiet })
  assert.equal((await off.runRetentionIfDue({})).reason, 'disabled')
  off.dispose()
})

test('C3 (#157): a finished card ends its watches on every wake path (finally), and the action is on the existing scheduler', () => {
  const orch = readFileSync(new URL('../src/server/orchestrator.mjs', import.meta.url), 'utf8')
  assert.match(orch, /async function maybeWakeChief\(run, userId, profile, todo, project, reason, opts = \{\}\) \{\n    try \{\n      return await maybeWakeChiefInner\([^)]*\)\n    \} finally \{\n      if \(todo && \(todo\.phase === 'done' \|\| todo\.phase === 'closed'\)\) \{\n        try \{ db\.clearWatchesForTodo\(userId, profile, todo\.id\) \}/)
  const index = readFileSync(new URL('../src/server/index.mjs', import.meta.url), 'utf8')
  assert.match(index, /ctx\.scheduler\.every\('retention-loop', 900000, 'retention', \{\}\)/)
  const dist = readFileSync(new URL('../dist/server.mjs', import.meta.url), 'utf8')
  assert.ok(dist.includes('retention-loop') && dist.includes('topic_adopt_keys') && dist.includes('topic_messages_cold'), 'dist rebuilt')
})
