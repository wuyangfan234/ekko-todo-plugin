/**
 * Todo #145 & #150: 已完成列底部常驻「仅显示最近七天」说明，按钮仅在有更早卡时出现
 * 1. 有 3 张窗口内 + 2 张 8 天前 → 底部行可见（含桌面 CSS 契约），说明逐字等于「已完成仅显示最近七天的。」，按钮「全部」
 * 2. 点底部按钮 → 渲染 5 张、说明「已显示全部完成的任务。」、按钮「近 7 天」，再点回 → 3 张与原说明；列头按钮同步联动
 * 3. 已完成列为空：无任何完成卡时不渲染底部行；仅有 8 天前旧卡时保留底部「全部」按钮且不重复说明，点击展开 2 张旧卡
 * 4. (#150) hiddenDoneCount === 0（全部在 7 天内）→ 底部说明常驻「已完成仅显示最近七天的。」，按钮不渲染
 * 5. 手机宽度（375px）挂载：3 张窗口内 + 2 张 8 天前 → 底部说明 +「全部」按钮，点击切换 5 张与「已显示全部完成的任务。」/「近 7 天」
 * 6. (#150) hiddenDoneCount > 0 点击「全部」展开隐藏卡后说明变「已显示全部完成的任务。」、按钮变「近 7 天」，再点回恢复原说明
 * 7. (#150 反例) showAllDone 残留为 true 且 hiddenDoneCount 降为 0 → 仍只显示「已完成仅显示最近七天的。」，不得出现「已显示全部完成的任务。」
 * 8. (#150 返工) 搜索态 bypassDoneWindow=true：20 天前命中卡被渲染，说明为「搜索时不受七天限制。」且无按钮；搜索无结果时不渲染底部行；清空后恢复
 * 9. (#150 返工反例) showAllDone 残留为 true 后进入搜索态 → 说明仍为「搜索时不受七天限制。」，不得显示「已显示全部完成的任务。」
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  walk, hasClass, byTestId, FakeElement,
  installPageEnvironment, loadClient, mountElement, cleanupClient,
} from './helpers/mini-dom.mjs'

const css = readFileSync(new URL('../src/client/styles.css', import.meta.url), 'utf8')
const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, '')
const DAY_MS = 24 * 60 * 60 * 1000

after(() => cleanupClient())

const PANE = { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0 }
function installGeometry() {
  const proto = FakeElement.prototype
  const had = ['getBoundingClientRect', 'querySelector'].map(k => [k, Object.prototype.hasOwnProperty.call(proto, k), proto[k]])
  proto.getBoundingClientRect = function () { return PANE }
  proto.querySelector = function (sel) {
    const m = /^\[data-testid="([^"]+)"\]$/.exec(sel)
    return m ? byTestId(this, m[1]) : null
  }
  return () => { for (const [k, own, v] of had) { if (own) proto[k] = v; else delete proto[k] } }
}

const makeCard = (id, phase, extra = {}) => ({
  id,
  number: Number(id.replace(/\D/g, '')) || 1,
  title: `任务 ${id}`,
  phase,
  gateOwner: 'none',
  projectId: 'p1',
  kind: 'feature',
  createdAt: 1000,
  updatedAt: 1000,
  evidence: {},
  ...extra,
})

function countOccurrences(haystack, needle) {
  let count = 0
  let pos = 0
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count += 1
    pos += needle.length
  }
  return count
}

function boardElement(mod, todos, now) {
  return mod.React.createElement(mod.KanbanBoard, {
    projects: [{ id: 'p1', name: 'demo' }],
    agents: [],
    topics: [],
    todos,
    selectedProjectId: 'all',
    activeTopicId: '',
    selectedTodoId: '',
    onlyHumanAttention: false,
    boardExpanded: false,
    now,
    onOpenTodo() {},
  })
}

function mountBoard(mod, todos, now) {
  return mountElement(mod, boardElement(mod, todos, now))
}

test('#145 case 1: 3 recent + 2 old done cards show footer note and 全部 button across all widths', async () => {
  // CSS contract: footer wrapper is display: flex globally, never display: none, and mobile button keeps >=40px height.
  const wrapRules = [...cssCode.matchAll(/\.ot-lane-window-body-wrap\s*\{([^}]*)\}/g)].map(m => m[1])
  assert.equal(wrapRules.length, 1, 'single unified .ot-lane-window-body-wrap rule (no desktop-hide/mobile-show dual track)')
  assert.match(wrapRules[0], /display:\s*flex/, '.ot-lane-window-body-wrap uses display: flex on all widths')
  assert.doesNotMatch(wrapRules[0], /display:\s*none/, '.ot-lane-window-body-wrap is not hidden with display: none')
  assert.match(cssCode, /\.ot-lane-window-note\s*\{[^}]*font-size:\s*var\(--ot-fs-xs\)[^}]*color:\s*var\(--ot-muted\)|\.ot-lane-window-note\s*\{[^}]*color:\s*var\(--ot-muted\)[^}]*font-size:\s*var\(--ot-fs-xs\)/, '.ot-lane-window-note uses --ot-fs-xs and --ot-muted')
  assert.match(cssCode, /@media\s*\(max-width:\s*780px\)\s*\{[\s\S]*?\.ot-lane-window-btn--body\s*\{[^}]*min-height:\s*40px/, 'mobile body button keeps min-height: 40px')

  const undoEnv = installPageEnvironment({ width: 1440 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const recent3 = [1, 2, 3].map(i => makeCard(`d${i}`, 'done', { updatedAt: now - i * DAY_MS }))
  const old2 = [8, 9].map(i => makeCard(`o${i}`, 'done', { updatedAt: now - i * DAY_MS }))
  const view = await mountBoard(mod, [...recent3, ...old2], now)
  try {
    const doneLane = view.q('lane-done')
    const renderedCards = walk(doneLane).filter(n => hasClass(n, 'ot-card'))
    assert.equal(renderedCards.length, 3, '3 in-window done cards rendered initially')

    const wrap = walk(doneLane).find(n => hasClass(n, 'ot-lane-window-body-wrap'))
    assert.ok(wrap, 'footer wrapper renders inside done lane')
    const note = walk(wrap).find(n => hasClass(n, 'ot-lane-window-note'))
    assert.ok(note, 'footer note renders inside wrapper')
    assert.equal(note.textContent, '已完成仅显示最近七天的。')

    const bodyBtn = view.q('lane-done-window-toggle-body')
    assert.ok(bodyBtn, 'lane-done-window-toggle-body renders')
    assert.equal(bodyBtn.textContent, '全部')

    // Header toggle button stays intact
    const headBtn = view.q('lane-done-window-toggle')
    assert.ok(headBtn, 'header lane-done-window-toggle remains intact')
    assert.equal(headBtn.textContent, '全部')
  } finally {
    await view.unmount()
    undoGeo()
    undoEnv()
  }
})

test('#145 case 2: clicking footer button toggles 3 <-> 5 cards, note text, and syncs header button', async () => {
  const undoEnv = installPageEnvironment({ width: 1440 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const recent3 = [1, 2, 3].map(i => makeCard(`d${i}`, 'done', { updatedAt: now - i * DAY_MS }))
  const old2 = [8, 9].map(i => makeCard(`o${i}`, 'done', { updatedAt: now - i * DAY_MS }))
  const view = await mountBoard(mod, [...recent3, ...old2], now)
  try {
    const doneLane = () => view.q('lane-done')
    const countDone = () => walk(doneLane()).filter(n => hasClass(n, 'ot-card')).length
    const noteText = () => walk(doneLane()).find(n => hasClass(n, 'ot-lane-window-note'))?.textContent

    assert.equal(countDone(), 3)
    assert.equal(noteText(), '已完成仅显示最近七天的。')
    assert.equal(view.q('lane-done-window-toggle-body').textContent, '全部')

    // Click footer button -> expand to 5
    await view.click(view.q('lane-done-window-toggle-body'))
    assert.equal(countDone(), 5, 'clicking 全部 renders all 5 done cards')
    assert.equal(noteText(), '已显示全部完成的任务。')
    assert.equal(view.q('lane-done-window-toggle-body').textContent, '近 7 天')
    assert.equal(view.q('lane-done-window-toggle').textContent, '近 7 天', 'header toggle stays synced')

    // Click footer button again -> restore 3
    await view.click(view.q('lane-done-window-toggle-body'))
    assert.equal(countDone(), 3, 'clicking 近 7 天 returns to 3 cards')
    assert.equal(noteText(), '已完成仅显示最近七天的。')
    assert.equal(view.q('lane-done-window-toggle-body').textContent, '全部')
    assert.equal(view.q('lane-done-window-toggle').textContent, '全部', 'header toggle returns to 全部')

    // Clicking header button also updates footer note and button
    await view.click(view.q('lane-done-window-toggle'))
    assert.equal(countDone(), 5)
    assert.equal(noteText(), '已显示全部完成的任务。')
    assert.equal(view.q('lane-done-window-toggle-body').textContent, '近 7 天')
  } finally {
    await view.unmount()
    undoGeo()
    undoEnv()
  }
})

test('#145 case 3: empty done lane shows 7-day copy once and keeps toggle when older cards exist', async () => {
  const undoEnv = installPageEnvironment({ width: 1440 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const old2 = [8, 9].map(i => makeCard(`o${i}`, 'done', { updatedAt: now - i * DAY_MS }))

  // 3a: completely empty done lane (no done cards at all)
  const viewEmpty = await mountBoard(mod, [], now)
  try {
    const doneLane = viewEmpty.q('lane-done')
    assert.equal(viewEmpty.q('lane-done-window-toggle-body')?.getAttribute('data-testid') ?? null, null, 'footer toggle absent when done lane is empty')
    assert.equal(Boolean(walk(doneLane).find(n => hasClass(n, 'ot-lane-window-body-wrap'))), false, 'footer wrapper absent when done lane is empty')
    assert.equal(
      countOccurrences(doneLane.textContent, '已完成仅显示最近七天的。'),
      1,
      '7-day notice appears exactly once in empty done lane',
    )
  } finally {
    await viewEmpty.unmount()
  }

  // 3b: 0 cards within 7 days + 2 cards older than 7 days (totalInLane === 0, hiddenDoneCount === 2)
  // Footer toggle must stay reachable (it is the sole entry on phones where .ot-lane-head is hidden),
  // while .ot-lane-window-note stays suppressed so LaneEmpty's 7-day sentence is never duplicated.
  const viewOnlyOld = await mountBoard(mod, old2, now)
  try {
    const doneLane = () => viewOnlyOld.q('lane-done')
    const countDone = () => walk(doneLane()).filter(n => hasClass(n, 'ot-card')).length
    assert.equal(countDone(), 0, 'initially 0 in-window done cards rendered')

    const bodyBtn = viewOnlyOld.q('lane-done-window-toggle-body')
    assert.ok(bodyBtn, 'footer toggle button stays rendered when all done cards are older than 7 days')
    assert.equal(bodyBtn.textContent, '全部')
    assert.equal(
      Boolean(walk(doneLane()).find(n => hasClass(n, 'ot-lane-window-note'))),
      false,
      'footer note is omitted when LaneEmpty already renders the 7-day sentence',
    )
    assert.equal(
      countOccurrences(doneLane().textContent, '已完成仅显示最近七天的。'),
      1,
      '7-day notice appears exactly once when LaneEmpty is shown with hidden older cards',
    )

    // Clicking the footer toggle reveals both older cards and switches button to 近 7 天
    await viewOnlyOld.click(bodyBtn)
    assert.equal(countDone(), 2, 'clicking 全部 reveals the 2 older done cards')
    assert.equal(viewOnlyOld.q('lane-done-window-toggle-body')?.textContent, '近 7 天')
    assert.equal(
      walk(doneLane()).find(n => hasClass(n, 'ot-lane-window-note'))?.textContent,
      '已显示全部完成的任务。',
    )
  } finally {
    await viewOnlyOld.unmount()
    undoGeo()
    undoEnv()
  }
})

test('#150 case 4: hiddenDoneCount === 0 (all done cards within 7 days) renders footer note without button', async () => {
  const undoEnv = installPageEnvironment({ width: 1440 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const recent3 = [1, 2, 3].map(i => makeCard(`d${i}`, 'done', { updatedAt: now - i * DAY_MS }))
  const view = await mountBoard(mod, recent3, now)
  try {
    const doneLane = view.q('lane-done')
    assert.equal(walk(doneLane).filter(n => hasClass(n, 'ot-card')).length, 3)

    const wrap = walk(doneLane).find(n => hasClass(n, 'ot-lane-window-body-wrap'))
    assert.ok(wrap, 'footer wrapper renders when done lane has in-window cards')
    const note = walk(wrap).find(n => hasClass(n, 'ot-lane-window-note'))
    assert.ok(note, 'footer note renders even when hiddenDoneCount === 0')
    assert.equal(note.textContent, '已完成仅显示最近七天的。')
    assert.equal(countOccurrences(doneLane.textContent, '已完成仅显示最近七天的。'), 1)

    assert.equal(view.q('lane-done-window-toggle-body'), null, 'footer toggle absent when hiddenDoneCount === 0')
    assert.equal(view.q('lane-done-window-toggle'), null, 'header toggle absent when hiddenDoneCount === 0')
  } finally {
    await view.unmount()
    undoGeo()
    undoEnv()
  }
})

test('#145 case 5: phone 375px shows footer note + 全部 button and toggles 3 <-> 5 cards', async () => {
  const undoEnv = installPageEnvironment({ width: 375 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const recent3 = [1, 2, 3].map(i => makeCard(`d${i}`, 'done', { updatedAt: now - i * DAY_MS }))
  const old2 = [8, 9].map(i => makeCard(`o${i}`, 'done', { updatedAt: now - i * DAY_MS }))
  const view = await mountBoard(mod, [...recent3, ...old2], now)
  try {
    const doneLane = () => view.q('lane-done')
    const countDone = () => walk(doneLane()).filter(n => hasClass(n, 'ot-card')).length
    const noteText = () => walk(doneLane()).find(n => hasClass(n, 'ot-lane-window-note'))?.textContent

    assert.equal(countDone(), 3, '3 in-window done cards rendered initially on 375px phone')
    assert.equal(noteText(), '已完成仅显示最近七天的。')
    const bodyBtn = view.q('lane-done-window-toggle-body')
    assert.ok(bodyBtn, 'lane-done-window-toggle-body renders on 375px phone')
    assert.equal(bodyBtn.textContent, '全部')

    await view.click(bodyBtn)
    assert.equal(countDone(), 5, 'clicking 全部 on 375px phone renders all 5 done cards')
    assert.equal(noteText(), '已显示全部完成的任务。')
    assert.equal(view.q('lane-done-window-toggle-body')?.textContent, '近 7 天')

    await view.click(view.q('lane-done-window-toggle-body'))
    assert.equal(countDone(), 3, 'clicking 近 7 天 on 375px phone restores 3 done cards')
    assert.equal(noteText(), '已完成仅显示最近七天的。')
    assert.equal(view.q('lane-done-window-toggle-body')?.textContent, '全部')
  } finally {
    await view.unmount()
    undoGeo()
    undoEnv()
  }
})

test('#150 case 6: hiddenDoneCount > 0 expands hidden cards and switches footer copy/button back and forth', async () => {
  const undoEnv = installPageEnvironment({ width: 1440 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const recent2 = [1, 4].map(i => makeCard(`r${i}`, 'done', { updatedAt: now - i * DAY_MS }))
  const old2 = [21, 22].map(i => makeCard(`w${i}`, 'done', { updatedAt: now - i * DAY_MS }))
  const view = await mountBoard(mod, [...recent2, ...old2], now)
  try {
    const doneLane = () => view.q('lane-done')
    const countDone = () => walk(doneLane()).filter(n => hasClass(n, 'ot-card')).length
    const noteText = () => walk(doneLane()).find(n => hasClass(n, 'ot-lane-window-note'))?.textContent

    assert.equal(countDone(), 2)
    assert.equal(noteText(), '已完成仅显示最近七天的。')
    assert.equal(view.q('lane-done-window-toggle-body')?.textContent, '全部')

    await view.click(view.q('lane-done-window-toggle-body'))
    assert.equal(countDone(), 4, 'all 4 done cards appear after clicking 全部')
    assert.equal(noteText(), '已显示全部完成的任务。')
    assert.equal(view.q('lane-done-window-toggle-body')?.textContent, '近 7 天')

    await view.click(view.q('lane-done-window-toggle-body'))
    assert.equal(countDone(), 2, 'only 2 in-window cards remain after clicking 近 7 天')
    assert.equal(noteText(), '已完成仅显示最近七天的。')
    assert.equal(view.q('lane-done-window-toggle-body')?.textContent, '全部')
  } finally {
    await view.unmount()
    undoGeo()
    undoEnv()
  }
})

test('#150 case 7: stale showAllDone=true when hiddenDoneCount drops to 0 still renders 7-day note, never all-shown copy', async () => {
  const undoEnv = installPageEnvironment({ width: 1440 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const recent3 = [1, 2, 3].map(i => makeCard(`d${i}`, 'done', { updatedAt: now - i * DAY_MS }))
  const old2 = [21, 22].map(i => makeCard(`o${i}`, 'done', { updatedAt: now - i * DAY_MS }))
  const view = await mountBoard(mod, [...recent3, ...old2], now)
  try {
    const doneLane = () => view.q('lane-done')
    const noteText = () => walk(doneLane()).find(n => hasClass(n, 'ot-lane-window-note'))?.textContent

    // First expand so showAllDone state becomes true
    await view.click(view.q('lane-done-window-toggle-body'))
    assert.equal(walk(doneLane()).filter(n => hasClass(n, 'ot-card')).length, 5)
    assert.equal(noteText(), '已显示全部完成的任务。')

    // Rerender with only in-window cards (hiddenDoneCount -> 0) while showAllDone stays true
    await view.rerender(boardElement(mod, recent3, now))
    assert.equal(walk(doneLane()).filter(n => hasClass(n, 'ot-card')).length, 3)
    assert.equal(view.q('lane-done-window-toggle-body'), null, 'footer button disappears once hiddenDoneCount === 0')
    assert.equal(noteText(), '已完成仅显示最近七天的。', 'stale showAllDone=true must not display all-shown copy when hiddenDoneCount === 0')
    assert.equal(doneLane().textContent.includes('已显示全部完成的任务。'), false)
  } finally {
    await view.unmount()
    undoGeo()
    undoEnv()
  }
})

test('#150 case 8: search mode (bypassDoneWindow) shows 20-day card with search note, never 7-day note, and no toggle button', async () => {
  const undoEnv = installPageEnvironment({ width: 1440 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const recent1 = makeCard('d-recent-1', 'done', { number: 151, title: '近期完成任务', updatedAt: now - 1 * DAY_MS })
  const old1 = makeCard('d-old-20', 'done', { number: 120, title: '历史关键修复任务', updatedAt: now - 20 * DAY_MS })
  const view = await mountBoard(mod, [recent1, old1], now)
  try {
    const doneLane = () => view.q('lane-done')
    const countDone = () => walk(doneLane()).filter(n => hasClass(n, 'ot-card')).length
    const noteText = () => walk(doneLane()).find(n => hasClass(n, 'ot-lane-window-note'))?.textContent

    // Initial state without search: only recent card shown, 7-day note + 全部 button
    assert.equal(countDone(), 1)
    assert.ok(view.q('card-d-recent-1'))
    assert.equal(view.q('card-d-old-20'), null)
    assert.equal(noteText(), '已完成仅显示最近七天的。')
    assert.equal(view.q('lane-done-window-toggle-body')?.textContent, '全部')

    // Search for the 20-day-old card
    const searchInput = walk(view.q('board-search')).find(n => n.localName === 'input')
    assert.ok(searchInput, 'board search input exists')
    await view.input(searchInput, '历史关键')

    assert.equal(countDone(), 1, 'matched 20-day-old card is rendered in done lane during search')
    assert.ok(view.q('card-d-old-20'), '20-day-old matched card exists in DOM')
    assert.equal(noteText(), '搜索时不受七天限制。')
    assert.notEqual(noteText(), '已完成仅显示最近七天的。')
    assert.equal(view.q('lane-done-window-toggle-body'), null, 'footer toggle button is absent during search (hiddenDoneCount === 0)')
    assert.equal(view.q('lane-done-window-toggle'), null, 'header toggle button is absent during search')

    // Search with zero matches in done lane: footer wrapper does not render, falls back to LaneEmpty
    await view.input(searchInput, '完全不存在的关键词xyz')
    assert.equal(countDone(), 0)
    assert.equal(Boolean(walk(doneLane()).find(n => hasClass(n, 'ot-lane-window-body-wrap'))), false, 'footer wrapper absent when search has 0 results in done lane')

    // Clear search: restores 7-day window and note
    await view.input(searchInput, '')
    assert.equal(countDone(), 1)
    assert.ok(view.q('card-d-recent-1'))
    assert.equal(noteText(), '已完成仅显示最近七天的。')
    assert.equal(view.q('lane-done-window-toggle-body')?.textContent, '全部')
  } finally {
    await view.unmount()
    undoGeo()
    undoEnv()
  }
})

test('#150 case 9: stale showAllDone=true during search still shows search note, never all-shown or 7-day copy', async () => {
  const undoEnv = installPageEnvironment({ width: 1440 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const recent1 = makeCard('d-recent-1', 'done', { number: 151, title: '近期完成任务', updatedAt: now - 1 * DAY_MS })
  const old1 = makeCard('d-old-20', 'done', { number: 120, title: '历史关键修复任务', updatedAt: now - 20 * DAY_MS })
  const view = await mountBoard(mod, [recent1, old1], now)
  try {
    const doneLane = () => view.q('lane-done')
    const noteText = () => walk(doneLane()).find(n => hasClass(n, 'ot-lane-window-note'))?.textContent

    // First expand so showAllDone becomes true
    await view.click(view.q('lane-done-window-toggle-body'))
    assert.equal(walk(doneLane()).filter(n => hasClass(n, 'ot-card')).length, 2)
    assert.equal(noteText(), '已显示全部完成的任务。')

    // Enter search mode while showAllDone stays true
    const searchInput = walk(view.q('board-search')).find(n => n.localName === 'input')
    assert.ok(searchInput, 'board search input exists')
    await view.input(searchInput, '历史关键')

    assert.equal(walk(doneLane()).filter(n => hasClass(n, 'ot-card')).length, 1)
    assert.ok(view.q('card-d-old-20'))
    assert.equal(noteText(), '搜索时不受七天限制。')
    assert.equal(doneLane().textContent.includes('已显示全部完成的任务。'), false)
    assert.equal(doneLane().textContent.includes('已完成仅显示最近七天的。'), false)
    assert.equal(view.q('lane-done-window-toggle-body'), null, 'footer toggle button is absent during search even when showAllDone is true')
    assert.equal(view.q('lane-done-window-toggle'), null, 'header toggle button is absent during search even when showAllDone is true')
  } finally {
    await view.unmount()
    undoGeo()
    undoEnv()
  }
})
