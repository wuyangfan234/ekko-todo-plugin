// Todo #140: restore a default-folded thinking box in ChatPane's LiveStreamBlock.
// Reasoning never leaks into the reply body; the user decides whether to open the thinking box,
// and incoming reply chunks never flip the user's open/closed choice.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import {
  document as miniDoc,
  FakeElement,
  hasClass,
  installPageEnvironment,
  mountElement,
  pkgRoot,
  walk,
} from './helpers/mini-dom.mjs'

let mod = null
let workDir = ''

async function loadChatPane() {
  if (mod) return mod
  workDir = mkdtempSync(join(tmpdir(), 'ekko-t140-'))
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

function makeProps(liveStream, { isRunning = true } = {}) {
  const topic = {
    id: 'topic-A',
    title: '话题',
    messages: [],
    autopilot: true,
    projectId: '',
    createdAt: 1,
    updatedAt: 1,
    isRunning,
  }
  return {
    ctx: { ui: { notify() {} } },
    state: { agents: [], projects: [], todos: [], topics: [topic], settings: {} },
    topic,
    projects: [],
    todos: [],
    liveStream,
    busy: false,
    composerFocusSeq: 0,
    onSendMessage() {},
  }
}

const newStream = (patch = {}) => ({
  text: '',
  reasoning: '',
  status: '',
  tools: [],
  usage: null,
  startedAt: 0,
  connected: true,
  isWorking: true,
  queueLength: 0,
  loop: null,
  ...patch,
})

async function withMountedChat(liveStream, opts, fn) {
  const m = await loadChatPane()
  const restoreEnv = installPageEnvironment()
  const prevQsa = FakeElement.prototype.querySelectorAll
  const prevQs = FakeElement.prototype.querySelector
  const prevTw = miniDoc.createTreeWalker
  const prevNf = globalThis.NodeFilter
  FakeElement.prototype.querySelectorAll = () => []
  FakeElement.prototype.querySelector = () => null
  miniDoc.createTreeWalker = () => ({ nextNode: () => null })
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  const view = await mountElement(m, m.React.createElement(m.ChatPane, makeProps(liveStream, opts)))
  const rerenderStream = (nextStream, nextOpts = opts) =>
    view.rerender(m.React.createElement(m.ChatPane, makeProps(nextStream, nextOpts)))
  try {
    await fn({ view, rerenderStream })
  } finally {
    await view.unmount()
    FakeElement.prototype.querySelectorAll = prevQsa
    FakeElement.prototype.querySelector = prevQs
    miniDoc.createTreeWalker = prevTw
    if (prevNf === undefined) delete globalThis.NodeFilter
    else globalThis.NodeFilter = prevNf
    restoreEnv()
  }
}

const allRenderedText = root =>
  root.textContent + walk(root).map(el => el.innerHTML || '').join('')

const REASONING = '先核对主分支最新提交，再确认四个测试文件里需要同步更新的断言。'
const REPLY_1 = '已完成现状核对，'
const REPLY_2 = '已完成现状核对，正在准备改动。'

test('#140-1: without reasoning, no thinking box is rendered', async () => {
  await withMountedChat(newStream({ text: '', reasoning: '' }), { isRunning: true }, async ({ view }) => {
    assert.ok(view.q('live-stream-block'), 'live stream block is mounted')
    assert.equal(Boolean(view.q('thinking-box')), false, 'thinking-box is not rendered without reasoning')
    assert.equal(Boolean(view.q('thinking-toggle')), false)
    assert.equal(Boolean(view.q('thinking-content')), false)
  })
})

test('#140-2: with reasoning, thinking box renders folded by default and hides reasoning text', async () => {
  await withMountedChat(newStream({ reasoning: REASONING }), { isRunning: true }, async ({ view }) => {
    const box = view.q('thinking-box')
    const toggle = view.q('thinking-toggle')
    const content = view.q('thinking-content')
    assert.ok(box, 'thinking-box is rendered')
    assert.equal(box.getAttribute('data-state'), 'closed', 'thinking-box data-state is closed by default')
    assert.ok(toggle, 'thinking-toggle is rendered')
    assert.equal(toggle.localName, 'button', 'trigger is a native button (Enter / Space keyboard accessible)')
    assert.equal(toggle.getAttribute('type'), 'button')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'collapsed by default')
    const controlsId = toggle.getAttribute('aria-controls')
    assert.ok(controlsId && controlsId.length > 0, 'aria-controls is set')
    assert.ok(content, 'thinking-content element exists for aria-controls target')
    assert.equal(content.getAttribute('id'), controlsId, 'aria-controls points to thinking-content id')
    assert.equal(content.hasAttribute('hidden'), true, 'thinking-content is hidden while collapsed')
    assert.equal(content.textContent, '', 'thinking-content carries no text while collapsed')
    assert.ok(!allRenderedText(view.container).includes(REASONING), 'reasoning text is not readable on page when collapsed')

    // Title wording & live character count from the exact reasoning source.
    assert.ok(toggle.textContent.includes('正在思考'), 'title reads 正在思考 while running with no reply text')
    assert.ok(!toggle.textContent.includes('正在深度思考'), 'de-AI wording: no 正在深度思考')
    assert.ok(toggle.textContent.includes(`${REASONING.length} 字`), 'character count matches liveStream.reasoning.length')
    const pulseIcon = walk(toggle).find(el => hasClass(el, 'ot-pulse-icon'))
    assert.ok(pulseIcon, 'pulsing indicator icon is active while thinking with no output text')

    // Status bar wording stays untouched.
    const statusBar = walk(view.container).find(el => hasClass(el, 'ot-streaming-bar'))
    assert.ok(statusBar?.textContent.includes('正在推理与拆解方案...'), 'status bar wording is preserved')
  })
})

