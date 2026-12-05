import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { registerAllRpcs } from '../src/server/rpc-handlers.mjs'
import { assertContracts, validateModel } from '../sdk/harness/contracts.mjs'
import {
  mergeArchivedTodos,
  mergeTopicMessagesWithSnapshot,
  prependOlderTopicMessages,
  resolveArchivedNextCursor,
  resolveTopicMessagesView,
} from '../src/client/pagination.js'
import {
  FakeElement,
  byTestId,
  cleanupClient,
  document as miniDoc,
  hasClass,
  installPageEnvironment,
  mountElement,
  walk,
} from './helpers/mini-dom.mjs'

const pkgRoot = new URL('../', import.meta.url).pathname
let uiBundleMod = null
let uiBundleDir = ''

async function loadUiModules() {
  if (uiBundleMod) return uiBundleMod
  uiBundleDir = mkdtempSync(join(tmpdir(), 'ekko-t154-ui-'))
  const purifyStub = join(uiBundleDir, 'purify-stub.mjs')
  writeFileSync(purifyStub, 'export default { sanitize: html => html, addHook() {}, removeHook() {} }\n')
  const dialogStub = join(uiBundleDir, 'dialog-stub.jsx')
  writeFileSync(dialogStub, [
    "import React from 'react'",
    'const pass = tag => ({ asChild, children, onOpenAutoFocus, onOpenChange, sideOffset, align, ...rest }) => asChild ? children : React.createElement(tag, rest, children)',
    'export const Root = ({ open, children }) => (open ? React.createElement(React.Fragment, null, children) : null)',
    'export const Portal = ({ children }) => React.createElement(React.Fragment, null, children)',
    'export const Overlay = () => null',
    "export const Content = pass('div')",
    "export const Title = pass('h2')",
    "export const Description = pass('div')",
    "export const Close = pass('span')",
    "export const Trigger = pass('span')",
  ].join('\n'))
  const entry = join(uiBundleDir, 'entry.jsx')
  writeFileSync(entry, [
    "import React from 'react'",
    "import { createRoot } from 'react-dom/client'",
    `import { ChatPane } from ${JSON.stringify(join(pkgRoot, 'src/client/components/ChatPane.jsx'))}`,
    `import { TodoDrawer } from ${JSON.stringify(join(pkgRoot, 'src/client/components/TodoDrawer.jsx'))}`,
    `import { KanbanBoard } from ${JSON.stringify(join(pkgRoot, 'src/client/components/KanbanBoard.jsx'))}`,
    'export { React, createRoot, ChatPane, TodoDrawer, KanbanBoard }',
  ].join('\n'))
  const out = join(uiBundleDir, 'bundle.mjs')
  await build({
    entryPoints: [entry],
    outfile: out,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    loader: { '.css': 'text' },
    nodePaths: [join(pkgRoot, 'node_modules')],
    alias: { dompurify: purifyStub, '@radix-ui/react-dialog': dialogStub },
    define: { 'process.env.NODE_ENV': '"development"' },
    logLevel: 'silent',
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  })
  uiBundleMod = await import(pathToFileURL(out).href)
  return uiBundleMod
}

after(() => {
  cleanupClient()
  if (uiBundleDir) {
    try { rmSync(uiBundleDir, { recursive: true, force: true }) } catch {}
    uiBundleDir = ''
  }
})

