// Todo 256: task drawer + sidebar follow the board language of Todo 255 (floating rounded panel on the scrim,
// card-surface panel with well blocks, readable prose with mono chips, two-level head, a separate action tray).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '')
const css = stripComments(read('../src/client/styles.css'))
const drawer = read('../src/client/components/TodoDrawer.jsx')

const flat = css.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '')
const phone = [...css.matchAll(/@media \(max-width: 780px\) \{([\s\S]*?)\n\}/g)].map(m => m[1]).join('\n')

// Last declaration of `prop` for a rule whose selector list contains exactly `sel`, in file order.
function lastDecl(text, sel, prop) {
  let val
  for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!m[1].split(',').map(s => s.trim()).includes(sel)) continue
    for (const d of m[2].split(';')) {
      const i = d.indexOf(':')
      if (i > 0 && d.slice(0, i).trim() === prop) val = d.slice(i + 1).trim()
    }
  }
  return val
}
const desk = (sel, prop) => lastDecl(flat, sel, prop)

test('Todo 256: desktop drawer floats — inset on three sides, rounded 8-12px, 1px line, elevation family', () => {
  assert.match(css, /--ot-drawer-inset: 12px;/)
  assert.match(css, /--ot-drawer-radius: var\(--ot-r-card\);/)
  assert.match(css, /--ot-r-card: 12px;/, 'radius token resolves to 12px')
  for (const side of ['top', 'right', 'bottom']) assert.equal(desk('.ot-drawer--task', side), 'var(--ot-drawer-inset)', side)
  assert.equal(desk('.ot-drawer--task', 'border-radius'), 'var(--ot-drawer-radius)')
  assert.equal(desk('.ot-drawer--task', 'border'), '1px solid var(--ot-line)')
  assert.equal(desk('.ot-drawer--task', 'overflow'), 'hidden')
  assert.equal(desk('.ot-drawer', 'box-shadow'), 'var(--ot-elev-3)')
  // The scrim behind it stays (Dialog.Overlay).
  assert.match(drawer, /<Dialog\.Overlay className="ot-overlay" \/>/)
  // The sidebar drawer keeps its own edge-to-edge geometry.
  assert.equal(desk('.ot-drawer--left', 'top'), '0')
  assert.equal(desk('.ot-drawer--left', 'border-radius'), undefined)
})

test('Todo 256: phones undo the float — full screen, no radius, no border', () => {
  assert.equal(lastDecl(phone, '.ot-drawer--task', 'inset'), '0 !important')
  assert.equal(lastDecl(phone, '.ot-drawer--task', 'width'), '100vw !important')
  assert.equal(lastDecl(phone, '.ot-drawer--task', 'border-radius'), '0 !important')
  assert.equal(lastDecl(phone, '.ot-drawer--task', 'border'), '0 !important')
})

test('Todo 256: surfaces reuse the board pair — card-surface panel, well blocks, bg-1 action tray', () => {
  assert.equal(desk('.ot-drawer', 'background'), 'var(--ot-card-surface)')
  for (const b of ['.ot-drawer .ot-setting-card', '.ot-drawer .ot-qbox', '.ot-drawer .ot-meta-cell', '.ot-drawer .ot-pre']) {
    assert.equal(desk(b, 'background'), 'var(--ot-well)', b)
  }
  assert.equal(desk('.ot-drawer--task .ot-dialog-foot', 'border-top'), '1px solid var(--ot-line-strong)')
  assert.equal(desk('.ot-drawer--task .ot-dialog-foot', 'background'), 'var(--ot-bg-1)')
})

test('Todo 256: prose — line height >= 1.6, paragraph gap, measure cap, mono chips for identifiers', () => {
  assert.ok(Number(desk('.ot-drawer-md', 'line-height')) >= 1.6)
  assert.equal(desk('.ot-drawer-md p', 'margin'), '0 0 var(--ot-sp-3)')
  assert.match(css, /--ot-drawer-measure: 38em;/)
  assert.equal(desk('.ot-drawer-md > p', 'max-width'), 'var(--ot-drawer-measure)')
  assert.equal(desk('.ot-drawer-md > ul', 'max-width'), 'var(--ot-drawer-measure)')
  assert.equal(desk('.ot-drawer-md > pre', 'max-width'), undefined, 'code blocks keep the full width')
  assert.equal(desk('.ot-drawer-md code', 'font-family'), 'var(--ot-mono)')
  assert.equal(desk('.ot-drawer-md code', 'background'), 'var(--ot-card-surface)', 'chip differs from the well block')
  assert.equal(desk('.ot-drawer-md pre code', 'box-shadow'), 'none')
  // The spec / deliverable / plan blocks carry the class.
  assert.equal((drawer.match(/className="ot-pre ot-md ot-drawer-md"/g) || []).length, 3)
})

test('Todo 256: head has two levels and keeps every entry', () => {
  assert.match(drawer, /<div className="ot-task-head-meta">/)
  for (const c of ['ot-task-head-project', 'ot-task-head-num', 'ot-task-head-agent', 'ot-task-head-repo']) {
    assert.match(drawer, new RegExp(`className="${c}"`), c)
  }
  assert.equal(desk('.ot-task-head-meta', 'font-size'), 'var(--ot-fs-xs)')
  assert.equal(desk('.ot-task-head-meta', 'color'), 'var(--ot-muted)')
  assert.equal(desk('.ot-drawer--task .ot-task-head .ot-dialog-title', 'font-size'), 'calc(var(--ot-fs-md) + 2px)')
  assert.equal(desk('.ot-task-head-actions > .ot-btn', 'margin-right'), 'var(--ot-sp-2)')
  for (const id of ['btn-drawer-open-trace', 'btn-drawer-schedule', 'btn-drawer-delete', 'btn-drawer-mobile-back']) {
    assert.match(drawer, new RegExp(`data-testid="${id}"`), id)
  }
  assert.match(drawer, /aria-label="关闭"/)
  assert.doesNotMatch(drawer.slice(drawer.indexOf('ot-task-head-info'), drawer.indexOf('<Dialog.Title')), /style=\{\{/, 'meta row has no inline styles left')
})

test('Todo 256: sidebar group label lines up with the item labels', () => {
  assert.equal(desk('.ot-nav-group-head', 'padding'), '0 8px 4px')
  assert.equal(desk('.ot-nav-item', 'padding'), '0 8px')
})
