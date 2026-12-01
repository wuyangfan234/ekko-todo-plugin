#!/usr/bin/env node
// Offline repair: copy a Chief session's messages that never reached a topic transcript.
//
// Why this exists: the host endpoint /api/studio/sessions/conversations/{id}/messages/paginated ignores
// limit/offset and returns the WHOLE session. Once a Chief session grows past the plugin bridge payload cap,
// the plugin's transcript sync fails (see #181) and the Chief's replies never reach the topic. This script
// reads the host database directly (offline maintenance only — the plugin itself must never do that) and
// writes the missing rows through the plugin's own database module, so sequence numbers and the
// host_message_id idempotency key are handled exactly as the plugin does.
//
// #183 B: the host database here is ~/.hermes/state.db, whose messages.id is NOT the id the plugin stores as
// host_message_id (the Studio session message id, another id space). Writing it as host_message_id once put
// 52xxxx ids into a topic whose real ids were 46xxxx: every later Chief reply was inserted in front of them and
// the plugin's own sync stored the same replies a second time (its text fallback only matches rows without a
// host id). So rows are written with hostMessageId '' by default and deduplicated by whitespace-normalized
// text + time (10 min). `--trust-host-ids` writes the host row id only after checking, for every planned row,
// that the id lies between the numeric host ids of the topic rows just before and after it in time; one
// failing row refuses the whole apply. The tail 5 rows of the topic are printed after the run.
//
//   node scripts/repair-topic-transcript.mjs --topic topic-xxxx            # dry run, prints what would be added
//   node scripts/repair-topic-transcript.mjs --topic topic-xxxx --apply    # writes
//   add --json for a machine-readable plan (dry run) / result (apply)
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { resolve, join } from 'node:path'
import { homedir } from 'node:os'

const args = process.argv.slice(2)
const arg = (name, fallback = '') => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback
}
const topicId = arg('topic')
const apply = args.includes('--apply')
const hostDbPath = arg('host-db', join(homedir(), '.hermes', 'state.db'))
const pluginData = arg('plugin-data', join(homedir(), '.hermes-web-ui', 'plugins', 'global', 'plugin-data', 'ekko-todo'))
const profile = arg('profile', 'default')
const userId = Number(arg('user-id', '1')) || 1
const trustHostIds = args.includes('--trust-host-ids')
const jsonOut = args.includes('--json')

if (!topicId) {
  console.error('用法: node scripts/repair-topic-transcript.mjs --topic <topic-id> [--apply] [--host-db <path>] [--plugin-data <dir>]')
  process.exit(2)
}

// Same rule the plugin uses (orchestrator.mjs isInternalWakeUserPrompt): plugin-injected turn prompts are not
// chat messages the user typed, so they are never copied as a human bubble.
const isInternalWakeUserPrompt = text => {
  const t = String(text || '').trim()
  return t.startsWith('Automated notice (not typed by the user):') || t.startsWith('Since your last turn:\n')
}

// A user message sent with attachments comes back as serialized content blocks; take the text blocks only.
const hostMessageText = raw => {
  const s = String(raw || '').trim()
  if (!s.startsWith('[')) return s
  try {
    const blocks = JSON.parse(s)
    if (!Array.isArray(blocks)) return s
    const text = blocks.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim()
    return text || ''
  } catch { return s }
}

// #183: a repair run never triggers the startup seq self-heal (a dry run must not write).
const pluginDb = createDatabase(resolve(pluginData), { topicSeqSelfHeal: false })
const topic = pluginDb.getTopic(userId, profile, topicId)
if (!topic) {
  console.error(`话题不存在: ${topicId} (user=${userId} profile=${profile})`)
  process.exit(1)
}
const sessionId = topic.chiefSessionId || ''
if (!sessionId) {
  console.error(`话题 ${topicId} 没有总管会话`)
  process.exit(1)
}

// Messages already in the topic (hot rows). The oldest of them bounds the scan: older host rows may have moved
// to the cold table and are not repaired here.
const existing = pluginDb.getTopic(userId, profile, topicId).messages || []
const oldestHotAt = existing.reduce((min, m) => (Number(m.createdAt || 0) > 0 && (min === 0 || Number(m.createdAt) < min) ? Number(m.createdAt) : min), 0)

const host = new DatabaseSync(hostDbPath, { readOnly: true })
const rows = host.prepare(`
  SELECT rowid AS hid, role, content, timestamp, finish_reason
  FROM messages
  WHERE session_id = ?
  ORDER BY rowid ASC
`).all(sessionId)
host.close()

// Text + time dedupe (whitespace-normalized): a topic message stored by the plugin's own sync carries a host id
// from the other id space, so an id key can never match it.
const normText = t => String(t || '').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\s+/g, ' ').trim()
const alreadyThere = (kind, text, createdAt) => {
  const n = normText(text)
  return existing.some(m => m.kind === kind
    && normText(m.text) === n
    && Math.abs(Number(m.createdAt || 0) - createdAt) < 10 * 60 * 1000)
}

