// Adaptive host reader and byte-budget helpers for get-session-trace (#137).
// Studio enforces a hard 2,000,000-byte JSON limit on every host API call and plugin RPC return.
// Active Chief sessions routinely exceed 2 MB at limit=400 (or even on a single giant tool row),
// so trace loading reads paginated windows, bisects page size on size-limit rejections, skips any
// single >2 MB row instead of blanking the whole session, and distinguishes 404 from empty history.

import { extractHostList } from './host-compat.mjs'

export const TRACE_INITIAL_PAGE_ROWS = 60
export const TRACE_MAX_PAGE_REQUESTS = 24
export const TRACE_MAX_OMITTED_OVERSIZED = 8
export const TRACE_RPC_BUDGET_BYTES = 1_500_000
export const TRACE_MAX_SESSIONS = 1000

const NOT_FOUND_RE = /\b404\b|(?:session|conversation)\s+not\s+found/i
const SIZE_LIMIT_RE = /2[_,]?000[_,]?000|size\s+limit|too\s+large|exceeds?.*(?:limit|bytes?|size)|payload.*large|max.*bytes?|body.*limit|response.*large/i

export function isHostNotFoundError(err) {
  if (!err) return false
  const status = Number(err?.status ?? err?.statusCode ?? err?.response?.status ?? 0)
  if (status === 404) return true
  return NOT_FOUND_RE.test(String(err?.message || err))
}

export function isHostSizeLimitError(err) {
  if (!err) return false
  const status = Number(err?.status ?? err?.statusCode ?? err?.response?.status ?? 0)
  if (status === 413) return true
  const msg = String(err?.message || err)
  if (SIZE_LIMIT_RE.test(msg)) return true
  // Uncoded / non-HTTP SDK serialization limit rejection
  if (!status && /limit|bytes?|size/i.test(msg) && !/timeout|abort|network|connect/i.test(msg)) return true
  return false
}

function mergeSessionMeta(primary, secondary) {
  const out = {}
  for (const src of [secondary, primary]) {
    if (!src || typeof src !== 'object') continue
    for (const [k, v] of Object.entries(src)) {
      if (k === 'messages') continue
      if (v === undefined || v === null || v === '') continue
      if (typeof v === 'number' && v === 0 && out[k]) continue
      out[k] = v
    }
  }
  return out
}

/**
 * Load recent messages and session metadata from host.sessions without tripping the 2 MB cap.
 * Returns { hostStatus: 'ok'|'not_found'|'error', sessionMeta, messages, total, omittedOversizedCount, requests, errorMessage }.
 */