const U = 1
const PF = 'default'
const RUN = {
  identity: { userId: U, profile: PF },
  host: {
    agents: {
      list: async () => [{ id: 'hermes', name: 'Hermes Agent', vendor: 'Nous', status: { installed: true, version: '' }, modes: ['scoped'] }],
    },
  },
}
const contract = assertContracts(JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8')))

function makeEnv(prefix = 'ekko-todo-t154-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const db = createDatabase(dir, {})
  const orchestrator = createOrchestrator({ db, dataDir: dir, config: {}, pluginVersion: '0.9.86' })
  const handlers = new Map()
  const fakeCtx = {
    extensions: {
      rpc: {
        register: (name, fn) => {
          handlers.set(name, fn)
          return () => handlers.delete(name)
        },
      },
    },
  }
  registerAllRpcs(fakeCtx, contract, orchestrator)
  const callRpc = (name, input = null) => handlers.get(name)(input, RUN)
  const warmRuntime = async () => {
    await orchestrator.getGithubAuthStatus(RUN, { refresh: false })
    await orchestrator.getSnapshot(RUN)
    await new Promise(r => setTimeout(r, 15))
  }
  const dispose = () => {
    orchestrator.dispose()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, db, orchestrator, handlers, callRpc, warmRuntime, dispose }
}

function seedScaledWorkspace(db, { totalCards = 262, activeCards = 4, inactiveTopics = 8, msgsPerTopic = 100 } = {}) {
  db.ensureDefaultAgents(U, PF, [])
  const raw = new DatabaseSync(db.dbPath)
  try {
    const p1 = db.createProject(U, PF, { name: 'Alpha', repoPath: '/tmp/alpha' })
    const activeTopic = db.createTopic(U, PF, { projectId: p1.id, title: 'Active Main Topic' })
    const idleTopics = []
    for (let t = 0; t < inactiveTopics; t += 1) {
      idleTopics.push(db.createTopic(U, PF, { projectId: p1.id, title: `Idle Topic ${t}` }))
    }

    const baseTs = Date.now() - 3 * 24 * 60 * 60 * 1000
    // Bulk insert messages inside a transaction so seeding 1000+ rows stays fast
    const insertMsg = raw.prepare(`
      INSERT INTO topic_messages (id, topic_id, user_id, profile, kind, text, attachments_json, duration_ms, todo_id, question_todo_id, progress_notice, tools_json, host_message_id, created_at, seq, client_nonce, send_error, pending_bind)
      VALUES (?, ?, ?, ?, ?, ?, '[]', 0, '', '', '', '[]', '', ?, ?, '', '', 0)
    `)
    raw.exec('BEGIN')
    try {
      for (let i = 1; i <= msgsPerTopic; i += 1) {
        insertMsg.run(`msg-act-${i}`, activeTopic.id, U, PF, i % 2 ? 'human' : 'chief', `active msg #${i}: ${'A'.repeat(280)}`, baseTs + i * 1000, i)
      }
      for (let t = 0; t < idleTopics.length; t += 1) {
        const tp = idleTopics[t]
        for (let i = 1; i <= msgsPerTopic; i += 1) {
          insertMsg.run(`msg-idle-${t}-${i}`, tp.id, U, PF, i % 2 ? 'human' : 'chief', `idle-${t} msg #${i}: ${'I'.repeat(350)}`, baseTs + i * 1000, i)
        }
      }
      const hunkBody = '+export function work(n) { return n + 1 }\n'.repeat(250) // ~10 KB hunk
      const bigDiffsJson = JSON.stringify([
        { path: 'src/a.mjs', status: 'M', additions: 120, deletions: 10, hunk: `@@ -1 +1 @@\n${hunkBody}` },
        { path: 'src/b.mjs', status: 'A', additions: 80, deletions: 0, hunk: `@@ -1 +1 @@\n${hunkBody}` },
      ])
      const bigBuildChatJson = JSON.stringify(Array.from({ length: 10 }, (_, k) => ({ role: 'assistant', text: `round ${k}: ${'C'.repeat(1800)}` })))
      const bigTimelineJson = JSON.stringify(Array.from({ length: 10 }, (_, k) => ({ time: baseTs + k * 100, event: `event-${k}`, actor: 'system' })))
      const bigEvidenceJson = JSON.stringify({
        commitSha: 'abcdef1234567890',
        filesChanged: 2,
        testRc: 0,
        reviewVerdict: 'approved',
        testSummary: 'T'.repeat(4000),
        deliverable: 'D'.repeat(18000),
      })
      const insertTodo = raw.prepare(`
        INSERT INTO todos (
          id, user_id, profile, project_id, topic_id, number, title, kind, created_by, tags_json,
          phase, gate_owner, gate_kind, with_plan, agent_id, reviewer_id, engine, active_config_id,
          fallback_history_json, branch, worktree_path, base_commit, snapshot_sha, reviewed_sha,
          build_session_id, build_run_id, review_session_id, review_run_id,
          spec, plan, evidence_json, question_json, diffs_json, build_chat_json, timeline_json,
          last_error, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'feature', 'chief', '["c6a"]', ?, ?, ?, 0, '', '', 'hermes', '', '[]', '', '', '', '', '', '', '', '', '', ?, ?, ?, '{}', ?, ?, ?, '', 1, ?, ?)
      `)
      const terminalCount = totalCards - activeCards
      for (let i = 1; i <= terminalCount; i += 1) {
        const phase = i % 10 === 0 ? 'closed' : 'done'
        const ts = baseTs + i * 1000
        insertTodo.run(
          `td-term-${String(i).padStart(4, '0')}`,
          U, PF, p1.id, idleTopics[i % idleTopics.length].id, i, `Completed Task #${i}`,
          phase, 'none', 'none',
          `Spec #${i}: ${'S'.repeat(6000)}`, `Plan #${i}: ${'P'.repeat(4000)}`,
          bigEvidenceJson, bigDiffsJson, bigBuildChatJson, bigTimelineJson,
          ts, ts,
        )
      }
      const activePhases = ['building', 'review', 'confirm', 'todo']
      for (let i = 0; i < activeCards; i += 1) {
        const phase = activePhases[i % activePhases.length]
        const gateOwner = phase === 'review' || phase === 'confirm' ? 'human' : 'none'
        const gateKind = phase === 'review' ? 'merge' : phase === 'confirm' ? 'plan' : 'none'
        const ts = baseTs + (terminalCount + i + 1) * 1000
        insertTodo.run(
          `td-act-${i + 1}`,
          U, PF, p1.id, activeTopic.id, terminalCount + i + 1, `Active Task #${i + 1}`,
          phase, gateOwner, gateKind,
          `Active spec #${i + 1}`, `Active plan #${i + 1}`,
          '{"testRc":0,"filesChanged":1}', '[]', '[]', '[]',
          ts, ts,
        )
      }
      raw.exec('COMMIT')
    } catch (err) {
      raw.exec('ROLLBACK')
      throw err
    }
    return { p1, activeTopic, idleTopics }
  } finally {
    raw.close()
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

// ── Case 1: O(1) bounded snapshot size & latency (262 cards vs 1000 cards) ──

// #161: absolute wall-clock thresholds are machine-dependent (local Mac p50 ~3 ms, shared GitHub runner 23.66 ms
// for the same commit), so latency is judged only by the 1000/262 ratio. HANG_GUARD_MS is NOT a performance
// budget: it only turns a hung get-state red. Keep it orders of magnitude above any real measurement.
const HANG_GUARD_MS = 3000

test('C6A (#154) case 1: O(1) cap holds between 262 and 1000 cards (bytes <= 220 KB, byte ratio <= 1.2x, min CPU-time ratio <= 2.25x; 3000 ms only guards against a hang, not a perf budget)', async t => {
  const env262 = makeEnv('ekko-todo-t154-262-')
  const env1000 = makeEnv('ekko-todo-t154-1000-')
  try {
    seedScaledWorkspace(env262.db, { totalCards: 262, activeCards: 4, inactiveTopics: 8, msgsPerTopic: 100 })
    seedScaledWorkspace(env1000.db, { totalCards: 1000, activeCards: 4, inactiveTopics: 8, msgsPerTopic: 100 })
    await env262.warmRuntime()
    await env1000.warmRuntime()

    // Each call records its wall time and the CPU time this process spent on it (process.cpuUsage). get-state is
    // synchronous SQLite work in this process, so its CPU time measures the work done and does not grow while other
    // processes hold the CPU (the full suite runs test files in parallel). Wall time does: under CPU stress the
    // wall-clock p50 ratio of healthy code swung 0.35–2.75x (main too) and crossed the old 2.5x gate about 1 run in 10.
    // The fastest sample of each size is compared: a slower one only means the call ran on a slower core or was
    // interrupted, never that it did less work.
    const sampleOnce = async (env, acc) => {
      const t0 = performance.now()
      const c0 = process.cpuUsage()
      let guardTimer = null
      // Async hang (a promise that never settles) -> rejected by the guard timer instead of stalling the run.
      const snap = await Promise.race([
        env.callRpc('get-state', null),
        new Promise((_, reject) => {
          guardTimer = setTimeout(() => reject(new Error(`get-state did not return within ${HANG_GUARD_MS} ms (hang guard, not a perf budget)`)), HANG_GUARD_MS)
        }),
      ]).finally(() => clearTimeout(guardTimer))
      const c = process.cpuUsage(c0)
      acc.cpu.push((c.user + c.system) / 1000)
      acc.times.push(performance.now() - t0)
      acc.sizes.push(Buffer.byteLength(JSON.stringify(snap)))
      acc.snap = snap
    }
    // The two sizes are sampled alternately (262, 1000, 1000, 262, …), not as two blocks one after the other, so a
    // burst of load or a GC falls on both sides.
    const SAMPLES = 31
    const a262 = { times: [], cpu: [], sizes: [], snap: null }
    const a1000 = { times: [], cpu: [], sizes: [], snap: null }
    for (let i = 0; i < SAMPLES; i += 1) {
      const order = i % 2 ? [[env1000, a1000], [env262, a262]] : [[env262, a262], [env1000, a1000]]
      for (const [env, acc] of order) await sampleOnce(env, acc)
    }
    const summary = acc => ({ p50Ms: median(acc.times), p50CpuMs: median(acc.cpu), minCpuMs: Math.min(...acc.cpu), times: acc.times, p50Bytes: median(acc.sizes), sizes: acc.sizes, snap: acc.snap })
    const r262 = summary(a262)
    const r1000 = summary(a1000)

    const byteRatio = r1000.p50Bytes / r262.p50Bytes
    const p50Ratio = r1000.p50Ms / Math.max(0.01, r262.p50Ms)
    const cpuRatio = r1000.p50CpuMs / Math.max(0.001, r262.p50CpuMs)
    const cpuMinRatio = r1000.minCpuMs / Math.max(0.001, r262.minCpuMs)

    // Observed numbers go to the log for humans (CI shows them); only cpuMinRatio, the bytes and the hang guard gate.
    t.diagnostic(`[#154 perf] 262 cards: p50=${r262.p50Ms.toFixed(2)} ms cpu p50/min=${r262.p50CpuMs.toFixed(2)}/${r262.minCpuMs.toFixed(2)} ms bytes=${r262.p50Bytes} | 1000 cards: p50=${r1000.p50Ms.toFixed(2)} ms cpu p50/min=${r1000.p50CpuMs.toFixed(2)}/${r1000.minCpuMs.toFixed(2)} ms bytes=${r1000.p50Bytes} | cpuMinRatio=${cpuMinRatio.toFixed(2)} cpuRatio=${cpuRatio.toFixed(2)} p50Ratio=${p50Ratio.toFixed(2)} byteRatio=${byteRatio.toFixed(3)} | samples262=[${r262.times.map(v => v.toFixed(1)).join(',')}] samples1000=[${r1000.times.map(v => v.toFixed(1)).join(',')}]`)

    assert.ok(r262.p50Bytes <= 220 * 1024, `262-card snapshot must be <= 220 KB, got ${r262.p50Bytes} B`)
    assert.ok(r1000.p50Bytes <= 220 * 1024, `1000-card snapshot must be <= 220 KB, got ${r1000.p50Bytes} B`)
    assert.ok(byteRatio <= 1.2, `O(1) byte ratio 1000/262 must be <= 1.2, got ${byteRatio.toFixed(3)} (${r1000.p50Bytes} / ${r262.p50Bytes})`)
    // Hang guard only (a synchronous stall still returns, so it is caught here); performance is judged by cpuMinRatio.
    assert.ok(r262.p50Ms <= HANG_GUARD_MS, `262-card get-state p50 ${r262.p50Ms.toFixed(2)} ms exceeds the ${HANG_GUARD_MS} ms hang guard (not a perf budget)`)
    assert.ok(r1000.p50Ms <= HANG_GUARD_MS, `1000-card get-state p50 ${r1000.p50Ms.toFixed(2)} ms exceeds the ${HANG_GUARD_MS} ms hang guard (not a perf budget)`)
    // The O(1) proof: machine speed cancels out in the ratio of the fastest CPU time per call. Under CPU stress
    // (2 busy loops per core) with 31 samples per size healthy code measured 1.11–1.34x (10 runs; with 21 samples the
    // worst of 24 runs was 1.99x); one extra full scan of the todos per call (an O(N) mutation with the same output)
    // measured 2.51–2.80x (6 of 6 caught); returning every terminal card (#161 mutation A) is larger still and also
    // fails the count / byte checks -> 2.25.
    assert.ok(cpuMinRatio <= 2.25, `O(1) work: fastest CPU-time ratio 1000/262 must be <= 2.25, got ${cpuMinRatio.toFixed(2)} (${r1000.minCpuMs.toFixed(2)} / ${r262.minCpuMs.toFixed(2)} ms CPU)`)
    assert.equal(r262.snap.snapshotTrimmed, undefined, '262-card shell snapshot must not trigger fitSnapshotBudget')
    assert.equal(r1000.snap.snapshotTrimmed, undefined, '1000-card shell snapshot must not trigger fitSnapshotBudget')
    assert.equal(r262.snap.todos.length, 54, '4 active + 50 newest terminal cards')
    assert.equal(r1000.snap.todos.length, 54, '4 active + 50 newest terminal cards')
    assert.equal(r262.snap.archivedTodosTotal, 258)
    assert.equal(r1000.snap.archivedTodosTotal, 996)
  } finally {
    env262.dispose()
    env1000.dispose()
  }
})

// ── Case 2: Snapshot terminal card boundary (80 terminal -> exact 50 + archivedTodosTotal === 80) ──

test('C6A (#154) case 2: 80 terminal cards yield exact 50 terminal cards in snapshot and archivedTodosTotal === 80', async () => {
  const env = makeEnv('ekko-todo-t154-cap50-')
  try {
    seedScaledWorkspace(env.db, { totalCards: 83, activeCards: 3, inactiveTopics: 1, msgsPerTopic: 5 })
    const snap = await env.callRpc('get-state', null)
    validateModel(contract, 'stateSnapshot', snap)
    const activeInSnap = snap.todos.filter(t => t.phase !== 'done' && t.phase !== 'closed')
    const termInSnap = snap.todos.filter(t => t.phase === 'done' || t.phase === 'closed')
    assert.equal(activeInSnap.length, 3, 'all 3 active cards must be present')
    assert.equal(termInSnap.length, 50, 'snapshot must cap terminal cards to exactly 50')
    assert.equal(snap.archivedTodosTotal, 80, 'archivedTodosTotal must report real DB count 80')
    assert.equal(snap.counts.total, 83, 'counts.total must report real full board count 83')
    assert.ok(snap.archivedTodosNextCursor && snap.archivedTodosNextCursor.id === termInSnap[49].id)
    assert.ok(activeInSnap.every(t => !t.stubbed), 'active cards carry full detail, not stubbed')
    assert.ok(termInSnap.every(t => t.stubbed === true), 'terminal cards in snapshot carry summary state')
  } finally {
    env.dispose()
  }
})

// ── Case 3: Inactive topic omits messages while reporting exact count; active topic keeps newest 20 ──

test('C6A (#154) case 3: inactive topic carries empty messages[] with messagesOmitted=100; active topic keeps newest 20', async () => {
  const env = makeEnv('ekko-todo-t154-topics-')
  try {
    const { activeTopic, idleTopics } = seedScaledWorkspace(env.db, {
      totalCards: 10,
      activeCards: 1,
      inactiveTopics: 1,
      msgsPerTopic: 100,
    })
    const snap = await env.callRpc('get-state', null)
    validateModel(contract, 'stateSnapshot', snap)

    const actView = snap.topics.find(t => t.id === activeTopic.id)
    const idleView = snap.topics.find(t => t.id === idleTopics[0].id)
    assert.ok(actView && idleView)

    assert.equal(actView.messages.length, 20, 'active topic carries newest 20 messages')
    assert.equal(actView.messagesOmitted, 80)
    assert.equal(actView.messageCount, 100)
    assert.equal(actView.messages[0].seq, 81)
    assert.equal(actView.messages[19].seq, 100)

    assert.deepEqual(idleView.messages, [], 'inactive topic must carry empty messages array')
    assert.equal(idleView.messagesOmitted, 100, 'inactive topic must report all 100 messages omitted')
    assert.equal(idleView.messageCount, 100, 'inactive topic must report true messageCount 100')
  } finally {
    env.dispose()
  }
})

// ── Case 4: Keyset pagination across 3+ pages — disjoint, complete union, strict order ──

test('C6A (#154) case 4: list-archived-todos and list-topic-messages Keyset pages are disjoint, complete, and strictly ordered', async () => {
  const env = makeEnv('ekko-todo-t154-keyset-')
  try {
    const { idleTopics } = seedScaledWorkspace(env.db, {
      totalCards: 105,
      activeCards: 0,
      inactiveTopics: 1,
      msgsPerTopic: 100,
    })

    // 1) Archived todos: paginate 3 pages of 40 (40 + 40 + 25 = 105)
    const p1 = await env.callRpc('list-archived-todos', { limit: 40 })
    const p2 = await env.callRpc('list-archived-todos', { cursor: p1.nextCursor, limit: 40 })
    const p3 = await env.callRpc('list-archived-todos', { cursor: p2.nextCursor, limit: 40 })
    assert.equal(p1.items.length, 40)
    assert.equal(p1.hasMore, true)
    assert.equal(p2.items.length, 40)
    assert.equal(p2.hasMore, true)
    assert.equal(p3.items.length, 25)
    assert.equal(p3.hasMore, false)
    assert.equal(p3.nextCursor, undefined)

    const s1 = new Set(p1.items.map(t => t.id))
    const s2 = new Set(p2.items.map(t => t.id))
    const s3 = new Set(p3.items.map(t => t.id))
    for (const id of s1) { assert.equal(s2.has(id), false); assert.equal(s3.has(id), false) }
    for (const id of s2) { assert.equal(s3.has(id), false) }
    const all = [...p1.items, ...p2.items, ...p3.items]
    assert.equal(all.length, 105)
    for (let i = 1; i < all.length; i += 1) {
      const prev = all[i - 1]
      const cur = all[i]
      const ordered = prev.updatedAt > cur.updatedAt || (prev.updatedAt === cur.updatedAt && prev.id > cur.id)
      assert.ok(ordered, `strict (updatedAt DESC, id DESC) violated at index ${i}`)
    }

    // 2) Topic messages: paginate 3 pages of 40 (40 + 40 + 20 = 100)
    const topicId = idleTopics[0].id
    const m1 = await env.callRpc('list-topic-messages', { topicId, limit: 40 })
    const m2 = await env.callRpc('list-topic-messages', { topicId, cursor: m1.nextCursor, limit: 40 })
    const m3 = await env.callRpc('list-topic-messages', { topicId, cursor: m2.nextCursor, limit: 40 })
    assert.equal(m1.items.length, 40)
    assert.equal(m1.hasMore, true)
    assert.equal(m2.items.length, 40)
    assert.equal(m2.hasMore, true)
    assert.equal(m3.items.length, 20)
    assert.equal(m3.hasMore, false)
    assert.equal(m3.nextCursor, undefined)

    // Prepend order reconstructs exact seq 1..100
    let timeline = m1.items
    timeline = prependOlderTopicMessages(timeline, m2.items)
    timeline = prependOlderTopicMessages(timeline, m3.items)
    assert.equal(timeline.length, 100)
    assert.deepEqual(timeline.map(m => m.seq), Array.from({ length: 100 }, (_, k) => k + 1))

    // Cross-identity isolation
    await assert.rejects(
      () => env.handlers.get('list-topic-messages')({ topicId, limit: 10 }, { identity: { userId: 999, profile: 'other' } }),
      /Topic not found/,
    )
  } finally {
    env.dispose()
  }
})

// ── Case 5: Cursor tie-breaker boundary (same updated_at millisecond -> secondary sort by id DESC) ──

test('C6A (#154) case 5: identical updated_at across multiple cards paginates cleanly via secondary id DESC without duplicates or gaps', async () => {
  const env = makeEnv('ekko-todo-t154-tie-')
  const raw = new DatabaseSync(env.db.dbPath)
  try {
    const p1 = env.db.createProject(U, PF, { name: 'TieRepo', repoPath: '/tmp/tie' })
    const sameTs = 1_750_000_000_000
    const createdIds = []
    for (let i = 0; i < 15; i += 1) {
      const td = env.db.createTodo(U, PF, { projectId: p1.id, title: `Tie card ${i}` })
      env.db.updateTodo(U, PF, td.id, { phase: 'done' })
      raw.prepare('UPDATE todos SET updated_at = ? WHERE id = ?').run(sameTs, td.id)
      createdIds.push(td.id)
    }
    const expectedOrder = [...createdIds].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))

    const page1 = await env.callRpc('list-archived-todos', { limit: 5 })
    assert.equal(page1.items.length, 5)
    assert.equal(page1.hasMore, true)
    const page2 = await env.callRpc('list-archived-todos', { cursor: page1.nextCursor, limit: 5 })
    assert.equal(page2.items.length, 5)
    assert.equal(page2.hasMore, true)
    const page3 = await env.callRpc('list-archived-todos', { cursor: page2.nextCursor, limit: 5 })
    assert.equal(page3.items.length, 5)
    assert.equal(page3.hasMore, false)

    const actualIds = [...page1.items, ...page2.items, ...page3.items].map(t => t.id)
    assert.equal(new Set(actualIds).size, 15, 'zero duplicate cards across same-timestamp pages')
    assert.deepEqual(actualIds, expectedOrder, 'exact secondary id DESC order across all pages')
  } finally {
    raw.close()
    env.dispose()
  }
})

// ── Case 6: Prepend order (older messages inserted at FRONT, never appended to tail) & ChatPane UI ──

test('C6A (#154) case 6: loading older topic messages prepends strictly at front and preserves #139 seq order in ChatPane', async () => {
  // Pure pagination helper assertions
  const tail20 = Array.from({ length: 20 }, (_, i) => ({ id: `m-${81 + i}`, seq: 81 + i, kind: i % 2 ? 'chief' : 'human', text: `msg #${81 + i}`, createdAt: 1000 + (81 + i) * 10 }))
  const older20 = Array.from({ length: 20 }, (_, i) => ({ id: `m-${61 + i}`, seq: 61 + i, kind: i % 2 ? 'chief' : 'human', text: `msg #${61 + i}`, createdAt: 1000 + (61 + i) * 10 }))
  const merged = prependOlderTopicMessages(tail20, older20)
  assert.equal(merged.length, 40)
  assert.equal(merged[0].seq, 61, 'oldest loaded message is at index 0 (front)')
  assert.equal(merged[19].seq, 80)
  assert.equal(merged[20].seq, 81)
  assert.equal(merged[39].seq, 100, 'newest message stays at tail')

  // Snapshot refresh after loading older messages must not drop older loaded history or blank out inactive topic
  const withNewReply = mergeTopicMessagesWithSnapshot(merged, [...tail20.slice(1), { id: 'm-101', seq: 101, kind: 'chief', text: 'new reply', createdAt: 3000 }])
  assert.equal(withNewReply.length, 41)
  assert.equal(withNewReply[0].seq, 61)
  assert.equal(withNewReply[40].seq, 101)
  assert.equal(mergeTopicMessagesWithSnapshot(merged, []).length, 40, 'empty inactive snapshot preserves cached messages')

  // Inactive topic needs single initial 20-message tail fetch
  const inactiveView = resolveTopicMessagesView({ id: 'tp-idle', messages: [], messagesOmitted: 100, messageCount: 100 }, null)
  assert.equal(inactiveView.needsInitialTailFetch, true)
  assert.equal(inactiveView.hasMore, true)

  // Mounted ChatPane DOM test: older button at top, clicking prepends strictly before existing DOM rows
  const undoEnv = installPageEnvironment({ width: 1440 })
  const prevQsa = FakeElement.prototype.querySelectorAll
  const prevQs = FakeElement.prototype.querySelector
  const prevTw = miniDoc.createTreeWalker
  const prevNf = globalThis.NodeFilter
  FakeElement.prototype.querySelectorAll = () => []
  FakeElement.prototype.querySelector = () => null
  miniDoc.createTreeWalker = () => ({ nextNode: () => null })
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  const mod = await loadUiModules()
  let currentMsgs = tail20
  let hasMore = true
  const renderChat = () => mod.React.createElement(mod.ChatPane, {
    ctx: { ui: { notify() {} }, rpc: { call: async () => ({}) } },
    state: { agents: [{ id: 'a1', name: 'Chief', role: 'chief', engine: 'hermes' }], projects: [], todos: [], topics: [], settings: { chiefAgentId: 'a1' } },
    topic: { id: 'tp-1', title: 'Long Topic', messages: currentMsgs, messagesOmitted: hasMore ? 80 : 0, queuedItems: [], brief: {}, autopilot: true, projectId: '', createdAt: 1, updatedAt: 1, isRunning: false },
    projects: [],
    todos: [],
    liveStream: { text: '', reasoning: '', tools: [], isWorking: false },
    pendingSends: [],
    hasMoreOlderMessages: hasMore,
    remainingOlderMessages: hasMore ? 80 : 0,
    onLoadOlderMessages: async () => {
      currentMsgs = prependOlderTopicMessages(currentMsgs, older20)
      hasMore = false
    },
  })
  const view = await mountElement(mod, renderChat())
  try {
    const loadBtn = view.q('btn-chat-load-older')
    assert.ok(loadBtn, 'top 加载更早 button must render')
    assert.match(loadBtn.textContent, /加载更早/)

    const msgIdsBefore = walk(view.container).map(n => n.getAttribute('data-msg-id')).filter(Boolean)
    assert.equal(msgIdsBefore[0], 'm-81', 'first rendered human message before load is m-81')

    await view.click(loadBtn)
    await view.rerender(renderChat())

    const msgIdsAfter = walk(view.container).map(n => n.getAttribute('data-msg-id')).filter(Boolean)
    assert.equal(msgIdsAfter[0], 'm-61', 'older page prepended to the very front')
    assert.ok(msgIdsAfter.indexOf('m-61') < msgIdsAfter.indexOf('m-81'), 'older m-61 precedes existing m-81')
    assert.equal(view.q('btn-chat-load-older'), null, 'button hides when hasMore becomes false')
  } finally {
    await view.unmount()
    FakeElement.prototype.querySelectorAll = prevQsa
    FakeElement.prototype.querySelector = prevQs
    miniDoc.createTreeWalker = prevTw
    globalThis.NodeFilter = prevNf
    undoEnv()
  }
})

// ── Case 7: EXPLAIN QUERY PLAN (zero TEMP B-TREE, zero OFFSET), off-snapshot get-todo-detail & Done lane coexistence ──

test('C6A (#154) case 7: EXPLAIN QUERY PLAN uses Keyset indexes with zero TEMP B-TREE, off-snapshot get-todo-detail works, and Done lane footer coexists', async () => {
  const env = makeEnv('ekko-todo-t154-plan-')
  const raw = new DatabaseSync(env.db.dbPath)
  try {
    seedScaledWorkspace(env.db, { totalCards: 80, activeCards: 2, inactiveTopics: 1, msgsPerTopic: 30 })

    // 1) EXPLAIN QUERY PLAN verification
    const planOf = (sql, ...params) => raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail).join(' | ')

    const archivedPlan1 = planOf(
      "SELECT id FROM todos WHERE user_id = ? AND profile = ? AND phase IN ('done', 'closed') ORDER BY updated_at DESC, id DESC LIMIT ?",
      U, PF, 41,
    )
    const archivedPlanKeyset = planOf(
      "SELECT id FROM todos WHERE user_id = ? AND profile = ? AND phase IN ('done', 'closed') AND (updated_at, id) < (?, ?) ORDER BY updated_at DESC, id DESC LIMIT ?",
      U, PF, Date.now(), 'td-term-0050', 41,
    )
    const topicMsgPlan1 = planOf(
      'SELECT id FROM topic_messages WHERE user_id = ? AND profile = ? AND topic_id = ? ORDER BY seq DESC LIMIT ?',
      U, PF, 'tp-1', 41,
    )
    const topicMsgPlanKeyset = planOf(
      'SELECT id FROM topic_messages WHERE user_id = ? AND profile = ? AND topic_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
      U, PF, 'tp-1', 50, 41,
    )

    assert.match(archivedPlan1, /USING INDEX idx_todos_scope_terminal_updated_id/)
    assert.doesNotMatch(archivedPlan1, /TEMP B-TREE/)
    assert.match(archivedPlanKeyset, /USING INDEX idx_todos_scope_terminal_updated_id/)
    assert.doesNotMatch(archivedPlanKeyset, /TEMP B-TREE/)
    assert.match(topicMsgPlan1, /USING INDEX idx_topic_msgs_topic_seq_desc/)
    assert.doesNotMatch(topicMsgPlan1, /TEMP B-TREE/)
    assert.match(topicMsgPlanKeyset, /USING INDEX idx_topic_msgs_topic_seq_desc/)
    assert.doesNotMatch(topicMsgPlanKeyset, /TEMP B-TREE/)

    // Source check: listArchivedTodosPage & listTopicMessagesPage never use OFFSET
    const dbSrc = readFileSync(new URL('../src/server/db.mjs', import.meta.url), 'utf8')
    const archivedFn = dbSrc.slice(dbSrc.indexOf('function listArchivedTodosPage'), dbSrc.indexOf('function getTodoDetailsByIds'))
    const msgFn = dbSrc.slice(dbSrc.indexOf('function listTopicMessagesPage'), dbSrc.indexOf('function getTopicMeta'))
    assert.doesNotMatch(archivedFn, /\bOFFSET\b/i, 'listArchivedTodosPage must never use OFFSET')
    assert.doesNotMatch(msgFn, /\bOFFSET\b/i, 'listTopicMessagesPage must never use OFFSET')

    // 2) Off-snapshot card opens via get-todo-detail directly
    const snap = await env.callRpc('get-state', null)
    const oldestOffSnapshotId = 'td-term-0001'
    assert.equal(snap.todos.some(t => t.id === oldestOffSnapshotId), false, 'td-term-0001 must NOT be in the 50-card snapshot')
    const detail = await env.callRpc('get-todo-detail', { todoId: oldestOffSnapshotId })
    assert.equal(detail.todoId, oldestOffSnapshotId)
    assert.ok(detail.spec.startsWith('Spec #1:'))
    assert.ok(detail.diffs.length === 2)
    assert.equal(detail.todo?.id, oldestOffSnapshotId)
    assert.equal(detail.todo?.title, 'Completed Task #1')
    assert.equal(detail.todo?.number, 1)

    // 3) Mounted TodoDrawer opens off-snapshot card (todo=null, todoId=oldestOffSnapshotId)
    const undoEnv = installPageEnvironment({ width: 1440 })
    const proto = FakeElement.prototype
    const hadGeo = ['getBoundingClientRect', 'querySelector', 'querySelectorAll'].map(k => [k, Object.prototype.hasOwnProperty.call(proto, k), proto[k]])
    const prevTw = miniDoc.createTreeWalker
    const prevNf = globalThis.NodeFilter
    proto.getBoundingClientRect = function () { return { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0 } }
    proto.querySelector = function (sel) {
      const m = /^\[data-testid="([^"]+)"\]$/.exec(sel)
      return m ? byTestId(this, m[1]) : null
    }
    proto.querySelectorAll = () => []
    miniDoc.createTreeWalker = () => ({ nextNode: () => null })
    globalThis.NodeFilter = { SHOW_TEXT: 4 }
    try {
      const mod = await loadUiModules()
      const drawerView = await mountElement(mod, mod.React.createElement(mod.TodoDrawer, {
        todo: null,
        todoId: oldestOffSnapshotId,
        projects: snap.projects,
        topics: snap.topics,
        agents: snap.agents,
        onClose() {},
        onLoadDetail: id => env.callRpc('get-todo-detail', { todoId: id }),
      }))
      try {
        await drawerView.settle()
        const drawerText = drawerView.container.textContent
        const drawerHtml = walk(drawerView.container).map(el => el.innerHTML || '').join(' ')
        assert.match(drawerText, /Completed Task #1/, 'off-snapshot card title renders in TodoDrawer')
        assert.match(drawerText, /代码 Diff \(2\)/, 'off-snapshot card diff count renders in TodoDrawer')
        assert.match(drawerText, /执行对话 \(10\)/, 'off-snapshot card buildChat count renders in TodoDrawer')
        assert.match(`${drawerText} ${drawerHtml}`, /Spec #1:/, 'off-snapshot card spec renders in TodoDrawer')
      } finally {
        await drawerView.unmount()
      }

      // 4) Mounted KanbanBoard Done lane: 7-day note + 全部 button + 还有 N 张更早 + 加载更多 coexist, clicking appends without reordering
      const now = Date.now()
      const DAY_MS = 24 * 60 * 60 * 1000
      const recentCards = Array.from({ length: 40 }, (_, i) => ({
        id: `d-new-${i}`, number: 200 - i, title: `Recent ${i}`, phase: 'done', gateOwner: 'none', projectId: 'p1', kind: 'feature',
        createdAt: now - (i + 1) * 1000, updatedAt: now - (i + 1) * 1000, evidence: {}, stubbed: true,
      }))
      const oldInSnap = Array.from({ length: 10 }, (_, i) => ({
        id: `d-old-${i}`, number: 150 - i, title: `OlderInSnap ${i}`, phase: 'done', gateOwner: 'none', projectId: 'p1', kind: 'feature',
        createdAt: now - (10 + i) * DAY_MS, updatedAt: now - (10 + i) * DAY_MS, evidence: {}, stubbed: true,
      }))
      const extraPage = Array.from({ length: 10 }, (_, i) => ({
        id: `d-arch-${i}`, number: 100 - i, title: `ArchivedPage ${i}`, phase: 'done', gateOwner: 'none', projectId: 'p1', kind: 'feature',
        createdAt: now - (30 + i) * DAY_MS, updatedAt: now - (30 + i) * DAY_MS, evidence: {}, stubbed: true,
      }))
      let boardTodos = [...recentCards, ...oldInSnap]
      const makeBoard = () => mod.React.createElement(mod.KanbanBoard, {
        projects: [{ id: 'p1', name: 'Alpha' }],
        agents: [],
        topics: [],
        todos: boardTodos,
        archivedTodosTotal: 90,
        archivedHasMore: boardTodos.length < 90,
        selectedProjectId: 'all',
        activeTopicId: '',
        selectedTodoId: '',
        onlyHumanAttention: false,
        boardExpanded: false,
        now,
        onOpenTodo() {},
        onLoadMoreArchived: async () => {
          boardTodos = mergeArchivedTodos(boardTodos, extraPage)
          return extraPage
        },
      })
      const boardView = await mountElement(mod, makeBoard())
      try {
        const doneLane = boardView.q('lane-done')
        const wrap = walk(doneLane).find(n => hasClass(n, 'ot-lane-window-body-wrap'))
        assert.ok(wrap, '.ot-lane-window-body-wrap rendered')
        const note = walk(wrap).find(n => hasClass(n, 'ot-lane-window-note'))
        assert.equal(note.textContent, '已完成仅显示最近七天的。')
        assert.ok(boardView.q('lane-done-window-toggle-body'), '7-day toggle button visible')
        assert.equal(boardView.q('lane-done-archived-note').textContent, '还有 40 张更早完成的任务')
        const loadMoreBtn = boardView.q('lane-done-load-more')
        assert.ok(loadMoreBtn, '加载更多 button visible')

        const idsBefore = walk(doneLane).filter(n => hasClass(n, 'ot-card')).map(n => n.getAttribute('data-testid'))
        assert.equal(idsBefore.length, 40)

        await boardView.click(loadMoreBtn)
        await boardView.rerender(makeBoard())

        const idsAfter = walk(boardView.q('lane-done')).filter(n => hasClass(n, 'ot-card')).map(n => n.getAttribute('data-testid'))
        assert.equal(idsAfter.length, 60, 'clicking 加载更多 appends older cards and reveals them')
        assert.deepEqual(idsAfter.slice(0, 40), idsBefore, 'existing 40 cards stay in exact order without reordering')
        assert.equal(idsAfter[59], 'card-d-arch-9', 'oldest loaded archived card sits at bottom')
      } finally {
        await boardView.unmount()
      }
    } finally {
      for (const [k, own, v] of hadGeo) { if (own) proto[k] = v; else delete proto[k] }
      miniDoc.createTreeWalker = prevTw
      globalThis.NodeFilter = prevNf
      undoEnv()
    }
  } finally {
    raw.close()
    env.dispose()
  }
})

// ── Case 8: Done lane footer CSS — rows never wrap, buttons never shrink, notes wrap instead of ellipsis ──

test('C6A (#154) case 8: Done lane footer rows stay nowrap with fixed buttons while notes wrap instead of being ellipsized', () => {
  const css = readFileSync(new URL('../src/client/styles.css', import.meta.url), 'utf8')
  const ruleOf = sel => {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const m = new RegExp(`(?:^|\\n)\\s*${esc}\\s*\\{([^}]*)\\}`).exec(css)
    assert.ok(m, `missing CSS rule ${sel}`)
    return m[1]
  }
  assert.match(ruleOf('.ot-lane-window-row'), /flex-wrap:\s*nowrap/, 'footer rows must not wrap')
  assert.match(ruleOf('.ot-lane-window-row'), /width:\s*100%/, 'footer rows are full width')
  const btn = ruleOf('.ot-lane-window-row > .ot-lane-window-btn')
  assert.match(btn, /flex:\s*none/, 'footer buttons never shrink')
  assert.match(btn, /white-space:\s*nowrap/, 'footer button label never wraps')
  for (const sel of ['.ot-lane-archived-note', '.ot-lane-window-note']) {
    const rule = ruleOf(sel)
    assert.doesNotMatch(rule, /text-overflow:\s*ellipsis/, `${sel} must not cut the count with an ellipsis`)
    assert.match(rule, /white-space:\s*normal/, `${sel} wraps inside its own box on a narrow lane`)
    assert.match(rule, /min-width:\s*0/, `${sel} can shrink so the row never overflows`)
  }
})
