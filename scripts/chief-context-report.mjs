#!/usr/bin/env node
// #178: what fills a Chief session's context. Read-only report over the host transcript store (Hermes state.db):
// characters per row kind (tool results, assistant tool_calls JSON, user, assistant text) and the largest single
// tool returns. Dev tool only; the plugin itself never reads the host database.
//
//   node scripts/chief-context-report.mjs --session <sessionId | prefix> [--state ~/.hermes/state.db] [--top 8]
//   node scripts/chief-context-report.mjs --topic <topicId> --plugin-db <ekko-todo.db> [...]   (session from the topic)
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const statePath = arg('state', join(homedir(), '.hermes', 'state.db'))
const top = Math.max(1, Number(arg('top', '8')) || 8)
let session = arg('session')
const topicId = arg('topic')
if (!session && topicId) {
  const pdb = new DatabaseSync(arg('plugin-db'), { readOnly: true })
  session = String(pdb.prepare('SELECT chief_session_id AS s FROM topics WHERE id = ?').get(topicId)?.s || '')
  const ctx = pdb.prepare("SELECT chief_context_json AS c FROM topics WHERE id = ?").get(topicId)
  if (ctx) console.log(`topic ${topicId} chiefContext: ${ctx.c}`)
  pdb.close()
}
if (!session) { console.error('usage: --session <id|prefix>  or  --topic <id> --plugin-db <path>'); process.exit(2) }

const db = new DatabaseSync(statePath, { readOnly: true })
const ids = db.prepare('SELECT DISTINCT session_id AS id FROM messages WHERE session_id >= ? AND session_id < ?').all(session, `${session}\uffff`).map(r => r.id)
if (ids.length !== 1) { console.error(`session ${session}: ${ids.length} matches ${ids.join(', ')}`); process.exit(2) }
const sid = ids[0]
const rows = db.prepare('SELECT id, role, content, tool_calls, tool_name, active FROM messages WHERE session_id = ? ORDER BY id').all(sid)
db.close()

const len = v => (typeof v === 'string' ? v.length : 0)
const buckets = { tool: 0, assistantToolCalls: 0, user: 0, assistantText: 0, other: 0 }
const tools = []
for (const r of rows) {
  if (r.role === 'tool') {
    buckets.tool += len(r.content)
    tools.push({ id: r.id, name: r.tool_name || '?', chars: len(r.content) })
  } else if (r.role === 'assistant') {
    buckets.assistantText += len(r.content)
    buckets.assistantToolCalls += len(r.tool_calls)
  } else if (r.role === 'user') buckets.user += len(r.content)
  else buckets.other += len(r.content) + len(r.tool_calls)
}
const total = Object.values(buckets).reduce((a, b) => a + b, 0) || 1
const pct = n => `${((n / total) * 100).toFixed(1)}%`
console.log(`session ${sid}: ${rows.length} messages (${rows.filter(r => r.active === 1).length} active), ${total.toLocaleString('en-US')} chars`)
for (const [k, v] of Object.entries(buckets)) console.log(`  ${k.padEnd(20)} ${String(v.toLocaleString('en-US')).padStart(12)}  ${pct(v)}`)
const byTool = new Map()
for (const t of tools) byTool.set(t.name, (byTool.get(t.name) || 0) + t.chars)
console.log(`largest single tool returns (top ${top}):`)
for (const t of [...tools].sort((a, b) => b.chars - a.chars).slice(0, top)) console.log(`  #${t.id} ${t.name.padEnd(28)} ${t.chars.toLocaleString('en-US')}`)
console.log('tool result chars by tool (top 8):')
for (const [name, chars] of [...byTool.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`  ${name.padEnd(28)} ${chars.toLocaleString('en-US')}  ${pct(chars)}`)