export async function fetchHostSessionTracePages(
  hostSessions,
  sessionId,
  {
    limit = 400,
    initialPageSize = TRACE_INITIAL_PAGE_ROWS,
    maxRequests = TRACE_MAX_PAGE_REQUESTS,
    maxOmittedOversized = TRACE_MAX_OMITTED_OVERSIZED,
  } = {},
) {
  const target = Math.max(20, Math.min(1000, Number(limit) || 400))
  const startPage = Math.max(1, Math.min(target, Number(initialPageSize) || TRACE_INITIAL_PAGE_ROWS))
  let pageSize = startPage
  let offset = 0
  let collected = 0
  let requests = 0
  let total = 0
  let omittedOversizedCount = 0
  let sessionMeta = null
  let gotAnySuccess = false
  let sawNotFound = false
  let lastError = ''
  const pages = []

  const hasMessages = typeof hostSessions?.messages === 'function'
  const hasGet = typeof hostSessions?.get === 'function'
  if (!hasMessages && !hasGet) {
    return {
      hostStatus: 'unsupported',
      sessionMeta: {},
      messages: [],
      total: 0,
      omittedOversizedCount: 0,
      requests: 0,
      errorMessage: '当前宿主不提供会话记录读取接口',
    }
  }

  if (hasMessages) {
    while (collected < target && requests < maxRequests) {
      const reqLimit = Math.max(1, Math.min(pageSize, target - collected))
      const query = offset > 0 ? { limit: reqLimit, offset } : { limit: reqLimit }
      requests += 1
      let res
      try {
        res = await hostSessions.messages(sessionId, query)
      } catch (err) {
        lastError = String(err?.message || err || '')
        if (isHostNotFoundError(err)) {
          sawNotFound = true
          break
        }
        if (isHostSizeLimitError(err)) {
          if (reqLimit > 1) {
            pageSize = Math.max(1, Math.floor(reqLimit / 2))
            continue
          }
          // Even a single message exceeded the 2 MB host cap: skip this row and continue reading older ones.
          omittedOversizedCount += 1
          offset += 1
          pageSize = Math.min(startPage, 16)
          if (omittedOversizedCount >= maxOmittedOversized) break
          if (total > 0 && offset >= total) break
          continue
        }
        break
      }

      if (res == null) {
        if (!gotAnySuccess) sawNotFound = true
        break
      }
      gotAnySuccess = true
      if (res?.session && typeof res.session === 'object') {
        sessionMeta = mergeSessionMeta(res.session, sessionMeta)
      }
      const page = extractHostList(res, ['messages', 'items', 'data'])
      const reportedTotal = Number(res?.total || res?.session?.message_count || 0)
      if (reportedTotal > total) total = reportedTotal
      if (page.length > 0) {
        pages.unshift(page)
        collected += page.length
        offset += page.length
      }
      if (!page.length || res?.hasMore !== true) break
      // Ramp page size back up after passing an oversized region so remaining pages stay fast.
      pageSize = Math.min(startPage, Math.max(reqLimit * 2, 10))
    }
  }

  // Only fetch sessions.get when it won't blow up (small session needing extra metadata like provider/end_reason)
  // or when messages() did not succeed (fallback / 404 confirmation).
  let detailMeta = null
  let detailMessages = []
  let detailSucceeded = false
  const needDetail = !sawNotFound && (
    !gotAnySuccess
    || ((!sessionMeta?.model || !sessionMeta?.provider) && (total <= 120 || collected <= 120))
  )
  if (needDetail && typeof hostSessions?.get === 'function') {
    try {
      const detail = await hostSessions.get(sessionId)
      if (detail && typeof detail === 'object') {
        detailSucceeded = true
        const inner = detail.session && typeof detail.session === 'object' ? detail.session : detail
        detailMeta = inner
        if (Array.isArray(detail.messages)) detailMessages = detail.messages
        else if (Array.isArray(inner.messages)) detailMessages = inner.messages
      } else if (!gotAnySuccess) {
        sawNotFound = true
      }
    } catch (err) {
      lastError = lastError || String(err?.message || err || '')
      if (!gotAnySuccess && isHostNotFoundError(err)) sawNotFound = true
    }
  }

  // Merge pages oldest -> newest, deduplicating by message id in case live messages arrived mid-paging.
  const rawList = pages.length ? pages.flat() : detailMessages
  const seenIds = new Set()
  const messages = []
  for (const m of rawList) {
    if (!m || typeof m !== 'object') continue
    if (m.id !== undefined && m.id !== null && m.id !== '') {
      const key = String(m.id)
      if (seenIds.has(key)) continue
      seenIds.add(key)
    }
    messages.push(m)
  }

  const mergedMeta = mergeSessionMeta(detailMeta, sessionMeta)
  let hostStatus = 'ok'
  if (!gotAnySuccess && !detailSucceeded) {
    if (sawNotFound) hostStatus = 'not_found'
    else if (omittedOversizedCount > 0) hostStatus = 'ok'
    else hostStatus = 'error'
  }

  return {
    hostStatus,
    sessionMeta: mergedMeta,
    messages,
    total: Math.max(total, Number(mergedMeta.message_count || 0), messages.length),
    omittedOversizedCount,
    requests,
    errorMessage: hostStatus === 'ok' ? '' : lastError,
  }
}

/**
 * Pick the most relevant live fallback session to jump to when the selected session is missing on host.
 */
