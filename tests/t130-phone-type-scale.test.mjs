import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Todo #130: phone UI polish. One type scale for the whole plugin on phones (it used to cover the Agent page
// only), unitless line heights on the board card, a task-drawer action bar that wraps instead of sliding off the
// screen and keeps clear of the home indicator, readable chat body text, and the narrow-screen leftovers the
// audit found (schedule card, drawer tabs, lane tabs, GitHub token button, settings project buttons).
//
// Real-browser evidence (Chromium 1243 headless via Playwright, the committed dist/client.mjs against main's,
// fake host page; driver, reports and screenshots in ~/.hermes/workspace/ekko-todo-evidence/t130/):
//   Phone, 15 scenes (8 page views + 7 drawer states) x {390x844, 360x780, 320x568} x {light, dark}; before -> after,
//   the same in light and dark:
//     smallest text (project monogram glyph aside)   12 -> 13 px at all three widths
//     text lines cut by a clipping box               7 -> 0   (one element, the managing-topic name, in 7 drawers)
//     controls off-screen or cut at an edge          2 / 3 / 6 -> 0   (390 / 360 / 320)
//     drawer action bars with every button visible   6 / 5 / 5 of 7 -> 7 of 7
//     drawer action bars with every button tappable  6 / 6 / 5 of 7 -> 7 of 7
//     page scrolls sideways                          0 -> 0   (was never the problem)
//   Not a defect before this card, reported as measured: the three review buttons fitted a 390px screen at
//   13px (5..372px); they were cut at 360 and 320. The failed state (four buttons) was cut at all three widths.
//   The board card title was not cut at 13px either; the px line height only cuts once the text is 15px.
//   Safe area (CDP inset 34px): action bar padding-bottom 12px -> 34px; with no inset 12px -> 12px.
//   Desktop, 1440 / 1024 / 781px x light / dark, 82 scenes: computed font-size, line-height, padding, min-height
//   and box of every element identical in 82 of 82; screenshots byte-identical in 78 of 82. The other 4 are the
//   Agent page, whose avatar strip differs between two runs of the same build.
//   Removal check (mutate.py, 55 mutants: every declaration and selector of the #130 section, the two line
//   heights, the title token, the JSX row, the drawer class, a primary button): 55 red, controls green.
//
// These tests resolve the real src/client/styles.css for a phone (390px) and a desktop (1440px) viewport.
// Pixel measurements come from a real browser; see the block above.

const pkgRoot = new URL('../', import.meta.url).pathname
const read = p => readFileSync(join(pkgRoot, p), 'utf8')
const css = read('src/client/styles.css')
const drawerJsx = read('src/client/components/TodoDrawer.jsx')
const settingsJsx = read('src/client/components/SettingsPanel.jsx')
const schedulesJsx = read('src/client/components/SchedulesView.jsx')

const PHONE = 390
const NARROW = 320
const DESKTOP = 1440

// ---------------------------------------------------------------- tiny stylesheet reader
function parseRules(text) {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  let order = 0
  const walk = (body, media) => {
    let i = 0
    while (i < body.length) {
      const open = body.indexOf('{', i)
      if (open < 0) break
      let depth = 1, j = open + 1
      while (j < body.length && depth > 0) { if (body[j] === '{') depth++; else if (body[j] === '}') depth--; j++ }
      const prelude = body.slice(i, open).trim()
      const inner = body.slice(open + 1, j - 1)
      if (prelude.startsWith('@media')) walk(inner, prelude)
      else if (!prelude.startsWith('@')) {
        const decls = {}
        for (const d of inner.split(';')) {
          const k = d.indexOf(':')
          if (k < 0) continue
          let value = d.slice(k + 1).trim()
          const important = /!important$/.test(value)
          if (important) value = value.replace(/\s*!important$/, '')
          decls[d.slice(0, k).trim()] = { value, important }
        }
        for (const selector of prelude.split(',')) rules.push({ selector: selector.trim().replace(/\s+/g, ' '), decls, media, order: order++ })
      }
      i = j
    }
  }
  walk(src, null)
  return rules
}
const RULES = parseRules(css)

