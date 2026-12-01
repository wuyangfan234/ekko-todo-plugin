import { mergeTopicMessagesWithSnapshot } from './pagination.js'
// Keeps the Chief's streamed answer on screen after a turn ends until the saved message list has it.
// Pure helpers (no React, no DOM beyond an injected storage) so `node --test` can cover them.

export const HELD_REPLY_STORAGE_KEY = 'ekko_todo_held_reply_v1'
export const HELD_REPLY_PENDING_AFTER_MS = 8000
export const HELD_REPLY_MAX_WAIT_MS = 90000
export const HELD_REPLY_MAX_RETRIES = 3
export const HELD_REPLY_MAX_AGE_MS = 24 * 60 * 60 * 1000
export const HELD_REPLY_MAX_TOPICS = 8
export const HELD_REPLY_MAX_CHARS = 60000
export const STREAM_DEBUG_FLAG = 'ekko_todo_debug_stream'
export const STREAM_DEBUG_MAX_ENTRIES = 200

const SINCE_SLACK_MS = 5000
// null = the start of the turn was not seen, so there is no boundary to compare host ids with.
const normalizeBoundary = value => (value == null || !Number.isFinite(Number(value)) ? null : Math.max(0, Number(value)))
const normalizeRetries = value => (value == null || !Number.isFinite(Number(value)) ? 0 : Math.max(0, Math.floor(Number(value))))

const TRAILING_ELLIPSIS_RE = /(?:\u2026|\.{3})+$/

/**
 * Strip markdown formatting syntax while keeping the underlying text, then collapse all whitespace.
 * Used as a resilient fallback when exact substring matching misses due to markdown normalization,
 * missing/extra spaces, or trailing ellipsis differences.
 */
