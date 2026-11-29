// #154 rework: a topic going idle (snapshot `messages: []`) must not take its newest replies off screen.
// (a) get-state carries the open topic's newest 20 messages (activeTopicId, folded into the etag);
// (b) every full snapshot is written back into the page's topic history cache, and a cache that fell
//     behind (went idle / messageCount above the watermark) re-fetches the newest page on its own.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { registerAllRpcs } from '../src/server/rpc-handlers.mjs'
import { assertContracts, validateModel } from '../sdk/harness/contracts.mjs'
import { detectCompletionEvents } from '../src/client/notifications.js'
import { mergeFetchedTopicTail, reconcileTopicHistoryCache, resolveTopicMessagesView } from '../src/client/pagination.js'
import { FakeElement, byTestId, walk, cleanupClient, document as miniDoc, installPageEnvironment, mountElement } from './helpers/mini-dom.mjs'

const pkgRoot = new URL('../', import.meta.url).pathname
let appMod = null
let appDir = ''
// Bundles App.jsx with DOMPurify and the Radix dialog stubbed (the mini DOM has no real window for them).
async function loadApp() {
  if (appMod) return appMod
  appDir = mkdtempSync(join(tmpdir(), 'ekko-t154r-ui-'))
  const purify = join(appDir, 'purify-stub.mjs')
  writeFileSync(purify, 'export default { sanitize: html => html, addHook() {}, removeHook() {} }\n')
  const dialog = join(appDir, 'dialog-stub.jsx')
  writeFileSync(dialog, [
    "import React from 'react'",
    'const pass = tag => ({ asChild, children, onOpenAutoFocus, onOpenChange, sideOffset, align, ...rest }) => asChild ? children : React.createElement(tag, rest, children)',
    'export const Root = ({ open, children }) => (open ? React.createElement(React.Fragment, null, children) : null)',
    'export const Portal = ({ children }) => React.createElement(React.Fragment, null, children)',
    'export const Overlay = () => null',
    "export const Content = pass('div')", "export const Title = pass('h2')", "export const Description = pass('div')",
    "export const Close = pass('span')", "export const Trigger = pass('span')",
  ].join('\n'))
  const entry = join(appDir, 'entry.jsx')
  writeFileSync(entry, [
    "import React from 'react'", "import { createRoot } from 'react-dom/client'",
    `import { App } from ${JSON.stringify(join(pkgRoot, 'src/client/App.jsx'))}`,
    'export { React, createRoot, App }',
  ].join('\n'))
  const out = join(appDir, 'bundle.mjs')
  await build({
    entryPoints: [entry], outfile: out, bundle: true, format: 'esm', platform: 'node', jsx: 'automatic',
    loader: { '.css': 'text' }, nodePaths: [join(pkgRoot, 'node_modules')],
    alias: { dompurify: purify, '@radix-ui/react-dialog': dialog },
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  })
  appMod = await import(pathToFileURL(out).href)
  return appMod
}

after(() => {
  cleanupClient()
  if (appDir) { try { rmSync(appDir, { recursive: true, force: true }) } catch {} }
})

const U = 1
const PF = 'default'
const RUN = { identity: { userId: U, profile: PF }, host: { agents: { list: async () => [{ id: 'hermes', name: 'Hermes Agent', vendor: 'Nous', status: { installed: true, version: '' }, modes: ['scoped'] }] } } }
const contract = assertContracts(JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8')))
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ── Fake board for the mounted App: one chat-only topic (no cards, no chief session) ──

const TOPIC_ID = 'topic-chat'
const T0 = Date.now() - 3600_000
const msg = seq => ({
  id: `m-${seq}`, topicId: TOPIC_ID, kind: seq % 2 ? 'human' : 'chief', text: `SEQMARK-${seq} body`,
  attachments: [], durationMs: 0, todoId: '', questionTodoId: '', progressNotice: '', tools: [], hostMessageId: '',
  createdAt: T0 + seq * 1000, seq,
})
const range = (a, b) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => msg(a + i))