function mediaApplies(media, width) {
  if (!media) return true
  const max = /\(max-width:\s*(\d+)px\)/.exec(media)
  const min = /\(min-width:\s*(\d+)px\)/.exec(media)
  if (!max && !min) return false // hover / pointer / reduced-motion: not the default screen
  return (!max || width <= Number(max[1])) && (!min || width >= Number(min[1]))
}

/** The declaration that wins for one exact selector at a viewport width (!important first, then source order). */
function winner(selector, prop, width) {
  let best = null
  for (const rule of RULES) {
    if (rule.selector !== selector || !rule.decls[prop] || !mediaApplies(rule.media, width)) continue
    const d = rule.decls[prop]
    if (!best || (d.important ? 1 : 0) > (best.important ? 1 : 0) || ((d.important ? 1 : 0) === (best.important ? 1 : 0) && rule.order > best.order)) best = { ...d, order: rule.order, media: rule.media }
  }
  return best
}
const declared = (selector, prop, width) => winner(selector, prop, width)?.value ?? ''

/** Custom properties of :root at a width, with var() resolved. The host leaves --font-size-base unset here. */
function rootVar(name, width) {
  const raw = declared(':root', name, width)
  assert.ok(raw, `${name} is defined on :root at ${width}px`)
  return resolve(raw, width)
}
function resolve(value, width) {
  let v = value
  for (let i = 0; i < 8 && v.includes('var('); i++) {
    v = v.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]+))?\)/g, (_, name, fallback) => {
      const own = declared(':root', name, width)
      return own || (fallback ?? '').trim()
    })
  }
  return v
}
const px = value => { const m = /^(-?\d+(?:\.\d+)?)px$/.exec(value); assert.ok(m, `"${value}" is a px length`); return Number(m[1]) }
const fontPx = (selector, width) => px(resolve(declared(selector, 'font-size', width), width))
/** A unitless line-height, as a number. `calc(a / b)` and `calc(a * b / c)` are evaluated. */
function ratio(value) {
  const calc = /^calc\(([\d.\s*/]+)\)$/.exec(value)
  const expr = calc ? calc[1] : value
  assert.match(expr, /^[\d.\s*/]+$/, `"${value}" is unitless`)
  const tokens = expr.trim().split(/\s+/)
  let out = Number(tokens[0])
  for (let i = 1; i < tokens.length; i += 2) out = tokens[i] === '*' ? out * Number(tokens[i + 1]) : out / Number(tokens[i + 1])
  return out
}

// The #130 section of the stylesheet: from its header comment to the next Todo section (or EOF).
const SECTION_AT = css.indexOf('/* ---------- Todo #130: one phone type scale for the whole plugin')
const NEXT_SECTION_AT = SECTION_AT >= 0 ? css.indexOf('/* ---------- Todo #', SECTION_AT + 1) : -1
const SECTION = SECTION_AT >= 0 ? css.slice(SECTION_AT, NEXT_SECTION_AT >= 0 ? NEXT_SECTION_AT : css.length) : ''

// ---------------------------------------------------------------- A. one phone type scale
test('#130 phones: the two small type steps move to 13 / 15 for every page, titles to 16', () => {
  assert.equal(rootVar('--ot-fs-xs', PHONE), '13px')
  assert.equal(rootVar('--ot-fs-sm', PHONE), '15px')
  assert.equal(rootVar('--ot-fs-md', PHONE), '16px')
  assert.equal(rootVar('--ot-fs-lg', PHONE), '20px', 'the large step is the same on both')
  // The remap reads the phone tokens, so the Agent page (which set the same two tokens first) and the rest agree.
  assert.equal(declared(':root', '--ot-fs-xs', PHONE), 'var(--ot-fs-m-caption)')
  assert.equal(declared(':root', '--ot-fs-sm', PHONE), 'var(--ot-fs-m-body)')
  assert.equal(declared(':root', '--ot-fs-md', PHONE), 'var(--ot-fs-m-title)')
  assert.equal(declared('.ot-agents-view', '--ot-fs-sm', PHONE), 'var(--ot-fs-m-body)', 'the Agent page rule of the earlier card is still there')
  assert.equal(declared('.ot-am-wrap', '--ot-fs-xs', PHONE), 'var(--ot-fs-m-caption)')
})