export function normalizeForMatch(raw) {
  const s = String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/^[ \t]*```[^\n]*$/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm, '')
    .replace(/^[ \t]*(?:[-*_]){3,}[ \t]*$/gm, '')
    .replace(/(\*\*|__|~~)/g, '')
    .replace(/(^|[\s(（【「『《])[*_](?=\S)/g, '$1')
    .replace(/(?<=\S)[*_](?=[\s.,!?;:)\]}）】」』》。，！？；：]|$)/g, '')
  return s.replace(/\s+/g, '').trim()
}

/**
 * Build a normalized character string together with a map from each normalized index back to its
 * index in the original string, so locating a normalized match still advances the original cursor.
 */
function buildNormalizedIndex(raw) {
  const s = String(raw || '')
  const keep = new Uint8Array(s.length)
  keep.fill(1)
  const maskSpan = (start, end) => {
    for (let i = Math.max(0, start); i < Math.min(s.length, end); i += 1) keep[i] = 0
  }
  const maskRegex = (re, keepGroup = null) => {
    for (const m of s.matchAll(re)) {
      const idx = m.index ?? 0
      if (keepGroup == null) {
        maskSpan(idx, idx + m[0].length)
      } else {
        const inner = m[keepGroup] || ''
        const innerAt = m[0].indexOf(inner)
        if (innerAt >= 0) {
          maskSpan(idx, idx + innerAt)
          maskSpan(idx + innerAt + inner.length, idx + m[0].length)
        }
      }
    }
  }
  maskRegex(/^[ \t]*```[^\n]*$/gm)
  maskRegex(/!\[([^\]]*)\]\([^)]*\)/g, 1)
  maskRegex(/\[([^\]]+)\]\([^)]*\)/g, 1)
  maskRegex(/`([^`]*)`/g, 1)
  maskRegex(/^[ \t]*#{1,6}[ \t]+/gm)
  maskRegex(/^[ \t]*>[ \t]?/gm)
  maskRegex(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm)
  maskRegex(/^[ \t]*(?:[-*_]){3,}[ \t]*$/gm)
  maskRegex(/\*\*|__|~~/g)
  maskRegex(/(^|[\s(（【「『《])([*_])(?=\S)/g, 1)
  maskRegex(/(?<=\S)([*_])(?=[\s.,!?;:)\]}）】」』》。，！？；：]|$)/g)

  let norm = ''
  const origIdx = []
  for (let i = 0; i < s.length; i += 1) {
    if (!keep[i]) continue
    const ch = s[i]
    if (/\s/.test(ch)) continue
    norm += ch
    origIdx.push(i)
  }
  return { norm, origIdx }
}

const MIN_PREFIX_MATCH_CHARS = 8
const PREFIX_COVERAGE_RATIO = 0.8

function findSaved(text, saved, from, normIndex) {
  const { norm, origIdx } = normIndex
  let normFrom = 0
  while (normFrom < origIdx.length && origIdx[normFrom] < from) normFrom += 1
  const remNorm = normFrom < norm.length ? norm.slice(normFrom) : ''

  const exact = text.indexOf(saved, from)
  if (exact >= 0) {
    const end = exact + saved.length
    const tailAfter = text.slice(end)
    if (
      exact === from
      && saved.length >= MIN_PREFIX_MATCH_CHARS
      && tailAfter.trim().length > 0
      && !tailAfter.includes('\n')
    ) {
      const normMatched = normalizeForMatch(saved)
      if (remNorm.length > 0 && normMatched.length >= MIN_PREFIX_MATCH_CHARS && (normMatched.length / remNorm.length) >= PREFIX_COVERAGE_RATIO) {
        return { end: text.length }
      }
    }
    return { end }
  }

  const normSaved = normalizeForMatch(saved)
  if (!normSaved) return null
  if (normFrom >= norm.length) return { end: text.length }

  const hitPos = remNorm.indexOf(normSaved)
  if (hitPos >= 0) {
    const lastNormPos = normFrom + hitPos + normSaved.length - 1
    const end = origIdx[lastNormPos] + 1
    const tailAfter = text.slice(end)
    if (
      hitPos === 0
      && normSaved.length >= MIN_PREFIX_MATCH_CHARS
      && tailAfter.trim().length > 0
      && !tailAfter.includes('\n')
      && (normSaved.length / remNorm.length) >= PREFIX_COVERAGE_RATIO
    ) {
      return { end: text.length }
    }
    return { end }
  }

  // Host saved the streamed text plus an extra suffix (e.g. appended metadata or trailing punctuation).
  if (remNorm.length >= MIN_PREFIX_MATCH_CHARS && normSaved.startsWith(remNorm)) {
    return { end: text.length }
  }

  // Trailing ellipsis handling (regardless of length; no arbitrary 200-char threshold):
  // Only reached when verbatim/normalized match WITH the ellipsis failed, so a real interim note like
  // "稍等…" followed by more text in the stream already matched above and never swallows the rest.
  if (TRAILING_ELLIPSIS_RE.test(normSaved)) {
    const stem = normSaved.replace(TRAILING_ELLIPSIS_RE, '')
    if (stem) {
      if (stem === remNorm || remNorm.endsWith(stem)) {
        return { end: text.length }
      }
      if (stem.length >= MIN_PREFIX_MATCH_CHARS && remNorm.indexOf(stem) === 0) {
        return { end: text.length }
      }
      if (stem.length >= MIN_PREFIX_MATCH_CHARS && remNorm.indexOf(stem) > 0 && stem.length >= Math.min(24, Math.ceil(remNorm.length * 0.5))) {
        return { end: text.length }
      }
    }
  }

  // Prefix match: saved message covers the substantial prefix of the remaining stream (e.g. minor tail mismatch).
  if (
    normSaved.length >= MIN_PREFIX_MATCH_CHARS
    && remNorm.startsWith(normSaved)
    && (normSaved.length / remNorm.length) >= PREFIX_COVERAGE_RATIO
  ) {
    return { end: text.length }
  }

  return null
}

const hostIdNumber = msg => {
  const raw = String(msg?.hostMessageId || '')
  return /^\d+$/.test(raw) ? Number(raw) : 0
}

/**
 * The largest numeric host message id in a saved list (0 when there is none). Taken when a turn starts:
 * a saved message belongs to that turn only when its host id is larger.
 */
export function hostBoundaryOf(messages) {
  let max = 0
  for (const msg of Array.isArray(messages) ? messages : []) max = Math.max(max, hostIdNumber(msg))
  return max
}

function turnChiefMessages(messages, sinceTs = 0, hostBoundary = null) {
  const boundary = normalizeBoundary(hostBoundary)
  const out = []
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || msg.kind !== 'chief') continue
    const hostId = hostIdNumber(msg)
    if (boundary != null && hostId > 0) {
      if (hostId <= boundary) continue
    } else if (sinceTs > 0 && Number(msg.createdAt || 0) < sinceTs - SINCE_SLACK_MS) continue
    const saved = String(msg.text || '').trim()
    if (!saved) continue
    out.push(msg)
  }
  return out
}

/**
 * The part of the streamed text that is not in the saved list yet. The stream is one string for the whole
 * turn (interim notes followed by the final answer); the saved list has one Chief message per part. Each
 * saved Chief message from this turn is located in the stream, in order; what follows the last one found is
 * still unsaved. Returns '' when everything streamed has been saved.
 */
export function unsavedStreamTail(streamText, messages, sinceTs = 0, hostBoundary = null) {
  const text = String(streamText || '')
  if (!text.trim()) return ''
  const normIndex = buildNormalizedIndex(text)
  let cursor = 0
  // #182 B: [saved text, stream offset it was compared from] for the fallback below.
  const fallback = []
  let lastHit = null
  for (const msg of turnChiefMessages(messages, sinceTs, hostBoundary)) {
    const saved = String(msg.text || '').trim()
    const from = cursor
    const hit = findSaved(text, saved, cursor, normIndex)
    if (hit) {
      cursor = hit.end
      lastHit = [saved, from]
    } else fallback.push([saved, from])
  }
  const tail = text.slice(cursor).trim()
  if (!tail) return ''
  // #182 B: same-turn fallback. A Chief message of this turn counts as the saved copy of the rest of the stream
  // (from where it was looked for) when it is near-identical to it (sameTurnSavedMatch): any rule for a message
  // the strict match missed; only the 'prefix' rule (host clamp) for the last one it matched, since an interim
  // note followed by a short unsaved final reply is also "similar" to the whole rest (#139 A6).
  if (fallback.some(([saved, from]) => sameTurnSavedMatch(text.slice(from), saved))) return ''
  if (lastHit && sameTurnSavedMatch(text.slice(lastHit[1]), lastHit[0]) === 'prefix') return ''
  return tail
}

export const SAME_TURN_SIMILARITY_MIN = 0.9
export const SAME_TURN_PREFIX_MIN_CHARS = 400
// Rule 'prefix' needs evidence of truncation: the saved text reached the host clamp (MAX_TOPIC_MESSAGE_CHARS in
// src/server/diff-budget.mjs, raw characters), or it covers at least half of the stream.
export const SAME_TURN_CLAMP_CHARS = 20000
export const SAME_TURN_PREFIX_COVER_MIN = 0.5
export const SAME_TURN_LENGTH_RATIO_MIN = 0.9
export const SAME_TURN_EDGE_CHARS = 60

function bigramDice(a, b) {
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) return 0
  const counts = new Map()
  for (let i = 0; i < a.length - 1; i += 1) {
    const g = a.slice(i, i + 2)
    counts.set(g, (counts.get(g) || 0) + 1)
  }
  let common = 0
  for (let i = 0; i < b.length - 1; i += 1) {
    const g = b.slice(i, i + 2)
    const n = counts.get(g) || 0
    if (n > 0) {
      common += 1
      counts.set(g, n - 1)
    }
  }
  return (2 * common) / (a.length - 1 + b.length - 1)
}

/**
 * #182 B: does one saved Chief message of this turn stand for the streamed (unsaved) text although the strict
 * match missed it? Both are normalized first (normalizeForMatch: Markdown marks and all whitespace removed).
 * Returns the rule that matched, or '' for none:
 * - 'similar': character-bigram Dice similarity >= SAME_TURN_SIMILARITY_MIN (0.9);
 * - 'prefix': the saved text is a prefix of the streamed text, has >= SAME_TURN_PREFIX_MIN_CHARS (400) chars, and
 *   shows it was truncated: >= SAME_TURN_CLAMP_CHARS (20000) raw chars, or >= SAME_TURN_PREFIX_COVER_MIN (50%) of
 *   the normalized stream. A saved interim note followed by a long unsaved answer is a prefix too, but covers
 *   far less than half, so it does not match and the answer stays visible;
 * - 'head-tail': saved length >= 90% of the streamed length and the first and last SAME_TURN_EDGE_CHARS (60)
 *   chars are equal.
 * Only messages of the same turn are passed in, so a turn with no new Chief message never matches.
 */
export function sameTurnSavedMatch(streamText, savedText) {
  const stream = normalizeForMatch(streamText)
  const saved = normalizeForMatch(savedText)
  if (!stream || !saved) return ''
  if (bigramDice(stream, saved) >= SAME_TURN_SIMILARITY_MIN) return 'similar'
  const truncated = String(savedText || '').trim().length >= SAME_TURN_CLAMP_CHARS || saved.length >= stream.length * SAME_TURN_PREFIX_COVER_MIN
  if (saved.length >= SAME_TURN_PREFIX_MIN_CHARS && truncated && stream.startsWith(saved)) return 'prefix'
  if (saved.length >= stream.length * SAME_TURN_LENGTH_RATIO_MIN) {
    const n = Math.min(SAME_TURN_EDGE_CHARS, stream.length, saved.length)
    if (n >= SAME_TURN_EDGE_CHARS && stream.slice(0, n) === saved.slice(0, n) && stream.slice(-n) === saved.slice(-n)) return 'head-tail'
  }
  return ''
}

/**
 * Diagnose why a held reply has not converged against the saved list:
 * - 'missing-on-server': no new Chief message exists in the topic for this turn.
 * - 'text-mismatch': at least one new Chief message exists for this turn, but its text does not match.
 */
export function diagnoseHeldMismatch(held, messages) {
  const candidates = turnChiefMessages(messages, held?.startedAt || 0, normalizeBoundary(held?.hostBoundary))
  if (candidates.length === 0) {
    return {
      diagnosis: 'missing-on-server',
      reason: '服务端没有这条回复',
    }
  }
  return {
    diagnosis: 'text-mismatch',
    reason: '服务端已有新回复，但与当前流式文本对不上',
  }
}

/** What to keep when a turn ends: null when nothing was streamed or it is already saved. */
export function holdFinalReply({ topicId, streamText, startedAt = 0, hostBoundary = null, messages = [], now = Date.now() }) {
  if (!topicId) return null
  const boundary = normalizeBoundary(hostBoundary)
  const tail = unsavedStreamTail(streamText, messages, startedAt, boundary)
  if (!tail) return null
  return {
    topicId: String(topicId),
    text: String(streamText || '').slice(-HELD_REPLY_MAX_CHARS),
    startedAt: Number(startedAt) || 0,
    endedAt: now,
    hostBoundary: boundary,
  }
}

/**
 * View of a held reply against the current saved list:
 * - 'saved': saved list has it; remove held copy.
 * - 'syncing': within HELD_REPLY_PENDING_AFTER_MS (8s).
 * - 'pending': between 8s and HELD_REPLY_MAX_WAIT_MS (90s), with fewer than HELD_REPLY_MAX_RETRIES (3) failed manual syncs.
 * - 'unmatched': terminal state reached (>= 90s elapsed OR >= 3 failed manual syncs). Stops claiming auto-retry
 *   and reports the factual diagnosis ('missing-on-server' | 'text-mismatch') plus recovery actions.
 */
export function resolveHeldReply(held, messages, now = Date.now()) {
  if (!held || !held.text) return { text: '', status: 'saved' }
  const text = unsavedStreamTail(held.text, messages, held.startedAt, normalizeBoundary(held.hostBoundary))
  if (!text) return { text: '', status: 'saved' }
  const waited = now - Number(held.endedAt || 0)
  const failedSyncs = normalizeRetries(held.failedSyncs)
  if (waited >= HELD_REPLY_MAX_WAIT_MS || failedSyncs >= HELD_REPLY_MAX_RETRIES) {
    const diag = diagnoseHeldMismatch(held, messages)
    return {
      text,
      status: 'unmatched',
      diagnosis: diag.diagnosis,
      reason: diag.reason,
      failedSyncs,
      endedAt: Number(held.endedAt || 0),
    }
  }
  return { text, status: waited >= HELD_REPLY_PENDING_AFTER_MS ? 'pending' : 'syncing' }
}

export const HELD_SYNC_REASON_MAX_CHARS = 200
export const HELD_SYNC_SAVED_FLASH_MS = 1200

const clipReason = text => {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  return s.length > HELD_SYNC_REASON_MAX_CHARS ? `${s.slice(0, HELD_SYNC_REASON_MAX_CHARS - 1)}…` : s
}

/**
 * Result of one manual "sync now" for a held reply: { state: 'saved' | 'still-unsaved' | 'failed', reason }.
 */
export function heldSyncOutcome({ held, before = [], after = [], error = null, applied = true } = {}) {
  if (error != null) {
    const text = clipReason(error?.message || (typeof error === 'string' ? error : '') || String(error)) || 'unknown error'
    return { state: 'failed', reason: text }
  }
  const saved = !unsavedStreamTail(held?.text || '', after, held?.startedAt || 0, normalizeBoundary(held?.hostBoundary))
  if (!applied) {
    return { state: 'still-unsaved', reason: saved ? '服务端已有这条回复，但快照已过期，正在重新拉取' : '快照已过期，正在重新拉取' }
  }
  if (saved) return { state: 'saved', reason: '已写入对话记录' }
  const diag = diagnoseHeldMismatch(held, after)
  return { state: 'still-unsaved', reason: diag.reason }
}

/** The saved messages of one topic in a state snapshot ([] when absent). */
export function topicMessagesOf(snapshot, topicId) {
  const topic = Array.isArray(snapshot?.topics) ? snapshot.topics.find(t => t?.id === topicId) : null
  return Array.isArray(topic?.messages) ? topic.messages : []
}

/**
 * One manual sync of a held reply. `sync()` resolves to { applied, next, error } and must not throw;
 * `onState` gets { state: 'saving' } first and the judged outcome last. Returns the outcome.
 */
export async function runHeldSync({ held, before = [], sync, onState = () => {} }) {
  onState({ state: 'saving', reason: '' })
  let res
  try {
    res = await sync()
  } catch (error) {
    res = { applied: false, next: null, error }
  }
  // #154: an idle topic may come back with messages: []; judge on what the page already had plus the new tail.
  const after = mergeTopicMessagesWithSnapshot(before, topicMessagesOf(res?.next, held?.topicId))
  const outcome = heldSyncOutcome({ held, before, after, error: res?.error ?? null, applied: res?.applied !== false })
  onState(outcome)
  return outcome
}

// #182 A: automatic re-sync times (ms after the turn ended) while a reply is held. The last one lands just
// before HELD_REPLY_MAX_WAIT_MS (90 s). The legacy table (plugin config heldReplyRetrySchedule: false) only
// asked twice, so a reply saved after 6 s stayed on "还在同步" until the user pressed 立即同步.
export const HELD_REPLY_RETRY_SCHEDULE_MS = Object.freeze([2500, 6000, 10000, 15000, 22000, 30000, 40000, 55000, 70000, 85000])
export const HELD_REPLY_LEGACY_RETRY_SCHEDULE_MS = Object.freeze([2500, 6000])

/** The retry table in force: the backoff table unless the switch is explicitly false. */
export function heldRetrySchedule(enabled = true) {
  return enabled === false ? HELD_REPLY_LEGACY_RETRY_SCHEDULE_MS : HELD_REPLY_RETRY_SCHEDULE_MS
}

/**
 * #182 A: re-sync a held reply on `schedule` (ms after held.endedAt; slots already passed are skipped) until the
 * saved list has it. One attempt at a time: `sync()` resolves to { applied, next, error } and must not throw.
 * An attempt counts as saved only when the snapshot was applied (applied !== false, no error) and the held text
 * has no unsaved tail against `getMessages()` merged with the snapshot's messages; anything else is unresolved
 * and the next slot runs. `trace(event, data)` gets 'held.retry' before and 'held.retry.result' after each
 * attempt. Returns { stop(), attempts() }; stop() cancels the pending timer and ignores an in-flight result.
 */
export function startHeldAutoRetry({
  held,
  schedule = HELD_REPLY_RETRY_SCHEDULE_MS,
  sync,
  getMessages = () => [],
  trace = () => {},
  onSaved = () => {},
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = id => clearTimeout(id),
  now = () => Date.now(),
}) {
  let stopped = false
  let timer = null
  let attempts = 0
  const endedAt = Number(held?.endedAt || 0)
  const slots = (Array.isArray(schedule) ? schedule : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b)
  let next = 0
  const base = { topicId: held?.topicId || '', streamChars: String(held?.text || '').length }
  const arm = () => {
    if (stopped) return
    const waited = now() - endedAt
    while (next < slots.length && slots[next] <= waited) next += 1
    if (next >= slots.length) return
    const at = slots[next]
    next += 1
    timer = setTimer(fire, Math.max(0, at - waited))
  }
  const fire = async () => {
    timer = null
    if (stopped) return
    attempts += 1
    trace('held.retry', { ...base, attempt: attempts, source: 'auto', waitedMs: now() - endedAt })
    let res
    try {
      res = await sync()
    } catch (error) {
      res = { applied: false, next: null, error }
    }
    if (stopped) return
    const applied = res?.applied !== false && res?.error == null
    const after = mergeTopicMessagesWithSnapshot(getMessages() || [], topicMessagesOf(res?.next, held?.topicId))
    const savedHit = applied && !unsavedStreamTail(held?.text || '', after, held?.startedAt || 0, normalizeBoundary(held?.hostBoundary))
    trace('held.retry.result', { ...base, attempt: attempts, source: 'auto', applied, savedHit, waitedMs: now() - endedAt })
    if (savedHit) {
      stopped = true
      onSaved()
      return
    }
    arm()
  }
  arm()
  return {
    stop() {
      stopped = true
      if (timer != null) clearTimer(timer)
      timer = null
    },
    attempts: () => attempts,
  }
}

export const HELD_TRACE_MAX_ENTRIES = 50
export const HELD_TRACE_EVENTS = Object.freeze(['turn.end', 'held.pending', 'held.retry', 'held.retry.result', 'held.unmatched', 'held.cleared'])

/**
 * #182 C: one held-reply trace entry (the fields of the heldReplyTraceEntry contract model, nothing else; never
 * any message text). Returns null for an event outside HELD_TRACE_EVENTS.
 */
export function heldTraceEntry(event, data = {}, at = Date.now()) {
  const name = String(event || '')
  if (!HELD_TRACE_EVENTS.includes(name)) return null
  const int = v => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0)
  const entry = { at: int(at), event: name, topicId: String(data.topicId || '').slice(0, 120), streamChars: int(data.streamChars), waitedMs: int(data.waitedMs) }
  if (typeof data.savedHit === 'boolean') entry.savedHit = data.savedHit
  if (typeof data.applied === 'boolean') entry.applied = data.applied
  if (data.attempt != null) entry.attempt = int(data.attempt)
  if (data.source === 'auto' || data.source === 'manual') entry.source = data.source
  return entry
}

/**
 * #182 C: always-on in-memory ring buffer (newest HELD_TRACE_MAX_ENTRIES) of held-reply events, independent of
 * the STREAM_DEBUG_FLAG switch. `record` returns the stored entry (or null); `snapshot()` returns a copy.
 */
export function createHeldReplyTrace(sink = null, max = HELD_TRACE_MAX_ENTRIES) {
  const log = Array.isArray(sink) ? sink : []
  const record = (event, data = {}) => {
    const entry = heldTraceEntry(event, data)
    if (!entry) return null
    log.push(entry)
    if (log.length > max) log.splice(0, log.length - max)
    return entry
  }
  return { record, snapshot: () => log.map(e => ({ ...e })), log }
}

function readAll(storage) {
  try {
    const raw = storage?.getItem?.(HELD_REPLY_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeAll(storage, all) {
  try {
    const keys = Object.keys(all)
    if (!keys.length) storage?.removeItem?.(HELD_REPLY_STORAGE_KEY)
    else storage?.setItem?.(HELD_REPLY_STORAGE_KEY, JSON.stringify(all))
  } catch {
    // storage full or unavailable: the reply stays in memory for this page only
  }
}

/** Held replies survive a page reload: one entry per topic, newest HELD_REPLY_MAX_TOPICS topics kept. */
export function saveHeldReply(storage, held) {
  if (!held?.topicId) return
  const all = readAll(storage)
  const failedSyncs = normalizeRetries(held.failedSyncs)
  all[held.topicId] = {
    text: String(held.text || '').slice(-HELD_REPLY_MAX_CHARS),
    startedAt: Number(held.startedAt) || 0,
    endedAt: Number(held.endedAt) || 0,
    hostBoundary: normalizeBoundary(held.hostBoundary),
    ...(failedSyncs > 0 ? { failedSyncs } : {}),
  }
  const ordered = Object.entries(all).sort((a, b) => Number(b[1]?.endedAt || 0) - Number(a[1]?.endedAt || 0))
  writeAll(storage, Object.fromEntries(ordered.slice(0, HELD_REPLY_MAX_TOPICS)))
}

export function loadHeldReply(storage, topicId, now = Date.now()) {
  if (!topicId) return null
  const entry = readAll(storage)[topicId]
  if (!entry || typeof entry.text !== 'string' || !entry.text) return null
  if (now - Number(entry.endedAt || 0) > HELD_REPLY_MAX_AGE_MS) {
    clearHeldReply(storage, topicId)
    return null
  }
  const failedSyncs = normalizeRetries(entry.failedSyncs)
  return {
    topicId: String(topicId),
    text: entry.text,
    startedAt: Number(entry.startedAt) || 0,
    endedAt: Number(entry.endedAt) || 0,
    hostBoundary: normalizeBoundary(entry.hostBoundary),
    ...(failedSyncs > 0 ? { failedSyncs } : {}),
  }
}

export function clearHeldReply(storage, topicId) {
  const all = readAll(storage)
  if (!(topicId in all)) return
  delete all[topicId]
  writeAll(storage, all)
}

/**
 * Developer switch: `localStorage.setItem('ekko_todo_debug_stream', '1')` turns on a trace of the streamed
 * text length, whether the saved list had the reply, and when the streamed copy was removed. Entries go to
 * `window.__ekkoStreamLog` (newest STREAM_DEBUG_MAX_ENTRIES kept) and to `console.debug`. Off by default.
 */
export function createStreamDebug(storage, sink = null, consoleLike = null) {
  const log = Array.isArray(sink) ? sink : []
  const enabled = () => {
    try { return storage?.getItem?.(STREAM_DEBUG_FLAG) === '1' } catch { return false }
  }
  const record = (event, data = {}) => {
    if (!enabled()) return false
    log.push({ at: Date.now(), event: String(event), ...data })
    if (log.length > STREAM_DEBUG_MAX_ENTRIES) log.splice(0, log.length - STREAM_DEBUG_MAX_ENTRIES)
    try { consoleLike?.debug?.('[ekko-todo stream]', event, data) } catch {}
    return true
  }
  return { record, enabled, log }
}