// --trust-host-ids: the id must sit between the numeric host ids of the topic rows right before and after the
// planned row in time (either bound may be missing). Returns '' when fine, else the reason.
const numericHid = v => { const s = String(v || '').trim(); return /^[0-9]+$/.test(s) ? Number(s) : 0 }
const hostIdRangeProblem = (hostId, createdAt) => {
  const hid = numericHid(hostId)
  if (!hid) return '宿主 id 不是数字'
  let lower = 0
  let upper = 0
  for (const m of existing) {
    const mh = numericHid(m.hostMessageId)
    if (!mh) continue
    const at = Number(m.createdAt || 0)
    if (at <= createdAt) lower = Math.max(lower, mh)
    else if (!upper || mh < upper) upper = mh
  }
  if (lower && hid <= lower) return `宿主 id ${hid} 不大于时间上在它之前的话题行 ${lower}`
  if (upper && hid >= upper) return `宿主 id ${hid} 不小于时间上在它之后的话题行 ${upper}`
  return ''
}

const planned = []
for (const r of rows) {
  const content = String(r.content || '').trim()
  if (!content) continue
  const ts = Number(r.timestamp || 0)
  const createdAt = ts > 0 ? (ts < 1e12 ? ts * 1000 : ts) : Date.now()
  const hostId = String(r.hid)
  let kind = ''
  if (r.role === 'assistant') {
    kind = 'chief'
  } else if (r.role === 'user') {
    const userText = hostMessageText(content)
    if (!userText || isInternalWakeUserPrompt(userText)) continue
    kind = 'human'
  } else continue
  const text = kind === 'human' ? hostMessageText(content) : content
  if (oldestHotAt && createdAt < oldestHotAt) continue
  if (alreadyThere(kind, text, createdAt)) continue
  planned.push({ kind, text, hostMessageId: trustHostIds ? hostId : '', createdAt })
}

const rangeProblems = trustHostIds
  ? planned.map(p => ({ p, why: hostIdRangeProblem(p.hostMessageId, p.createdAt) })).filter(x => x.why)
  : []

const tailRows = () => {
  const msgs = pluginDb.getTopic(userId, profile, topicId).messages || []
  return msgs.slice(-5).map(m => ({ seq: m.seq, kind: m.kind, hostMessageId: m.hostMessageId || '', createdAt: m.createdAt, text: String(m.text || '').slice(0, 40).replace(/\n/g, ' ') }))
}
const printTail = label => {
  console.log(`\n${label}话题尾部 5 行（seq 升序）:`)
  for (const t of tailRows()) console.log(`   seq=${t.seq} ${t.kind} host=${t.hostMessageId || '(空)'} ${new Date(t.createdAt).toISOString()} ${t.text}`)
}

if (jsonOut && !apply) {
  console.log(JSON.stringify({ topicId, sessionId, trustHostIds, planned, rangeProblems: rangeProblems.map(x => ({ hostMessageId: x.p.hostMessageId, why: x.why })), tail: tailRows() }))
  process.exit(rangeProblems.length ? 1 : 0)
}

console.log(`话题 ${topicId}  会话 ${sessionId}`)
console.log(`  写入的 host_message_id: ${trustHostIds ? '宿主行号（--trust-host-ids，已做区间校验）' : '空（默认；靠文本+时间去重）'}`)
console.log(`  宿主中待补的候选消息: ${planned.length} 条（assistant=${planned.filter(p => p.kind === 'chief').length} user=${planned.filter(p => p.kind === 'human').length}）`)
for (const p of planned.slice(0, 5)) {
  console.log(`   - ${p.kind} host=${p.hostMessageId || '(空)'} ${new Date(p.createdAt).toISOString()} ${p.text.slice(0, 60).replace(/\n/g, ' ')}`)
}
if (planned.length > 5) console.log(`   … 其余 ${planned.length - 5} 条`)
if (rangeProblems.length) {
  console.error(`\n拒绝写入：${rangeProblems.length} 条宿主 id 不在话题合理区间内（多半是另一套 id 空间）：`)
  for (const x of rangeProblems.slice(0, 5)) console.error(`   - host=${x.p.hostMessageId}: ${x.why}`)
  console.error('去掉 --trust-host-ids 以空 host_message_id 写入。')
  process.exit(1)
}

if (!apply) {
  printTail('当前')
  console.log('\n(dry run) 加 --apply 才会写入。')
  process.exit(0)
}

let added = 0
for (const p of planned) {
  const id = pluginDb.addTopicMessage(userId, profile, topicId, p)
  if (id) added += 1
}
if (jsonOut) {
  console.log(JSON.stringify({ topicId, added, tail: tailRows() }))
} else {
  console.log(`\n已写入 ${added} 条（其余因 host_message_id 已存在被跳过）。`)
  printTail('写入后')
}