test('#130 phones: the remap is on :root, so portals outside .ot-shell (task drawer, dialogs) get it too', () => {
  const rule = RULES.find(r => r.selector === ':root' && r.decls['--ot-fs-sm'] && r.media)
  assert.ok(rule, 'a :root rule inside a media query sets --ot-fs-sm')
  assert.match(rule.media, /\(max-width:\s*780px\)/)
  assert.equal(RULES.filter(r => r.selector === ':root' && r.decls['--ot-fs-sm']).length, 2, 'one desktop definition, one phone remap')
})

test('#130 desktop: the type tokens are what they were (12 / host base or 13 / 15 / 20)', () => {
  assert.equal(declared(':root', '--ot-fs-xs', DESKTOP), '12px')
  assert.equal(declared(':root', '--ot-fs-sm', DESKTOP), 'var(--font-size-base, 13px)')
  assert.equal(declared(':root', '--ot-fs-md', DESKTOP), '15px')
  assert.equal(declared(':root', '--ot-fs-lg', DESKTOP), '20px')
  assert.equal(rootVar('--ot-fs-sm', DESKTOP), '13px')
  assert.equal(rootVar('--ot-fs-xs', 781), '12px', '781px is still desktop')
  assert.equal(rootVar('--ot-fs-xs', 780), '13px', '780px is the phone layout')
})

