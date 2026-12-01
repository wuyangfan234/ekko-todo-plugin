// #198 immersive mode: hide the Studio title bar above the plugin frame, and leave no trace on the host page.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  IMMERSIVE_CLASS, IMMERSIVE_RECLAIM_CLASS, IMMERSIVE_STYLE_ID, IMMERSIVE_STORAGE_KEY, IMMERSIVE_CSS,
  SEL_WORKSPACE, SEL_INLINE_HEADER, SEL_SHELL_HEADER, SEL_HOST_NAV,
  applyImmersive, restoreImmersive, findHostHeader, hostDocument, chromeForced,
  readImmersivePref, writeImmersivePref, createImmersiveController, hostNavRect,
} from '../src/client/immersive-chrome.js'

// ---- tiny fake host DOM: just the calls immersive-chrome.js makes, with a write log ----
function makeEl(tag, doc) {
  const el = {
    tagName: tag.toUpperCase(), id: '', textContent: '', children: [], parentElement: null, isConnected: true,
    hiddenByRule: null, // (doc) => boolean: true when the injected rule would hide this element
    rect: { left: 0, top: 0, right: 0, bottom: 0 },
    appendChild(child) { doc.writes.push(['append', child.tagName, child.id]); child.parentElement = el; el.children.push(child); return child },
    remove() { doc.writes.push(['remove', el.tagName, el.id]); const p = el.parentElement; if (p) p.children = p.children.filter(c => c !== el); el.parentElement = null },
    getClientRects() { return el.hiddenByRule && el.hiddenByRule(doc) ? [] : [el.rect] },
    getBoundingClientRect() { return el.rect },
  }
  return el
}

function makeHostDoc({ workspace = true, inlineHeader = false, shellHeader = false, shellSibling = false, hostNav = false, ruleWorks = true } = {}) {
  const doc = { writes: [] }
  const classes = new Set(['theme-customized'])
  const root = makeEl('html', doc)
  root.classList = {
    contains: c => classes.has(c),
    add: (...cs) => { for (const c of cs) { doc.writes.push(['class+', c]); classes.add(c) } },
    remove: (...cs) => { for (const c of cs) if (classes.has(c)) { doc.writes.push(['class-', c]); classes.delete(c) } },
    toggle: (c, on) => { if (on) root.classList.add(c); else root.classList.remove(c) },
    get size() { return classes.size },
    values: () => [...classes],
  }
  const head = makeEl('head', doc)
  root.children.push(head); head.parentElement = root
  doc.documentElement = root
  doc.head = head
  doc.classes = classes
  const hidden = () => ruleWorks && classes.has(IMMERSIVE_CLASS) && head.children.some(c => c.id === IMMERSIVE_STYLE_ID)
  const map = {}
  if (workspace) map[SEL_WORKSPACE] = makeEl('main', doc)
  if (inlineHeader) { const h = makeEl('header', doc); h.hiddenByRule = hidden; h.rect = { left: 0, top: 0, right: 390, bottom: 64 }; map[SEL_INLINE_HEADER] = h }
  if (shellHeader) {
    const row = makeEl('div', doc)
    const ctl = makeEl('div', doc)
    ctl.hiddenByRule = () => !shellSibling // a sibling that is display:none has no client rects
    const h = makeEl('header', doc)
    h.hiddenByRule = hidden
    row.children.push(ctl, h); ctl.parentElement = row; h.parentElement = row
    map[SEL_SHELL_HEADER] = h
  }
  if (hostNav) { const b = makeEl('button', doc); b.rect = { left: 12, top: 10, right: 48, bottom: 46 }; map[SEL_HOST_NAV] = b }
  doc.map = map
  doc.querySelector = sel => map[sel] || null
  doc.getElementById = id => head.children.find(c => c.id === id) || null
  doc.createElement = tag => makeEl(tag, doc)
  return doc
}

