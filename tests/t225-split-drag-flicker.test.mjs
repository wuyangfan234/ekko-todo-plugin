// Todo 225: dragging the chat/board divider made the board flicker. Every pointermove re-rendered the app and
// wrote localStorage; the board re-measured each frame and, with no hysteresis, folded/unfolded the empty lane
// at 918px and mounted/unmounted the head pills at 880px mid-drag.
//
// Layers: the pure hysteresis rules in src/client/layout.js called directly; the drag wiring (App), the frozen
// measurement and liveLayout (KanbanBoard) and the drag-time CSS read from source. Per-frame browser evidence
// (structure changes 0 during the drag / 1 after release, card rects, localStorage writes) is measured with
// Playwright and recorded in the card report.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  resolveLaneModes, boardWidthForOpenLanes, boardHeadNarrow, desktopLaneWidth,
  LANE_HYSTERESIS, HEAD_HYSTERESIS, HEAD_NARROW_WIDTH, LANE_MIN_WIDTH, LANE_RAIL_WIDTH, BOARD_GAP, BOARD_PADDING_X, PHONE_MAX_WIDTH,
} from '../src/client/layout.js'

const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
const LANES = ['todo', 'doing', 'confirm', 'done']
const COUNTS = { todo: 0, doing: 3, confirm: 4, done: 3 }
const modesAt = (boardWidth, prevModes = null, extra = {}) =>
  resolveLaneModes({ laneIds: LANES, counts: COUNTS, boardWidth, prevModes, ...extra })
const key = m => LANES.map(id => m[id]).join(',')

test('t225-1: constants are named and the layout constants are unchanged', () => {
  assert.equal(LANE_HYSTERESIS, 24)
  assert.equal(HEAD_HYSTERESIS, 24)
  assert.equal(HEAD_NARROW_WIDTH, 880)
  assert.deepEqual([LANE_MIN_WIDTH, LANE_RAIL_WIDTH, BOARD_GAP, BOARD_PADDING_X, PHONE_MAX_WIDTH], [216, 44, 10, 24, 780])
  assert.equal(boardWidthForOpenLanes(4, 0), 918)
})

test('t225-2: without prevModes the fold rule is exactly the old threshold (static layouts unchanged)', () => {
  for (let w = 600; w <= 1400; w += 1) {
    const expect = w < 918 ? 'rail,open,open,open' : 'open,open,open,open'
    assert.equal(key(modesAt(w)), expect, `width ${w}`)
  }
})

test('t225-3: an auto-folded lane reopens only at threshold + LANE_HYSTERESIS', () => {
  const folded = modesAt(900)
  assert.equal(folded.todo, 'rail')
  for (const w of [918, 920, 930, 941]) assert.equal(modesAt(w, folded).todo, 'rail', `still folded at ${w}`)
  assert.equal(modesAt(942, folded).todo, 'open', 'reopens at 942')
  // folding side has no band: an open board folds below 918 as before
  const open = modesAt(1000)
  assert.equal(modesAt(918, open).todo, 'open')
  assert.equal(modesAt(917, open).todo, 'rail')
})

test('t225-4: ±2px jitter on 918 flips the lane at most once', () => {
  let prev = modesAt(920)
  let flips = 0
  for (let i = 0; i < 20; i++) {
    for (const w of [916, 920]) {
      const next = modesAt(w, prev)
      if (key(next) !== key(prev)) flips++
      prev = next
    }
  }
  assert.equal(flips, 1)
})

test('t225-5: the user\'s own fold / reopen is respected regardless of hysteresis', () => {
  const folded = modesAt(900)
  // user reopened the empty lane: it is open in the band and below the threshold too
  assert.equal(modesAt(930, folded, { userCollapsed: { todo: false } }).todo, 'open')
  assert.equal(modesAt(700, folded, { userCollapsed: { todo: false } }).todo, 'open')
  // user folded a lane with cards: it stays a rail at any width
  assert.equal(modesAt(1400, null, { userCollapsed: { doing: true } }).doing, 'rail')
  // a lane that gained cards opens even inside the band
  const withCard = resolveLaneModes({ laneIds: LANES, counts: { ...COUNTS, todo: 1 }, boardWidth: 930, prevModes: folded })
  assert.equal(withCard.todo, 'open')
  // phone: everything open, prevModes ignored
  assert.equal(key(resolveLaneModes({ laneIds: LANES, counts: COUNTS, boardWidth: 300, phone: true, prevModes: folded })), 'open,open,open,open')
})

test('t225-6: boardHeadNarrow keeps the old 880 rule on first render and adds a 24px band once narrow', () => {
  assert.equal(boardHeadNarrow(false, 0), false, 'not laid out yet')
  assert.equal(boardHeadNarrow(true, 0), false)
  for (let w = 1; w <= 1400; w++) assert.equal(boardHeadNarrow(false, w), w < 880, `fresh at ${w}`)
  assert.equal(boardHeadNarrow(true, 880), true)
  assert.equal(boardHeadNarrow(true, 903), true)
  assert.equal(boardHeadNarrow(true, 904), false)
  let prev = boardHeadNarrow(false, 882)
  let flips = 0
  for (let i = 0; i < 20; i++) {
    for (const w of [878, 882]) { const n = boardHeadNarrow(prev, w); if (n !== prev) flips++; prev = n }
  }
  assert.equal(flips, 1)
})

