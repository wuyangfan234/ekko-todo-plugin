// Todo #197 (user request: 「输入框有一个展开的小标，方便用户编辑长文本」): a permanent expand toggle on the Chief
// composer. Expanded is the same textarea in a taller frame (≥60vh on desktop, the whole chat pane on phone);
// Esc or the toggle collapses it. Draft text, caret, attachments, mentions and quoted cards are never touched.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { readBundleText } from './helpers/dist-text.mjs'
import {
  document as miniDoc,
  dispatch,
  FakeElement,
  hasClass,
  installPageEnvironment,
  mountElement,
  pkgRoot,
  walk,
  window as miniWin,
} from './helpers/mini-dom.mjs'

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8')
const css = read('../src/client/styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
const chat = read('../src/client/components/ChatPane.jsx')

let mod = null
let workDir = ''
async function loadChatPane() {
  if (mod) return mod
  workDir = mkdtempSync(join(tmpdir(), 'ekko-t197-'))
  const purifyStub = join(workDir, 'purify-stub.mjs')
  writeFileSync(purifyStub, 'export default { sanitize: html => html, addHook() {}, removeHook() {} }\n')
  const entry = join(workDir, 'entry.jsx')
  writeFileSync(entry, [
    `import React from 'react'`,
    `import { createRoot } from 'react-dom/client'`,
    `import { ChatPane } from ${JSON.stringify(join(pkgRoot, 'src/client/components/ChatPane.jsx'))}`,
    `export { React, createRoot, ChatPane }`,
  ].join('\n'))
  const out = join(workDir, 'bundle.mjs')
  await build({
    entryPoints: [entry],
    outfile: out,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    loader: { '.css': 'text' },
    nodePaths: [join(pkgRoot, 'node_modules')],
    alias: { dompurify: purifyStub },
    define: { 'process.env.NODE_ENV': '"development"' },
    logLevel: 'silent',
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  })
  mod = await import(pathToFileURL(out).href)
  return mod
}
after(() => { if (workDir) rmSync(workDir, { recursive: true, force: true }) })

function makeProps() {
  const topic = { id: 'topic-A', title: '话题', messages: [], autopilot: true, projectId: '', createdAt: 1, updatedAt: 1, isRunning: false }
  return {
    ctx: { ui: { notify() {} } },
    state: { agents: [], projects: [], todos: [], topics: [topic], settings: {} },
    topic,
    projects: [],
    todos: [],
    liveStream: null,
    busy: false,
    composerFocusSeq: 0,
    onSendMessage() {},
    onToggleAutopilot() {},
  }
}

// A fake visualViewport that records its listeners, so the keyboard-inset wiring and its cleanup are observable.
function fakeViewport(height) {
  const listeners = new Map()
  return {
    height, offsetTop: 0, listeners,
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type) },
  }
}

async function withChat(fn) {
  const m = await loadChatPane()
  const restoreEnv = installPageEnvironment()
  const prevQsa = FakeElement.prototype.querySelectorAll
  const prevQs = FakeElement.prototype.querySelector
  const prevSel = FakeElement.prototype.setSelectionRange
  const prevTw = miniDoc.createTreeWalker
  const prevNf = globalThis.NodeFilter
  const prevVv = miniWin.visualViewport
  const prevIh = miniWin.innerHeight
  FakeElement.prototype.querySelectorAll = () => []
  FakeElement.prototype.querySelector = () => null
  const selections = []
  FakeElement.prototype.setSelectionRange = function (a, b) { this.selectionStart = a; this.selectionEnd = b; selections.push([a, b]) }
  miniDoc.createTreeWalker = () => ({ nextNode: () => null })
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  miniWin.innerHeight = 844
  miniWin.visualViewport = fakeViewport(500)
  const view = await mountElement(m, m.React.createElement(m.ChatPane, makeProps()))
  const key = async (el, k) => { await m.React.act(async () => { dispatch(el, 'keydown', { key: k }) }); await view.settle() }
  try {
    await fn({ view, key, selections, vv: miniWin.visualViewport })
  } finally {
    await view.unmount()
    FakeElement.prototype.querySelectorAll = prevQsa
    FakeElement.prototype.querySelector = prevQs
    if (prevSel === undefined) delete FakeElement.prototype.setSelectionRange
    else FakeElement.prototype.setSelectionRange = prevSel
    miniDoc.createTreeWalker = prevTw
    if (prevNf === undefined) delete globalThis.NodeFilter
    else globalThis.NodeFilter = prevNf
    miniWin.visualViewport = prevVv
    miniWin.innerHeight = prevIh
    restoreEnv()
  }
}

