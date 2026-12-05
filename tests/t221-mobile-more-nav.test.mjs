// Todo #221: the phone drawer's bottom tab bar held six buttons in a five-column grid, so the sixth wrapped onto
// a second row by itself. It now shows four destinations plus 「更多」 in one row; 「更多」 opens a sheet listing all
// seven destinations. The desktop sidebar foot is untouched.
//
// Layers: the pure split in src/client/mobile-nav.mjs called directly; the real MobileTabBar mounted in the
// minimal DOM and clicked; the Sidebar / CSS wiring read from source. Real-browser geometry (one row, no
// horizontal overflow) is measured with Playwright and recorded in the card report, not here.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { MOBILE_NAV_ITEMS, MOBILE_PRIMARY_KEYS, MOBILE_TAB_COLUMNS, mobileNavActiveKey, mobileNavSplit } from '../src/client/mobile-nav.mjs'
import { cleanupClient, hasClass, loadClient, mountElement, walk } from './helpers/mini-dom.mjs'

after(cleanupClient)

const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
const ALL_KEYS = ['hub', 'schedules', 'trace', 'library', 'agents', 'settings', 'shortcuts']
const ORIGINAL_TESTIDS = ['btn-open-quota-hub', 'btn-open-schedules', 'btn-open-trace', 'btn-open-library', 'btn-open-agents', 'btn-open-settings', 'btn-open-shortcuts']

test('#221-1: mobileNavSplit() puts each of the seven destinations in exactly one list', () => {
  const { primary, overflow } = mobileNavSplit()
  assert.deepEqual(primary.map(i => i.key), ['hub', 'trace', 'library', 'agents'], 'tab bar order: 配额 / 记录 / 档案 / Agent')
  assert.deepEqual(overflow.map(i => i.key), ['schedules', 'settings', 'shortcuts'], 'into 更多: 定时任务 / 配置中心 / 快捷键')
  const keys = [...primary, ...overflow].map(i => i.key)
  assert.equal(keys.length, 7)
  assert.equal(new Set(keys).size, 7, 'no duplicates')
  assert.deepEqual([...keys].sort(), [...ALL_KEYS].sort(), 'none missing')
  assert.deepEqual(MOBILE_NAV_ITEMS.map(i => i.key), ALL_KEYS, 'sheet order is fixed, 快捷键 last')
  assert.deepEqual(MOBILE_NAV_ITEMS.map(i => i.testid), ORIGINAL_TESTIDS, 'every destination keeps its original test id')
  assert.deepEqual(primary.map(i => i.short), ['配额', '记录', '档案', 'Agent'])
  assert.equal(MOBILE_TAB_COLUMNS, 5, 'four primary cells plus 更多')
  assert.equal(MOBILE_PRIMARY_KEYS.length + 1, MOBILE_TAB_COLUMNS)
})

test('#221-1b: a destination without a callback is dropped from both lists, never duplicated', () => {
  const { primary, overflow } = mobileNavSplit({ library: false })
  assert.deepEqual(primary.map(i => i.key), ['hub', 'trace', 'agents'])
  assert.deepEqual(overflow.map(i => i.key), ['schedules', 'settings', 'shortcuts'])
})

test('#221-2: the highlighted cell — a primary key, 更多 for 定时任务, nothing for views not on the bar', () => {
  assert.equal(mobileNavActiveKey('hub'), 'hub')
  assert.equal(mobileNavActiveKey('trace'), 'trace')
  assert.equal(mobileNavActiveKey('library'), 'library')
  assert.equal(mobileNavActiveKey('agents'), 'agents')
  assert.equal(mobileNavActiveKey('schedules'), 'more', 'a view reached through 更多 lights up 更多')
  for (const v of ['workbench', 'project', '', undefined, 'settings', 'shortcuts']) assert.equal(mobileNavActiveKey(v), '', `${v} is not on the bar`)
  // Every view in App's activeView enum that belongs to a destination lights up exactly one cell.
  for (const item of MOBILE_NAV_ITEMS.filter(i => i.view)) assert.notEqual(mobileNavActiveKey(item.view), '', `${item.key} lights a cell`)
})

