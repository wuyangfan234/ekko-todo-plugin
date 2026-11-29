// Todo #137: SessionTraceView / get-session-trace
// Root cause (layer 3 + layer 4):
//   1. Active Chief sessions exceed Studio SDK's 2,000,000-byte JSON response cap on
//      sessions.get(sid) and sessions.messages(sid, { limit: 400 }), and .catch(() => null)
//      silently turned those oversized responses into steps=[] / messageCount=0 / model=''.
//   2. SessionTraceView rendered "此筛选下没有记录" whenever steps.length === 0, even when
//      filter === 'all' or the host session no longer existed (404).

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'

const pkgRoot = new URL('..', import.meta.url).pathname

/* ---------- Server-side fixture ---------- */

function makeRepo(root, name = 'repo') {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  const g = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' })
  g('init', '-b', 'main')
  g('config', 'user.email', 't@t.local')
  g('config', 'user.name', 'T')
  writeFileSync(join(dir, 'a.txt'), 'v1\n')
  g('add', '.')
  g('commit', '-m', 'init')
  return dir
}

function makeSizeCapHost({ maxBytes = 2_000_000 } = {}) {
  const sessions = new Map()
  const messageCalls = []
  const getCalls = []
  const checkSize = payload => {
    const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
    if (bytes > maxBytes) {
      const err = new Error(`Plugin value exceeds the JSON size limit (${bytes} > ${maxBytes} bytes)`)
      err.code = 'PLUGIN_API'
      throw err
    }
    return payload
  }
  const notFound = msg => {
    const err = new Error(msg)
    err.status = 404
    err.code = 'PLUGIN_API'
    return err
  }
  return {
    sessions,
    messageCalls,
    getCalls,
    host: {
      sessions: {
        async list() { return { sessions: [...sessions.values()] } },
        async get(id) {
          getCalls.push(id)
          const s = sessions.get(id)
          if (!s) throw notFound('Session not found')
          return checkSize({
            session: {
              id: s.id,
              model: s.model || 'deepseek-flash-1017',
              provider: s.provider || 'custom:teamorouter',
              agent: s.agent || 'hermes',
              started_at: s.started_at || 1795940000,
              last_active: s.last_active || 1795941000,
              end_reason: s.end_reason || 'complete',
              message_count: s.messages.length,
              input_tokens: s.input_tokens || 0,
              output_tokens: s.output_tokens || 0,
            },
            messages: s.messages,
          })
        },
        async messages(id, query = {}) {
          messageCalls.push({ id, query: { ...query } })
          const s = sessions.get(id)
          if (!s) throw notFound('Conversation not found')
          const total = s.messages.length
          const limit = Math.max(1, Number(query.limit || 50))
          const offset = Math.max(0, Number(query.offset || 0))
          const end = Math.max(0, total - offset)
          const start = Math.max(0, end - limit)
          const slice = s.messages.slice(start, end)
          return checkSize({
            session: {
              id: s.id,
              model: s.model || 'deepseek-flash-1017',
              agent: s.agent || 'hermes',
              started_at: s.started_at || 1795940000,
              last_active: s.last_active || 1795941000,
              message_count: total,
              input_tokens: s.input_tokens || 0,
              output_tokens: s.output_tokens || 0,
            },
            messages: slice,
            total,
            offset,
            limit,
            hasMore: start > 0,
          })
        },
        async stop() { return { ok: true } },
        async create() { return { session: { id: 'created' } } },
        async run() { return { run_id: 'r1' } },
        async rename() { return { ok: true } },
        async archive() { return { ok: true } },
        async setModel() { return { ok: true } },
        async setWorkspace() { return { ok: true } },
        async remove() { return { ok: true } },
      },
      models: { async list() { return { data: [] } } },
      agents: { async list() { return { agents: [] } } },
    },
  }
}

function setupServer(opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ekko-todo-137-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const db = createDatabase(dataDir, { maxConcurrentBuilds: 2 })
  const fake = makeSizeCapHost(opts)
  const orch = createOrchestrator({ db, dataDir, config: { maxConcurrentBuilds: 2 }, log: { info() {}, warn() {}, error() {} } })
  const run = { identity: { userId: 1, profile: 'default' }, host: fake.host, messages: { emit() {} } }
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  return { root, db, orch, fake, run, cleanup: () => { try { db.close() } catch {}; rmSync(root, { recursive: true, force: true }) } }
}

