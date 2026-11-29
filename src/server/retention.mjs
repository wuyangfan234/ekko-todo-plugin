// C3 (#157): retention of the four growing tables, the move of the topic-adopt sentinels out of wake_log,
// and space reclamation (auto_vacuum = INCREMENTAL). Works on the raw node:sqlite handle of db.mjs.
//
// Red lines (never relaxed here):
//   - `human` / `chief` topic messages are never deleted: old ones are moved, gzip-compressed, into
//     `topic_messages_cold` and stay readable (listTopicMessagesPage reads both tables).
//   - no `todos` row is deleted; metadata, spec, plan, evidence, timeline are never written. Only the hunk text
//     of diffs_json and an over-long build_chat_json of cards finished more than N days ago are trimmed.
//   - every run starts with a `VACUUM INTO` backup that must pass `PRAGMA integrity_check`; a failed backup
//     aborts the whole run before any row is touched.
//   - every write is a short `BEGIN IMMEDIATE … COMMIT` of at most `batchSize` rows, and the event loop is
//     yielded between two batches. node:sqlite has no `DELETE … LIMIT`, so batches use `rowid IN (SELECT … LIMIT n)`.
//   - `synchronous` is never changed (stays NORMAL from createDatabase).
import { gzipSync, gunzipSync } from 'node:zlib'
import { performance } from 'node:perf_hooks'
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const TOPIC_ADOPT_PREFIX = 'topic-adopt:'
// Range form of `LIKE 'topic-adopt:%'` (';' is the character after ':'), so the wake_log primary key is used.
const ADOPT_RANGE = "wake_key >= 'topic-adopt:' AND wake_key < 'topic-adopt;'"
const DAY_MS = 86_400_000
const TERMINAL = "('done', 'closed')"

export const RETENTION_DEFAULTS = Object.freeze({
  enabled: true,
  wakeLogDays: 30,
  watchesDays: 7,
  systemMessageDays: 30,
  coldMessageDays: 60,
  todoTrimDays: 30,
  hourLocal: 4,
  backupKeep: 3,
  autoVacuumMigrate: true,
  batchSize: 500,
  // topic_messages carries ~12 indexes: 500 deleted rows measured 3.5–8 ms of lock, so its batches are smaller.
  messageBatchSize: 200,
  coldBatchSize: 50,
  todoBatchSize: 20,
  wakeLogHardCap: 50_000,
  incrementalVacuumPages: 200,
  incrementalVacuumMaxSteps: 50,
  buildChatTrimBytes: 16_384,
})

const intIn = (v, lo, hi, d) => {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d
}

/** Plugin config (configSchema keys `retention*`) -> retention options. A table with 0 days is skipped. */
export function normalizeRetentionConfig(cfg = {}) {
  const c = cfg && typeof cfg === 'object' ? cfg : {}
  const d = RETENTION_DEFAULTS
  return {
    ...d,
    enabled: c.retentionEnabled !== false && c.enabled !== false,
    wakeLogDays: intIn(c.retentionWakeLogDays ?? c.wakeLogDays, 0, 3650, d.wakeLogDays),
    watchesDays: intIn(c.retentionWatchesDays ?? c.watchesDays, 0, 3650, d.watchesDays),
    systemMessageDays: intIn(c.retentionSystemMessageDays ?? c.systemMessageDays, 0, 3650, d.systemMessageDays),
    coldMessageDays: intIn(c.retentionColdMessageDays ?? c.coldMessageDays, 0, 3650, d.coldMessageDays),
    todoTrimDays: intIn(c.retentionTodoTrimDays ?? c.todoTrimDays, 0, 3650, d.todoTrimDays),
    hourLocal: intIn(c.retentionHourLocal ?? c.hourLocal, 0, 23, d.hourLocal),
    backupKeep: intIn(c.retentionBackupKeep ?? c.backupKeep, 1, 30, d.backupKeep),
    autoVacuumMigrate: (c.retentionAutoVacuumMigrate ?? c.autoVacuumMigrate) !== false,
    batchSize: intIn(c.batchSize, 1, 500, d.batchSize),
    messageBatchSize: intIn(c.messageBatchSize, 1, 500, d.messageBatchSize),
    coldBatchSize: intIn(c.coldBatchSize, 1, 500, d.coldBatchSize),
    todoBatchSize: intIn(c.todoBatchSize, 1, 500, d.todoBatchSize),
  }
}