test('t225-7: App drag writes the grid directly per frame and commits state + localStorage once on release', () => {
  const app = read('src/client/App.jsx')
  const start = app.indexOf('const startSplitResize = e => {')
  assert.ok(start > 0)
  const body = app.slice(start, app.indexOf('useEffect(() => () => dragCleanupRef.current?.(), [])', start))
  const onMove = body.slice(body.indexOf('const onMove = ev => {'), body.indexOf('const detach = () => {'))
  assert.doesNotMatch(onMove, /setChatWidth|setState|localStorage/, 'pointermove neither renders nor writes storage')
  assert.match(onMove, /requestAnimationFrame\(apply\)/, 'coalesced into one write per frame')
  assert.match(body, /wb\.style\.gridTemplateColumns = /)
  const onUp = body.slice(body.indexOf('function onUp() {'))
  assert.match(onUp, /setChatWidth\(next\)/)
  assert.match(onUp, /localStorage\.setItem\('ekko_todo_chat_width', String\(next\)\)/, 'final width, not the stale closure')
  assert.match(body, /addEventListener\('pointercancel', onUp\)/)
  assert.match(body, /removeEventListener\('pointercancel', onUp\)/)
  assert.equal((app.match(/localStorage\.setItem\('ekko_todo_chat_width'/g) || []).length, 1, 'only one write site left')
  assert.doesNotMatch(app, /useEffect\(\(\) => \{\s*try \{ localStorage\.setItem\('ekko_todo_chat_width'/, 'per-change effect removed')
  assert.match(app, /data-split-dragging=\{splitDragging \? '' : undefined\}/)
  assert.match(app, /measurePaused=\{splitDragging\}/)
  assert.match(app, /Math\.max\(320, Math\.min\(640, /, 'range still 320..640')
})

test('t225-8: KanbanBoard freezes its measured width and card layout animation while paused', () => {
  const kb = read('src/client/components/KanbanBoard.jsx')
  assert.match(kb, /measurePaused = false,/)
  assert.match(kb, /const measure = \(\) => \{ if \(!measurePausedRef\.current\) setBoardWidth\(Math\.round\(el\.clientWidth\)\) \}/)
  assert.match(kb, /prevModes: prevLaneModesRef\.current/)
  assert.doesNotMatch(kb, /boardWidth < 880/, 'both head checks use boardHeadNarrow')
  assert.equal((kb.match(/headNarrow\b/g) || []).length >= 3, true)
  assert.match(kb, /layout=\{liveLayout \? 'position' : false\}/)
  assert.match(kb, /layoutId=\{liveLayout \? `todo-card-\$\{td\.id\}` : undefined\}/)
  assert.match(kb, /liveLayout=\{liveLayout\}/)
})

test('t225-9: drag-time CSS; handle unchanged; Todo 220 block still last', () => {
  const css = read('src/client/styles.css')
  for (const rule of [
    '.ot-shell[data-split-dragging] { cursor: col-resize; user-select: none;',
    '.ot-shell[data-split-dragging] .ot-board-grid { scroll-behavior: auto; }',
    '.ot-shell[data-split-dragging] .ot-card { animation: none !important; transition: none !important; }',
  ]) assert.ok(css.includes(rule), rule)
  assert.match(css, /\.ot-split-handle \{\n {2}width: 6px;\n {2}cursor: col-resize;/)
  assert.match(css, /\.ot-split-handle \{ display: none; \}/)
  assert.ok(css.indexOf('Todo 225: divider drag') < css.indexOf('Todo 220: Chief aurora (方案 C) ----------'))
  assert.ok(css.trimEnd().endsWith('/* ---------- Todo 220: Chief aurora (方案 C) end ---------- */'))
})

test('the board fits four readable columns on laptop widths and accounts for folded rails', () => {
  for (let rails = 0; rails < LANES.length; rails++) {
    const open = LANES.length - rails
    const modes = Object.fromEntries(LANES.map((id, i) => [id, i < rails ? 'rail' : 'open']))
    const fixed = BOARD_PADDING_X + (LANES.length - 1) * BOARD_GAP + rails * LANE_RAIL_WIDTH
    for (let width = fixed + open * 140; width <= 1600; width++) {
      const lane = desktopLaneWidth(width, modes)
      const spare = width - fixed - lane * open
      assert.ok(lane >= 140 && spare >= 0 && spare < open, `width=${width} rails=${rails}`)
    }
  }
  const modes = Object.fromEntries(LANES.map(id => [id, 'open']))
  assert.equal(desktopLaneWidth(0, modes), LANE_MIN_WIDTH)
  assert.equal(desktopLaneWidth(320, modes), 320 - BOARD_PADDING_X)
  assert.equal(desktopLaneWidth(466, modes), (466 - BOARD_PADDING_X - BOARD_GAP) / 2)
  assert.equal(desktopLaneWidth(614, modes), 140)
})
