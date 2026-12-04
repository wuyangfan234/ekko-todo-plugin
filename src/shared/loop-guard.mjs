/**
 * Chief loop guard — pure detection shared by the server (host transcript) and the client (live stream).
 *
 * A stalled Chief turn looks like this: the model keeps announcing the same next step and keeps loading
 * tool schemas (`tool_describe`) without ever calling the tool. The host only annotates the repeats, so
 * the turn spins for minutes. These helpers recognise that shape from a list of messages of ONE turn.
 *
 * No imports: this file is bundled into both dist/server.mjs and dist/client.mjs.
 */

/** Every notice written when a looping turn is stopped starts with this text (the client keys on it). */
export const LOOP_STOP_PREFIX = '检测到重复输出，已中止本轮'
/** Shown by the client while the live stream already looks like a loop and the stop has not landed yet. */
export const LOOP_LIVE_NOTICE = '检测到重复输出，正在中止本轮…'

/** Same sentence this many times in a row, with no real tool call in between, stops the turn. */
export const REPEAT_NARRATION_LIMIT = 3
/** Same sentence this many times in a row stops the turn even when real tools ran in between. */
export const REPEAT_NARRATION_HARD_LIMIT = 6
/** This many schema reads in a row without calling any real tool stops the turn. */
export const DESCRIBE_ONLY_LIMIT = 5
/** Shorter sentences ("好的", "OK") are acknowledgements, not a repeated announcement. */
export const MIN_NARRATION_CHARS = 4

const SCHEMA_ONLY_TOOL = /(?:^|__)tool_(?:describe|search)$/
const DESCRIBE_TOOL = /(?:^|__)tool_describe$/

/** Tools that only look tools up or load their schema; calling them executes nothing. */
export function isSchemaOnlyTool(name) {
  return SCHEMA_ONLY_TOOL.test(String(name || '').trim())
}

export function isDescribeTool(name) {
  return DESCRIBE_TOOL.test(String(name || '').trim())
}

/** Whitespace-insensitive form used to compare two narrations. */
export function normalizeNarration(text) {
  return String(text || '').replace(/\s+/g, '')
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(block => (typeof block === 'string' ? block : (block?.text || block?.content || '')))
      .filter(v => typeof v === 'string' && v)
      .join('\n')
  }
  return ''
}

function toolNamesOf(message) {
  const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : []
  return calls.map(c => String(c?.function?.name || c?.name || '')).filter(Boolean)
}

function roleOf(message) {
  return String(message?.display_role || message?.role || '')
}

/** Messages after the last user message: the turn that is running now. */
export function currentTurnMessages(messages) {
  const list = Array.isArray(messages) ? messages : []
  let start = 0
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (roleOf(list[i]) === 'user') { start = i + 1; break }
  }
  return list.slice(start)
}

/**
 * Inspect the messages of the running turn (host transcript shape: role, content, tool_calls[].function.name).
 * Returns null when the turn looks healthy, otherwise
 *   { kind: 'repeat-narration', count, sample }  — the same sentence repeated
 *   { kind: 'describe-only', count }             — schema reads in a row, nothing executed
 */
export function detectChiefLoop(messages) {
  const turn = currentTurnMessages(messages)
  let lastNarration = ''
  let sample = ''
  let repeats = 0
  let executedInStreak = false
  let describeStreak = 0

  for (const message of turn) {
    if (roleOf(message) !== 'assistant') continue
    const raw = textOf(message.content).trim()
    const narration = normalizeNarration(raw)
    if (narration.length >= MIN_NARRATION_CHARS) {
      if (narration === lastNarration) {
        repeats += 1
      } else {
        lastNarration = narration
        sample = raw
        repeats = 1
        executedInStreak = false
      }
    }
    for (const name of toolNamesOf(message)) {
      if (isSchemaOnlyTool(name)) {
        if (isDescribeTool(name)) describeStreak += 1
      } else {
        describeStreak = 0
        executedInStreak = true
      }
    }
  }

  if (repeats >= REPEAT_NARRATION_HARD_LIMIT || (repeats >= REPEAT_NARRATION_LIMIT && !executedInStreak)) {
    return { kind: 'repeat-narration', count: repeats, sample }
  }
  if (describeStreak >= DESCRIBE_ONLY_LIMIT) {
    return { kind: 'describe-only', count: describeStreak }
  }
  return null
}