export function ensureRetentionSchema(raw) {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS topic_adopt_keys (
      wake_key TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      fired_at INTEGER NOT NULL,
      moved_from_wake_log INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_topic_adopt_keys_topic ON topic_adopt_keys(topic_id);
    CREATE INDEX IF NOT EXISTS idx_wake_log_fired ON wake_log(fired_at);
    CREATE INDEX IF NOT EXISTS idx_topic_msgs_system_tail ON topic_messages(topic_id, seq DESC) WHERE kind = 'system';
    CREATE TABLE IF NOT EXISTS topic_messages_cold (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      profile TEXT NOT NULL,
      kind TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      host_message_id TEXT NOT NULL DEFAULT '',
      client_nonce TEXT NOT NULL DEFAULT '',
      todo_id TEXT NOT NULL DEFAULT '',
      raw_bytes INTEGER NOT NULL DEFAULT 0,
      payload BLOB NOT NULL,
      moved_at INTEGER NOT NULL,
      FOREIGN KEY (topic_id) REFERENCES topics(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_topic_msgs_cold_seq ON topic_messages_cold(user_id, profile, topic_id, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_topic_msgs_cold_host ON topic_messages_cold(topic_id, host_message_id) WHERE host_message_id != '';
    CREATE TABLE IF NOT EXISTS retention_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL,
      ok INTEGER NOT NULL DEFAULT 0,
      trigger TEXT NOT NULL DEFAULT 'schedule',
      report_json TEXT NOT NULL DEFAULT '{}'
    );
  `)
  // C3 rework (#125 on cold rows): todo_id is a column of the cold table, so the card's messages are found by
  // index. A cold table made by an earlier build of this branch gets the column and a one-time backfill from
  // the payload (rows whose payload names a card); repeating it changes nothing.
  const coldCols = raw.prepare('PRAGMA table_info(topic_messages_cold)').all().map(c => c.name)
  if (!coldCols.includes('todo_id')) raw.exec("ALTER TABLE topic_messages_cold ADD COLUMN todo_id TEXT NOT NULL DEFAULT ''")
  raw.exec("CREATE INDEX IF NOT EXISTS idx_topic_msgs_cold_todo ON topic_messages_cold(user_id, profile, todo_id, created_at DESC) WHERE todo_id != ''")
  if (!coldCols.includes('todo_id')) {
    const write = raw.prepare('UPDATE topic_messages_cold SET todo_id = ? WHERE id = ?')
    for (const r of raw.prepare("SELECT id, seq, payload FROM topic_messages_cold WHERE todo_id = ''").all()) {
      let row = null
      try { row = decodeColdRow(r) } catch { /* unreadable payload: no card */ }
      if (row && row.todo_id) write.run(String(row.todo_id), r.id)
    }
  }
}

/** Text of a cold row (gunzip of the payload, field `text`); '' when the payload cannot be read. */
export function coldPayloadText(payload) {
  if (!payload) return ''
  try { return String(JSON.parse(gunzipSync(Buffer.from(payload)).toString('utf8')).text || '') } catch { return '' }
}

/**
 * Moves every `topic-adopt:*` row of wake_log into topic_adopt_keys, in one transaction, and checks before
 * the commit that each moved key is in the new table. A check that fails rolls everything back (the rows stay
 * in wake_log, where hasWakeKey still reads them). Repeating it changes nothing.
 */
export function migrateTopicAdoptKeys(raw) {
  const count = sql => Number(raw.prepare(sql).get()?.n || 0)
  const found = count(`SELECT COUNT(*) AS n FROM wake_log WHERE ${ADOPT_RANGE}`)
  const already = count('SELECT COUNT(*) AS n FROM topic_adopt_keys')
  if (!found) return { found: 0, moved: 0, missing: 0, verified: true, adoptKeysTotal: already }
  raw.exec('BEGIN IMMEDIATE')
  try {
    raw.exec(`
      INSERT OR IGNORE INTO topic_adopt_keys (wake_key, topic_id, fired_at, moved_from_wake_log)
      SELECT wake_key, topic_id, fired_at, 1 FROM wake_log WHERE ${ADOPT_RANGE}
    `)
    const missing = count(`SELECT COUNT(*) AS n FROM wake_log w WHERE ${ADOPT_RANGE.replaceAll('wake_key', 'w.wake_key')}
      AND NOT EXISTS (SELECT 1 FROM topic_adopt_keys k WHERE k.wake_key = w.wake_key AND k.topic_id = w.topic_id)`)
    if (missing) {
      raw.exec('ROLLBACK')
      return { found, moved: 0, missing, verified: false, adoptKeysTotal: already }
    }
    const res = raw.prepare(`DELETE FROM wake_log WHERE ${ADOPT_RANGE}`).run()
    raw.exec('COMMIT')
    return { found, moved: Number(res.changes || 0), missing: 0, verified: true, adoptKeysTotal: count('SELECT COUNT(*) AS n FROM topic_adopt_keys') }
  } catch (err) {
    try { raw.exec('ROLLBACK') } catch { /* already gone */ }
    throw err
  }
}

export function isTopicAdoptKey(key) {
  return String(key || '').startsWith(TOPIC_ADOPT_PREFIX)
}

// ── SQL of the four tables (one batch each) ─────────────────────────────────────────────────────────────
export const RETENTION_SQL = Object.freeze({
  wakeLog: `
    DELETE FROM wake_log WHERE rowid IN (
      SELECT w.rowid FROM wake_log w
      WHERE w.fired_at < :cutoff
        AND w.wake_key NOT LIKE 'topic-adopt:%'
        AND NOT EXISTS (SELECT 1 FROM todos t WHERE t.id = w.todo_id AND t.phase NOT IN ${TERMINAL})
      ORDER BY w.fired_at ASC
      LIMIT :batch
    )`,
  watchZombies: `
    UPDATE todo_watches SET active = 0 WHERE rowid IN (
      SELECT w.rowid FROM todo_watches w JOIN todos t ON t.id = w.todo_id
      WHERE w.active = 1 AND t.phase IN ${TERMINAL}
      LIMIT :batch
    )`,
  watchDelete: `
    DELETE FROM todo_watches WHERE rowid IN (
      SELECT w.rowid FROM todo_watches w LEFT JOIN todos t ON t.id = w.todo_id
      WHERE t.id IS NULL
         OR (w.active = 0 AND t.phase IN ${TERMINAL} AND t.updated_at < :cutoff)
      LIMIT :batch
    )`,
  systemMessages: `
    DELETE FROM topic_messages WHERE rowid IN (
      SELECT m.rowid FROM topic_messages m
      WHERE m.kind = 'system'
        AND m.created_at < :cutoff
        AND m.send_error = '' AND m.question_todo_id = ''
        AND m.rowid NOT IN (
          SELECT rid FROM (
            SELECT rowid AS rid, ROW_NUMBER() OVER (PARTITION BY topic_id ORDER BY seq DESC, rowid DESC) AS rn
            FROM topic_messages WHERE kind = 'system'
          ) WHERE rn = 1
        )
      LIMIT :batch
    )`,
  coldCandidates: `
    SELECT m.rowid AS rid, m.* FROM topic_messages m JOIN topics tp ON tp.id = m.topic_id
    WHERE m.kind != 'system'
      AND (m.created_at < :cutoff OR tp.archived = 1)
      AND m.seq > 0 AND m.pending_bind = 0 AND m.send_error = '' AND m.question_todo_id = ''
      AND m.seq < (SELECT MAX(s.seq) FROM topic_messages s WHERE s.topic_id = m.topic_id)
    ORDER BY m.rowid ASC
    LIMIT :batch`,
  todoCandidates: `
    SELECT id, revision, updated_at, diffs_json, build_chat_json FROM todos
    WHERE phase IN ${TERMINAL} AND updated_at < :cutoff AND id > :after
      AND (diffs_json GLOB '*"hunk":"[^"]*'
        OR (OCTET_LENGTH(build_chat_json) > :chatBytes AND instr(build_chat_json, '"retentionTrimmed":true') = 0))
    ORDER BY id ASC
    LIMIT :batch`,
})

export const TRIMMED_DIFF_NOTE = '已过保留期，差异正文已裁剪；完整改动请在 Git 历史中查看'

/** diffs_json of a card past retention: file list, counts and flags kept, hunk text removed. */
export function trimDiffEntries(diffs) {
  if (!Array.isArray(diffs)) return { value: diffs, changed: false }
  let changed = false
  const value = diffs.map(entry => {
    if (!entry || typeof entry !== 'object' || !String(entry.hunk || '')) return entry
    changed = true
    return { ...entry, hunk: '', hunkTrimmed: true, note: entry.note || TRIMMED_DIFF_NOTE }
  })
  return { value, changed }
}

/** An over-long build_chat_json: the first entry (task instruction) and the last 5 stay, each text <= 1000 chars. */
export function trimBuildChat(chat, maxBytes = RETENTION_DEFAULTS.buildChatTrimBytes) {
  if (!Array.isArray(chat)) return { value: chat, changed: false }
  if (chat.some(e => e && e.retentionTrimmed === true)) return { value: chat, changed: false }
  if (Buffer.byteLength(JSON.stringify(chat)) <= maxBytes) return { value: chat, changed: false }
  const clip = e => (e && typeof e === 'object' && String(e.text ?? '').length > 1000 ? { ...e, text: `${String(e.text).slice(0, 1000)} …` } : e)
  const head = chat.length ? [clip(chat[0])] : []
  const tail = chat.length > 6 ? chat.slice(-5) : chat.slice(1)
  const dropped = Math.max(0, chat.length - head.length - tail.length)
  const marker = [{ role: '系统', time: '', text: `已过保留期：裁剪了 ${dropped} 条中间对话，正文已截短到 1000 字`, retentionTrimmed: true }]
  return { value: [...head, ...marker, ...tail.map(clip)], changed: true }
}

const defaultYield = () => new Promise(resolve => setImmediate(resolve))

function fileBytes(dbPath) {
  if (!dbPath) return { main: 0, wal: 0 }
  const size = p => { try { return statSync(p).size } catch { return 0 } }
  return { main: size(dbPath), wal: size(`${dbPath}-wal`) }
}

function pragma(raw, name) {
  return Object.values(raw.prepare(`PRAGMA ${name}`).get() || {})[0]
}

/** `VACUUM INTO` a backup, then open it read-only and run `PRAGMA integrity_check`; throws when not 'ok'. */
export function backupAndVerify(raw, backupDir, now = Date.now()) {
  mkdirSync(backupDir, { recursive: true })
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')
  let path = join(backupDir, `ekko-todo-retention-${stamp}.sqlite`)
  for (let i = 1; existsSync(path); i += 1) path = join(backupDir, `ekko-todo-retention-${stamp}-${i}.sqlite`)
  const t0 = performance.now()
  raw.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`)
  const copy = new DatabaseSync(path, { readOnly: true })
  let integrity = ''
  try {
    integrity = String(copy.prepare('PRAGMA integrity_check').all().map(r => Object.values(r)[0]).join('; '))
  } finally {
    copy.close()
  }
  const bytes = statSync(path).size
  if (integrity !== 'ok') throw Object.assign(new Error(`backup integrity_check failed: ${integrity}`), { backupPath: path })
  return { path, bytes, integrity, ms: round(performance.now() - t0) }
}

function pruneBackups(backupDir, keep) {
  let removed = 0
  try {
    const files = readdirSync(backupDir).filter(f => /^ekko-todo-retention-.*\.sqlite$/.test(f)).sort()
    for (const f of files.slice(0, Math.max(0, files.length - keep))) {
      try { unlinkSync(join(backupDir, f)); removed += 1 } catch { /* keep going */ }
    }
  } catch { /* no dir */ }
  return removed
}

const round = n => Math.round(n * 1000) / 1000

/**
 * Runs `step()` (one batch, returns rows changed) in short `BEGIN IMMEDIATE` transactions until a batch
 * changes nothing; yields to the event loop between batches. Records the lock time of every batch.
 */
async function batched(raw, stat, step, { yieldFn, maxBatches = 100_000 }) {
  for (let i = 0; i < maxBatches; i += 1) {
    const t0 = performance.now()
    raw.exec('BEGIN IMMEDIATE')
    let n = 0
    try {
      n = Number(step() || 0)
      raw.exec('COMMIT')
    } catch (err) {
      try { raw.exec('ROLLBACK') } catch { /* already gone */ }
      throw err
    }
    const ms = performance.now() - t0
    stat.lockSamplesMs.push(round(ms))
    if (n <= 0) break
    stat.batches += 1
    stat.maxBatchRows = Math.max(stat.maxBatchRows, n)
    await yieldFn()
  }
}

function newStat() {
  return { batches: 0, maxBatchRows: 0, lockSamplesMs: [] }
}

export function countHumanChief(raw) {
  const hot = raw.prepare("SELECT kind, COUNT(*) AS n FROM topic_messages WHERE kind IN ('human', 'chief') GROUP BY kind").all()
  const cold = raw.prepare("SELECT kind, COUNT(*) AS n FROM topic_messages_cold WHERE kind IN ('human', 'chief') GROUP BY kind").all()
  const out = { human: 0, chief: 0, hotHuman: 0, hotChief: 0, coldHuman: 0, coldChief: 0 }
  for (const r of hot) { out[r.kind] += Number(r.n); out[r.kind === 'human' ? 'hotHuman' : 'hotChief'] = Number(r.n) }
  for (const r of cold) { out[r.kind] += Number(r.n); out[r.kind === 'human' ? 'coldHuman' : 'coldChief'] = Number(r.n) }
  return out
}

/** Decodes one topic_messages_cold row back into the raw topic_messages row it was made from. */
export function decodeColdRow(row) {
  const payload = row?.payload
  if (!payload) return null
  const out = JSON.parse(gunzipSync(Buffer.from(payload)).toString('utf8'))
  // The cold column `seq` is authoritative: seq shifts / renumbering (db.mjs, C3 rework) update the column only.
  if (row.seq !== undefined && row.seq !== null) out.seq = Number(row.seq)
  return out
}

/**
 * One retention run over the whole database. Options: `config` (normalizeRetentionConfig), `now`,
 * `dbPath`, `backupDir`, `trigger`, `log`, `yieldFn`. Returns the report that is also stored in retention_runs.
 */
export async function runRetention(raw, options = {}) {
  const cfg = normalizeRetentionConfig(options.config || {})
  const now = Number(options.now) || Date.now()
  const yieldFn = options.yieldFn || defaultYield
  const log = options.log
  const startedAt = Date.now()
  const t0 = performance.now()
  const report = {
    startedAt,
    finishedAt: 0,
    durationMs: 0,
    ok: false,
    trigger: String(options.trigger || 'schedule'),
    now,
    config: { wakeLogDays: cfg.wakeLogDays, watchesDays: cfg.watchesDays, systemMessageDays: cfg.systemMessageDays, coldMessageDays: cfg.coldMessageDays, todoTrimDays: cfg.todoTrimDays, batchSize: cfg.batchSize, messageBatchSize: cfg.messageBatchSize, coldBatchSize: cfg.coldBatchSize, todoBatchSize: cfg.todoBatchSize },
    skipped: [],
    fileBytesBefore: fileBytes(options.dbPath),
    synchronous: Number(pragma(raw, 'synchronous')),
  }
  try {
    // 0. backup first; any failure aborts before a row is touched.
    if (options.backupDir) {
      report.backup = backupAndVerify(raw, options.backupDir, now)
      report.backup.pruned = pruneBackups(options.backupDir, cfg.backupKeep)
    } else if (options.requireBackup !== false) {
      throw new Error('retention needs a backupDir (VACUUM INTO) before it deletes anything')
    } else {
      report.skipped.push('backup')
    }

    // 1. auto_vacuum: NONE/FULL -> INCREMENTAL needs one VACUUM of the whole file (backup above is verified).
    const avBefore = Number(pragma(raw, 'auto_vacuum'))
    report.autoVacuum = { before: avBefore, after: avBefore, migrated: false }
    if (avBefore !== 2 && cfg.autoVacuumMigrate) {
      const bytesBefore = fileBytes(options.dbPath)
      const v0 = performance.now()
      raw.exec('PRAGMA auto_vacuum = INCREMENTAL')
      raw.exec('VACUUM')
      raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      report.autoVacuum = { before: avBefore, after: Number(pragma(raw, 'auto_vacuum')), migrated: true, vacuumMs: round(performance.now() - v0), fileBytesBefore: bytesBefore, fileBytesAfter: fileBytes(options.dbPath) }
    }

    // 2. wake_log: 30-day TTL, sentinels and keys of unfinished cards kept; 50,000-row cap only warns.
    report.wakeLog = { deleted: 0, ...newStat() }
    if (cfg.wakeLogDays > 0) {
      const stmt = raw.prepare(RETENTION_SQL.wakeLog)
      const cutoff = now - cfg.wakeLogDays * DAY_MS
      await batched(raw, report.wakeLog, () => {
        const n = Number(stmt.run({ ':cutoff': cutoff, ':batch': cfg.batchSize }).changes || 0)
        report.wakeLog.deleted += n
        return n
      }, { yieldFn })
      report.wakeLog.rowsAfter = Number(raw.prepare('SELECT COUNT(*) AS n FROM wake_log').get().n)
      report.wakeLog.overHardCap = report.wakeLog.rowsAfter > cfg.wakeLogHardCap
      if (report.wakeLog.overHardCap) log?.warn?.(`[retention] wake_log has ${report.wakeLog.rowsAfter} rows (> ${cfg.wakeLogHardCap}); not deleted automatically`)
    } else report.skipped.push('wake_log')

    // 3. todo_watches: zombies of finished cards off; dead rows past N days and orphans deleted.
    report.watches = { deactivated: 0, deleted: 0, ...newStat() }
    if (cfg.watchesDays > 0) {
      const off = raw.prepare(RETENTION_SQL.watchZombies)
      await batched(raw, report.watches, () => {
        const n = Number(off.run({ ':batch': cfg.batchSize }).changes || 0)
        report.watches.deactivated += n
        return n
      }, { yieldFn })
      const del = raw.prepare(RETENTION_SQL.watchDelete)
      const cutoff = now - cfg.watchesDays * DAY_MS
      await batched(raw, report.watches, () => {
        const n = Number(del.run({ ':cutoff': cutoff, ':batch': cfg.batchSize }).changes || 0)
        report.watches.deleted += n
        return n
      }, { yieldFn })
    } else report.skipped.push('todo_watches')

    // 4. topic_messages: system receipts past N days (last one per topic kept); others to the cold table.
    report.messages = { systemDeleted: 0, movedCold: 0, rawBytes: 0, gzBytes: 0, humanChiefBefore: countHumanChief(raw), ...newStat() }
    if (cfg.systemMessageDays > 0) {
      const del = raw.prepare(RETENTION_SQL.systemMessages)
      const cutoff = now - cfg.systemMessageDays * DAY_MS
      await batched(raw, report.messages, () => {
        const n = Number(del.run({ ':cutoff': cutoff, ':batch': cfg.messageBatchSize }).changes || 0)
        report.messages.systemDeleted += n
        return n
      }, { yieldFn })
    } else report.skipped.push('topic_messages.system')
    if (cfg.coldMessageDays > 0) {
      const pick = raw.prepare(RETENTION_SQL.coldCandidates)
      const reread = raw.prepare('SELECT rowid AS rid, * FROM topic_messages WHERE rowid = ? AND id = ?')
      const put = raw.prepare(`INSERT OR IGNORE INTO topic_messages_cold
        (id, topic_id, user_id, profile, kind, seq, created_at, host_message_id, client_nonce, todo_id, raw_bytes, payload, moved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      const drop = raw.prepare('DELETE FROM topic_messages WHERE rowid = ? AND id = ?')
      // Per-batch check, inside a SAVEPOINT and before the COMMIT: human/chief counts (hot + cold) of every topic
      // the batch touches, and every moved id is in exactly one place (cold, not hot). Any mismatch rolls the
      // whole batch back to the savepoint and stops the run, so a lost message is never committed.
      const hotHC = raw.prepare("SELECT COUNT(*) AS n FROM topic_messages WHERE topic_id = ? AND kind IN ('human', 'chief')")
      const coldHC = raw.prepare("SELECT COUNT(*) AS n FROM topic_messages_cold WHERE user_id = ? AND profile = ? AND topic_id = ? AND kind IN ('human', 'chief')")
      const inHot = raw.prepare('SELECT COUNT(*) AS n FROM topic_messages WHERE id = ?')
      const inCold = raw.prepare('SELECT COUNT(*) AS n FROM topic_messages_cold WHERE id = ?')
      const topicCounts = keys => keys.map(k => {
        const [u, pf, t] = JSON.parse(k)
        return Number(hotHC.get(t).n) + Number(coldHC.get(u, pf, t).n)
      })
      const cutoff = now - cfg.coldMessageDays * DAY_MS
      const stale = new Set()
      for (let guard = 0; guard < 100_000; guard += 1) {
        // Read and compress outside the write lock; inside it, a row is moved only when unchanged.
        const rows = pick.all({ ':cutoff': cutoff, ':batch': cfg.coldBatchSize }).filter(r => !stale.has(r.rid))
        if (!rows.length) break
        const packed = rows.map(r => {
          const { rid, ...row } = r
          const json = JSON.stringify(row)
          const gz = gzipSync(Buffer.from(json, 'utf8'))
          // Round trip checked outside the lock: a payload that does not decode to the same row is never written.
          if (gunzipSync(gz).toString('utf8') !== json) throw new Error(`cold payload round trip failed for ${row.id}`)
          return { rid, row, json, gz }
        })
        const topicKeys = [...new Set(packed.map(p => JSON.stringify([p.row.user_id, p.row.profile, p.row.topic_id])))]
        let moved = 0
        await batched(raw, report.messages, (() => {
          let done = false
          return () => {
            if (done) return 0
            done = true
            const sp = 'sp_retention_cold'
            raw.exec(`SAVEPOINT ${sp}`)
            const countsBefore = topicCounts(topicKeys)
            const movedIds = []
            for (const p of packed) {
              const cur = reread.get(p.rid, p.row.id)
              if (!cur) continue
              const { rid: _r, ...curRow } = cur
              if (JSON.stringify(curRow) !== p.json) { stale.add(p.rid); continue }
              const put1 = put.run(p.row.id, p.row.topic_id, p.row.user_id, p.row.profile, p.row.kind, Number(p.row.seq || 0), p.row.created_at,
                p.row.host_message_id || '', p.row.client_nonce || '', p.row.todo_id || '', Buffer.byteLength(p.json), p.gz, Date.now())
              // Same id already cold (never expected): the hot row is kept, nothing is overwritten or lost.
              if (!Number(put1.changes || 0)) { stale.add(p.rid); continue }
              drop.run(p.rid, p.row.id)
              movedIds.push(p)
            }
            const countsAfter = topicCounts(topicKeys)
            const misplaced = movedIds.filter(p => Number(inHot.get(p.row.id).n) !== 0 || Number(inCold.get(p.row.id).n) !== 1)
            if (JSON.stringify(countsBefore) !== JSON.stringify(countsAfter) || misplaced.length) {
              raw.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
              raw.exec(`RELEASE SAVEPOINT ${sp}`)
              report.messages.coldBatchRolledBack = (report.messages.coldBatchRolledBack || 0) + 1
              throw new Error(`cold move check failed, batch rolled back (human/chief ${countsBefore.join(',')} -> ${countsAfter.join(',')}, misplaced ${misplaced.length})`)
            }
            raw.exec(`RELEASE SAVEPOINT ${sp}`)
            for (const p of movedIds) {
              moved += 1
              report.messages.rawBytes += Buffer.byteLength(p.json)
              report.messages.gzBytes += p.gz.length
            }
            return moved
          }
        })(), { yieldFn, maxBatches: 2 })
        report.messages.movedCold += moved
      }
    } else report.skipped.push('topic_messages.cold')
    report.messages.humanChiefAfter = countHumanChief(raw)
    const hcB = report.messages.humanChiefBefore
    const hcA = report.messages.humanChiefAfter
    if (hcB.human !== hcA.human || hcB.chief !== hcA.chief) {
      throw new Error(`human/chief message count changed (${hcB.human}/${hcB.chief} -> ${hcA.human}/${hcA.chief})`)
    }

    // 5. todos: hunk text and over-long build chat of cards finished more than N days ago.
    report.todos = { trimmed: 0, bytesBefore: 0, bytesAfter: 0, ...newStat() }
    if (cfg.todoTrimDays > 0) {
      const pick = raw.prepare(RETENTION_SQL.todoCandidates)
      const write = raw.prepare(`UPDATE todos SET diffs_json = ?, build_chat_json = ?
        WHERE id = ? AND revision = ? AND updated_at = ? AND phase IN ${TERMINAL}`)
      const cutoff = now - cfg.todoTrimDays * DAY_MS
      let after = ''
      for (let guard = 0; guard < 100_000; guard += 1) {
        const rows = pick.all({ ':cutoff': cutoff, ':after': after, ':chatBytes': cfg.buildChatTrimBytes, ':batch': cfg.todoBatchSize })
        if (!rows.length) break
        after = rows[rows.length - 1].id
        const plans = []
        for (const r of rows) {
          let diffs, chat
          try { diffs = JSON.parse(r.diffs_json || '[]') } catch { diffs = null }
          try { chat = JSON.parse(r.build_chat_json || '[]') } catch { chat = null }
          const d = trimDiffEntries(diffs)
          const c = trimBuildChat(chat, cfg.buildChatTrimBytes)
          if (!d.changed && !c.changed) continue
          const nd = d.changed ? JSON.stringify(d.value) : r.diffs_json
          const nc = c.changed ? JSON.stringify(c.value) : r.build_chat_json
          plans.push({ r, nd, nc, before: Buffer.byteLength(r.diffs_json) + Buffer.byteLength(r.build_chat_json), afterBytes: Buffer.byteLength(nd) + Buffer.byteLength(nc) })
        }
        if (!plans.length) continue
        let done = false
        await batched(raw, report.todos, () => {
          if (done) return 0
          done = true
          let n = 0
          for (const p of plans) {
            const res = write.run(p.nd, p.nc, p.r.id, p.r.revision, p.r.updated_at)
            if (Number(res.changes || 0) > 0) {
              n += 1
              report.todos.bytesBefore += p.before
              report.todos.bytesAfter += p.afterBytes
            }
          }
          report.todos.trimmed += n
          return n
        }, { yieldFn, maxBatches: 2 })
      }
    } else report.skipped.push('todos')

    // 6. space: incremental_vacuum in steps of N pages, then a TRUNCATE checkpoint. synchronous untouched.
    report.vacuum = { freelistBefore: Number(pragma(raw, 'freelist_count')), steps: 0, lockSamplesMs: [] }
    if (Number(pragma(raw, 'auto_vacuum')) === 2) {
      for (let i = 0; i < cfg.incrementalVacuumMaxSteps; i += 1) {
        if (Number(pragma(raw, 'freelist_count')) <= 0) break
        const v0 = performance.now()
        raw.prepare(`PRAGMA incremental_vacuum(${cfg.incrementalVacuumPages})`).all()
        report.vacuum.lockSamplesMs.push(round(performance.now() - v0))
        report.vacuum.steps += 1
        await yieldFn()
      }
    }
    report.vacuum.freelistAfter = Number(pragma(raw, 'freelist_count'))
    report.wal = raw.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() || {}
    report.synchronousAfter = Number(pragma(raw, 'synchronous'))
    report.ok = true
  } catch (err) {
    report.ok = false
    report.error = String(err?.message || err).slice(0, 500)
    if (err?.backupPath) report.backup = { path: err.backupPath, integrity: 'failed' }
  }
  const allLocks = [report.wakeLog, report.watches, report.messages, report.todos].filter(Boolean).flatMap(s => s.lockSamplesMs)
  report.maxLockMs = allLocks.length ? Math.max(...allLocks) : 0
  report.fileBytesAfter = fileBytes(options.dbPath)
  report.finishedAt = Date.now()
  report.durationMs = round(performance.now() - t0)
  try {
    raw.prepare('INSERT INTO retention_runs (started_at, finished_at, ok, trigger, report_json) VALUES (?, ?, ?, ?, ?)')
      .run(report.startedAt, report.finishedAt, report.ok ? 1 : 0, report.trigger, JSON.stringify(report))
    raw.prepare('DELETE FROM retention_runs WHERE id NOT IN (SELECT id FROM retention_runs ORDER BY id DESC LIMIT 30)').run()
  } catch { /* a run report that cannot be stored does not undo the run */ }
  const line = summarizeRetention(report)
  if (report.ok) log?.info?.(`[retention] ${line}`)
  else log?.warn?.(`[retention] ${line}`)
  return report
}

/** One log line: rows per table, duration and longest lock. */
export function summarizeRetention(r) {
  if (!r) return ''
  const parts = [
    r.ok ? 'ok' : `failed: ${r.error || ''}`,
    `wake_log -${r.wakeLog?.deleted ?? 0}`,
    `todo_watches off ${r.watches?.deactivated ?? 0} / -${r.watches?.deleted ?? 0}`,
    `topic_messages system -${r.messages?.systemDeleted ?? 0} cold +${r.messages?.movedCold ?? 0}`,
    `todos trimmed ${r.todos?.trimmed ?? 0}`,
    `freelist ${r.vacuum?.freelistBefore ?? '-'}→${r.vacuum?.freelistAfter ?? '-'}`,
    `${Math.round(r.durationMs || 0)} ms`,
    `max lock ${r.maxLockMs ?? 0} ms`,
  ]
  return parts.join(' · ')
}

/** Latest run, reduced to what the settings page shows (retentionStatusOutput.lastRun). */
export function readLastRetentionRun(raw) {
  const row = raw.prepare('SELECT report_json FROM retention_runs ORDER BY id DESC LIMIT 1').get()
  if (!row) return null
  let r
  try { r = JSON.parse(row.report_json) } catch { return null }
  const out = {
    startedAt: Number(r.startedAt || 0),
    finishedAt: Number(r.finishedAt || 0),
    durationMs: Math.max(0, Math.round(Number(r.durationMs || 0))),
    ok: Boolean(r.ok),
    trigger: String(r.trigger || 'schedule').slice(0, 40),
    maxLockMs: Math.max(0, Number(r.maxLockMs || 0)),
    wakeLogDeleted: Number(r.wakeLog?.deleted || 0),
    watchesDeactivated: Number(r.watches?.deactivated || 0),
    watchesDeleted: Number(r.watches?.deleted || 0),
    systemMessagesDeleted: Number(r.messages?.systemDeleted || 0),
    messagesMovedCold: Number(r.messages?.movedCold || 0),
    todosTrimmed: Number(r.todos?.trimmed || 0),
    freelistBefore: Number(r.vacuum?.freelistBefore || 0),
    freelistAfter: Number(r.vacuum?.freelistAfter || 0),
    fileBytesBefore: Number(r.fileBytesBefore?.main || 0),
    fileBytesAfter: Number(r.fileBytesAfter?.main || 0),
    summary: summarizeRetention(r).slice(0, 400),
  }
  if (r.error) out.error = String(r.error).slice(0, 500)
  if (r.backup?.path) out.backupPath = String(r.backup.path).slice(0, 1000)
  if (r.backup?.integrity) out.backupIntegrity = String(r.backup.integrity).slice(0, 200)
  return out
}
