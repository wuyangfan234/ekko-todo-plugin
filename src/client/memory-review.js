// #240: review state of the memory library (待审 / 已驳回 badges, status filter, 批准 / 驳回 buttons).
// Rows come from the board snapshot (buildMemoriesView lists every status); `status` is 'approved' | 'pending' |
// 'rejected' (#236), a row without it is approved. Only approved + enabled rows enter the prompt (#239).

export const MEMORY_REVIEW_STATUSES = ['approved', 'rejected']

/** Badge text per status; approved has none (the normal state takes no space). */
export const MEMORY_STATUS_BADGE = { pending: '待审', rejected: '已驳回' }

export const MEMORY_STATUS_FILTERS = [
  ['all', '全部'],
  ['pending', '待审'],
  ['rejected', '已驳回'],
]

export function memoryStatusOf(mem) {
  const s = mem && mem.status
  return s === 'pending' || s === 'rejected' ? s : 'approved'
}

/** Counts per filter over `list` (the rows left after the scope and search filters). */
export function memoryStatusCounts(list) {
  const out = { all: 0, pending: 0, rejected: 0 }
  for (const mem of list || []) {
    out.all += 1
    const s = memoryStatusOf(mem)
    if (s === 'pending' || s === 'rejected') out[s] += 1
  }
  return out
}

/** Rows of one filter; in 全部 the pending rows come first (original order kept inside each group). */
export function filterMemoriesByStatus(list, filter) {
  const rows = list || []
  if (filter === 'pending' || filter === 'rejected') return rows.filter(m => memoryStatusOf(m) === filter)
  return [...rows.filter(m => memoryStatusOf(m) === 'pending'), ...rows.filter(m => memoryStatusOf(m) !== 'pending')]
}

/** The card a memory came from as `#N`, or '' when it has none / the card is not on the board. */
export function memorySourceCardLabel(mem, todos) {
  const id = String((mem && mem.sourceTodoId) || '')
  if (!id) return ''
  const card = (todos || []).find(t => t && t.id === id)
  return card && card.number ? `#${card.number}` : ''
}

/** What the status means, shown under a pending or rejected row; '' for approved. */
export function memoryStatusNote(mem, todos) {
  const s = memoryStatusOf(mem)
  if (s === 'pending') {
    const card = memorySourceCardLabel(mem, todos)
    const where = card ? `在卡片 ${card} 里` : ''
    return `待审：由执行 Agent ${where}写入，经审查或总管批准后才进入提示词；也可以在这里直接批准或驳回。`
  }
  if (s === 'rejected') return '已驳回：原文保留，不会进入提示词。'
  return ''
}

/** save-memory input of a review decision: only { id, status }, so the stored text, scope and switches stay. */
export function memoryReviewPayload(id, status) {
  if (!MEMORY_REVIEW_STATUSES.includes(status)) throw new Error(`未知的审核结果：${status}`)
  const memId = String(id || '').trim()
  if (!memId) throw new Error('缺少记忆 ID')
  return { id: memId, status }
}

/**
 * Row feedback after a review call, judged on the snapshot the server returned (never on local state):
 * { ok, text }. `next` null = the call did not complete (error already shown, or the page was busy).
 */
export function memoryReviewOutcome(next, id, status, title = '') {
  const name = String(title || '').trim() || id
  if (!next || !Array.isArray(next.memories)) return { ok: false, text: `「${name}」没有写入：请求未完成，请重试。` }
  const row = next.memories.find(m => m && m.id === id)
  if (!row) return { ok: false, text: `「${name}」没有写入：服务端已找不到这条记忆。` }
  const now = memoryStatusOf(row)
  if (now !== status) return { ok: false, text: `「${name}」没有写入：服务端当前状态为「${MEMORY_STATUS_BADGE[now] || '正常'}」。` }
  if (status === 'approved') {
    return { ok: true, text: row.enabled === false ? `已批准「${name}」：开关处于关闭，打开后才进入提示词。` : `已批准「${name}」：下一轮起进入提示词。` }
  }
  return { ok: true, text: `已驳回「${name}」：保留在「已驳回」里，不会进入提示词。` }
}
