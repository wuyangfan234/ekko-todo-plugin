// #135: in the Chief session the same sentence was shown twice and the model's reasoning was shown
// as a "思考过程" box.
//
// Cause of the duplicate (traced, not guessed): Studio runs the Chief through its chat-run bridge. The
// bridge turns the agent's stream into `message.delta {run_id, delta, output}` and, when the model
// goes on to call a tool, `message.interim {run_id, text, already_streamed, output}`. Neither carries
// `turn_id` / `segment` / `offset`, so on this road every reply frame is an unidentified one. The
// client appended an unidentified interim like a delta, so the sentence that had just been streamed
// was added a second time.
//
// Every case below goes through `applyStreamEvent` only.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { applyStreamEvent } from '../src/client/stream-events.js'

const pkgRoot = new URL('../', import.meta.url).pathname

const newBuf = () => ({ text: '', reasoning: '', status: '', tools: [], usage: null, startedAt: 0, connected: true, isWorking: false, queueLength: 0, loop: null })
const feed = (buf, list) => list.map(evt => applyStreamEvent(buf, evt))
const chunksOf = (s, n) => { const out = []; for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n)); return out }
const copies = (hay, needle) => hay.split(needle).length - 1

// The shapes the Studio bridge really sends (flat, no identity).
const delta = (text, output = '') => ({ event: 'message.delta', run_id: 'r1', delta: text, output })
const interim = (text, alreadyStreamed = true) => ({ event: 'message.interim', run_id: 'r1', text, already_streamed: alreadyStreamed, output: text })
const reasoning = text => ({ event: 'reasoning.delta', run_id: 'r1', text })

