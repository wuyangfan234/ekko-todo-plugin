// #215: pure helpers of the library view (档案). Kept apart from the component so they are unit-tested directly.
import { LIBRARY_GROUPS, shanghaiDayGroup } from '../shared/shanghai-time.mjs'

export const LIBRARY_PAGE_SIZE = 50
export const LIBRARY_SEARCH_DEBOUNCE_MS = 300
export const LIBRARY_KIND_LABEL = { plan: '方案', deliverable: '交付', report: '收尾报告', review: '审查', draft: '未交付草稿' }
// Type filter of the list, in display order.
export const LIBRARY_KIND_FILTERS = [['all', '全部'], ['plan', '方案'], ['deliverable', '交付'], ['report', '收尾报告'], ['review', '审查'], ['draft', '草稿']]
// A document whose text has at least this many non-blank characters gets a table of contents (h1–h3).
export const LIBRARY_TOC_MIN_CHARS = 3000
// How long a code block's copy button says 已复制.
export const CODE_COPIED_MS = 1500
export const LIBRARY_EMPTY_TEXT = '还没有归档的文档：Agent 交付方案或文档后会出现在这里'

/** Items (already newest first) split into the non-empty groups 今天 / 昨天 / 本周 / 本月 / 更早, in that order. */
export function groupDocuments(items, nowMs = Date.now()) {
  const buckets = new Map(LIBRARY_GROUPS.map(g => [g.id, []]))
  for (const item of Array.isArray(items) ? items : []) buckets.get(shanghaiDayGroup(item.updatedAt, nowMs)).push(item)
  return LIBRARY_GROUPS.map(g => ({ ...g, items: buckets.get(g.id) })).filter(g => g.items.length > 0)
}

/** 980 字 / 1.2 万字. */
export function formatDocChars(n) {
  const v = Math.max(0, Number(n) || 0)
  return v < 10_000 ? `${v} 字` : `${(v / 10_000).toFixed(1)} 万字`
}

/** list-documents input for the current filters; empty fields are omitted (never undefined). */
export function libraryQueryInput({ query = '', kind = 'all', projectId = '', before = 0, beforeId = '', limit = LIBRARY_PAGE_SIZE } = {}) {
  const q = String(query || '').trim()
  return {
    ...(q ? { query: q.slice(0, 200) } : {}),
    ...(LIBRARY_KIND_FILTERS.some(([k]) => k === kind && k !== 'all') ? { kind } : {}),
    ...(projectId ? { projectId } : {}),
    ...(before > 0 ? { before } : {}),
    ...(before > 0 && beforeId ? { beforeId } : {}),
    limit,
  }
}

/** Appends a page to the loaded items, dropping ids already shown (a document updated between two pages). */
export function mergeDocumentPage(items, page) {
  const seen = new Set((items || []).map(i => i.id))
  return [...(items || []), ...((page?.items) || []).filter(i => !seen.has(i.id))]
}

/** True when the text is long enough for a table of contents. */
export function wantsToc(text) {
  return String(text || '').replace(/\s+/g, '').length >= LIBRARY_TOC_MIN_CHARS
}

/**
 * Anchor ids for headings, in document order: `doc-h-<slug>` (letters, digits and CJK kept, the rest becomes -),
 * a repeated slug gets -2, -3…; an empty one becomes doc-h-<n>.
 */
export function headingIds(texts) {
  const seen = new Map()
  return (texts || []).map((t, i) => {
    const base = String(t || '').toLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || String(i + 1)
    const n = (seen.get(base) || 0) + 1
    seen.set(base, n)
    return `doc-h-${base}${n > 1 ? `-${n}` : ''}`
  })
}