function makeFakeServer() {
  const srv = { count: 100, running: false, snapMessages: [], calls: [], etagN: 0 }
  srv.state = () => ({
    settings: { onboardingCompleted: true }, concurrency: { active: 0, limit: 2, queued: 0 },
    counts: { humanAttention: 0, waitingTopics: 0, chiefTracked: 0, building: 0, queued: 0, done: 0, total: 0, memories: 0, schedules: 0 },
    projects: [], agents: [], memories: [], todos: [], schedules: [], quotaProviders: [], runtime: {}, archivedTodosTotal: 0,
    topics: [{
      id: TOPIC_ID, projectId: '', title: '纯聊天话题', archived: false, pinned: false, autopilot: true,
      chiefSessionId: '', isRunning: srv.running, createdAt: T0, updatedAt: T0 + srv.count * 1000,
      messages: srv.snapMessages, messageCount: srv.count, messagesOmitted: srv.count - srv.snapMessages.length,
      watchedTodoIds: [], queuedItems: [],
    }],
    etag: `e${(srv.etagN += 1)}`.padEnd(64, '0'),
  })
  srv.rpc = {
    call: async (name, input) => {
      srv.calls.push({ name, input })
      if (name === 'get-state' || name === 'sync-topic-session') return srv.state()
      if (name === 'list-topic-messages') {
        const limit = input?.limit || 40
        const upper = input?.cursor?.seq ? input.cursor.seq - 1 : srv.count
        const lower = Math.max(1, upper - limit + 1)
        return { items: range(lower, upper), hasMore: lower > 1, ...(lower > 1 ? { nextCursor: { seq: lower } } : {}) }
      }
      return {}
    },
  }
  return srv
}

// Markdown/scroll helpers in ChatPane query the DOM; the mini DOM gets just enough of it (as in t154 case 7).
function installQueryShims() {
  const proto = FakeElement.prototype
  const had = ['querySelector', 'querySelectorAll'].map(k => [k, Object.prototype.hasOwnProperty.call(proto, k), proto[k]])
  const prevTw = miniDoc.createTreeWalker
  const prevNf = globalThis.NodeFilter
  proto.querySelector = function (sel) {
    const m = /^\[data-testid="([^"]+)"\]$/.exec(sel)
    return m ? byTestId(this, m[1]) : null
  }
  proto.querySelectorAll = () => []
  miniDoc.createTreeWalker = () => ({ nextNode: () => null })
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  return () => {
    for (const [k, own, v] of had) { if (own) proto[k] = v; else delete proto[k] }
    miniDoc.createTreeWalker = prevTw
    globalThis.NodeFilter = prevNf
  }
}

async function mountApp(srv, { beforeMount } = {}) {
  const restorePage = installPageEnvironment()
  const restoreShims = installQueryShims()
  const restore = () => { restoreShims(); restorePage() }
  beforeMount?.()
  const mod = await loadApp()
  let board = null
  const ctx = {
    slot: 'page', view: 'main', locale: 'zh-CN', host: {},
    messages: { on: (n, fn) => { if (n === 'board.updated') board = fn; return () => {} } },
    ui: { notify: () => {} },
    rpc: srv.rpc,
  }
  const view = await mountElement(mod, mod.React.createElement(mod.App, { ctx }))
  const shownSeqs = () => {
    const seen = []
    // Document order: each element's own text nodes plus any markdown innerHTML (chief bubbles).
    const own = walk(view.container).map(el => `${(el.childNodes || []).filter(c => c.nodeType === 3).map(c => c.nodeValue).join('')} ${el.innerHTML || ''}`).join(' ')
    for (const m of own.matchAll(/SEQMARK-(\d+)/g)) {
      const n = Number(m[1])
      if (!seen.includes(n)) seen.push(n)
    }
    return seen
  }
  // Urgent refresh (a user-message update) skips the 800 ms coalescing window.
  const poll = async () => { board?.({ data: { reason: `topic.message.accepted:${TOPIC_ID}` } }); await sleep(30); await view.settle(); await sleep(30); await view.settle() }
  return { view, shownSeqs, poll, restore }
}

