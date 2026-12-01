/**
 * #192: the acceptance checklist of a card and the Chief's item-by-item check of it.
 *
 * - `evidence.acceptance` (string[], 1-8 items): what must be true for the card to count as done,
 *   written when the card is created (create_todo) or later (update_todo).
 * - `evidence.acceptanceMissing` (true): an AUTO-topic card the Chief created without a checklist.
 * - `evidence.acceptanceResults`: the latest check, `{ at, by, total, passed, items: [{ item, text, result, evidence }] }`.
 *
 * Pure functions only; the orchestrator decides when they apply and writes the card.
 */

export const ACCEPTANCE_LIMITS = Object.freeze({
  maxItems: 8,
  minItemChars: 4,
  maxItemChars: 300,
  maxEvidenceChars: 1000,
  timelineEvidenceChars: 120,
})

/**
 * Normalize a checklist: trim, drop duplicates (after trimming). Throws a Chinese message for a list
 * that is not an array of strings, an item shorter than 4 or longer than 300 characters, or more than 8 items.
 * An empty array (or one with only blank items) returns [].
 */
export function normalizeAcceptance(list) {
  if (list === undefined || list === null) return []
  if (!Array.isArray(list)) throw new Error('acceptance 必须是字符串数组（1–8 条可核验的检查项）')
  const L = ACCEPTANCE_LIMITS
  const out = []
  for (const raw of list) {
    if (typeof raw !== 'string') throw new Error('acceptance 的每一条都必须是字符串')
    const text = raw.replace(/\s+/g, ' ').trim()
    if (!text) continue
    if (text.length < L.minItemChars) throw new Error(`acceptance 第 ${out.length + 1} 条太短（至少 ${L.minItemChars} 个字符）：「${text}」`)
    if (text.length > L.maxItemChars) throw new Error(`acceptance 第 ${out.length + 1} 条超过 ${L.maxItemChars} 个字符`)
    if (!out.includes(text)) out.push(text)
  }
  if (out.length > L.maxItems) throw new Error(`acceptance 最多 ${L.maxItems} 条，收到 ${out.length} 条`)
  return out
}

/** The checklist stored on a card ([] for a card without one, e.g. every card created before #192). */
export function cardAcceptance(todo) {
  const list = todo?.evidence?.acceptance
  return Array.isArray(list) ? list.filter(s => typeof s === 'string' && s) : []
}

/**
 * Judge the Chief's results against the checklist.
 * `results`: [{ item: 1-based number, result: 'pass' | 'fail', evidence: string }].
 * Returns
 *  - { ok: true, record }                      every item covered once and passed;
 *  - { ok: false, code: 'INCOMPLETE', message } results missing, malformed, out of range, repeated, or not covering every item;
 *  - { ok: false, code: 'FAILED', record, message } every item covered, at least one failed.
 * `record` is what goes into evidence.acceptanceResults.
 */
export function judgeAcceptanceResults(acceptance, results, { number = 0, now = Date.now(), by = 'chief' } = {}) {
  const L = ACCEPTANCE_LIMITS
  const total = acceptance.length
  const head = `#${number} 有 ${total} 条验收清单`
  const list = (acceptance.map((t, i) => `${i + 1}. ${t}`)).join('；')
  const incomplete = why => ({
    ok: false,
    code: 'INCOMPLETE',
    message: `${head}，${why}。请逐条核对后带上 acceptance_results（每条：item=序号、result=pass/fail、evidence=依据）再调用。清单：${list}。本次没有执行。`,
  })
  if (!Array.isArray(results) || results.length === 0) return incomplete('但没有提交逐条核对结果 acceptance_results')
  const seen = new Map()
  const bad = []
  for (const r of results) {
    const item = Number(r?.item)
    if (!Number.isInteger(item) || item < 1 || item > total) { bad.push(`序号 ${r?.item} 不在 1–${total} 内`); continue }
    if (seen.has(item)) { bad.push(`第 ${item} 条重复提交`); continue }
    if (r?.result !== 'pass' && r?.result !== 'fail') { bad.push(`第 ${item} 条的 result 必须是 pass 或 fail`); continue }
    const evidence = String(r?.evidence ?? '').trim()
    if (!evidence) { bad.push(`第 ${item} 条缺少依据 evidence`); continue }
    seen.set(item, { item, text: acceptance[item - 1], result: r.result, evidence: evidence.slice(0, L.maxEvidenceChars) })
  }
  if (bad.length) return incomplete(`核对结果有误：${bad.join('；')}`)
  const missing = []
  for (let i = 1; i <= total; i++) if (!seen.has(i)) missing.push(i)
  if (missing.length) return incomplete(`缺第 ${missing.join('、')} 条的核对结果`)
  const items = [...seen.values()].sort((a, b) => a.item - b.item)
  const passed = items.filter(i => i.result === 'pass').length
  const record = { at: now, by, total, passed, items }
  if (passed === total) return { ok: true, record }
  const failed = items.filter(i => i.result === 'fail').map(i => `第 ${i.item} 条「${i.text}」——${i.evidence}`)
  return {
    ok: false,
    code: 'FAILED',
    record,
    message: `#${number} 验收核对 ${passed}/${total} 通过，未通过：${failed.join('；')}。核对结果已记在卡上；请用 message_todo 返工，新成果到达后重新逐条核对。本次没有执行。`,
  }
}

/** One timeline line for a check: 验收核对 3/3 通过, or 验收核对 2/3 通过：第 3 条未通过——<依据>. */
export function acceptanceTimelineLine(record) {
  const L = ACCEPTANCE_LIMITS
  const head = `验收核对 ${record.passed}/${record.total} 通过`
  const failed = record.items.filter(i => i.result === 'fail')
  if (!failed.length) return head
  return `${head}：${failed.map(i => `第 ${i.item} 条未通过——${i.evidence.slice(0, L.timelineEvidenceChars)}`).join('；')}`
}