test('#140-3: clicking thinking-toggle expands the box to show exact reasoning, and clicking again collapses it', async () => {
  await withMountedChat(newStream({ reasoning: REASONING }), { isRunning: true }, async ({ view }) => {
    const toggle = view.q('thinking-toggle')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    await view.click(toggle)
    assert.equal(view.q('thinking-box').getAttribute('data-state'), 'open', 'thinking-box data-state becomes open')
    assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'aria-expanded becomes true after click')
    const content = view.q('thinking-content')
    assert.equal(content.hasAttribute('hidden'), false, 'thinking-content is no longer hidden')
    const pre = walk(content).find(el => el.localName === 'pre' && hasClass(el, 'ot-thinking-pre'))
    assert.ok(pre, 'read-only <pre class="ot-thinking-pre"> is rendered')
    assert.equal(pre.textContent, REASONING, 'expanded content equals liveStream.reasoning')
    assert.equal(walk(content).filter(el => el.localName === 'button' || el.localName === 'input' || el.localName === 'textarea').length, 0, 'read-only content has no interactive controls')

    // Toggle back closed.
    await view.click(toggle)
    assert.equal(view.q('thinking-box').getAttribute('data-state'), 'closed')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'aria-expanded returns to false')
    assert.equal(view.q('thinking-content').hasAttribute('hidden'), true)
    assert.ok(!allRenderedText(view.container).includes(REASONING), 'reasoning disappears again when collapsed')
  })
})