const tailFetches = srv => srv.calls.filter(c => c.name === 'list-topic-messages' && !c.input?.cursor)

// ── Case 1 (key regression): cached 100 → 101/102 arrive while running → topic goes idle with messages: [] ──

test('#154 rework case 1: replies seen while the topic ran stay on screen after it goes idle with messages: []', async () => {
  const srv = makeFakeServer()
  const app = await mountApp(srv)
  try {
    await app.poll()
    // Opened idle topic: one tail fetch of the newest 20 (cache initialFetched, watermark 100).
    assert.deepEqual(app.shownSeqs().slice(-3), [98, 99, 100])
    assert.equal(tailFetches(srv).length, 1)

    // Turn runs: 101/102 stored, the running topic carries its newest 20.
    srv.count = 102; srv.running = true; srv.snapMessages = range(83, 102)
    await app.poll()
    assert.deepEqual(app.shownSeqs().slice(-3), [100, 101, 102], 'running: newest replies visible')

    // Turn ends: chat-only topic is idle again and the snapshot drops its messages.
    srv.running = false; srv.snapMessages = []
    await app.poll()
    await sleep(50); await app.view.settle()
    assert.deepEqual(app.shownSeqs().slice(-3), [100, 101, 102], 'idle: must still show through 102, not fall back to 100')

    const gets = srv.calls.filter(c => c.name === 'get-state')
    assert.ok(gets.slice(1).every(c => c.input?.activeTopicId === TOPIC_ID), 'polls name the open topic (activeTopicId)')
    assert.equal(gets[0].input.activeTopicId, undefined, 'first load has no open topic yet: field omitted, not undefined/empty')
  } finally {
    await app.view.unmount()
    app.restore()
  }
})

// ── Case 2: watermark 100, snapshot messageCount 105 with messages: [] → newest page re-fetched by itself ──

test('#154 rework case 2: messageCount above the cache watermark re-fetches the newest page without user action', async () => {
  const srv = makeFakeServer()
  const app = await mountApp(srv)
  try {
    await app.poll()
    assert.deepEqual(app.shownSeqs().slice(-1), [100])
    assert.equal(tailFetches(srv).length, 1)

    srv.count = 105 // stored elsewhere (another device / host transcript); this topic never became active
    await app.poll()
    await sleep(50); await app.view.settle()
    const seqs = app.shownSeqs()
    assert.equal(tailFetches(srv).length, 2, 'exactly one automatic newest-page fetch')
    assert.deepEqual(seqs.slice(-5), [101, 102, 103, 104, 105], 'tail gap filled up to 105')
    assert.equal(seqs[0], 81, 'already loaded older messages are kept (merge, not replace)')
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), '#139 seq order preserved')

    // Same count again: no repeated fetch.
    await app.poll()
    await sleep(50); await app.view.settle()
    assert.equal(tailFetches(srv).length, 2, 'no re-fetch loop when nothing new arrived')
  } finally {
    await app.view.unmount()
    app.restore()
  }
})

// ── Case 5: held reply resolves against the merged view (cache), not the empty snapshot ──

test('#154 rework case 5: a held reply already in the cached history resolves while the snapshot is messages: []', async () => {
  const srv = makeFakeServer()
  srv.count = 102
  const held = { text: 'SEQMARK-102 body', startedAt: T0 + 101_500, endedAt: Date.now() - 200, hostBoundary: null }
  const app = await mountApp(srv, {
    beforeMount: () => window.localStorage.setItem('ekko_todo_held_reply_v1', JSON.stringify({ [TOPIC_ID]: held })),
  })
  try {
    await app.poll()
    await sleep(50); await app.view.settle()
    assert.deepEqual(app.shownSeqs().slice(-1), [102], 'cache holds the saved reply')
    const stored = JSON.parse(window.localStorage.getItem('ekko_todo_held_reply_v1') || '{}')
    assert.equal(stored[TOPIC_ID], undefined, 'held reply resolved (saved) and cleared, not left pending')
  } finally {
    await app.view.unmount()
    app.restore()
  }
})

