// #215: 「记忆已更新」. When a memory is added or changed by someone other than this page (the Chief through MCP
// manage_memory, another window), the page says so once. A save / delete started from this page within the last
// LOCAL_MEMORY_WRITE_WINDOW_MS keeps its own 「记忆已保存」 toast and is not announced again.
import { MEMORY_SCOPE_LABEL } from './utils.js'

export const LOCAL_MEMORY_WRITE_WINDOW_MS = 2000
export const MEMORY_BADGE_WINDOW_MS = 10 * 60 * 1000

/** One string that changes whenever a memory is added, removed, edited or switched on / off. */
export function memorySignature(memories) {
  return (Array.isArray(memories) ? memories : []).map(m => `${m.id}:${m.updatedAt}:${m.enabled ? 1 : 0}`).join('|')
}

/**
 * Compares the memories of two snapshots. prev = null is the first real snapshot (baseline, nothing announced).
 * Returns { signature, changed, suppressed }: changed = memories of `next` that are new or whose updatedAt /
 * enabled differ from `prev` (removals are not announced); suppressed = a local save / delete happened within
 * windowMs of `now`, so nothing is announced.
 */
export function diffMemoryUpdates(prev, next, { now = Date.now(), localWriteAt = 0, windowMs = LOCAL_MEMORY_WRITE_WINDOW_MS } = {}) {
  const list = Array.isArray(next) ? next : []
  const signature = memorySignature(list)
  if (!Array.isArray(prev)) return { signature, changed: [], suppressed: false }
  if (memorySignature(prev) === signature) return { signature, changed: [], suppressed: false }
  const before = new Map(prev.map(m => [m.id, m]))
  const changed = list.filter(m => {
    const old = before.get(m.id)
    return !old || old.updatedAt !== m.updatedAt || Boolean(old.enabled) !== Boolean(m.enabled)
  })
  const suppressed = localWriteAt > 0 && now - localWriteAt >= 0 && now - localWriteAt <= windowMs
  return { signature, changed: suppressed ? [] : changed, suppressed }
}

/** Toast title: one memory → 记忆已更新：<标题>（<范围>）; several → 记忆已更新：N 条. */
export function memoryNoticeTitle(changed) {
  const list = Array.isArray(changed) ? changed : []
  if (list.length === 0) return ''
  if (list.length > 1) return `记忆已更新：${list.length} 条`
  const m = list[0]
  const scope = MEMORY_SCOPE_LABEL[m.scope] || MEMORY_SCOPE_LABEL.chief
  return `记忆已更新：${String(m.title || '').trim() || '未命名记忆'}（${scope}）`
}

/** Ids from `recent` ({ id: updatedAtSeenMs }) still inside the badge window at `now`. */
export function recentMemoryIds(recent, now = Date.now(), windowMs = MEMORY_BADGE_WINDOW_MS) {
  return Object.entries(recent || {}).filter(([, ts]) => now - Number(ts) <= windowMs).map(([id]) => id)
}

// Fields of saveMemoryInput (additionalProperties: false). The settings list passes whole snapshot rows
// ({ ...mem, enabled }) that also carry createdAt / updatedAt; sent as they are, the contract refused the pin,
// on/off switch and edit of every existing memory ("saveMemoryInput: unknown property createdAt").
const SAVE_MEMORY_FIELDS = ['id', 'scope', 'scopeId', 'category', 'title', 'content', 'pinned', 'enabled', 'source']

/** The save-memory input for a memory row or draft: only the declared fields, undefined ones left out. */
export function saveMemoryPayload(input) {
  const out = {}
  for (const key of SAVE_MEMORY_FIELDS) if (input && input[key] !== undefined) out[key] = input[key]
  return out
}