test('server 1) archived topic Chief session stays in listOwnedTraceSessions with archived=true', async () => {
  const ctx = setupServer()
  try {
    const repoPath = makeRepo(ctx.root)
    const { project } = await ctx.orch.addProject(ctx.run, { name: 'P', repoPath })
    const live = ctx.db.createTopic(1, 'default', { title: '活跃话题', projectId: project.id })
    const arch = ctx.db.createTopic(1, 'default', { title: '已归档话题', projectId: project.id })
    ctx.db.updateTopic(1, 'default', live.id, { chiefSessionId: 'sess-live' })
    ctx.db.updateTopic(1, 'default', arch.id, { chiefSessionId: 'sess-arch', archived: true })

    const res = await ctx.orch.getSessionTrace(ctx.run, {})
    const liveRow = res.sessions.find(s => s.sessionId === 'sess-live')
    const archRow = res.sessions.find(s => s.sessionId === 'sess-arch')
    assert.ok(liveRow, 'live chief session listed')
    assert.ok(archRow, 'archived chief session still listed')
    assert.equal(liveRow.archived, false)
    assert.equal(archRow.archived, true)
  } finally { ctx.cleanup() }
})

test('server 2) oversized Chief session (>limit at 400 rows and >limit single row) still returns non-empty steps and model metadata', async () => {
  const ctx = setupServer({ maxBytes: 80_000 })
  try {
    const topic = ctx.db.createTopic(1, 'default', { title: 'ekkotodo' })
    ctx.db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sess-huge' })
    const t0 = 1795946800
    const msgs = []
    for (let i = 0; i < 60; i += 1) {
      msgs.push({ id: 100 + i * 2, role: 'user', content: `指令 ${i}`, timestamp: t0 + i * 10 })
      msgs.push({
        id: 101 + i * 2,
        role: 'assistant',
        content: `回复 ${i} ` + 'x'.repeat(1800),
        timestamp: t0 + i * 10 + 5,
        token_count: 100,
      })
    }
    // Single monster tool result (>80KB on its own, like c034cacd's >2MB tool output) near the tail
    msgs.push({
      id: 900,
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'tc-huge', function: { name: 'ekko_studio_api_request', arguments: '{"path":"/api/huge"}' } }],
      timestamp: t0 + 900,
    })
    msgs.push({
      id: 901,
      role: 'tool',
      tool_call_id: 'tc-huge',
      content: 'H'.repeat(95_000),
      timestamp: t0 + 901,
    })
    msgs.push({ id: 902, role: 'assistant', content: '最新收尾回复', timestamp: t0 + 905, token_count: 55 })

    ctx.fake.sessions.set('sess-huge', {
      id: 'sess-huge',
      model: 'deepseek-flash-1017',
      agent: 'hermes',
      started_at: t0,
      last_active: t0 + 905,
      messages: msgs,
    })

    const { trace } = await ctx.orch.getSessionTrace(ctx.run, { sessionId: 'sess-huge' })
    assert.equal(trace.hostStatus, 'ok', 'oversized session must succeed via adaptive pagination')
    assert.ok(trace.steps.length >= 20, `expected >=20 steps, got ${trace.steps.length}`)
    assert.equal(trace.model, 'deepseek-flash-1017', 'model preserved from paginated session meta')
    assert.ok(trace.steps.some(s => s.kind === 'assistant' && s.text?.text?.includes('最新收尾回复')), 'newest reply present')
    assert.ok(trace.steps.some(s => s.kind === 'user' && s.text?.text?.includes('指令 59')), 'earlier messages before monster row recovered')
    assert.equal(trace.omittedOversizedCount, 1, 'single >limit message counted as omitted instead of failing the trace')
  } finally { ctx.cleanup() }
})

test('server 3) host 404 returns hostStatus=not_found and latestSessionId jump target', async () => {
  const ctx = setupServer()
  try {
    const repoPath = makeRepo(ctx.root)
    const { project } = await ctx.orch.addProject(ctx.run, { name: 'P', repoPath })
    const oldTopic = ctx.db.createTopic(1, 'default', { title: '旧总管', projectId: project.id })
    const newTopic = ctx.db.createTopic(1, 'default', { title: '新总管', projectId: project.id })
    ctx.db.updateTopic(1, 'default', oldTopic.id, { chiefSessionId: 'sess-missing', updatedAt: 1000 })
    ctx.db.updateTopic(1, 'default', newTopic.id, { chiefSessionId: 'sess-alive', updatedAt: 2000 })
    ctx.fake.sessions.set('sess-alive', {
      id: 'sess-alive',
      messages: [{ id: 1, role: 'user', content: 'hi', timestamp: 1795940000 }],
    })

    const { trace } = await ctx.orch.getSessionTrace(ctx.run, { sessionId: 'sess-missing' })
    assert.equal(trace.hostStatus, 'not_found')
    assert.equal(trace.steps.length, 0)
    assert.equal(trace.running, false)
    assert.equal(trace.latestSessionId, 'sess-alive')
  } finally { ctx.cleanup() }
})