// The sentence from the report, and a longer reply for the ratio cases.
const SAID = '#84 已显示合并完成。我先核对 main 是否真的含这份记录，再更新状态。'
const LONG = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 条：核对分支、测试与部署记录是否一致。`).join('\n')

// ---------- 1. the same text must be kept once ----------

test('the reported case: streamed sentence, then the bridge seals it with an unidentified interim: once', () => {
  const buf = newBuf()
  feed(buf, [reasoning('先核对 main 再更新状态。'), ...chunksOf(SAID, 6).map(c => delta(c)), interim(SAID)])
  assert.equal(buf.text, SAID)
  assert.equal(copies(buf.text, SAID), 1)
})

test('the seal is stripped by the host while the deltas keep their blank lines: still once, blank lines kept', () => {
  const buf = newBuf()
  feed(buf, [delta('\n\n' + SAID.slice(0, 10)), delta(SAID.slice(10) + '\n'), interim(SAID)])
  assert.equal(buf.text, `\n\n${SAID}\n`)
})

test('group 1: unidentified frames send the same text twice (whole, then whole again): once', () => {
  const buf = newBuf()
  feed(buf, [delta(SAID), delta(SAID)])
  assert.equal(buf.text, SAID)
  const chunked = newBuf()
  feed(chunked, [...chunksOf(SAID, 6).map(c => delta(c)), ...chunksOf(SAID, 6).map(c => delta(c))])
  assert.equal(chunked.text, SAID)
})

test('group 2: an interim seals the text, then the same text comes again as deltas: once', () => {
  const whole = newBuf()
  feed(whole, [delta(SAID), interim(SAID), delta(SAID)])
  assert.equal(whole.text, SAID)
  const chunked = newBuf()
  feed(chunked, [...chunksOf(SAID, 6).map(c => delta(c)), interim(SAID), ...chunksOf(SAID, 9).map(c => delta(c)), interim(SAID)])
  assert.equal(chunked.text, SAID)
})

test('group 3: a real replay with a different chunk size: once, short and long', () => {
  const short = newBuf()
  feed(short, [...chunksOf(SAID, 5).map(c => delta(c)), ...chunksOf(SAID, 7).map(c => delta(c))])
  assert.equal(short.text, SAID)
  const long = newBuf()
  feed(long, [...chunksOf(LONG, 11).map(c => delta(c)), ...chunksOf(LONG, 17).map(c => delta(c))])
  assert.equal(long.text, LONG)
  assert.equal(long.text.length, LONG.length)
})

test('a replay that goes on past the old text keeps the continuation', () => {
  const buf = newBuf()
  const more = '结论：记录在 main 上。'
  feed(buf, [...chunksOf(SAID, 5).map(c => delta(c)), ...chunksOf(SAID + more, 7).map(c => delta(c))])
  assert.equal(buf.text, SAID + more)
})

test('text before the seal is kept when the next step is replayed after it', () => {
  const buf = newBuf()
  const next = '核对结果：main 已包含这份记录，状态已更新。'
  feed(buf, [delta(SAID), interim(SAID), ...chunksOf(next, 5).map(c => delta(c)), ...chunksOf(next, 8).map(c => delta(c))])
  assert.equal(buf.text, SAID + next)
})

// ---------- 2. controls: nothing legitimate is cut ----------

test('control: normal streaming shows every chunk as it arrives', () => {
  const buf = newBuf()
  let shown = ''
  for (const c of chunksOf(LONG, 7)) {
    assert.equal(applyStreamEvent(buf, delta(c)), true)
    shown += c
    assert.equal(buf.text, shown)
  }
})

test('control: a long reply that quotes its own opening mid-way is not cut', () => {
  const opening = LONG.slice(0, 36)
  // the quote starts on a chunk boundary and is longer than the absolute minimum (32)
  const full = LONG + '\n回到开头那句：' + opening + '——以上是全部核对结果。'
  const head = LONG + '\n回到开头那句：'
  const buf = newBuf()
  feed(buf, [...chunksOf(head, 9).map(c => delta(c)), ...chunksOf(opening, 9).map(c => delta(c)), delta('——以上是全部核对结果。')])
  assert.equal(buf.text, full)
  // and as one chunk that is the opening
  const one = newBuf()
  feed(one, [delta(head), delta(opening), delta('——以上是全部核对结果。')])
  assert.equal(one.text, full)
})

test('control: a short old text and a much longer new chunk that starts with it: both kept', () => {
  for (const old of ['好的。', '好的，我先核对一下。']) {
    const buf = newBuf()
    const next = old + LONG
    feed(buf, [delta(old), delta(next)])
    assert.equal(buf.text, old + next, `old text of ${old.length} units`)
  }
})

test('control: long reasoning that repeats its opening mid-way is not cut, and never reaches the reply', () => {
  const opening = LONG.slice(0, 36)
  const full = LONG + opening + '所以先核对。'
  const buf = newBuf()
  feed(buf, [...chunksOf(LONG, 9).map(reasoning), ...chunksOf(opening, 9).map(reasoning), reasoning('所以先核对。'), delta('好。')])
  assert.equal(buf.reasoning, full)
  assert.equal(buf.text, '好。')
})

test('control: short repeats and unrelated seals are appended as before', () => {
  const buf = newBuf()
  feed(buf, [delta('答'), delta('答'), interim('中', false)])
  assert.equal(buf.text, '答答中')
  const other = newBuf()
  feed(other, [delta(SAID), interim('另一段说明。')])
  assert.equal(other.text, SAID + '另一段说明。', 'an already-streamed seal with other text is still shown')
  const tail = newBuf()
  feed(tail, [delta(SAID), interim(SAID + '下一句。')])
  assert.equal(tail.text, SAID + '下一句。', 'only the part not on screen yet is added')
  const fresh = newBuf()
  feed(fresh, [interim(SAID, false), delta('后续')])
  assert.equal(fresh.text, SAID + '后续', 'a seal that was never streamed is shown')
})

test('control: identified frames are untouched by the unidentified rules', () => {
  const buf = newBuf()
  const stamped = (chunk, offset) => ({ event: 'message.delta', data: { delta: chunk, turn_id: 't1', segment: 0, offset } })
  feed(buf, [stamped('ab', 0), delta('+'), stamped('cd', 2), stamped('ab', 0), stamped('cd', 2)])
  assert.equal(buf.text, 'ab+cd')
})

// ---------- 3. rendered: default-folded thinking box (#140) and reply shown once (#135) ----------

import { document as miniDoc, FakeElement, installPageEnvironment, mountElement, walk } from './helpers/mini-dom.mjs'

let renderPane = null
let clientMod = null
let workDir = ''
async function loadRenderer() {
  if (renderPane) return renderPane
  workDir = mkdtempSync(join(tmpdir(), 'ekko-t135-'))
  const entry = join(workDir, 'entry.jsx')
  writeFileSync(entry, [
    `import React from 'react'`,
    `import { renderToStaticMarkup } from 'react-dom/server'`,
    `import { createRoot } from 'react-dom/client'`,
    `import { ChatPane } from ${JSON.stringify(join(pkgRoot, 'src/client/components/ChatPane.jsx'))}`,
    `export function render(props) { return renderToStaticMarkup(React.createElement(ChatPane, props)) }`,
    `export { React, createRoot, ChatPane }`,
  ].join('\n'))
  const out = join(workDir, 'bundle.mjs')
  const purifyStub = join(workDir, 'purify-stub.mjs')
  writeFileSync(purifyStub, 'export default { sanitize: html => html, addHook() {}, removeHook() {} }\n')
  await build({
    entryPoints: [entry], outfile: out, bundle: true, format: 'esm', platform: 'node', jsx: 'automatic',
    loader: { '.css': 'text' }, nodePaths: [join(pkgRoot, 'node_modules')],
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent', alias: { dompurify: purifyStub },
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  })
  clientMod = await import(pathToFileURL(out).href)
  renderPane = clientMod.render
  return renderPane
}
after(() => { if (workDir) rmSync(workDir, { recursive: true, force: true }) })

const paneProps = liveStream => {
  const topic = { id: 'topic-A', title: '话题', messages: [], autopilot: true, projectId: '', createdAt: 1, updatedAt: 1, isRunning: true }
  return { ctx: { ui: { notify() {} } }, state: { agents: [], projects: [], todos: [], topics: [topic], settings: {} }, topic, projects: [], todos: [], liveStream, busy: false, composerFocusSeq: 0, onSendMessage() {} }
}
const unescape = s => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

test('rendered: default-folded thinking box (#140), expandable to show reasoning, and reply shown once (#135)', async () => {
  const render = await loadRenderer()
  const THOUGHT = '先核对 main 再更新状态。'
  const buf = newBuf()
  feed(buf, [reasoning(THOUGHT)])
  const thinking = unescape(render(paneProps({ ...buf, tools: [] })))
  assert.ok(thinking.includes('data-testid="live-stream-block"'), 'the live block is on screen')
  assert.ok(thinking.includes('data-testid="thinking-box"'), 'thinking box is rendered when reasoning exists')
  assert.ok(thinking.includes('aria-expanded="false"'), 'thinking box is collapsed by default')
  assert.ok(thinking.includes('<span>正在思考</span>'), 'collapsed title while thinking with no output text')
  assert.ok(thinking.includes(`${THOUGHT.length} 字`), 'character count matches reasoning length')
  assert.ok(!thinking.includes(THOUGHT), 'reasoning text is hidden while collapsed')

  feed(buf, [...chunksOf(SAID, 6).map(c => delta(c)), interim(SAID)])
  const html = unescape(render(paneProps({ ...buf, tools: [] })))
  assert.ok(html.includes('data-testid="thinking-box"'), 'thinking box stays present after output text arrives')
  assert.ok(html.includes('aria-expanded="false"'), 'thinking box stays collapsed by default after output arrives')
  assert.ok(html.includes('<span>思考过程</span>'), 'title switches to 思考过程 once output text exists')
  assert.ok(!html.includes(THOUGHT), 'reasoning text never leaks into the reply body when collapsed')
  assert.equal(copies(html, SAID), 1, 'the reply is on screen once')

  // Interactive check: expanding the toggle reveals the exact reasoning while the reply still appears once.
  const restoreEnv = installPageEnvironment()
  const prevQsa = FakeElement.prototype.querySelectorAll
  const prevQs = FakeElement.prototype.querySelector
  const prevTw = miniDoc.createTreeWalker
  const prevNf = globalThis.NodeFilter
  FakeElement.prototype.querySelectorAll = () => []
  FakeElement.prototype.querySelector = () => null
  miniDoc.createTreeWalker = () => ({ nextNode: () => null })
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  const view = await mountElement(clientMod, clientMod.React.createElement(clientMod.ChatPane, paneProps({ ...buf, tools: [] })))
  try {
    const toggle = view.q('thinking-toggle')
    assert.ok(toggle, 'thinking-toggle exists')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'collapsed on mount')
    assert.equal(view.q('thinking-content')?.textContent || '', '', 'content empty while collapsed')
    await view.click(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'expanded after click')
    assert.equal(view.q('thinking-content')?.textContent, THOUGHT, 'expanded content equals buf.reasoning')
    const replyHtml = walk(view.container).map(el => el.innerHTML || '').join('')
    assert.equal(copies(replyHtml, SAID), 1, 'reply still rendered once after expanding thinking box')
  } finally {
    await view.unmount()
    FakeElement.prototype.querySelectorAll = prevQsa
    FakeElement.prototype.querySelector = prevQs
    miniDoc.createTreeWalker = prevTw
    if (prevNf === undefined) delete globalThis.NodeFilter
    else globalThis.NodeFilter = prevNf
    restoreEnv()
  }
})