export function pickFallbackTraceSession(sessions, owned, currentTopicChiefSessionId = '') {
  if (!Array.isArray(sessions) || !owned) return ''
  const others = sessions.filter(s => s && s.sessionId && s.sessionId !== owned.sessionId)
  if (!others.length) return ''
  if (currentTopicChiefSessionId && currentTopicChiefSessionId !== owned.sessionId) {
    if (others.some(s => s.sessionId === currentTopicChiefSessionId)) return currentTopicChiefSessionId
  }
  if (owned.topicId) {
    const sameTopic = others.find(s => s.topicId === owned.topicId)
    if (sameTopic) return sameTopic.sessionId
  }
  if (owned.projectId) {
    const sameProjectChief = others.find(s => s.projectId === owned.projectId && s.kind === 'chief')
    if (sameProjectChief) return sameProjectChief.sessionId
    const sameProject = others.find(s => s.projectId === owned.projectId)
    if (sameProject) return sameProject.sessionId
  }
  const sameKind = others.find(s => s.kind === owned.kind)
  if (sameKind) return sameKind.sessionId
  return others[0].sessionId
}

/**
 * Aggregate unique per-run usage attached to paginated messages when session-level totals are 0.
 */
export function aggregateMessageRunUsage(messages) {
  const byRun = new Map()
  for (const m of messages || []) {
    const u = m?.run_usage
    if (!u || typeof u !== 'object') continue
    const key = String(u.runId || u.run_id || m.run_marker || m.id || '')
    if (!key) continue
    const prev = byRun.get(key)
    const inTok = Number(u.inputTokens ?? u.input_tokens ?? 0) || 0
    const outTok = Number(u.outputTokens ?? u.output_tokens ?? 0) || 0
    const cacheTok = Number(u.cacheReadTokens ?? u.cache_read_tokens ?? 0) || 0
    const cost = Number(u.costUsd ?? u.cost_usd ?? 0) || 0
    if (!prev || (inTok + outTok) >= (prev.inTok + prev.outTok)) {
      byRun.set(key, { inTok, outTok, cacheTok, cost })
    }
  }
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let costUsd = 0
  for (const v of byRun.values()) {
    inputTokens += v.inTok
    outputTokens += v.outTok
    cacheReadTokens += v.cacheTok
    costUsd += v.cost
  }
  return { inputTokens, outputTokens, cacheReadTokens, costUsd }
}

function shrinkClip(clip, maxChars) {
  if (!clip || typeof clip !== 'object' || typeof clip.text !== 'string') return clip
  if (clip.text.length <= maxChars) return clip
  return { text: clip.text.slice(0, maxChars), truncated: true, length: Number(clip.length || clip.text.length) }
}

/**
 * Keep the get-session-trace RPC payload comfortably under Studio's 2,000,000-byte JSON limit.
 */
export function fitSessionTraceBudget(payload, maxBytes = TRACE_RPC_BUDGET_BYTES) {
  const measure = obj => Buffer.byteLength(JSON.stringify(obj), 'utf8')
  if (measure(payload) <= maxBytes) return payload
  const trace = payload?.trace
  if (!trace || !Array.isArray(trace.steps) || !trace.steps.length) return payload

  // Stage 1: tighten older steps (keep newest 40 intact)
  const keepFull = 40
  const steps = trace.steps.map((st, idx) => {
    if (idx >= trace.steps.length - keepFull) return st
    const next = { ...st }
    if (next.text) next.text = shrinkClip(next.text, 1500)
    if (next.args) next.args = shrinkClip(next.args, 1000)
    if (next.result) next.result = shrinkClip(next.result, 1500)
    return next
  })
  let candidate = { ...payload, trace: { ...trace, steps, truncated: true } }
  if (measure(candidate) <= maxBytes) return candidate

  // Stage 2: tighten all steps
  const tightSteps = steps.map(st => {
    const next = { ...st }
    if (next.text) next.text = shrinkClip(next.text, 2000)
    if (next.args) next.args = shrinkClip(next.args, 1000)
    if (next.result) next.result = shrinkClip(next.result, 1500)
    return next
  })
  candidate = { ...payload, trace: { ...trace, steps: tightSteps, truncated: true } }
  if (measure(candidate) <= maxBytes) return candidate

  // Stage 3: drop oldest steps until within budget
  let lo = 0
  let hi = tightSteps.length - 1
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    const testPayload = { ...payload, trace: { ...trace, steps: tightSteps.slice(mid), truncated: true } }
    if (measure(testPayload) <= maxBytes) hi = mid
    else lo = mid + 1
  }
  return { ...payload, trace: { ...trace, steps: tightSteps.slice(lo), truncated: true } }
}