test('server 4) existing host session with 0 messages returns hostStatus=ok and steps=[]', async () => {
  const ctx = setupServer()
  try {
    const topic = ctx.db.createTopic(1, 'default', { title: '空会话' })
    ctx.db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sess-empty' })
    ctx.fake.sessions.set('sess-empty', { id: 'sess-empty', messages: [] })

    const { trace } = await ctx.orch.getSessionTrace(ctx.run, { sessionId: 'sess-empty' })
    assert.equal(trace.hostStatus, 'ok')
    assert.equal(trace.steps.length, 0)
    assert.equal(trace.model, 'deepseek-flash-1017')
  } finally { ctx.cleanup() }
})

test('server 5) control: normal small Chief session loads in a single message page with full metadata', async () => {
  const ctx = setupServer()
  try {
    const topic = ctx.db.createTopic(1, 'default', { title: '正常小会话' })
    ctx.db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sess-small' })
    ctx.fake.sessions.set('sess-small', {
      id: 'sess-small',
      model: 'deepseek-flash-1017',
      provider: 'custom:teamorouter',
      messages: [
        { id: 1, role: 'user', content: '你好', timestamp: 1795940000 },
        { id: 2, role: 'assistant', content: '收到', timestamp: 1795940005, token_count: 10 },
      ],
    })
    const { trace } = await ctx.orch.getSessionTrace(ctx.run, { sessionId: 'sess-small' })
    assert.equal(trace.steps.length, 2)
    assert.equal(trace.model, 'deepseek-flash-1017')
    assert.equal(trace.provider, 'custom:teamorouter')
    assert.equal(ctx.fake.messageCalls.length, 1)
  } finally { ctx.cleanup() }
})

/* ---------- Client-side SessionTraceView empty-state DOM tests (minimal DOM shim) ---------- */

