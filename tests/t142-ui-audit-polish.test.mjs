/**
 * Todo #142: UI usability & visual polish audit regression suite.
 * Locks in token-level AA contrast ratios (light & dark), >= 40px phone touch targets,
 * usability fixes (board narrow jump pill, drawer Markdown + CTA order + delete/close separator,
 * direct create-and-dispatch, weighted trace stats, cmdk focus indicator), token consolidation,
 * and anti-AI-ism copy rules.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
const css = read('../src/client/styles.css')
const drawerJsx = read('../src/client/components/TodoDrawer.jsx')
const dialogsJsx = read('../src/client/components/Dialogs.jsx')
const kanbanJsx = read('../src/client/components/KanbanBoard.jsx')
const chatJsx = read('../src/client/components/ChatPane.jsx')
const indexJsx = read('../src/client/index.jsx')

const lum = rgb => {
  const [r, g, b] = rgb.map(v => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const cr = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}
const mix = (a, b, pctA) => a.map((v, i) => v * (pctA / 100) + b[i] * (1 - pctA / 100))
const hex = s => [0, 2, 4].map(i => parseInt(s.slice(1 + i, 3 + i), 16))

test('#142 contrast: dark & light tint tokens resolve to >= 4.5:1 AA against host canvas', () => {
  const darkBlock = css.slice(css.indexOf(':root[data-scheme="dark"]'), css.indexOf('\nbody {'))
  const lightBlock = css.slice(0, css.indexOf(':root[data-scheme="dark"]'))

  const check = (scheme, block, host, pairs) => {
    const canvasMix = block.match(/--ot-canvas: color-mix\(in srgb, var\(--theme-card-bg, .*\) ([\d.]+)%, (#[a-f0-9]{6})\);/i)
    assert.ok(canvasMix, `${scheme} --ot-canvas uses the host surface`)
    const canvas = mix(host, hex(canvasMix[2]), Number(canvasMix[1]))
    for (const [bgToken, fgToken] of pairs) {
      const m = block.match(new RegExp(`${bgToken}:\\s*color-mix\\(in srgb,\\s*var\\(${fgToken}\\)\\s*([\\d.]+)%,\\s*var\\(--ot-canvas\\)\\);`))
      assert.ok(m, `${scheme} ${bgToken} mixes ${fgToken} with --ot-canvas`)
      const fgColor = block.match(new RegExp(`${fgToken}:\\s*(#[a-f0-9]{6});`, 'i'))
      assert.ok(fgColor, `${scheme} ${fgToken} defines a colour`)
      const fg = hex(fgColor[1])
      const ratio = cr(fg, mix(fg, canvas, Number(m[1])))
      assert.ok(ratio >= 4.5, `${scheme} ${bgToken} contrast ${ratio.toFixed(2)}:1 >= 4.5:1`)
    }
  }
  check('dark', darkBlock, [42, 42, 42], [
    ['--ot-auto-bg', '--ek-brand'],
    ['--ot-tag-feature-bg', '--ek-brand'],
    ['--ot-tag-bug-bg', '--ek-brick'],
    ['--ot-proj-emerald-bg', '--ek-sage'],
    ['--ot-proj-rose-bg', '--ek-brick'],
    ['--ot-proj-blue-bg', '--ek-brand'],
  ])
  check('light', lightBlock, [255, 255, 255], [
    ['--ot-proj-emerald-bg', '--ek-sage'],
    ['--ot-auto-bg', '--ek-brand'],
  ])
})

test('#142 contrast: paused schedule card and decision topic name drop opacity dilution; active nav time & md th stay AA', () => {
  assert.doesNotMatch(css, /\.ot-sch-card\.is-paused\s*\{[^}]*opacity:/, 'paused schedule card must not dilute text via opacity')
  assert.match(css, /\.ot-sch-card\.is-paused\s*\{[^}]*border-style:\s*dashed/, 'paused schedule card uses dashed border')
  assert.doesNotMatch(css, /\.ot-decision-topic-name\s*\{[^}]*opacity:/, 'decision topic name must not use opacity')
  assert.match(css, /\.ot-decision-topic-name\s*\{[^}]*color:\s*var\(--ot-meta\)/)
  assert.match(css, /\.ot-nav-item\.is-active\s+\.ot-nav-item-time\s*\{\s*color:\s*var\(--ek-nav-content-fg\);/)
  assert.match(css, /\.ot-md th\s*\{[^}]*color:\s*var\(--ot-text\)/)
  assert.match(css, /\.ot-proj-chip--indigo\s*\{\s*background:\s*var\(--ot-indigo-bg\);\s*color:\s*var\(--ot-indigo-fg\);/)
})

test('#142 phone touch targets: queue buttons, cmdk input, schedule link and switch all meet 40px floor', () => {
  const section = css.slice(css.indexOf('/* ---------- Todo #142:'))
  assert.ok(section.length > 200, '#142 CSS section present')
  assert.match(section, /@media \(max-width: 780px\)[\s\S]*\.ot-queue-act-btn\s*\{[^}]*min-height:\s*40px/)
  assert.match(section, /@media \(max-width: 780px\)[\s\S]*\.ot-cmdk-input\s*\{[^}]*min-height:\s*40px/)
  assert.match(section, /@media \(max-width: 780px\)[\s\S]*\.ot-sch-todo-link\s*\{[^}]*min-height:\s*40px/)
  assert.match(section, /@media \(max-width: 780px\)[\s\S]*\.ot-switch,\s*\.ot-switch\[data-state="checked"\]\s*\{[^}]*box-sizing:\s*content-box[^}]*border:\s*9px solid transparent[^}]*background-clip:\s*padding-box/)
  assert.match(section, /\.ot-sch-todo-link\s*\{\s*text-align:\s*left;/)
})

test('#142 usability: CreateTaskDialog exposes direct 创建并派工 without Worktree jargon', () => {
  assert.match(dialogsJsx, /data-testid="btn-submit-and-start"/)
  assert.match(dialogsJsx, /创建并派工/)
  assert.match(dialogsJsx, /创建后立即派工执行/)
  assert.doesNotMatch(dialogsJsx, /创建后立即在隔离 Worktree 启动执行/)
})

test('#142 usability: TodoDrawer renders Markdown spec, separates delete/close, and puts primary CTA rightmost on changes gate', () => {
  assert.match(drawerJsx, /renderChatMarkdown\(todo\.spec/)
  assert.match(drawerJsx, /renderChatMarkdown\(todo\.plan\)/)
  assert.match(drawerJsx, /renderChatMarkdown\(todo\.evidence\.deliverable\)/)
  assert.match(drawerJsx, /className="ot-head-close-sep ot-desktop-only"/)
  assert.match(drawerJsx, /data-gate=\{todo\?\.gateKind \|\| ''\}/)
  assert.match(css, /\.ot-drawer--task\[data-gate="changes"\]\s+\.ot-dialog-foot\s*>\s*\.ot-btn--primary\s*\{\s*order:\s*2;\s*\}/)
})

test('#142 usability: KanbanBoard narrow jump pill, concise tool count, trace model column width, cmdk focus bar', () => {
  assert.match(kanbanJsx, /data-testid="btn-board-jump-confirm"/)
  assert.match(kanbanJsx, /\? `已调 \$\{td\.liveActivity\.toolCount\} 次工具`/)
  assert.doesNotMatch(kanbanJsx, /运行中 · 已调 \$\{td\.liveActivity\.toolCount\} 次工具/)
  assert.match(css, /@media \(min-width: 981px\)\s*\{\s*\.ek-trace-stats\s*\{\s*grid-template-columns:\s*minmax\(156px,\s*1\.8fr\)/)
  assert.match(css, /\.ot-cmdk-item\[data-selected="true"\]\s*\{[^}]*box-shadow:\s*inset 2px 0 0 var\(--ek-brand\)/)
  assert.match(chatJsx, /color:\s*'var\(--ot-meta\)'[^>]*>本轮结束后按序发送/)
})

test('#142 tokens & copy: index.jsx uses design tokens and client UI has zero AI buzzwords', () => {
  assert.doesNotMatch(indexJsx, /fontSize:\s*12\b/)
  assert.match(indexJsx, /fontSize:\s*'var\(--ot-fs-xs\)'/)
  assert.doesNotMatch(css, /\/\* ---------- Todo #142:[\s\S]*?(?:#[0-9a-fA-F]{3,8}\b|rgba?\()/, '#142 CSS adds zero hard-coded colors')
  const files = [dialogsJsx, drawerJsx, kanbanJsx, chatJsx, indexJsx]
  for (const src of files) {
    assert.doesNotMatch(src, /['"`][^'"`]*(?:智能|无缝|一键|极致)[^'"`]*['"`]/)
  }
})