const composerOf = view => walk(view.container).find(el => hasClass(el, 'ot-composer'))
const DRAFT = '第一行长文本\n第二行 @主程 请看\n第三行'

async function typeDraft(view, ta, text, caret) {
  ta.selectionStart = caret
  ta.selectionEnd = caret
  await view.input(ta, text)
}

test('#197-1: the expand toggle is always rendered with aria-expanded / aria-label / title, collapsed by default', async () => {
  await withChat(async ({ view }) => {
    const btn = view.q('btn-composer-expand')
    assert.ok(btn, 'toggle rendered on an empty composer too (permanent, not only for multi-line drafts)')
    assert.equal(btn.getAttribute('aria-expanded'), 'false')
    assert.equal(btn.getAttribute('aria-label'), '展开编辑')
    assert.equal(btn.getAttribute('title'), '展开编辑')
    assert.equal(hasClass(view.q('composer-wrap'), 'is-expanded'), false)
    assert.equal(hasClass(composerOf(view), 'is-expanded'), false)
  })
})

test('the model and expand controls share the editor, and starter prompts preserve an existing draft', async () => {
  await withChat(async ({ view }) => {
    const ta = view.q('chat-input')
    const editor = composerOf(view)
    assert.equal(view.q('composer-context').parentNode === editor, true)
    assert.equal(view.q('btn-composer-expand').parentNode === editor, true)
    await typeDraft(view, ta, DRAFT, DRAFT.length)
    await view.click(view.q('empty-chat-example'))
    assert.equal(ta.value, DRAFT + '\n帮我梳理这个项目的进展，按优先级列出下一步。')
    await view.click(view.q('btn-composer-expand'))
    assert.ok(view.q('composer-meta'))
    assert.equal(ta.value.startsWith(DRAFT), true)
  })
})

test('#197-2: clicking expands (classes + aria), clicking again collapses; same textarea, text and caret kept both ways', async () => {
  await withChat(async ({ view, selections }) => {
    const ta = view.q('chat-input')
    await typeDraft(view, ta, DRAFT, 4)
    ta.selectionStart = 4
    ta.selectionEnd = 9
    const btn = view.q('btn-composer-expand')
    await view.click(btn)
    assert.equal(btn.getAttribute('aria-expanded'), 'true')
    assert.equal(btn.getAttribute('aria-label'), '收起编辑')
    assert.equal(btn.getAttribute('title'), '收起编辑（Esc）')
    assert.ok(hasClass(view.q('composer-wrap'), 'is-expanded'), 'wrap gets is-expanded')
    assert.ok(hasClass(composerOf(view), 'is-expanded'), 'composer gets is-expanded')
    assert.equal(view.q('chat-input'), ta, 'the very same textarea element: no second input, no remount')
    assert.equal(ta.value, DRAFT)
    assert.deepEqual(selections.at(-1), [4, 9], 'caret/selection put back after expanding')
    assert.equal(miniDoc.activeElement, ta, 'focus returns to the textarea')
    assert.equal(ta.style.overflowY, 'auto', 'expanded: the textarea scrolls inside the large frame')
    assert.equal(ta.style.height, '', 'expanded: no inline auto-grow height, the CSS frame sizes it')

    ta.selectionStart = 2
    ta.selectionEnd = 2
    await view.click(btn)
    assert.equal(btn.getAttribute('aria-expanded'), 'false')
    assert.equal(btn.getAttribute('aria-label'), '展开编辑')
    assert.equal(hasClass(view.q('composer-wrap'), 'is-expanded'), false)
    assert.equal(view.q('chat-input'), ta)
    assert.equal(ta.value, DRAFT)
    assert.deepEqual(selections.at(-1), [2, 2], 'caret put back after collapsing')
  })
})

test('#197-3: Esc collapses; with the @ picker open the first Esc only closes the picker; Esc while collapsed is a no-op', async () => {
  await withChat(async ({ view, key }) => {
    const ta = view.q('chat-input')
    const btn = view.q('btn-composer-expand')
    await key(ta, 'Escape')
    assert.equal(btn.getAttribute('aria-expanded'), 'false', 'Esc on a collapsed composer changes nothing')

    await view.click(btn)
    await typeDraft(view, ta, '请 @', 3)
    assert.ok(view.q('agent-mention-popover'), '@ picker opens inside the expanded editor')
    await key(ta, 'Escape')
    assert.equal(view.q('agent-mention-popover'), null, 'first Esc closes the picker')
    assert.equal(btn.getAttribute('aria-expanded'), 'true', 'and does not collapse the editor')
    await key(ta, 'Escape')
    assert.equal(btn.getAttribute('aria-expanded'), 'false', 'second Esc collapses')
    assert.equal(ta.value, '请 @', 'draft kept')
  })
})