test('#130 desktop is untouched: every rule of the #130 section sits inside a phone media query', () => {
  assert.ok(SECTION_AT > 0, 'the #130 section exists')
  const top = SECTION.replace(/\/\*[\s\S]*?\*\//g, '')
  let depth = 0, outside = ''
  for (const ch of top) { if (ch === '{') depth++; else if (ch === '}') depth--; else if (depth === 0) outside += ch }
  const preludes = outside.split('\n').map(s => s.trim()).filter(Boolean)
  assert.deepEqual(preludes, ['@media (max-width: 780px)', '@media (max-width: 359px)'])
  const sectionRules = parseRules(SECTION)
  const first = sectionRules.find(r => r.selector === '.ot-card-title' && r.media && r.decls['line-height'])
  assert.ok(first, 'the section starts with the phone card title rule')
  const mine = sectionRules.filter(r => r.order >= first.order)
  assert.ok(mine.length >= 20, `${mine.length} rules in the section`)
  for (const rule of mine) assert.match(rule.media || '', /\(max-width:\s*(780|359)px\)/, `${rule.selector} is phone-only`)
})

// ---------------------------------------------------------------- D. chat body
test('#130 phones: chat Markdown body is 15px with a unitless line height; code, tables stay one step smaller', () => {
  assert.equal(fontPx('.ot-md', PHONE), 15)
  assert.equal(fontPx('.ot-md', DESKTOP), 13)
  assert.ok(ratio(declared('.ot-md', 'line-height', PHONE)) >= 1.5, 'body line height is a ratio, so it grows with the text')
  assert.equal(fontPx('.ot-msg-human', PHONE), 15, 'the user bubble matches the Chief reply')
  // The declarations locked by tests/chat-code-block-wraps.test.mjs are not rewritten: they follow the token.
  for (const selector of ['.ot-md code', '.ot-md pre', '.ot-md table', '.ot-md th']) {
    assert.equal(declared(selector, 'font-size', PHONE), 'var(--ot-fs-xs)', `${selector} still reads the caption token`)
    assert.equal(fontPx(selector, PHONE), 13)
    assert.equal(fontPx(selector, DESKTOP), 12)
  }
  assert.equal(declared('.ot-md pre', 'white-space', PHONE), 'pre-wrap')
  assert.equal(declared('.ot-md pre', 'max-width', PHONE), '100%')
  assert.equal(declared('.ot-md-table', 'overflow-x', PHONE), 'auto')
})

// ---------------------------------------------------------------- B. card title line height
test('#130 board card: title and #ID line heights are unitless, and equal 17.5px on desktop as before', () => {
  for (const selector of ['.ot-card-title', '.ot-card-row1 .ot-card-num']) {
    for (const width of [DESKTOP, PHONE]) assert.doesNotMatch(declared(selector, 'line-height', width), /px/, `${selector} at ${width}px has no px line height`)
  }
  assert.equal(fontPx('.ot-card-title', DESKTOP), 13)
  assert.equal(fontPx('.ot-card-num', DESKTOP), 12)
  assert.ok(Math.abs(ratio(declared('.ot-card-title', 'line-height', DESKTOP)) * 13 - 17.5) < 1e-9, 'desktop title line box is 17.5px')
  assert.ok(Math.abs(ratio(declared('.ot-card-row1 .ot-card-num', 'line-height', DESKTOP)) * 12 - 17.5) < 1e-9, 'desktop #ID line box is 17.5px')
})

test('#130 phones: a two-line card title has room for CJK glyphs and emoji, and the #ID lines up with its first line', () => {
  const title = ratio(declared('.ot-card-title', 'line-height', PHONE))
  assert.ok(title >= 1.4, `title line height ${title} >= 1.4`)
  assert.equal(fontPx('.ot-card-title', PHONE), 15)
  assert.equal(fontPx('.ot-card-num', PHONE), 13)
  const num = ratio(declared('.ot-card-row1 .ot-card-num', 'line-height', PHONE))
  assert.ok(Math.abs(title * 15 - num * 13) < 1e-9, `title line box ${title * 15}px == #ID line box ${num * 13}px`)
  assert.equal(declared('.ot-card-title', '-webkit-line-clamp', PHONE), '2', 'still clamped to two lines')
})

test('#130 no rule pairs a type token with a px line height that is too tight for the phone size', () => {
  const phone = { xs: 13, sm: 15 }
  const tight = []
  for (const rule of RULES) {
    const fs = /var\(--ot-fs-(xs|sm)\)/.exec(rule.decls['font-size']?.value || '')
    const lh = /^([\d.]+)px$/.exec(rule.decls['line-height']?.value || '')
    if (fs && lh && Number(lh[1]) / phone[fs[1]] < 1.3) tight.push(`${rule.selector} ${lh[0]}`)
  }
  assert.deepEqual(tight, [])
})

// ---------------------------------------------------------------- A. boxes sized for 12px text
test('#130 phones: boxes that were sized for 12px text grow with the 13px caption', () => {
  const caption = px(rootVar('--ot-fs-xs', PHONE))
  const grown = { '.ot-tag': 18, '.ot-state-pill': 18, '.ot-decision-badge': 18, '.ot-role-badge': 18, '.ot-managing-topic': 18, '.ot-effort-pill': 20, '.ot-chip-btn': 24, '.ot-attached-chip': 22, '.ot-tool-pill': 24, '.ot-auth-pill': 24 }
  for (const [selector, desktop] of Object.entries(grown)) {
    assert.equal(declared(selector, 'height', DESKTOP), `${desktop}px`, `${selector} keeps its desktop height`)
    assert.equal(declared(selector, 'height', PHONE), 'auto', `${selector} is sized by its content on phones`)
    const min = px(declared(selector, 'min-height', PHONE))
    assert.ok(min >= caption * 1.4, `${selector} min-height ${min}px holds one ${caption}px line (>= ${caption * 1.4}px)`)
    assert.ok(min >= Math.min(desktop, 22), `${selector} does not get smaller than on desktop`)
  }
  const fixed = { '.ot-filter-count-badge': [14, 16], '.ot-brief-opt-key': [15, 18], '.ot-qopt-idx': [18, 20] }
  for (const [selector, [desktop, phone]] of Object.entries(fixed)) {
    assert.equal(declared(selector, 'height', DESKTOP), `${desktop}px`)
    assert.equal(declared(selector, 'height', PHONE), `${phone}px`)
    assert.ok(phone >= caption + 3, `${selector} ${phone}px box holds a ${caption}px glyph`)
  }
  assert.equal(declared('.ot-brief-opt-key', 'width', PHONE), '18px')
  assert.equal(declared('.ot-qopt-idx', 'width', PHONE), '20px')
  assert.equal(declared('.ot-filter-count-badge', 'min-width', PHONE), '16px')
})

test('#130 phones: the managing-topic name in the drawer head is not cut by its own ellipsis box', () => {
  // The span clips (overflow: hidden for the ellipsis) and inherited line-height: 1, so its box was exactly one
  // font-size tall: 2px of every glyph row were cut, at 12px before this card as well.
  assert.equal(declared('.ot-managing-topic__name', 'overflow', PHONE), 'hidden')
  assert.equal(declared('.ot-managing-topic', 'line-height', DESKTOP), '1')
  assert.ok(ratio(declared('.ot-managing-topic__name', 'line-height', PHONE)) >= 1.4)
  assert.equal(declared('.ot-managing-topic__name', 'line-height', DESKTOP), '', 'desktop is unchanged')
})

// ---------------------------------------------------------------- C. task drawer action bar
test('#130 phones: dialog footers wrap; on desktop they are one row as before', () => {
  assert.equal(declared('.ot-dialog-foot', 'flex-wrap', PHONE), 'wrap')
  assert.equal(declared('.ot-dialog-foot', 'flex-wrap', DESKTOP), '')
  assert.equal(declared('.ot-dialog-foot', 'padding', DESKTOP), '12px 18px')
  assert.equal(declared('.ot-dialog-foot', 'justify-content', DESKTOP), 'flex-end')
})

test('#130 phones: the task drawer action bar keeps clear of the home indicator', () => {
  const padding = declared('.ot-drawer--task .ot-dialog-foot', 'padding', PHONE)
  assert.match(padding, /max\(12px, env\(safe-area-inset-bottom\)\)$/, `bottom padding of "${padding}"`)
  assert.equal(declared('.ot-drawer--task .ot-dialog-foot', 'padding', DESKTOP), '')
  // The drawer fills the screen on phones, which is why its bar is the one that needs the inset.
  assert.equal(declared('.ot-drawer--task', 'height', PHONE), '100dvh')
})

test('#130 phones: action bar buttons fill their row, may wrap their label, and never exceed the bar', () => {
  const item = '.ot-drawer--task .ot-dialog-foot > *'
  assert.equal(declared(item, 'flex', PHONE), '1 1 auto')
  assert.equal(declared(item, 'min-width', PHONE), '0')
  assert.equal(declared(item, 'max-width', PHONE), '100%')
  assert.equal(declared('.ot-drawer--task .ot-dialog-foot > .ot-btn', 'white-space', PHONE), 'normal')
  assert.equal(declared('.ot-btn', 'white-space', DESKTOP), 'nowrap')
  assert.equal(declared(item, 'flex', DESKTOP), '')
})

test('#130 phones: the primary action is the full-width bottom row of the action bar', () => {
  const primary = '.ot-drawer--task .ot-dialog-foot > .ot-btn--primary'
  assert.equal(declared(primary, 'order', PHONE), '2')
  assert.equal(declared(primary, 'flex-basis', PHONE), '100%')
  assert.equal(declared(primary, 'order', DESKTOP), '')
  // The longest secondary pair of the review gate fits one row of a 320px screen at 15px:
  // (4 + 10 glyphs) * 15px + 2 * 26px button chrome + 8px gap = 270px <= 320 - 2 * 12.
  const pair = (4 + 10) * 15 + 2 * 26 + 8
  assert.ok(pair <= NARROW - 2 * 12, `${pair}px fits`)
})

test('#130 the selectors of the action bar rules match what TodoDrawer renders', () => {
  assert.match(drawerJsx, /className="[^"]*\bot-drawer--task\b[^"]*"/, 'the drawer carries .ot-drawer--task')
  const foot = drawerJsx.slice(drawerJsx.indexOf('<div className="ot-dialog-foot">'))
  assert.ok(foot.startsWith('<div className="ot-dialog-foot">'), 'the action bar is .ot-dialog-foot')
  // Every gate has exactly one primary action, as a direct child button of the bar.
  for (const label of ['开始执行', '原地继续重试', '批准方案并开工', '验收完成']) {
    const at = foot.indexOf(label)
    assert.ok(at > 0, `${label} is in the bar`)
    assert.match(foot.slice(foot.lastIndexOf('<button', at), at), /className="ot-btn ot-btn--primary"/, `${label} is the primary button`)
  }
  assert.match(foot, /className=\{todo\.gateKind === 'changes' \? 'ot-btn ot-btn--primary' : 'ot-btn ot-btn--danger'\}/, 'rework is primary when the review asked for changes')
  assert.match(foot, /className=\{todo\.gateKind === 'changes' \? 'ot-btn ot-btn--danger' : 'ot-btn ot-btn--primary'\}/, 'merge is primary otherwise')
  for (const label of ['独立审查', '按审查意见返工', '不采纳意见，直接合并', '标记完成', '从头重跑', '先出方案']) assert.ok(foot.includes(label), `${label} is still offered`)
})

test('#130 the safe-area rules of earlier cards are still in place', () => {
  assert.equal(declared('.ot-decision-foot', 'padding-bottom', PHONE), 'max(14px, env(safe-area-inset-bottom))')
  assert.equal(declared('.ot-composer-wrap', 'padding-bottom', PHONE), 'max(18px, env(safe-area-inset-bottom))')
  // The lane rule had been overridden by a later unscoped desktop rule (2px 8px 8px on phones); #130 restores it.
  assert.equal(declared('.ot-lane-body', 'padding', PHONE), '10px 12px max(14px, env(safe-area-inset-bottom))')
  assert.equal(declared('.ot-lane-body', 'padding', DESKTOP), '2px var(--ot-sp-2) var(--ot-sp-2)')
  // ... and so are the 40px touch targets of the brief card and the buttons.
  assert.equal(declared('.ot-btn', 'min-height', PHONE), '40px')
  assert.equal(declared('.ot-brief-opt-chip', 'min-height', PHONE), '40px')
  assert.equal(declared('.ot-brief-input-row .ot-btn', 'min-height', PHONE), '40px')
  assert.equal(declared('.ot-brief-input-row .ot-input', 'min-height', PHONE), '40px')
})

// ---------------------------------------------------------------- E. leftovers found by the audit
test('#130 phones: the four task drawer tabs use the caption step and fit a 360px screen', () => {
  const selector = '.ot-drawer--task .ot-tabs-trigger'
  assert.equal(fontPx(selector, PHONE), 13)
  assert.equal(declared(selector, 'font-size', DESKTOP), '')
  const pad = px(declared(selector, 'padding', PHONE).split(/\s+/)[1])
  assert.match(drawerJsx, /<Tabs\.Trigger value="spec" className="ot-tabs-trigger">概览与方案</)
  // 概览与方案 / 执行对话 (1) / 代码 Diff (0) / 状态记录: CJK glyphs are 1em; " (1)" is about 1.5em and " Diff (0)"
  // about 3.5em in the system font. Plus the list's own 8px + 18px padding. Measured in the browser: 353px.
  const em = [5, 4 + 1.5, 2 + 3.5, 4]
  const width = em.reduce((sum, n) => sum + n * 13 + 2 * pad, 0) + 8 + 18
  assert.ok(width <= 360, `tabs need about ${Math.round(width)}px`)
  // At the 15px body step and the desktop 10px padding the same labels need more than a 390px screen.
  assert.ok(em.reduce((sum, n) => sum + n * 15 + 2 * 10, 0) + 8 + 18 > 390)
})

test('#130 phones: a schedule card stacks its text above its action buttons', () => {
  assert.equal(declared('.ot-sch-card', 'flex-direction', PHONE), 'column')
  assert.equal(declared('.ot-sch-card', 'align-items', PHONE), 'stretch')
  assert.equal(declared('.ot-sch-card', 'gap', PHONE), '10px', 'row gap between the text block and the buttons')
  assert.equal(declared('.ot-sch-card', 'gap', DESKTOP), '14px')
  assert.equal(declared('.ot-sch-card-acts', 'justify-content', PHONE), 'flex-end')
  assert.equal(declared('.ot-sch-card', 'flex-direction', DESKTOP), '')
  assert.equal(declared('.ot-sch-card', 'align-items', DESKTOP), 'center')
  assert.match(schedulesJsx, /className="ot-sch-card-main"/)
  assert.match(schedulesJsx, /className="ot-sch-card-acts"/)
})

test('#130 phones: long settings buttons wrap instead of leaving the screen', () => {
  assert.equal(declared('.ot-gh-auth-actions .ot-btn', 'white-space', PHONE), 'normal')
  assert.equal(declared('.ot-gh-auth-actions .ot-btn', 'max-width', PHONE), '100%')
  assert.equal(declared('.ot-gh-auth-actions .ot-btn', 'white-space', DESKTOP), '')
  // The import / add-project pair is laid out inline in SettingsPanel: it wraps and never exceeds its row.
  const at = settingsJsx.indexOf('data-testid="btn-settings-import-github"')
  const row = settingsJsx.slice(settingsJsx.lastIndexOf('<div style=', at), at)
  assert.match(row, /display: 'inline-flex'/)
  assert.match(row, /flexWrap: 'wrap'/)
  assert.match(row, /maxWidth: '100%'/)
})

test('#130 narrow phones (under 360px): four lane tabs show their full labels and the cut board title is dropped', () => {
  assert.equal(declared('.ot-lane-tab', 'gap', NARROW), '3px')
  assert.equal(declared('.ot-lane-tab', 'padding', NARROW), '0 2px')
  assert.equal(declared('.ot-lane-tabs', 'gap', NARROW), '2px')
  assert.equal(declared('.ot-lane-tabs', 'padding-right', NARROW), declared('.ot-lane-tabs', 'padding-left', NARROW), 'the strip stays symmetric')
  assert.equal(declared('.ot-lane-tabs', 'padding-right', NARROW), '6px')
  assert.equal(declared('.ot-lane-tab', 'gap', 360), '5px', '360px and wider keep the roomier tabs')
  // dot 7 + label 3 glyphs + two-digit count, in a quarter of the strip
  const tab = (NARROW - 2 * px(declared('.ot-lane-tabs', 'padding-left', NARROW)) - 3 * 2) / 4
  const need = 7 + 3 + 3 * 13 + 3 + 2 * 8 + 2 * 2
  assert.ok(need <= tab, `a lane tab needs ${need}px of ${tab}px`)
  assert.equal(declared('.ot-board-head-left .ot-board-title', 'display', NARROW), 'none')
  assert.equal(declared('.ot-board-head-left .ot-board-title', 'display', 360), '')
})