// ── #173 the same tool refused again and again ─────────────────────────────────────────────────────────
// A call refused before it runs (a `pre_tool_call` block of a host plugin, a scope / policy refusal) comes
// back to the model as the tool result `{"error": "<message>"}` and nothing else: Hermes builds exactly that
// body for a block (agent/tool_executor.py, _dispatch_authorized_once / _blocked_tool_result). The model reads
// it as a failure worth retrying and sends the same call again; Hermes' own repeat check never sees a blocked
// call, and no tool.started event is emitted for it, so the host transcript is the only place it shows.

/** This many refusals in a row of one tool, with no other tool in between, stop the run. */
export const REFUSED_TOOL_STREAK_LIMIT = 3

/**
 * The refusal message of a tool result, else ''. Two shapes: exactly `{"error": "<non-empty string>"}` (a host
 * block, #173), and #201's identity / scope refusal of an ekko-todo tool (see policyRefusalTextOf).
 */
export function refusalTextOf(content) {
  const policy = policyRefusalTextOf(content)
  if (policy) return policy
  const text = textOf(content).trim()
  if (!text.startsWith('{')) return ''
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
    const keys = Object.keys(value)
    if (keys.length !== 1 || keys[0] !== 'error' || typeof value.error !== 'string') return ''
    return value.error.trim()
  } catch {
    return ''
  }
}

// ── #201 identity / scope refusals that are no tool error ──────────────────────────────────────────────
// The host MCP bridge marks a plugin tool result isError exactly when `ok` is false, and Hermes counts every
// isError result towards the MCP server's circuit breaker (3 in a row pause the whole server for about 60 s,
// read-only tools included). A refusal of the caller's identity or scope is a policy answer, not a failure of
// the server, so these tools answer it as ok: true, data: { refused: true, code } and a content that starts
// with `[<code>] `. The model reads the same text; this file still counts it as a refusal (refused-tool streak,
// repeat-failed hint), so the plugin's own retry guard keeps stopping a run that sends the refused call again.

/** Error codes that are answered as a refusal (ok: true, data.refused) instead of a tool error. */
export const POLICY_REFUSAL_CODES = Object.freeze(['CALLER_AMBIGUOUS', 'NOT_TOPIC_CHIEF', 'TOPIC_ARCHIVED', 'TOPIC_PROJECT_MISMATCH', 'TODO_TOPIC_NOT_MANAGER'])

const POLICY_REFUSAL_HEAD = new RegExp(`^\\[(${POLICY_REFUSAL_CODES.join('|')})\\] \\S`)

/** Whether `code` is answered as a refusal. */
export function isPolicyRefusalCode(code) {
  return POLICY_REFUSAL_CODES.includes(String(code || ''))
}

/** The content of a refusal: `[<code>] <text>` (the text keeps its own words). */
export function formatPolicyRefusal(code, text) {
  return `[${code}] ${String(text || '').trim()}`
}

/** The code of a content written by formatPolicyRefusal, else ''. */
export function policyRefusalCodeOf(text) {
  const m = POLICY_REFUSAL_HEAD.exec(String(text || '').trim())
  return m ? m[1] : ''
}

/**
 * The refusal text of a tool row's content written by formatPolicyRefusal, else ''. Read as the host stores it:
 * the bare text, or Hermes' MCP success body `{"result": "<text>"}`, both also inside the
 * `<untrusted_tool_result …>` wrapper. Only a text that starts with one of POLICY_REFUSAL_CODES in brackets counts.
 */
export function policyRefusalTextOf(content) {
  const raw = (content && typeof content === 'object' && !Array.isArray(content) ? JSON.stringify(content) : textOf(content)).trim()
  if (!raw) return ''
  if (policyRefusalCodeOf(raw)) return raw
  const body = toolResultBody(raw).trim()
  if (policyRefusalCodeOf(body)) return body
  for (const o of topLevelJsonObjects(body)) {
    if (typeof o.result === 'string' && policyRefusalCodeOf(o.result)) return o.result.trim()
    if (typeof o.content === 'string' && policyRefusalCodeOf(o.content)) return o.content.trim()
  }
  return ''
}