const HTML_NS = 'http://www.w3.org/1999/xhtml'
class FakeNode {
  constructor(doc, nodeType, nodeName) {
    this.ownerDocument = doc
    this.nodeType = nodeType
    this.nodeName = nodeName
    this.childNodes = []
    this.parentNode = null
    this._listeners = []
  }
  get firstChild() { return this.childNodes[0] || null }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null }
  get nextSibling() {
    const p = this.parentNode
    return p ? p.childNodes[p.childNodes.indexOf(this) + 1] || null : null
  }
  get previousSibling() {
    const p = this.parentNode
    return p ? p.childNodes[p.childNodes.indexOf(this) - 1] || null : null
  }
  appendChild(c) {
    if (c.parentNode) c.parentNode.removeChild(c)
    this.childNodes.push(c)
    c.parentNode = this
    return c
  }
  insertBefore(c, ref) {
    if (!ref) return this.appendChild(c)
    if (c.parentNode) c.parentNode.removeChild(c)
    this.childNodes.splice(this.childNodes.indexOf(ref), 0, c)
    c.parentNode = this
    return c
  }
  removeChild(c) {
    const i = this.childNodes.indexOf(c)
    if (i >= 0) this.childNodes.splice(i, 1)
    c.parentNode = null
    return c
  }
  get textContent() {
    if (this.nodeType === 3) return this.nodeValue
    return this.childNodes.map(c => c.textContent).join('')
  }
  set textContent(v) {
    if (this.nodeType === 3) { this.nodeValue = String(v); return }
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []
    if (v !== '' && v != null) this.appendChild(this.ownerDocument.createTextNode(String(v)))
  }
  addEventListener(type, fn, opts) {
    this._listeners.push({ type, fn, capture: typeof opts === 'boolean' ? opts : Boolean(opts?.capture) })
  }
  removeEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
    this._listeners = this._listeners.filter(l => !(l.type === type && l.fn === fn && l.capture === capture))
  }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false }
}
class FakeText extends FakeNode {
  constructor(doc, v) { super(doc, 3, '#text'); this.nodeValue = String(v) }
  get data() { return this.nodeValue }
  set data(v) { this.nodeValue = String(v) }
}
class FakeElement extends FakeNode {
  constructor(doc, tag, ns) {
    super(doc, 1, String(tag).toUpperCase())
    this.tagName = this.nodeName
    this.localName = String(tag).toLowerCase()
    this.namespaceURI = ns || HTML_NS
    this.attrs = new Map()
    this.style = { setProperty(k, v) { this[k] = v }, removeProperty(k) { delete this[k] } }
    this.scrollTop = 0
    this.scrollHeight = 0
    this.clientHeight = 0
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)) }
  setAttributeNS(_ns, k, v) { this.setAttribute(k, v) }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
  hasAttribute(k) { return this.attrs.has(k) }
  removeAttribute(k) { this.attrs.delete(k) }
  removeAttributeNS(_ns, k) { this.removeAttribute(k) }
  get className() { return this.getAttribute('class') || '' }
  set className(v) { this.setAttribute('class', v) }
  get classList() { return { contains: c => this.className.split(/\s+/).includes(c) } }
  get disabled() { return this.hasAttribute('disabled') }
  focus() {}
  blur() {}
}
class FakeDocument extends FakeNode {
  constructor() {
    super(null, 9, '#document')
    this.ownerDocument = null
    this.documentElement = this.createElement('html')
    this.body = this.createElement('body')
    this.documentElement.appendChild(this.body)
    this.appendChild(this.documentElement)
    this.activeElement = this.body
  }
  createElement(tag) { return new FakeElement(this, tag, HTML_NS) }
  createElementNS(ns, tag) { return new FakeElement(this, tag, ns) }
  createTextNode(v) { return new FakeText(this, v) }
  createComment(v) { const n = new FakeText(this, v); n.nodeType = 8; n.nodeName = '#comment'; return n }
}
const document = new FakeDocument()
const window = {
  document,
  event: undefined,
  addEventListener() {},
  removeEventListener() {},
  getSelection: () => null,
  HTMLIFrameElement: class HTMLIFrameElement {},
}
document.defaultView = window
globalThis.window = window
globalThis.document = document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.MessageChannel = class MessageChannel {
  constructor() {
    const a = { onmessage: null, close() {} }
    const b = { onmessage: null, close() {} }
    a.postMessage = data => setImmediate(() => b.onmessage?.({ data }))
    b.postMessage = data => setImmediate(() => a.onmessage?.({ data }))
    this.port1 = a
    this.port2 = b
  }
}

function dispatch(target, type) {
  const path = []
  for (let n = target; n; n = n.parentNode) path.push(n)
  const ev = {
    type, target, bubbles: true, cancelable: true, defaultPrevented: false, isTrusted: true,
    timeStamp: Date.now(), button: 0, currentTarget: null, eventPhase: 0, _stop: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this._stop = true },
  }
  for (const n of [...path].reverse()) {
    ev.currentTarget = n
    for (const l of n._listeners) if (l.type === type && l.capture) l.fn.call(n, ev)
    if (ev._stop) return ev
  }
  for (const n of path) {
    ev.currentTarget = n
    for (const l of n._listeners) if (l.type === type && !l.capture) l.fn.call(n, ev)
    if (ev._stop) return ev
  }
  return ev
}
const walk = (root, out = []) => { for (const c of root.childNodes) { if (c.nodeType === 1) { out.push(c); walk(c, out) } } return out }

let workDir = ''
let mod = null
async function loadView() {
  if (mod) return mod
  workDir = mkdtempSync(join(tmpdir(), 'ekko-trace-empty-137-'))
  const entry = join(workDir, 'entry.jsx')
  const out = join(workDir, 'bundle.mjs')
  writeFileSync(entry, [
    `import React from 'react'`,
    `import { createRoot } from 'react-dom/client'`,
    `import { SessionTraceView } from ${JSON.stringify(join(pkgRoot, 'src/client/components/SessionTraceView.jsx'))}`,
    `export { React, createRoot, SessionTraceView }`,
  ].join('\n'))
  await build({
    entryPoints: [entry],
    outfile: out,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    nodePaths: [join(pkgRoot, 'node_modules')],
    logLevel: 'silent',
  })
  mod = await import(pathToFileURL(out).href)
  return mod
}
after(() => { if (workDir) rmSync(workDir, { recursive: true, force: true }) })

