// #221: the phone drawer's bottom tab bar has five cells. Four everyday destinations stay visible and the
// fifth cell is 「更多」, which opens a sheet listing every destination. Before this, six buttons went into a
// five-column grid and the sixth wrapped onto a second row by itself.
//
// Pure data and functions only, so the split and the highlight rule are tested without a DOM.

/**
 * Every destination reachable from the sidebar foot, in sheet order (fixed).
 * - key: stable id, also used in the sheet row test id (`more-nav-<key>`).
 * - label: full name (sheet row, accessible name). short: tab-bar label.
 * - hint: optional sheet subtitle.
 * - view: the App `activeView` this destination shows, or null when it opens a dialog (settings, shortcuts).
 * - testid: the tab-bar / desktop button test id.
 */
export const MOBILE_NAV_ITEMS = Object.freeze([
  Object.freeze({ key: 'hub', label: '用量与配额', short: '配额', hint: '订阅余量、API 余额与 Token 消耗', view: 'hub', testid: 'btn-open-quota-hub' }),
  Object.freeze({ key: 'schedules', label: '定时任务', short: '定时', hint: '按周期或定时自动重跑任务', view: 'schedules', testid: 'btn-open-schedules' }),
  Object.freeze({ key: 'trace', label: '运行记录', short: '记录', hint: '模型与工具调用明细', view: 'trace', testid: 'btn-open-trace' }),
  Object.freeze({ key: 'library', label: '档案', short: '档案', hint: 'Agent 写的方案与文档', view: 'library', testid: 'btn-open-library' }),
  Object.freeze({ key: 'agents', label: 'Agent', short: 'Agent', hint: '模型、提示词、备选与权限', view: 'agents', testid: 'btn-open-agents' }),
  Object.freeze({ key: 'settings', label: '配置中心', short: '设置', hint: '项目、章程、记忆', view: null, testid: 'btn-open-settings' }),
  Object.freeze({ key: 'shortcuts', label: '快捷键', short: '快捷键', hint: '需要实体键盘', view: null, testid: 'btn-open-shortcuts' }),
])

/** The four destinations that stay on the tab bar, left to right. The fifth cell is 「更多」. */
export const MOBILE_PRIMARY_KEYS = Object.freeze(['hub', 'trace', 'library', 'agents'])

/** Tab-bar column count: the primary destinations plus 「更多」. Matches `.ot-left-foot--tabs` repeat(5, …). */
export const MOBILE_TAB_COLUMNS = MOBILE_PRIMARY_KEYS.length + 1

/**
 * Split the destinations into the tab bar (`primary`, in MOBILE_PRIMARY_KEYS order) and the rest
 * (`overflow`, in MOBILE_NAV_ITEMS order). Every item appears in exactly one of the two lists.
 * `available` drops destinations whose callback is missing (e.g. no onOpenLibrary), keyed by item key.
 */
export function mobileNavSplit(available = null) {
  const has = item => !available || available[item.key] !== false
  const byKey = new Map(MOBILE_NAV_ITEMS.map(item => [item.key, item]))
  const primary = MOBILE_PRIMARY_KEYS.map(key => byKey.get(key)).filter(has)
  const overflow = MOBILE_NAV_ITEMS.filter(item => !MOBILE_PRIMARY_KEYS.includes(item.key) && has(item))
  return { primary, overflow }
}

/**
 * Which tab-bar cell is highlighted for the current view: a primary key, 'more' when the view belongs to an
 * overflow destination (only 定时任务 has a view; 配置中心 and 快捷键 are dialogs), or '' for views that are
 * not on the bar at all (workbench, project).
 */
export function mobileNavActiveKey(activeView) {
  const item = MOBILE_NAV_ITEMS.find(i => i.view && i.view === activeView)
  if (!item) return ''
  return MOBILE_PRIMARY_KEYS.includes(item.key) ? item.key : 'more'
}