// ── mounted ─────────────────────────────────────────────────────────────

async function mountBar(activeView = 'workbench') {
  const mod = await loadClient({ MobileTabBar: 'components/MobileMoreNav.jsx' })
  const calls = []
  const onOpen = Object.fromEntries(ALL_KEYS.map(k => [k, () => calls.push(k)]))
  const view = await mountElement(mod, mod.React.createElement(mod.MobileTabBar, { activeView, onOpen }))
  const bar = view.q('mobile-tab-bar')
  return { mod, view, calls, bar }
}

test('#221-3 (mounted): the tab bar renders five cells — 配额 / 记录 / 档案 / Agent / 更多 — and no sheet', async () => {
  const { view, bar } = await mountBar()
  try {
    const ids = walk(bar).filter(el => el.tagName?.toLowerCase() === 'button').map(el => el.getAttribute('data-testid'))
    assert.deepEqual(ids, ['btn-open-quota-hub', 'btn-open-trace', 'btn-open-library', 'btn-open-agents', 'btn-open-more-nav'])
    assert.ok(hasClass(bar, 'ot-left-foot--tabs'), 'reuses the five-column drawer grid')
    assert.equal(view.q('more-nav-sheet'), null, 'sheet closed until 更多 is tapped')
    for (const id of ['btn-open-schedules', 'btn-open-settings', 'btn-open-shortcuts']) assert.equal(view.q(id), null, `${id} is not a tab cell`)
  } finally { await view.unmount() }
})

test('#221-4 (mounted): 更多 opens all seven rows; a row runs its callback once and closes the sheet', async () => {
  for (const key of ALL_KEYS) {
    const { view, calls } = await mountBar()
    try {
      await view.click(view.q('btn-open-more-nav'))
      const sheet = view.q('more-nav-sheet')
      assert.ok(sheet, 'sheet open')
      assert.equal(sheet.getAttribute('aria-modal'), 'true')
      const rows = walk(sheet).filter(el => /^more-nav-(?!sheet|close|overlay)/.test(el.getAttribute?.('data-testid') || ''))
      assert.deepEqual(rows.map(r => r.getAttribute('data-testid')), ALL_KEYS.map(k => `more-nav-${k}`), 'seven rows, fixed order')
      assert.match(walk(sheet).map(e => e.textContent || '').join(' '), /更多入口/)
      await view.click(view.q(`more-nav-${key}`))
      assert.deepEqual(calls, [key], `${key}: its own callback, once`)
      assert.equal(view.q('more-nav-sheet'), null, `${key}: sheet closed after picking`)
    } finally { await view.unmount() }
  }
})

test('#221-5 (mounted): primary cells call their callbacks directly (one tap)', async () => {
  const { view, calls } = await mountBar()
  try {
    for (const id of ['btn-open-quota-hub', 'btn-open-trace', 'btn-open-library', 'btn-open-agents']) await view.click(view.q(id))
    assert.deepEqual(calls, ['hub', 'trace', 'library', 'agents'])
  } finally { await view.unmount() }
})

test('#221-6 (mounted): on 定时任务 the 更多 cell is selected and its sheet row is highlighted; never zero cells lit on a bar view', async () => {
  const { view } = await mountBar('schedules')
  try {
    const more = view.q('btn-open-more-nav')
    assert.ok(hasClass(more, 'is-active'))
    assert.equal(more.getAttribute('aria-current'), 'page')
    for (const id of ['btn-open-quota-hub', 'btn-open-trace', 'btn-open-library', 'btn-open-agents']) assert.ok(!hasClass(view.q(id), 'is-active'), `${id} not lit`)
    await view.click(more)
    const lit = ALL_KEYS.filter(k => hasClass(view.q(`more-nav-${k}`), 'is-active'))
    assert.deepEqual(lit, ['schedules'], 'current page highlighted in the sheet')
  } finally { await view.unmount() }
  for (const v of ['hub', 'trace', 'library', 'agents']) {
    const { view: v2, bar } = await mountBar(v)
    try {
      const lit = walk(bar).filter(el => el.tagName?.toLowerCase() === 'button' && hasClass(el, 'is-active')).map(el => el.getAttribute('data-testid'))
      assert.equal(lit.length, 1, `${v}: exactly one cell lit (${lit})`)
      assert.ok(!hasClass(v2.q('btn-open-more-nav'), 'is-active'), `${v}: 更多 not lit`)
    } finally { await v2.unmount() }
  }
})

