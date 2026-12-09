// Todo 255: board visual pass after the reference kanban (light lane head on the canvas, grey well under the cards,
// white cards in light, short inset status accent, neutral kind tag, readable folded lane).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '')
const css = stripComments(read('../src/client/styles.css'))
const board = read('../src/client/components/KanbanBoard.jsx')

// Declarations of the last top-level rule (outside @media) with exactly this selector.
function lastDecls(sel) {
  const flat = css.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '')
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const all = [...flat.matchAll(new RegExp(`(?:^|\\})\\s*${esc}\\s*\\{([^}]*)\\}`, 'g'))]
  assert.ok(all.length, `rule ${sel} exists`)
  const out = {}
  for (const d of all.at(-1)[1].split(';')) {
    const i = d.indexOf(':')
    if (i > 0) out[d.slice(0, i).trim()] = d.slice(i + 1).trim()
  }
  return out
}
const rootBlocks = () => [...css.matchAll(/:root(\[data-scheme="dark"\])?\s*\{([^}]*)\}/g)]

test('Todo 255: card surface tokens exist for both schemes and the card uses them', () => {
  const light = rootBlocks().find(m => !m[1] && /--ot-card-surface:/.test(m[2]))
  const dark = rootBlocks().find(m => m[1] && /--ot-card-surface:/.test(m[2]))
  assert.ok(light && dark, 'light and dark both define --ot-card-surface')
  assert.match(light[2], /--ot-card-surface: var\(--ot-canvas\);/, 'light: white card on the grey well')
  assert.match(dark[2], /--ot-card-surface: var\(--ot-bg-2\);/, 'dark: the raised step stays')
  assert.equal(lastDecls('.ot-card').background, 'var(--ot-card-surface)')
  assert.match(lastDecls('.ot-card:hover').background, /var\(--ot-card-surface-hover\)/)
})

test('Todo 255: the status accent is an inset bar coloured per tone, not a full-height border', () => {
  for (const tone of ['doing', 'reviewing', 'human', 'ready', 'chief', 'failed', 'done']) {
    const d = lastDecls(`.ot-card--${tone}`)
    assert.ok(d['--ot-card-accent'], `${tone} sets an accent colour`)
    assert.equal(d['border-left'], undefined, `${tone} no longer draws a 3px border`)
  }
  const bar = lastDecls('.ot-card::before')
  assert.equal(bar.background, 'var(--ot-card-accent, transparent)')
  assert.equal(bar.width, '3px')
  assert.equal(bar['pointer-events'], 'none')
  assert.equal(lastDecls('.ot-card[class*="ot-card--"]')['border-left-color'], 'transparent')
  // Finished cards stay quiet: no accent.
  assert.equal(lastDecls('.ot-board-grid .ot-card.is-done')['--ot-card-accent'], 'transparent')
  // The run strip and the shimmer are untouched product UI.
  assert.match(board, /data-testid=\{`card-run-strip-\$\{td\.id\}`\}/)
  assert.match(board, /className=\{`ot-card-shimmer /)
})

test('Todo 255: lane head on the canvas, well behind the body, folded lane keeps the well', () => {
  assert.equal(lastDecls('.ot-board-grid .ot-lane').background, 'transparent')
  assert.equal(lastDecls('.ot-board-grid .ot-lane .ot-lane-head').background, 'transparent')
  const well = lastDecls('.ot-board-grid .ot-lane:not(.ot-lane--collapsed)::before')
  assert.equal(well.background, 'var(--ot-well)')
  assert.match(well.inset, /^var\(--ot-lane-head-h\) 0 0 0$/)
  assert.equal(well['pointer-events'], 'none')
  assert.equal(lastDecls('.ot-board-grid .ot-lane--collapsed').background, 'var(--ot-well)')
  assert.equal(lastDecls('.ot-board-grid .ot-lane--collapsed')['margin-top'], 'var(--ot-lane-head-h)', 'folded well top = open wells top')
  // Phones hide the lane head, so the well starts at the top there.
  assert.match(css, /@media \(max-width: 780px\) \{\s*\.ot-board-grid \.ot-lane:not\(\.ot-lane--collapsed\)::before \{ top: 0; border-radius: 0; \}/)
})

test('Todo 255: the kind tag on the board is a neutral outlined chip; the title stays 13px / 500', () => {
  const tag = lastDecls('.ot-board-grid .ot-tag')
  assert.equal(tag.background, 'transparent')
  assert.equal(tag.color, 'var(--ot-meta)', 'meta grey: text-2 measured 4.32:1 on the dark card, meta 4.94:1')
  assert.match(tag['box-shadow'], /inset 0 0 0 1px var\(--ek-line\)/)
  assert.equal(lastDecls('.ot-card-title')['font-weight'], '500')
  assert.match(css, /\.ot-card-meta-left \{[^}]*font-size: var\(--ot-fs-xs\)/, 'meta row is 12px')
  assert.match(css, /\.ot-card-meta-left, \.ot-card-agent \{ color: var\(--ot-meta\); \}/, 'meta row is the meta grey')
})