function frameOf(doc) {
  const listeners = {}
  const timers = []
  const frameEl = { isConnected: true }
  const win = {
    location: { href: 'http://127.0.0.1:8648/plugin-frame.html' },
    frameElement: frameEl,
    addEventListener: (t, fn) => { listeners[t] = fn },
    removeEventListener: (t, fn) => { if (listeners[t] === fn) delete listeners[t] },
    setTimeout: fn => { timers.push(fn); return timers.length },
    clearTimeout: () => {},
    listeners, timers, frameEl,
  }
  const observers = []
  class FakeMO {
    constructor(cb) { this.cb = cb; this.connected = false; observers.push(this) }
    observe(target, opts) { this.target = target; this.opts = opts; this.connected = true }
    disconnect() { this.connected = false }
  }
  if (doc) doc.defaultView = { MutationObserver: FakeMO, location: { href: 'http://127.0.0.1:8648/#/studio/plugins/ekko-todo/chief' } }
  win.parent = doc ? { document: doc } : win
  win.observers = observers
  return win
}

function flushTimers(win) { while (win.timers.length) win.timers.shift()() }

const noTrace = (doc) => {
  assert.equal(doc.classes.has(IMMERSIVE_CLASS), false, 'no immersive class left on host <html>')
  assert.equal(doc.classes.has(IMMERSIVE_RECLAIM_CLASS), false, 'no reclaim class left on host <html>')
  assert.equal(doc.getElementById(IMMERSIVE_STYLE_ID), null, 'no injected <style> left')
  assert.deepEqual([...doc.classes], ['theme-customized'], 'host classes untouched')
}

test('phone layout: header inside .plugin-workspace is hidden and apply returns true', () => {
  const doc = makeHostDoc({ inlineHeader: true })
  const win = frameOf(doc)
  assert.equal(applyImmersive(win), true)
  assert.equal(doc.classes.has(IMMERSIVE_CLASS), true)
  assert.equal(doc.classes.has(IMMERSIVE_RECLAIM_CLASS), false, 'phone layout has no reserved shell row to reclaim')
  const style = doc.getElementById(IMMERSIVE_STYLE_ID)
  assert.ok(style)
  assert.equal(style.textContent, IMMERSIVE_CSS)
  assert.equal(doc.map[SEL_INLINE_HEADER].getClientRects().length, 0)
  // idempotent: a second apply writes nothing
  const n = doc.writes.length
  assert.equal(applyImmersive(win), true)
  assert.equal(doc.writes.length, n)
})

test('desktop rail layout: teleported header is hidden; row reclaimed only when nothing else shows in it', () => {
  const alone = makeHostDoc({ shellHeader: true })
  assert.equal(applyImmersive(frameOf(alone)), true)
  assert.equal(alone.classes.has(IMMERSIVE_RECLAIM_CLASS), true)
  const shared = makeHostDoc({ shellHeader: true, shellSibling: true })
  assert.equal(applyImmersive(frameOf(shared)), true)
  assert.equal(shared.classes.has(IMMERSIVE_CLASS), true)
  assert.equal(shared.classes.has(IMMERSIVE_RECLAIM_CLASS), false, 'a visible window/sidebar control keeps its row')
})

test('no header: returns false and writes nothing to the host DOM', () => {
  for (const opts of [{ workspace: false, inlineHeader: true }, { workspace: true }, { workspace: false }]) {
    const doc = makeHostDoc(opts)
    assert.equal(applyImmersive(frameOf(doc)), false)
    assert.deepEqual(doc.writes, [], JSON.stringify(opts))
    noTrace(doc)
  }
})

test('top-level window or cross-origin parent: returns false, nothing reachable', () => {
  const top = frameOf(null)
  assert.equal(hostDocument(top), null)
  assert.equal(applyImmersive(top), false)
  const cross = { parent: { get document() { throw new Error('SecurityError') } } }
  assert.equal(hostDocument(cross), null)
  assert.equal(applyImmersive(cross), false)
  assert.doesNotThrow(() => restoreImmersive(cross))
})