async function mountTrace({ sessions, tracesById, onOpenTopic = null }) {
  const { React, createRoot, SessionTraceView } = await loadView()
  const calls = []
  const ctx = {
    rpc: {
      async call(name, args) {
        calls.push({ name, args })
        assert.equal(name, 'get-session-trace')
        const sid = args?.sessionId || ''
        return { sessions, trace: sid ? (tracesById[sid] || null) : null }
      },
    },
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const settle = () => React.act(async () => { for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0)) })
  await React.act(async () => {
    root.render(React.createElement(SessionTraceView, { ctx, onBack() {}, onOpenTopic }))
  })
  await settle()
  const q = id => walk(container).find(el => el.getAttribute('data-testid') === id) || null
  const click = async el => {
    assert.ok(el, 'element to click exists')
    await React.act(async () => { dispatch(el, 'click') })
    await settle()
  }
  const timelineText = () => q('trace-timeline')?.textContent?.trim() || ''
  const unmount = () => React.act(async () => { root.unmount() }).then(() => document.body.removeChild(container))
  return { container, q, click, timelineText, unmount, calls }
}

test('client 6) three empty states show three distinct non-misleading messages and not_found provides jump entry', async () => {
  const sessions = [
    { sessionId: 's-missing', kind: 'chief', label: '总管 · 失效话题', topicId: 'tp-1', archived: false, running: false },
    { sessionId: 's-empty', kind: 'chief', label: '总管 · 空会话', topicId: 'tp-2', archived: true, running: false },
    { sessionId: 's-ok', kind: 'chief', label: '总管 · 正常会话', topicId: 'tp-1', archived: false, running: false },
  ]
  const tracesById = {
    's-missing': {
      sessionId: 's-missing', kind: 'chief', label: '总管 · 失效话题', topicId: 'tp-1',
      hostStatus: 'not_found', latestSessionId: 's-ok', running: false, steps: [], toolCalls: 0,
    },
    's-empty': {
      sessionId: 's-empty', kind: 'chief', label: '总管 · 空会话', topicId: 'tp-2',
      hostStatus: 'ok', running: false, steps: [], toolCalls: 0,
    },
    's-ok': {
      sessionId: 's-ok', kind: 'chief', label: '总管 · 正常会话', topicId: 'tp-1',
      hostStatus: 'ok', running: false, toolCalls: 0,
      steps: [{ kind: 'assistant', at: 1795947000, gapSec: 0, text: { text: '已派工 #137', truncated: false, length: 8 } }],
    },
  }
  const openedTopics = []
  const v = await mountTrace({ sessions, tracesById, onOpenTopic: tid => openedTopics.push(tid) })
  try {
    // State 1: host not_found (filter === 'all')
    const missingText = v.timelineText()
    assert.doesNotMatch(missingText, /此筛选下没有记录|当前筛选下没有记录/, 'not_found must never blame the filter')
    assert.match(missingText, /找不到该会话/, `expected not-found copy, got: ${missingText}`)
    const jumpBtn = v.q('trace-jump-latest')
    assert.ok(jumpBtn, 'not_found renders jump-to-latest-session button')

    // Archived badge rendered in session list
    const archBtn = v.q('trace-session-s-empty')
    assert.ok(archBtn && archBtn.textContent.includes('已归档'), 'archived chief session displays 已归档 tag')

    // State 2: host exists, 0 messages (filter === 'all')
    await v.click(archBtn)
    const emptyText = v.timelineText()
    assert.doesNotMatch(emptyText, /此筛选下没有记录|当前筛选下没有记录/, 'empty session with filter=all must not blame filter')
    assert.match(emptyText, /暂无记录/, `expected empty-session copy, got: ${emptyText}`)

    // State 3: jump from not_found to latest session -> shows steps, then filter='error' -> filter empty copy
    await v.click(v.q('trace-session-s-missing'))
    await v.click(v.q('trace-jump-latest'))
    assert.match(v.timelineText(), /已派工 #137/, 'jump button switches to latest session with steps')

    const filterTabs = walk(v.container).filter(el => el.getAttribute('role') === 'tab' && el.textContent.includes('仅异常'))
    assert.equal(filterTabs.length, 1, 'error filter tab exists')
    await v.click(filterTabs[0])
    const filteredText = v.timelineText()
    assert.match(filteredText, /当前筛选下没有记录/, `expected filter-empty copy when filter !== 'all', got: ${filteredText}`)

    // Verify all three empty strings are distinct
    const distinct = new Set([missingText, emptyText, filteredText])
    assert.equal(distinct.size, 3, 'three empty states must be distinct')
  } finally { await v.unmount() }
})