test('#140-4: streaming reply text never auto-collapses an opened box and never auto-opens a closed box', async () => {
  // Part A: user opened the box -> reply arrives & streams -> stays open; title switches to 思考过程.
  await withMountedChat(newStream({ reasoning: REASONING }), { isRunning: true }, async ({ view, rerenderStream }) => {
    const toggle = view.q('thinking-toggle')
    await view.click(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')

    await rerenderStream(newStream({ reasoning: REASONING, text: REPLY_1 }), { isRunning: true })
    assert.equal(view.q('thinking-toggle').getAttribute('aria-expanded'), 'true', 'stays open when first reply text arrives')
    assert.equal(view.q('thinking-content').textContent, REASONING)
    assert.ok(view.q('thinking-toggle').textContent.includes('思考过程'), 'title switches to 思考过程 once output text exists')
    assert.equal(Boolean(walk(view.q('thinking-toggle')).find(el => hasClass(el, 'ot-pulse-icon'))), false, 'pulse icon stops once output text exists')

    await rerenderStream(newStream({ reasoning: REASONING, text: REPLY_2 }), { isRunning: true })
    assert.equal(view.q('thinking-toggle').getAttribute('aria-expanded'), 'true', 'stays open on subsequent streaming renders')
    assert.equal(view.q('thinking-content').textContent, REASONING)
    assert.ok(allRenderedText(view.container).includes(REPLY_2), 'reply text renders in stream body')
  })

  // Part B: user kept box collapsed -> reply arrives & streams -> stays collapsed and reasoning stays out of reply body.
  await withMountedChat(newStream({ reasoning: REASONING }), { isRunning: true }, async ({ view, rerenderStream }) => {
    assert.equal(view.q('thinking-toggle').getAttribute('aria-expanded'), 'false')
    await rerenderStream(newStream({ reasoning: REASONING, text: REPLY_2 }), { isRunning: true })
    assert.equal(view.q('thinking-toggle').getAttribute('aria-expanded'), 'false', 'never auto-expands')
    assert.ok(view.q('thinking-toggle').textContent.includes('思考过程'))
    assert.ok(allRenderedText(view.container).includes(REPLY_2), 'reply text renders normally')
    assert.ok(!allRenderedText(view.container).includes(REASONING), 'reasoning never leaks into reply body')
  })
})

test('#140-5: turn completion removes live-stream-block and thinking-box; next turn starts folded again', async () => {
  await withMountedChat(newStream({ reasoning: REASONING }), { isRunning: true }, async ({ view, rerenderStream }) => {
    await view.click(view.q('thinking-toggle'))
    assert.equal(view.q('thinking-toggle').getAttribute('aria-expanded'), 'true')

    // Turn finishes: live stream cleared, not running.
    await rerenderStream(newStream({ text: '', reasoning: '', isWorking: false }), { isRunning: false })
    assert.equal(Boolean(view.q('live-stream-block')), false, 'live-stream-block disappears after turn ends')
    assert.equal(Boolean(view.q('thinking-box')), false, 'thinking-box disappears with live-stream-block')

    // Next turn starts with new reasoning -> fresh mount starts folded.
    await rerenderStream(newStream({ reasoning: '下一轮思考内容。' }), { isRunning: true })
    assert.equal(view.q('thinking-toggle').getAttribute('aria-expanded'), 'false', 'next turn starts folded again')
  })
})

test('#140-6: prefers-reduced-motion keeps the thinking indicator icon static', async () => {
  const m = await loadChatPane()
  const restoreEnv = installPageEnvironment()
  const prevMatchMedia = globalThis.window.matchMedia
  const prevQsa = FakeElement.prototype.querySelectorAll
  const prevQs = FakeElement.prototype.querySelector
  const prevTw = miniDoc.createTreeWalker
  const prevNf = globalThis.NodeFilter
  globalThis.window.matchMedia = query => ({
    matches: String(query).includes('prefers-reduced-motion'),
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
  FakeElement.prototype.querySelectorAll = () => []
  FakeElement.prototype.querySelector = () => null
  miniDoc.createTreeWalker = () => ({ nextNode: () => null })
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  const view = await mountElement(m, m.React.createElement(m.ChatPane, makeProps(newStream({ reasoning: REASONING }), { isRunning: true })))
  try {
    const toggle = view.q('thinking-toggle')
    assert.ok(toggle, 'thinking-toggle is mounted')
    assert.ok(toggle.textContent.includes('正在思考'))
    assert.equal(Boolean(walk(toggle).find(el => hasClass(el, 'ot-pulse-icon'))), false, 'pulse animation class is omitted under prefers-reduced-motion: reduce')
  } finally {
    await view.unmount()
    globalThis.window.matchMedia = prevMatchMedia
    FakeElement.prototype.querySelectorAll = prevQsa
    FakeElement.prototype.querySelector = prevQs
    miniDoc.createTreeWalker = prevTw
    if (prevNf === undefined) delete globalThis.NodeFilter
    else globalThis.NodeFilter = prevNf
    restoreEnv()
  }
})