/**
 * Inspect the running turn (host transcript: assistant rows with tool_calls[].id / function.name, tool rows
 * with tool_call_id / tool_name / content). Returns null, or { kind: 'refused-tool', tool, count, message }
 * when the last `limit` (default REFUSED_TOOL_STREAK_LIMIT, at least 2) tool results of the turn all belong to
 * one tool and are all the same refusal. Arguments are not compared: a call with `{}` or a made-up
 * `{"action":"list"}` counts like any other. A result of any other tool, or a result of the same tool that is
 * not that refusal, starts the count again.
 */
export function detectRefusedToolStreak(messages, limit = REFUSED_TOOL_STREAK_LIMIT) {
  const need = Math.max(2, Math.floor(Number(limit) || REFUSED_TOOL_STREAK_LIMIT))
  const turn = currentTurnMessages(messages)
  const callNames = new Map()
  let tool = ''
  let message = ''
  let count = 0
  for (const entry of turn) {
    const role = roleOf(entry)
    if (role === 'assistant') {
      for (const call of Array.isArray(entry?.tool_calls) ? entry.tool_calls : []) {
        const id = String(call?.id || call?.call_id || '')
        const name = String(call?.function?.name || call?.name || '')
        if (id && name) callNames.set(id, name)
      }
      continue
    }
    if (role !== 'tool') continue
    const name = String(entry?.tool_name || entry?.name || callNames.get(String(entry?.tool_call_id || '')) || '')
    const refusal = refusalTextOf(entry?.content)
    if (!name || !refusal) { tool = ''; message = ''; count = 0; continue }
    if (name === tool && refusal === message) count += 1
    else { tool = name; message = refusal; count = 1 }
  }
  return count >= need ? { kind: 'refused-tool', tool, count, message } : null
}

// ── #178 the same tool with the same arguments failing again and again ─────────────────────────────────
// #173 only knows the exact block shape `{"error": "<text>"}` with the same text. A tool that fails in another
// shape (a JSON body with an `error` string next to other keys, a row or JSON status marked failed, a call that
// threw or timed out, which Hermes returns as a JSON `error`) and is sent again with the very same arguments was
// not counted. Here the key is the tool name plus a hash of its arguments: the same failing call repeated cannot
// give another result. A call with other arguments starts the count again (the model did change its route), and
// so does any result that is not a failure.

/** Same tool + same arguments failing this many times in a row: the next Chief turn gets a hint. */
export const REPEAT_FAILED_TOOL_HINT_LIMIT = 2
/** Same tool + same arguments failing this many times in a row: the run is stopped (the #173 stop path). */
export const REPEAT_FAILED_TOOL_STOP_LIMIT = 3

const FAILED_STATUS = new Set(['error', 'failed', 'failure'])

const WRAP_OPEN = '<untrusted_tool_result'
const WRAP_CLOSE = '</untrusted_tool_result>'
// Bounds of the brace scan (a tool result can be tens of thousands of characters).
const SCAN_MAX_CHARS = 200000
const SCAN_MAX_PARSES = 64

/** The part of a tool result that holds the tool's own output: inside the host wrapper when there is one. */
function toolResultBody(raw) {
  const open = raw.indexOf(WRAP_OPEN)
  if (open < 0) return raw
  const gt = raw.indexOf('>', open + WRAP_OPEN.length)
  if (gt < 0) return raw
  const close = raw.indexOf(WRAP_CLOSE, gt + 1)
  return unescapeHtmlEntities(raw.slice(gt + 1, close < 0 ? raw.length : close))
}

/**
 * A few wrapped bodies arrive HTML-escaped (`{&quot;error&quot;:…}`). The common entities are decoded once before
 * the JSON scan; `&amp;` goes last so `&amp;quot;` becomes the text `&quot;`, not a quote.
 */