// ── Case 3 (server): activeTopicId makes an idle topic carry its newest 20; etag follows the open topic ──

function makeServerEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'ekko-t154r-'))
  const db = createDatabase(dir, {})
  const orchestrator = createOrchestrator({ db, dataDir: dir, config: {}, pluginVersion: '0.9.86' })
  const handlers = new Map()
  registerAllRpcs({ extensions: { rpc: { register: (n, f) => { handlers.set(n, f); return () => {} } } } }, contract, orchestrator)
  return {
    db, orchestrator, call: (n, i = null) => handlers.get(n)(i, RUN),
    dispose: () => { orchestrator.dispose(); db.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

test('#154 rework case 3: get-state with activeTopicId carries that idle topic\'s newest 20 and switching topics changes the etag', async () => {
  const env = makeServerEnv()
  try {
    env.db.ensureDefaultAgents(U, PF, [])
    const a = env.db.createTopic(U, PF, { title: 'Idle A' })
    const b = env.db.createTopic(U, PF, { title: 'Idle B' })
    const raw = new DatabaseSync(env.db.dbPath)
    const ins = raw.prepare(`INSERT INTO topic_messages (id, topic_id, user_id, profile, kind, text, attachments_json, duration_ms, todo_id, question_todo_id, progress_notice, tools_json, host_message_id, created_at, seq, client_nonce, send_error, pending_bind) VALUES (?, ?, 1, 'default', 'chief', ?, '[]', 0, '', '', '', '[]', '', ?, ?, '', '', 0)`)
    raw.exec('BEGIN')
    for (const tp of [a, b]) for (let i = 1; i <= 100; i++) ins.run(`${tp.id}-${i}`, tp.id, `m${i}`, T0 + i, i)
    raw.exec('COMMIT'); raw.close()
    await env.orchestrator.getGithubAuthStatus(RUN, { refresh: false })
    await env.call('get-state'); await sleep(20)

    const plain = await env.call('get-state', { ifNoneMatch: '' })
    for (const tp of plain.topics) assert.deepEqual(tp.messages, [], 'idle topics carry no messages without activeTopicId')

    const openA = await env.call('get-state', { ifNoneMatch: '', activeTopicId: a.id })
    validateModel(contract, 'stateSnapshot', openA)
    const viewA = openA.topics.find(t => t.id === a.id)
    assert.equal(viewA.messages.length, 20, 'open idle topic carries its newest 20')
    assert.deepEqual(viewA.messages.map(m => m.seq), Array.from({ length: 20 }, (_, i) => 81 + i))
    assert.equal(viewA.messagesOmitted, 80)
    assert.deepEqual(openA.topics.find(t => t.id === b.id).messages, [], 'other idle topic still empty')

    assert.notEqual(openA.etag, plain.etag, 'open topic is folded into the etag')
    const sameA = await env.call('get-state', { ifNoneMatch: openA.etag, activeTopicId: a.id })
    assert.equal(sameA.notModified, true, 'same topic + no writes → notModified')
    const switchB = await env.call('get-state', { ifNoneMatch: openA.etag, activeTopicId: b.id })
    assert.notEqual(switchB.notModified, true, 'switching topic never short-circuits')
    assert.notEqual(switchB.etag, openA.etag)
    assert.equal(switchB.topics.find(t => t.id === b.id).messages.length, 20, 'switched-to topic gets its messages')
    const unknown = await env.call('get-state', { ifNoneMatch: '', activeTopicId: 'topic-nope' })
    assert.ok(unknown.topics.every(t => t.messages.length === 0), 'unknown id is ignored')

    // sync-topic-session for a topic without a chief session also keeps that topic's messages.
    const synced = await env.call('sync-topic-session', { topicId: a.id })
    assert.equal(synced.topics.find(t => t.id === a.id).messages.length, 20)
  } finally {
    env.dispose()
  }
})

// ── Case 4: completion chime for a topic without active cards ──

test('#154 rework case 4: chief-done fires for an idle chat-only topic whose snapshot comes back with messages: []', () => {
  const base = { todos: [], topics: [] }
  const prevTopic = { id: 't1', title: '聊天', isRunning: true, brief: {}, messages: range(83, 101).map(m => ({ ...m, topicId: 't1' })), messageCount: 101 }
  const nextTopic = { id: 't1', title: '聊天', isRunning: false, brief: {}, messages: [], messageCount: 102 }
  const evs = detectCompletionEvents({ ...base, topics: [prevTopic] }, { ...base, topics: [nextTopic] })
  const done = evs.filter(e => e.id.startsWith('chief-done:t1:'))
  assert.equal(done.length, 1, 'chief-done emitted from the message count when the reply is not in view')

  // With the merged view supplied, the reply text itself is used.
  const cached = [...prevTopic.messages, { ...msg(102), topicId: 't1' }]
  const evs2 = detectCompletionEvents({ ...base, topics: [prevTopic] }, { ...base, topics: [nextTopic] }, {
    messagesOf: (tp, side) => (side === 'next' ? cached : tp.messages),
  })
  assert.deepEqual(evs2.map(e => e.id), ['chief-done:t1:m-102'])
  assert.match(evs2[0].body, /SEQMARK-102/)

  // No new message → no chime.
  const evs3 = detectCompletionEvents({ ...base, topics: [prevTopic] }, { ...base, topics: [{ ...nextTopic, messageCount: 101 }] })
  assert.equal(evs3.length, 0)
})

// ── Pure cache rules (lock the edges) ──

test('#154 rework: reconcileTopicHistoryCache writes snapshot tails back, keeps cache on empty snapshot, resets on gap', () => {
  const tp = (messages, messageCount) => ({ topics: [{ id: 'x', messages, messageCount }] })
  let cache = { x: mergeFetchedTopicTail(null, { items: range(81, 100), hasMore: true, nextCursor: { seq: 81 } }) }
  cache = reconcileTopicHistoryCache(cache, tp(range(83, 102), 102))
  assert.equal(cache.x.maxSeq, 102)
  assert.deepEqual(cache.x.nextCursor, { seq: 81 }, 'older boundary kept')
  const idle = reconcileTopicHistoryCache(cache, tp([], 102))
  assert.equal(idle.x.items.length, 22, 'empty snapshot keeps the cached history (incl. the new tail)')
  assert.equal(idle.x.initialFetched, false, 'went idle → newest page re-fetched once')
  const view = resolveTopicMessagesView({ id: 'x', messages: [], messageCount: 102, messagesOmitted: 102 }, idle.x)
  assert.equal(view.messages.at(-1).seq, 102)
  assert.equal(view.needsInitialTailFetch, true)
  const settled = { x: mergeFetchedTopicTail(idle.x, { items: range(83, 102), hasMore: true, nextCursor: { seq: 83 } }) }
  assert.equal(settled.x.items[0].seq, 81, 'fetched tail merged, older history kept')
  assert.equal(reconcileTopicHistoryCache(settled, tp([], 102)), settled, 'idle and up to date → unchanged (no loop)')
  // Gap: newest snapshot tail starts far above the cache → stale cache replaced, not stitched with a hole.
  const gap = reconcileTopicHistoryCache(settled, tp(range(181, 200), 200))
  assert.equal(gap.x.items[0].seq, 181)
  assert.equal(gap.x.nextCursor, undefined)
  // Topic removed from the board → entry dropped.
  assert.deepEqual(reconcileTopicHistoryCache(settled, { topics: [] }), {})
})