test('rule that does not take effect is rolled back and reported as false', () => {
  const doc = makeHostDoc({ inlineHeader: true, ruleWorks: false })
  assert.equal(applyImmersive(frameOf(doc)), false)
  noTrace(doc)
})

test('restore removes class and style, and can be called again', () => {
  const doc = makeHostDoc({ shellHeader: true })
  const win = frameOf(doc)
  assert.equal(applyImmersive(win), true)
  restoreImmersive(win)
  noTrace(doc)
  assert.doesNotThrow(() => restoreImmersive(win))
  noTrace(doc)
  assert.equal(doc.map[SEL_SHELL_HEADER].getClientRects().length, 1, 'header visible again')
})

test('injected CSS only hides the title bar and is scoped to the immersive class', () => {
  const rules = IMMERSIVE_CSS.split('\n')
  assert.equal(rules.length, 4)
  for (const r of rules) assert.match(r, new RegExp(`^html\\.${IMMERSIVE_CLASS}[ .]`))
  assert.match(rules[0], /\.plugin-workspace > \.page-header \{ display: none !important; \}/)
  assert.match(rules[1], /\.studio-page-header > \.workspace-header \{ display: none !important; \}/)
  assert.match(rules[2], /\.app-box:has\(\.plugin-workspace\) \{ padding-top: 0 !important; \}/)
  // the emptied desktop row is click-through, only when reclaimed, and only while it holds the plugin title bar
  assert.match(rules[3], new RegExp(`^html\\.${IMMERSIVE_CLASS}\\.${IMMERSIVE_RECLAIM_CLASS} `))
  assert.match(rules[3], /\.studio-page-header:has\(> \.workspace-header\) \{ pointer-events: none !important; -webkit-app-region: no-drag !important; \}/)
  assert.doesNotMatch(IMMERSIVE_CSS, /navigation-rail\s*\{|studio-navigation|hamburger|sidebar/i, 'never hides Studio navigation')
})

test('controller: on → status on, off → restored, dispose disconnects observer and cleans up', () => {
  const doc = makeHostDoc({ inlineHeader: true, hostNav: true })
  const win = frameOf(doc)
  const seen = []
  const c = createImmersiveController(win, { onStatus: s => seen.push(s) })
  c.setEnabled(true)
  assert.equal(seen.at(-1).status, 'on')
  assert.deepEqual(seen.at(-1).hostNav, { left: 12, top: 10, right: 48, bottom: 46 })
  assert.equal(win.observers.length, 1)
  assert.equal(win.observers[0].connected, true)
  assert.equal(win.observers[0].target, doc.documentElement)
  c.setEnabled(false)
  assert.equal(seen.at(-1).status, 'off')
  noTrace(doc)
  assert.equal(win.observers[0].connected, false)
  c.setEnabled(true)
  assert.equal(seen.at(-1).status, 'on')
  c.dispose()
  noTrace(doc)
  assert.equal(win.observers.every(o => !o.connected), true)
  assert.equal(win.listeners.pagehide, undefined, 'pagehide listener removed')
  c.setEnabled(true)
  noTrace(doc) // disposed controller never writes again
})

test('controller: header missing → status missing and nothing written; appears later → applied by observer', () => {
  const doc = makeHostDoc({ workspace: true })
  const win = frameOf(doc)
  const seen = []
  const c = createImmersiveController(win, { onStatus: s => seen.push(s.status) })
  c.setEnabled(true)
  assert.equal(seen.at(-1), 'missing')
  assert.deepEqual(doc.writes, [])
  // host renders the header later; the observer fires, debounced through setTimeout
  const h = makeEl('header', doc)
  h.hiddenByRule = () => doc.classes.has(IMMERSIVE_CLASS)
  doc.map[SEL_INLINE_HEADER] = h
  win.observers[0].cb([])
  win.observers[0].cb([])
  assert.equal(win.timers.length, 1, 'debounced to one check')
  flushTimers(win)
  assert.equal(seen.at(-1), 'on')
  c.dispose()
  noTrace(doc)
})

test('controller: host leaves the plugin page → restored; frame removed or pagehide → disposed and clean', () => {
  const doc = makeHostDoc({ inlineHeader: true })
  const win = frameOf(doc)
  const seen = []
  const c = createImmersiveController(win, { onStatus: s => seen.push(s.status) })
  c.setEnabled(true)
  delete doc.map[SEL_WORKSPACE]
  win.observers[0].cb([]); flushTimers(win)
  assert.equal(seen.at(-1), 'missing')
  noTrace(doc)
  doc.map[SEL_WORKSPACE] = makeEl('main', doc)
  win.observers[0].cb([]); flushTimers(win)
  assert.equal(seen.at(-1), 'on')
  win.frameElement.isConnected = false
  win.observers[0].cb([]); flushTimers(win)
  assert.equal(c.disposed, true)
  noTrace(doc)

  const doc2 = makeHostDoc({ inlineHeader: true })
  const win2 = frameOf(doc2)
  const c2 = createImmersiveController(win2)
  c2.setEnabled(true)
  assert.equal(doc2.classes.has(IMMERSIVE_CLASS), true)
  win2.listeners.pagehide()
  assert.equal(c2.disposed, true)
  noTrace(doc2)
})

test('chrome=1 forces the title bar to stay, the switch still reports its state', () => {
  assert.equal(chromeForced('http://x/#/studio/plugins/ekko-todo/chief?chrome=1'), true)
  assert.equal(chromeForced('http://x/?a=1&chrome=1#/p'), true)
  assert.equal(chromeForced('http://x/#/p?chrome=10'), false)
  assert.equal(chromeForced('http://x/#/p'), false)
  const doc = makeHostDoc({ inlineHeader: true })
  const win = frameOf(doc)
  doc.defaultView.location.href = 'http://127.0.0.1:8648/#/studio/plugins/ekko-todo/chief?chrome=1'
  const seen = []
  createImmersiveController(win, { onStatus: s => seen.push(s.status) }).setEnabled(true)
  assert.equal(seen.at(-1), 'forced')
  noTrace(doc)
})

test('preference: default on, "0" off, unreadable storage on', () => {
  const store = new Map()
  const storage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) }
  assert.equal(readImmersivePref(storage), true)
  writeImmersivePref(storage, false)
  assert.equal(store.get(IMMERSIVE_STORAGE_KEY), '0')
  assert.equal(readImmersivePref(storage), false)
  writeImmersivePref(storage, true)
  assert.equal(readImmersivePref(storage), true)
  assert.equal(readImmersivePref({ getItem() { throw new Error('denied') } }), true)
  assert.doesNotThrow(() => writeImmersivePref({ setItem() { throw new Error('quota') } }, true))
  assert.equal(readImmersivePref(null), true)
})

test('hostNavRect ignores a hidden button', () => {
  const doc = makeHostDoc({ inlineHeader: true, hostNav: true })
  doc.map[SEL_HOST_NAV].hiddenByRule = () => true
  assert.equal(hostNavRect(doc), null)
})

test('wiring: switch lives in the rail head and the phone bar, ChatPane is untouched', () => {
  const app = readFileSync(new URL('../src/client/App.jsx', import.meta.url), 'utf8')
  const sidebar = readFileSync(new URL('../src/client/components/Sidebar.jsx', import.meta.url), 'utf8')
  const chat = readFileSync(new URL('../src/client/components/ChatPane.jsx', import.meta.url), 'utf8')
  assert.match(app, /createImmersiveController\(window/)
  assert.match(app, /controller\.dispose\(\)/)
  assert.match(app, /data-testid="btn-mobile-immersive"|testId="btn-mobile-immersive"/)
  assert.match(sidebar, /ot-rail-head-end">\{immersiveToggle\}/)
  assert.doesNotMatch(chat, /immersive/i)
  assert.equal(findHostHeader(null), null)
})