test('#197-4: toggling keeps the draft store (#18) and leaves exactly one textarea and one send button', async () => {
  await withChat(async ({ view }) => {
    const ta = view.q('chat-input')
    await typeDraft(view, ta, DRAFT, DRAFT.length)
    const btn = view.q('btn-composer-expand')
    const count = () => ({
      textareas: walk(view.container).filter(el => el.localName === 'textarea').length,
      send: walk(view.container).filter(el => el.getAttribute('data-testid') === 'btn-send-chat').length,
    })
    assert.deepEqual(count(), { textareas: 1, send: 1 })
    await view.click(btn)
    assert.deepEqual(count(), { textareas: 1, send: 1 }, 'expanded: still one input and one send button')
    for (const id of ['btn-chat-upload', 'btn-chat-mention', 'btn-toggle-auto', 'input-chat-file-upload']) {
      assert.ok(view.q(id), `${id} still rendered in the expanded editor`)
    }
    const stored = JSON.parse(globalThis.localStorage.getItem('ekko_todo_draft:topic-A'))
    assert.equal(stored.text, DRAFT, 'draft store still holds the text while expanded')
    await view.click(btn)
    assert.equal(JSON.parse(globalThis.localStorage.getItem('ekko_todo_draft:topic-A')).text, DRAFT)
  })
})

test('#197-5: phone keyboard inset follows visualViewport while expanded and the listeners are removed on collapse', async () => {
  await withChat(async ({ view, vv }) => {
    const btn = view.q('btn-composer-expand')
    assert.equal(vv.listeners.size, 0, 'no viewport listener while collapsed')
    await view.click(btn)
    assert.deepEqual([...vv.listeners.keys()].sort(), ['resize', 'scroll'])
    assert.equal(view.q('composer-wrap').style['--ot-composer-kb'], '344px', 'innerHeight 844 − visible 500')
    await view.click(btn)
    assert.equal(vv.listeners.size, 0, 'listeners cleaned up when collapsing')
  })
})

test('#197-6: CSS — toggle in the corner outside the tool row; expanded ≥60vh desktop, full pane on phone above the keyboard', () => {
  const tools = chat.slice(chat.indexOf('<div className="ot-composer-tools">'), chat.indexOf('{chiefRunning ? ('))
  assert.ok(!tools.includes('btn-composer-expand'), 'the toggle does not take room in the tool row')
  assert.equal((chat.match(/data-testid="btn-composer-expand"/g) || []).length, 1)
  assert.match(css, /\.ot-composer-expand \{[^}]*position: absolute; top: 6px; right: 6px;/)
  assert.match(css, /\.ot-composer-context \{[^}]*padding-right: 32px;/, 'the model row reserves room for the toggle')
  assert.match(css, /\.ot-chat \.ot-composer-context \{ padding-right: 40px;/, 'reserves a full touch target on phones')
  assert.match(css, /\.ot-composer-wrap\.is-expanded \.ot-composer \{ height: 60vh; min-height: 0; \}/)
  assert.match(css, /\.ot-composer-wrap\.is-expanded \.ot-composer > textarea \{ flex: 1 1 auto; min-height: 0; height: auto; overflow-y: auto; \}/)
  const phone = /@media \(max-width: 780px\) \{\s*\.ot-composer-wrap\.is-expanded \{([^}]*)\}([\s\S]*?)\n\}/.exec(css)
  assert.ok(phone, 'phone block for the expanded editor')
  assert.match(phone[1], /position: fixed; top: 0; left: 0; right: 0; bottom: var\(--ot-composer-kb, 0px\);/, 'fixed: the viewport is the containing block by name, not by accident')
  assert.match(phone[1], /background: var\(--ot-canvas\)/, 'uses the existing --ot-* tokens (light and dark)')
  assert.match(phone[2], /\.ot-composer-expand \{ width: 40px; height: 40px; min-width: 40px;/, 'phone touch target ≥40px')
})

test('#197-7: the built client carries the expand toggle', () => {
  // Chinese in the bundle is stored as \uXXXX: compare the decoded text (tests/helpers/dist-text.mjs, #218).
  const decoded = readBundleText('dist/client.mjs')
  for (const s of ['ot-composer-expand', 'btn-composer-expand', 'composer-wrap', '--ot-composer-kb', '展开编辑', '收起编辑']) {
    assert.ok(decoded.includes(s), `dist/client.mjs contains ${s}`)
  }
  assert.ok(decoded.includes('.ot-composer-wrap.is-expanded .ot-composer'), 'expanded CSS shipped in the bundle')
})