function unescapeHtmlEntities(text) {
  if (!text.includes('&')) return text
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** Index of the `}` that closes the `{` at `start` (JSON strings and escapes respected), or -1. */
function matchingBrace(text, start, end) {
  let depth = 0
  let inString = false
  for (let i = start; i < end; i += 1) {
    const c = text[i]
    if (inString) {
      if (c === '\\') i += 1
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') inString = true
    else if (c === '{') depth += 1
    else if (c === '}') { depth -= 1; if (depth === 0) return i }
  }
  return -1
}

/**
 * Top-level JSON objects in `text`, in order: each `{` is paired with its closing brace and parsed; a parsed object
 * is skipped as a whole (objects nested in it, or escaped inside its strings, are never read on their own).
 */
function topLevelJsonObjects(text) {
  const out = []
  const end = Math.min(text.length, SCAN_MAX_CHARS)
  let tries = 0
  for (let i = text.indexOf('{'); i >= 0 && i < end && tries < SCAN_MAX_PARSES; i = text.indexOf('{', i + 1)) {
    const close = matchingBrace(text, i, end)
    tries += 1
    if (close < 0) continue
    let parsed = null
    try { parsed = JSON.parse(text.slice(i, close + 1)) } catch { parsed = null }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) { out.push(parsed); i = close }
  }
  return out
}

/**
 * The failure message of one tool row, or '' when the row does not say it failed. Shared by the repeat-failed
 * streak (#178) and #179's lastChiefToolError, for both result shapes the host stores: the bare tool output, and
 * the output wrapped as `<untrusted_tool_result source="…">notice… {json} [Tool loop warning…]</untrusted_tool_result>`.
 * Inside the wrapper (or the whole text) the first top-level JSON object whose `error` is a non-empty string gives
 * the message; else `is_error: true` / a failed `status` on the row or on the first JSON object gives `message` /
 * `detail` / the text. Text that merely contains the word "error" (grep output, file content) is no failure.
 */
export function toolFailureTextOf(row) {
  const content = row?.content
  const raw = (content && typeof content === 'object' && !Array.isArray(content) ? JSON.stringify(content) : textOf(content)).trim()
  // #201: an identity / scope refusal (ok: true, data.refused) still is a call that did not run.
  const refused = policyRefusalTextOf(content)
  if (refused) return refused
  const objects = topLevelJsonObjects(toolResultBody(raw))
  for (const o of objects) {
    if (typeof o.error === 'string' && o.error.trim()) return o.error.trim()
  }
  const obj = objects[0] || null
  const failed = row?.is_error === true || FAILED_STATUS.has(String(row?.status || '').toLowerCase())
    || (obj && FAILED_STATUS.has(String(obj.status || '').toLowerCase()))
  if (!failed) return ''
  const message = obj && (typeof obj.message === 'string' ? obj.message : (typeof obj.detail === 'string' ? obj.detail : ''))
  return String(message || raw || 'failed').trim()
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

/**
 * Hash of a tool call's arguments (string or object): key order and whitespace of JSON do not matter, a string
 * that is not JSON is hashed as it is. FNV-1a 32 bit, 8 hex characters (no imports: this file runs in the page too).
 */
export function toolArgsHash(args) {
  let text
  if (typeof args === 'string') {
    const t = args.trim()
    try { text = canonicalJson(JSON.parse(t || 'null')) } catch { text = t }
  } else {
    text = canonicalJson(args === undefined ? null : args)
  }
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/**
 * Inspect the running turn. Returns null, or { kind: 'repeat-failed-tool', tool, argsHash, count, message } for
 * the trailing run of failed results that all belong to one tool called with the same arguments, when it is at
 * least `minCount` long (default REPEAT_FAILED_TOOL_HINT_LIMIT, at least 1). Any result that is not a failure, or
 * a failure of another tool or of other arguments, starts the count again. `hashArgs` is replaceable for tests.
 * `excludeRefusals: true` (used for the stop) treats an exact #173 block row as a break, so #173's
 * refusedToolLoopStop / refusedToolStreakLimit alone decide on those.
 */
export function detectRepeatFailedToolStreak(messages, { minCount = REPEAT_FAILED_TOOL_HINT_LIMIT, hashArgs = toolArgsHash, excludeRefusals = false } = {}) {
  const need = Math.max(1, Math.floor(Number(minCount) || REPEAT_FAILED_TOOL_HINT_LIMIT))
  const turn = currentTurnMessages(messages)
  const calls = new Map()
  let key = ''
  let tool = ''
  let argsHash = ''
  let message = ''
  let count = 0
  for (const entry of turn) {
    const role = roleOf(entry)
    if (role === 'assistant') {
      for (const call of Array.isArray(entry?.tool_calls) ? entry.tool_calls : []) {
        const id = String(call?.id || call?.call_id || '')
        if (!id) continue
        calls.set(id, { name: String(call?.function?.name || call?.name || ''), args: call?.function?.arguments ?? call?.arguments ?? '' })
      }
      continue
    }
    if (role !== 'tool') continue
    const call = calls.get(String(entry?.tool_call_id || '')) || null
    const name = String(entry?.tool_name || entry?.name || call?.name || '')
    const failure = toolFailureTextOf(entry)
    // excludeRefusals (the stop): an exact #173 block `{"error": "<text>"}` belongs to #173's own count and limit.
    if (!name || !failure || (excludeRefusals && refusalTextOf(entry?.content))) { key = ''; count = 0; continue }
    const hash = String(hashArgs(call ? call.args : ''))
    const nextKey = `${name}\u0000${hash}`
    if (nextKey === key) count += 1
    else { key = nextKey; tool = name; argsHash = hash; count = 1 }
    message = failure
  }
  return count >= need ? { kind: 'repeat-failed-tool', tool, argsHash, count, message } : null
}

/** The hint the next Chief turn starts with after a repeat-failed-tool streak. */
export function formatRepeatFailedToolHint(verdict) {
  return `工具 ${verdict?.tool || '（未知）'} 用相同参数已连续失败 ${verdict?.count || REPEAT_FAILED_TOOL_HINT_LIMIT} 次，结果不会变；换参数、换工具或停下来问用户。`
}

/** The notice stored in the topic when a looping turn is stopped. */
export function formatLoopStopNotice(verdict) {
  if (verdict?.kind === 'repeat-failed-tool') {
    return `${LOOP_STOP_PREFIX}：工具 ${verdict.tool || '（未知）'} 用相同参数连续 ${verdict.count} 次失败，模型仍在重试同一调用，已停轮。相同的调用不会得到不同的结果；发「继续」可让总管换参数、换工具或先问你。`
  }
  if (verdict?.kind === 'refused-tool') {
    return `${LOOP_STOP_PREFIX}：工具 ${verdict.tool || '（未知）'} 连续 ${verdict.count} 次被拒绝执行，模型仍在重试同一调用，已停轮。被拒的工具不会因重试而放行；发「继续」可让总管换别的做法接着做。`
  }
  if (verdict?.kind === 'repeat-narration') {
    const one = String(verdict.sample || '').replace(/\s+/g, ' ').trim()
    const quoted = one.length > 40 ? `${one.slice(0, 40)}…` : one
    return `${LOOP_STOP_PREFIX}：同一句话连续出现 ${verdict.count} 次${quoted ? `（「${quoted}」）` : ''}，没有新进展。发「继续」可让总管接着做。`
  }
  return `${LOOP_STOP_PREFIX}：连续 ${verdict?.count || DESCRIBE_ONLY_LIMIT} 次只读取工具说明、没有实际执行。发「继续」可让总管接着做。`
}

export function isLoopStopNotice(text) {
  return String(text || '').startsWith(LOOP_STOP_PREFIX)
}

/**
 * Client side: the live stream delivers one growing text plus tool events. Each tool start closes a
 * "round" (the text written since the previous tool start + the tool that follows it), and the rounds
 * are judged with the same rule the server applies to the host transcript.
 */
export function createStreamLoopTracker() {
  return { rounds: [], textOffset: 0 }
}

export function observeStreamTool(tracker, fullText, toolName) {
  const text = String(fullText || '')
  const offset = Math.min(tracker.textOffset, text.length)
  tracker.rounds.push({
    role: 'assistant',
    content: text.slice(offset),
    tool_calls: [{ function: { name: String(toolName || '') } }],
  })
  tracker.textOffset = text.length
  if (tracker.rounds.length > 120) tracker.rounds.splice(0, tracker.rounds.length - 120)
  return detectChiefLoop(tracker.rounds)
}