// ── wiring (source) ─────────────────────────────────────────────────────

test('#221-7: Sidebar renders the tab bar only in the drawer; the desktop foot block is byte-identical to before', () => {
  const sidebar = read('src/client/components/Sidebar.jsx')
  assert.match(sidebar, /import \{ MobileTabBar \} from '\.\/MobileMoreNav\.jsx'/)
  assert.match(sidebar, /\{inDrawer \? \(\s*<MobileTabBar/, 'the drawer branch is the tab bar')
  assert.match(sidebar, /\) : \(\s*<div className=\{`ot-left-foot \$\{inDrawer \? 'ot-left-foot--tabs' : ''\}`\}>/, 'desktop keeps the original foot element')
  for (const id of ORIGINAL_TESTIDS) assert.match(sidebar, new RegExp(`data-testid="${id}"`), `${id} still on the desktop foot`)
  // Lock the desktop foot: the block from the original <div> to the closing </div> before </aside> hashes to the
  // pre-#221 value (main 5a5cd3a). Any edit to the desktop foot turns this red.
  const start = sidebar.indexOf("<div className={`ot-left-foot ${inDrawer ? 'ot-left-foot--tabs' : ''}`}>")
  const end = sidebar.indexOf('      )}\n    </aside>')
  assert.ok(start > 0 && end > start)
  const block = sidebar.slice(start, end)
  assert.equal(block.length, PRE_221_DESKTOP_FOOT_LENGTH, 'desktop foot length unchanged')
  // Todo 224 renamed the visible text of the library entry (5 spots, same length). Mapping the new name back to the
  // old one must give the pre-#221 bytes exactly, so nothing else in the desktop foot moved.
  assert.equal((block.match(/档案/g) || []).length, 5, 'the library entry carries the new name 5 times')
  assert.equal(sha(block.replaceAll('档案', '\u6587\u5e93')), PRE_221_DESKTOP_FOOT_SHA, 'desktop foot bytes unchanged apart from the Todo 224 rename')
  const bar = read('src/client/components/MobileMoreNav.jsx')
  assert.match(bar, /mobileNavSplit\(available\)/, 'the tab bar uses the split')
  assert.match(bar, /primary\.map\(/, 'cells come from primary')
  assert.match(bar, /MOBILE_NAV_ITEMS\.filter\(/, 'the sheet lists every destination')
})

test('#221-8: the drawer grid stays five columns and the #221 rules are an appended block', () => {
  const css = read('src/client/styles.css')
  assert.match(css, /\.ot-left-foot--tabs \{[^}]*grid-template-columns: repeat\(5, minmax\(0, 1fr\)\)/)
  const begin = css.indexOf('/* ---------- Todo 221 phone tab bar: primary + 更多 ---------- */')
  const finish = css.indexOf('/* Todo 221 end */')
  assert.ok(begin > 0 && finish > begin, 'own block present')
  const block = css.slice(begin, finish)
  assert.match(block, /\.ot-more-nav-sheet \{[^}]*position: fixed;[^}]*bottom: 0;/, 'bottom sheet')
  assert.match(block, /\.ot-more-nav-row\.is-active \{/, 'current page highlight')
  assert.doesNotMatch(block, /\.ot-left-foot--tabs \{/, 'the grid rule itself is not overridden')
  assert.doesNotMatch(block.replace(/\/\*[\s\S]*?\*\//g, ''), /#[0-9a-fA-F]{3,8}\b|rgba?\(/, 'tokens only, no hard-coded colour')
})

const sha = s => createHash('sha256').update(s).digest('hex')
const PRE_221_DESKTOP_FOOT_LENGTH = 5676
const PRE_221_DESKTOP_FOOT_SHA = 'a3ab7bc1a0fbaeea31354092676368a573f4a9b1604e506b2afd5de65086864e'
