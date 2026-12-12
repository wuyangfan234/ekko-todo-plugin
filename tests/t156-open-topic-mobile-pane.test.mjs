// Todo #156: on a phone (<= 780px) only one of chat / board is shown, chosen by the workbench's
// data-mobile-pane. Entries that open a topic from outside the chat pane — the in-page notification toast,
// the system (browser) notification and 运行记录「前往所属话题」 — used to set the topic only, so a phone parked
// on the board stayed on the board. They now go through App's openTopicInChat, which also sets the pane to chat.
// The whole App is mounted (mini DOM); case 5 rebuilds App with that one setMobilePane('chat') removed and
// shows cases 1 and 2 turning red.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import {
  byTestId,
  cleanupClient,
  installPageEnvironment,
  mountElement,
  pkgRoot,
  walk,
  FakeElement,
  document as miniDoc,
  window as miniWin,
} from './helpers/mini-dom.mjs'

const tmpDirs = []
after(() => {
  cleanupClient()
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

let realMod = null
async function realApp() {
  if (!realMod) realMod = await buildAppVariant(src => src)
  return realMod
}

const APP_PATH = join(pkgRoot, 'src/client/App.jsx')
const FIX_LINE = /(const openTopicInChat = useCallback\(topicId => \{[\s\S]*?)\n\s*setMobilePane\('chat'\)/

/**
 * Same bundle as helpers/mini-dom loadClient (Radix Dialog inlined), plus a DOMPurify pass-through (the mini DOM
 * has no real window for it, as in t135/t140). App.jsx's source goes through `transform` in memory; no repo file
 * is written.
 */
async function buildAppVariant(transform) {
  const dir = mkdtempSync(join(tmpdir(), 'ekko-t156-'))
  tmpDirs.push(dir)
  const stub = join(dir, 'dialog-stub.jsx')
  const purifyStub = join(dir, 'purify-stub.mjs')
  writeFileSync(purifyStub, 'export default { sanitize: html => html, addHook() {}, removeHook() {} }\n')
  writeFileSync(stub, `import React from 'react'
const pass = tag => ({ asChild, children, onOpenAutoFocus, onOpenChange, sideOffset, align, ...rest }) =>
  asChild ? children : React.createElement(tag, rest, children)
export const Root = ({ open, children }) => (open ? React.createElement(React.Fragment, null, children) : null)
export const Portal = ({ children }) => React.createElement(React.Fragment, null, children)
export const Overlay = () => null
export const Content = pass('div')
export const Title = pass('h2')
export const Description = pass('div')
export const Close = pass('span')
export const Trigger = pass('span')
`)
  const entry = join(dir, 'entry.jsx')
  writeFileSync(entry, [
    `import React from 'react'`,
    `import { createRoot } from 'react-dom/client'`,
    `import { App } from ${JSON.stringify(APP_PATH)}`,
    `export { React, createRoot, App }`,
  ].join('\n'))
  const out = join(dir, 'bundle.mjs')
  await build({
    entryPoints: [entry],
    outfile: out,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    loader: { '.css': 'text' },
    nodePaths: [join(pkgRoot, 'node_modules')],
    alias: { '@radix-ui/react-dialog': stub, dompurify: purifyStub },
    define: { 'process.env.NODE_ENV': '"development"' },
    logLevel: 'silent',
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
    plugins: [{
      name: 't156-mutate-app',
      setup(b) {
        b.onLoad({ filter: /src[\\/]client[\\/]App\.jsx$/ }, args => ({
          contents: transform(readFileSync(args.path, 'utf8')),
          loader: 'jsx',
          resolveDir: join(pkgRoot, 'src/client'),
        }))
      },
    }],
  })
  return import(pathToFileURL(out).href)
}

// ── fixture ──────────────────────────────────────────────────────────────
function topic(id, title, msgId, text, waiting = '') {
  return {
    id, title, projectId: '', autopilot: true, archived: false, isRunning: false,
    createdAt: 1700000000000, updatedAt: 1700000000000,
    brief: { waitingOnYou: waiting, updatedAt: waiting ? 1700000000999 : 0 },
    messages: [{ id: msgId, kind: 'human', text, createdAt: 1700000000000 }],
  }
}
function makeState(waitingB) {
  return {
    settings: { onboardingCompleted: true, notifySound: false },
    concurrency: { active: 0, limit: 2, queued: 0 },
    counts: { humanAttention: 0, waitingTopics: 0, chiefTracked: 0, building: 0, queued: 0, done: 0, total: 0, memories: 0, schedules: 0 },
    projects: [], agents: [], memories: [], todos: [], schedules: [], quotaProviders: [], runtime: {},
    topics: [
      topic('topic-a', '话题A-当前', 'msg-a1', '这是话题A的第一条消息'),
      topic('topic-b', '话题B-目标', 'msg-b1', '这是话题B的第一条消息', waitingB ? '请确认话题B的方案' : ''),
    ],
  }
}
const TRACE = {
  sessionId: 'sess-b', kind: 'chief', label: '话题B 总管会话', topicId: 'topic-b', hostStatus: 'not_found',
  running: false, steps: [], toolCalls: 0, toolErrors: 0, startedAt: 1700000000000, lastActiveAt: 1700000000000,
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function mountPage(mod, { width, todos = [] }) {
  const restoreEnv = installPageEnvironment({ width })
  // Message bodies walk their own HTML (local-files.js); the mini DOM has no selectors (same shim as t135/t140).
  const prevQsa = FakeElement.prototype.querySelectorAll
  const prevQs = FakeElement.prototype.querySelector
  const prevTw = miniDoc.createTreeWalker
  const prevNf = globalThis.NodeFilter
  FakeElement.prototype.querySelectorAll = () => []
  FakeElement.prototype.querySelector = () => null
  miniDoc.createTreeWalker = () => ({ nextNode: () => null })
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  const notifs = []
  class FakeNotification {
    static permission = 'granted'
    constructor(title, opts) { this.title = title; this.opts = opts; this.onclick = null; notifs.push(this) }
    close() {}
  }
  const hadNotification = Object.prototype.hasOwnProperty.call(miniWin, 'Notification')
  miniWin.Notification = FakeNotification
  miniWin.focus = () => {}
  let waiting = false
  let boardListener = null
  const ctx = {
    slot: 'page', view: 'main', locale: 'zh-CN', host: {},
    messages: { on: (name, fn) => { if (name === 'board.updated') boardListener = fn; return () => {} } },
    ui: { notify: () => {} },
    rpc: {
      call: async name => {
        if (name === 'get-state') return { ...makeState(waiting), todos }
        if (name === 'get-session-trace') return { sessions: [], sessionsTruncated: false, trace: TRACE }
        return {}
      },
    },
  }
  const view = await mountElement(mod, mod.React.createElement(mod.App, { ctx }))
  const wb = () => walk(view.container).find(el => el.getAttribute('data-mobile-pane') !== null) || null
  const read = () => {
    const pane = wb()
    const title = byTestId(view.container, 'chat-topic-title')
    const titleText = title ? title.textContent : ''
    const msgB = walk(view.container).find(el => el.getAttribute('data-msg-id') === 'msg-b1') || null
    // Mirrors styles.css (<= 780px): `.ot-workbench[data-mobile-pane="board"] .ot-chat { display: none; }`.
    let insideChat = false
    for (let n = msgB; n; n = n.parentNode) if ((n.getAttribute?.('class') || '').split(/\s+/).includes('ot-chat')) { insideChat = true; break }
    const paneValue = pane ? pane.getAttribute('data-mobile-pane') : null
    return {
      pane: paneValue,
      wbClass: pane ? pane.getAttribute('class') : null,
      topic: titleText.includes('话题B') ? 'topic-b' : titleText.includes('话题A') ? 'topic-a' : '',
      targetMessageShown: Boolean(msgB && insideChat && paneValue === 'chat'),
    }
  }
  const toBoard = async () => {
    const btn = walk(view.container).find(el => el.tagName?.toLowerCase() === 'button' && /^看板/.test(el.textContent.trim()))
    assert.ok(btn, 'phone 「看板」 segment button is rendered')
    await view.click(btn)
  }
  const raiseWaiting = async () => {
    waiting = true
    await mod.React.act(async () => {
      boardListener?.({ data: { reason: 'test' } })
      await sleep(900) // App spaces get-state refreshes ≥ 800 ms apart
    })
    await view.settle()
  }
  const toast = () => walk(view.container).find(el => (el.getAttribute('class') || '').split(/\s+/).includes('ot-notify-toast')) || null
  const close = async () => {
    await view.unmount()
    if (hadNotification) miniWin.Notification = FakeNotification
    else delete miniWin.Notification
    delete miniWin.focus
    FakeElement.prototype.querySelectorAll = prevQsa
    FakeElement.prototype.querySelector = prevQs
    miniDoc.createTreeWalker = prevTw
    globalThis.NodeFilter = prevNf
    restoreEnv()
  }
  return { view, read, toBoard, raiseWaiting, toast, notifs, close }
}

// ── scenarios (shared by the green cases and the red self-proof) ───────────
function expectOpenedInChat(after) {
  assert.deepEqual(
    { pane: after.pane, topic: after.topic, targetMessageShown: after.targetMessageShown },
    { pane: 'chat', topic: 'topic-b', targetMessageShown: true },
  )
}

async function scenarioPopup(mod) {
  const page = await mountPage(mod, { width: 375 })
  try {
    await page.toBoard()
    await page.raiseWaiting()
    const before = page.read()
    assert.deepEqual({ pane: before.pane, topic: before.topic }, { pane: 'board', topic: 'topic-a' }, 'precondition: phone on board, topic A open')
    const t = page.toast()
    assert.ok(t, 'the in-page notification toast for topic B is shown')
    await page.view.click(t)
    return page.read()
  } finally { await page.close() }
}

async function scenarioTrace(mod) {
  const page = await mountPage(mod, { width: 375 })
  try {
    await page.toBoard()
    const before = page.read()
    assert.deepEqual({ pane: before.pane, topic: before.topic }, { pane: 'board', topic: 'topic-a' }, 'precondition: phone on board, topic A open')
    await page.view.click(page.view.q('btn-open-trace'))
    await page.view.settle()
    const open = page.view.q('trace-open-topic')
    assert.ok(open, '运行记录 shows 「前往所属话题」')
    await page.view.click(open)
    return page.read()
  } finally { await page.close() }
}

// ── 1 · phone + board + notification toast ────────────────────────────────
test('#156 case 1: phone on board, clicking the notification toast opens the topic in the chat pane', async () => {
  const after = await scenarioPopup(await realApp())
  expectOpenedInChat(after)
})

// ── 2 · phone + board + 运行记录「前往所属话题」 ───────────────────────────────
test('#156 case 2: phone on board, 运行记录「前往所属话题」 opens the topic in the chat pane', async () => {
  const after = await scenarioTrace(await realApp())
  expectOpenedInChat(after)
})

// ── 2b · phone + board + system notification click (third entry) ───────────
test('#156 case 2b: phone on board, clicking the system notification opens the topic in the chat pane', async () => {
  const page = await mountPage(await realApp(), { width: 375 })
  try {
    await page.toBoard()
    await page.raiseWaiting()
    assert.equal(page.read().pane, 'board')
    assert.equal(page.notifs.length, 1, 'one system notification was raised')
    await mod156Act(page, () => page.notifs[0].onclick())
    expectOpenedInChat(page.read())
  } finally { await page.close() }
})
async function mod156Act(page, fn) {
  const { React } = await realApp()
  await React.act(async () => { fn() })
  await page.view.settle()
}

// ── 3 · phone already on chat: no error, double click is idempotent ─────────
test('#156 case 3: phone already on chat, entering the same topic twice is idempotent', async () => {
  const mod = await realApp()
  const errors = []
  const origError = console.error
  console.error = (...a) => { errors.push(a.join(' ')); origError(...a) }
  try {
    // toast path
    const page = await mountPage(mod, { width: 375 })
    try {
      assert.equal(page.read().pane, 'chat')
      await page.raiseWaiting()
      const t = page.toast()
      await page.view.click(t)
      const first = page.read()
      // the toast closes on click; the system notification for the same event opens the same topic again
      await mod156Act(page, () => page.notifs[0].onclick())
      const second = page.read()
      await mod156Act(page, () => page.notifs[0].onclick())
      const third = page.read()
      expectOpenedInChat(first)
      assert.deepEqual(second, first, 'second entry into the current topic changes nothing')
      assert.deepEqual(third, first, 'third entry into the current topic changes nothing')
    } finally { await page.close() }
    // trace path, twice through the same entry
    const page2 = await mountPage(mod, { width: 375 })
    try {
      for (let i = 0; i < 2; i++) {
        await page2.view.click(page2.view.q('btn-open-trace'))
        await page2.view.settle()
        await page2.view.click(page2.view.q('trace-open-topic'))
      }
      expectOpenedInChat(page2.read())
    } finally { await page2.close() }
    assert.deepEqual(errors.filter(e => !/act\(|ReactDOMTestUtils/.test(e)), [], 'no React / runtime errors')
  } finally { console.error = origError }
})

// ── 4 · desktop: pane attributes do not change ─────────────────────────────
test('#156 case 4: desktop (1440) entries leave the workbench pane attribute and classes unchanged', async () => {
  const mod = await realApp()
  const page = await mountPage(mod, { width: 1440 })
  try {
    const initial = page.read()
    assert.equal(initial.pane, 'chat')
    await page.raiseWaiting()
    const beforeClick = page.read()
    await page.view.click(page.toast())
    const afterToast = page.read()
    assert.equal(afterToast.pane, beforeClick.pane)
    assert.equal(afterToast.wbClass, beforeClick.wbClass, 'workbench classes are unchanged')
    assert.equal(afterToast.topic, 'topic-b')
    await page.view.click(page.view.q('btn-open-trace'))
    await page.view.settle()
    await page.view.click(page.view.q('trace-open-topic'))
    const afterTrace = page.read()
    assert.equal(afterTrace.pane, beforeClick.pane)
    assert.equal(afterTrace.wbClass, beforeClick.wbClass)
    assert.equal(afterTrace.topic, 'topic-b')
  } finally { await page.close() }
})

// ── 5 · red/green self-proof: without the added setMobilePane('chat'), cases 1 & 2 go red ──
test('#156 case 5: removing setMobilePane(\'chat\') from openTopicInChat turns cases 1 and 2 red', async () => {
  const source = readFileSync(APP_PATH, 'utf8')
  assert.match(source, FIX_LINE, 'the fix is present in App.jsx')
  const mutated = await buildAppVariant(src => {
    const out = src.replace(FIX_LINE, '$1')
    assert.notEqual(out, src, 'mutation applied')
    return out
  })
  for (const [name, run] of [['case 1 (toast)', scenarioPopup], ['case 2 (运行记录)', scenarioTrace]]) {
    const after = await run(mutated)
    let failure = null
    try { expectOpenedInChat(after) } catch (err) { failure = err }
    assert.ok(failure instanceof assert.AssertionError, `${name} must fail without the fix`)
    console.log(`[#156 red] ${name}: actual=${JSON.stringify(failure.actual)} expected=${JSON.stringify(failure.expected)}`)
    assert.equal(failure.actual.pane, 'board', `${name}: the phone stays on the board`)
    assert.equal(failure.actual.topic, 'topic-b', `${name}: the topic itself was switched (the old half-fix)`)
  }
})

test('card topic button opens chat on mobile without opening task details or linking unavailable topics', async () => {
  const todos = ['topic-b', 'missing', ''].map((topicId, i) => ({
    id: 'td' + i, title: '工作台任务', number: i + 1, kind: 'feature', phase: 'review',
    gateOwner: 'human', projectId: '', topicId, updatedAt: 1700000000000,
  }))
  const page = await mountPage(await realApp(), { width: 390, todos })
  try {
    await page.toBoard()
    const { view } = page
    const link = view.q('card-topic-td0')
    assert.ok(link)
    assert.equal(view.q('card-td0').parentNode, link.parentNode, 'separate sibling buttons')
    assert.equal(link.getAttribute('aria-current'), null)
    assert.equal(view.q('card-topic-td1'), null)
    assert.equal(view.q('card-topic-td2'), null)
    await view.click(link)
    expectOpenedInChat(page.read())
    assert.equal(view.q('card-topic-td0').getAttribute('aria-current'), 'true')
    assert.equal(walk(view.container).some(n => n.getAttribute('class')?.includes('ot-drawer--task')), false)
  } finally { await page.close() }
})
