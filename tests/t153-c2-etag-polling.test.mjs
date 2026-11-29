import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { registerAllRpcs } from '../src/server/rpc-handlers.mjs'
import { assertContracts, validateModel } from '../sdk/harness/contracts.mjs'
import {
  ACTIVE_POLL_INTERVAL_MS,
  IDLE_POLL_INTERVAL_MS,
  VISIBILITY_RESUME_DEBOUNCE_MS,
  createVisibilityPoller,
  pollIntervalMs,
} from '../src/client/state-poller.js'
import { cleanupClient, dispatch, document, installPageEnvironment, loadClient, mountElement } from './helpers/mini-dom.mjs'

after(cleanupClient)

const U = 1
const PF = 'default'
const RUN = { identity: { userId: U, profile: PF }, host: { agents: { list: async () => [{ id: 'hermes', name: 'Hermes Agent', vendor: 'Nous', status: { installed: true, version: '' }, modes: ['scoped'] }] } } }
const contract = assertContracts(JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8')))

function makeEnv(prefix = 'ekko-todo-t153-') {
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
  const callGetState = (input = null) => handlers.get('get-state')(input, RUN)
  // Wait for cold-start background liveEngines/githubCli warming to settle so tests never race with it.
  const warmRuntime = async () => {
    await orchestrator.getGithubAuthStatus(RUN, { refresh: false })
    await orchestrator.getSnapshot(RUN)
    await new Promise(r => setTimeout(r, 20))
  }
  const dispose = () => {
    orchestrator.dispose()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, db, orchestrator, handlers, callGetState, warmRuntime, dispose }
}

function seedBaseline(db) {
  db.ensureDefaultAgents(U, PF, [])
  const project = db.createProject(U, PF, { name: 'Alpha', repoPath: '/tmp/alpha' })
  const topic = db.createTopic(U, PF, { projectId: project.id, title: 'Main Topic' })
  db.addTopicMessage(U, PF, topic.id, { kind: 'human', text: 'initial hello' })
  const todo = db.createTodo(U, PF, { projectId: project.id, topicId: topic.id, title: 'First card', spec: 'spec body' })
  return { project, topic, todo }
}

function makeFakeClock(startMs = 1_700_000_000_000) {
  let now = startMs
  let nextId = 1
  const timers = new Map()
  const setIntervalFn = (fn, ms) => {
    const id = nextId++
    timers.set(id, { id, fn, ms, nextAt: now + ms, repeat: true })
    return id
  }
  const clearIntervalFn = id => { timers.delete(id) }
  const setTimeoutFn = (fn, ms) => {
    const id = nextId++
    timers.set(id, { id, fn, ms, nextAt: now + ms, repeat: false })
    return id
  }
  const clearTimeoutFn = id => { timers.delete(id) }
  const advance = deltaMs => {
    const target = now + deltaMs
    while (true) {
      let earliest = null
      for (const t of timers.values()) {
        if (t.nextAt <= target && (!earliest || t.nextAt < earliest.nextAt || (t.nextAt === earliest.nextAt && t.id < earliest.id))) {
          earliest = t
        }
      }
      if (!earliest) break
      now = earliest.nextAt
      if (earliest.repeat) earliest.nextAt = now + earliest.ms
      else timers.delete(earliest.id)
      earliest.fn()
    }
    now = target
  }
  return {
    nowFn: () => now,
    setIntervalFn,
    clearIntervalFn,
    setTimeoutFn,
    clearTimeoutFn,
    advance,
    activeTimerCount: () => timers.size,
  }
}

// ── Case 1: etag hit short-circuits with <= 200 B and 0 snapshot reads ──────

test('C2 (#153) case 1: matching ifNoneMatch short-circuits to notModified <= 200 B without rebuilding snapshot', async () => {
  const env = makeEnv('ekko-todo-t153-hit-')
  try {
    seedBaseline(env.db)
    const first = await env.callGetState({ ifNoneMatch: '' })
    assert.equal(first.notModified, undefined)
    assert.equal(typeof first.etag, 'string')
    assert.equal(first.etag.length, 64)
    assert.equal(first.todos.length, 1)

    // Spy on snapshot builder queries to prove short-circuit does NOT touch snapshot reads.
    let lightTodoCalls = 0
    let topicSnapCalls = 0
    const origLight = env.db.listTodosLight
    const origTopics = env.db.listTopicsForSnapshot
    env.db.listTodosLight = (...args) => { lightTodoCalls += 1; return origLight(...args) }
    env.db.listTopicsForSnapshot = (...args) => { topicSnapCalls += 1; return origTopics(...args) }

    const second = await env.callGetState({ ifNoneMatch: first.etag })
    assert.equal(second.notModified, true)
    assert.equal(second.etag, first.etag)
    assert.equal(typeof second.checkedAt, 'number')
    assert.equal('todos' in second, false, 'notModified response must omit todos')
    assert.equal('topics' in second, false, 'notModified response must omit topics')
    assert.equal(lightTodoCalls, 0, 'notModified must not call listTodosLight')
    assert.equal(topicSnapCalls, 0, 'notModified must not call listTopicsForSnapshot')

    const bytes = Buffer.byteLength(JSON.stringify(second), 'utf8')
    assert.ok(bytes <= 200, `expected notModified body <= 200 B, got ${bytes} B`)
    validateModel(contract, 'getStateNotModifiedOutput', second)
  } finally {
    env.dispose()
  }
})

// ── Case 2: etag miss after todo title update returns full snapshot + new etag ──

test('C2 (#153) case 2: updating a todo title invalidates etag and returns full snapshot', async () => {
  const env = makeEnv('ekko-todo-t153-miss-')
  try {
    const { todo } = seedBaseline(env.db)
    const first = await env.callGetState({ ifNoneMatch: '' })
    env.db.updateTodo(U, PF, todo.id, { title: 'Renamed card' })

    const second = await env.callGetState({ ifNoneMatch: first.etag })
    assert.equal(second.notModified, undefined)
    assert.notEqual(second.etag, first.etag)
    assert.equal(second.todos.find(t => t.id === todo.id).title, 'Renamed card')
  } finally {
    env.dispose()
  }
})

// ── Case 3: Per-table mutation tests (one assertion per table, never merged) ─

test('C2 (#153) case 3a: todos INSERT changes etag', async () => {
  const env = makeEnv('ekko-todo-t153-3a-')
  try {
    const { project, topic } = seedBaseline(env.db)
    const before = (await env.callGetState({ ifNoneMatch: '' })).etag
    env.db.createTodo(U, PF, { projectId: project.id, topicId: topic.id, title: 'Second card' })
    const after = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(after, before)
  } finally { env.dispose() }
})

test('C2 (#153) case 3b: todos UPDATE changes etag', async () => {
  const env = makeEnv('ekko-todo-t153-3b-')
  try {
    const { todo } = seedBaseline(env.db)
    const before = (await env.callGetState({ ifNoneMatch: '' })).etag
    env.db.updateTodo(U, PF, todo.id, { phase: 'done' })
    const after = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(after, before)
  } finally { env.dispose() }
})

test('C2 (#153) case 3c: todos DELETE changes etag', async () => {
  const env = makeEnv('ekko-todo-t153-3c-')
  try {
    const { todo } = seedBaseline(env.db)
    const before = (await env.callGetState({ ifNoneMatch: '' })).etag
    env.db.deleteTodoCascade(U, PF, todo.id)
    const after = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(after, before)
  } finally { env.dispose() }
})

test('C2 (#153) case 3d: topic_messages INSERT and metadata UPDATE (send_error / todo_id) change etag', async () => {
  const env = makeEnv('ekko-todo-t153-3d-')
  try {
    const { topic, todo } = seedBaseline(env.db)
    const e0 = (await env.callGetState({ ifNoneMatch: '' })).etag
    const msgId = env.db.addTopicMessage(U, PF, topic.id, { kind: 'human', text: 'new message' })
    const e1 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e1, e0, 'topic_messages INSERT must change etag')

    env.db.setTopicMessageSendError(U, PF, topic.id, msgId, 'delivery failed')
    const e2 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e2, e1, 'topic_messages send_error UPDATE must change etag')

    env.db.linkTopicMessageToTodo(U, PF, topic.id, msgId, todo.id)
    const e3 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e3, e2, 'topic_messages todo_id link UPDATE must change etag')
  } finally { env.dispose() }
})

test('C2 (#153) case 3e: topics INSERT / UPDATE (including non-updated_at fields like autopilot & pinned) / DELETE change etag', async () => {
  const env = makeEnv('ekko-todo-t153-3e-')
  try {
    const { project, topic } = seedBaseline(env.db)
    const e0 = (await env.callGetState({ ifNoneMatch: '' })).etag
    // autopilot / pinned / archived / title do NOT bump topics.updated_at in db.updateTopic!
    env.db.updateTopic(U, PF, topic.id, { autopilot: false })
    const e1 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e1, e0, 'topics autopilot toggle must change etag even without bumping updated_at')

    env.db.updateTopic(U, PF, topic.id, { pinned: true })
    const e2 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e2, e1, 'topics pinned toggle must change etag')

    const extra = env.db.createTopic(U, PF, { projectId: project.id, title: 'Extra Topic' })
    const e3 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e3, e2, 'topics INSERT must change etag')

    env.db.deleteTopic(U, PF, extra.id)
    const e4 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e4, e3, 'topics DELETE must change etag')
  } finally { env.dispose() }
})

test('C2 (#153) case 3f: agents INSERT / UPDATE / DELETE change etag', async () => {
  const env = makeEnv('ekko-todo-t153-3f-')
  try {
    seedBaseline(env.db)
    const e0 = (await env.callGetState({ ifNoneMatch: '' })).etag
    const created = env.db.upsertAgent(U, PF, { name: 'Worker X', role: 'developer', engine: 'hermes' })
    const e1 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e1, e0, 'agents INSERT must change etag')

    env.db.upsertAgent(U, PF, { id: created.id, name: 'Worker Y', role: 'developer', engine: 'hermes' })
    const e2 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e2, e1, 'agents UPDATE must change etag')

    env.db.deleteAgent(U, PF, created.id)
    const e3 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e3, e2, 'agents DELETE must change etag')
  } finally { env.dispose() }
})

test('C2 (#153) case 3g: config_cooldowns INSERT and DELETE change etag', async () => {
  const env = makeEnv('ekko-todo-t153-3g-')
  try {
    seedBaseline(env.db)
    const agent = env.db.listAgents(U, PF)[0]
    const e0 = (await env.callGetState({ ifNoneMatch: '' })).etag
    env.db.recordConfigFailure(agent.id, 'cfg-primary', 'rate_limit', '429 too many requests')
    const e1 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e1, e0, 'config_cooldowns INSERT must change etag')

    env.db.clearAgentCooldowns(agent.id, U, PF)
    const e2 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e2, e1, 'config_cooldowns DELETE must change etag')
  } finally { env.dispose() }
})

test('C2 (#153) case 3h: projects INSERT / UPDATE / DELETE change etag', async () => {
  const env = makeEnv('ekko-todo-t153-3h-')
  try {
    const { project } = seedBaseline(env.db)
    const e0 = (await env.callGetState({ ifNoneMatch: '' })).etag
    env.db.updateProject(U, PF, project.id, { name: 'Bravo' })
    const e1 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e1, e0, 'projects UPDATE (even same-ms equal-length rename) must change etag')

    const p2 = env.db.createProject(U, PF, { name: 'Gamma', repoPath: '/tmp/gamma' })
    const e2 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e2, e1, 'projects INSERT must change etag')

    env.db.deleteProjectCascade(U, PF, p2.id)
    const e3 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e3, e2, 'projects DELETE must change etag')
  } finally { env.dispose() }
})

test('C2 (#153) case 3i: settings UPDATE changes etag', async () => {
  const env = makeEnv('ekko-todo-t153-3i-')
  try {
    seedBaseline(env.db)
    const e0 = (await env.callGetState({ ifNoneMatch: '' })).etag
    env.db.updateSettings(U, PF, { maxConcurrentBuilds: 4 })
    const e1 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e1, e0, 'settings UPDATE must change etag')

    env.db.updateSettings(U, PF, { charter: 'New engineering charter' })
    const e2 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e2, e1, 'settings charter UPDATE must change etag')
  } finally { env.dispose() }
})

test('C2 (#153) case 3j: memories INSERT / UPDATE / DELETE change etag', async () => {
  const env = makeEnv('ekko-todo-t153-3j-')
  try {
    seedBaseline(env.db)
    const e0 = (await env.callGetState({ ifNoneMatch: '' })).etag
    const mem = env.db.upsertMemory(U, PF, { scope: 'chief', category: 'convention', title: 'Rule 1', content: 'Always verify' })
    const e1 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e1, e0, 'memories INSERT must change etag')

    env.db.upsertMemory(U, PF, { id: mem.id, pinned: true })
    const e2 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e2, e1, 'memories UPDATE must change etag')

    env.db.deleteMemory(U, PF, mem.id)
    const e3 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e3, e2, 'memories DELETE must change etag')
  } finally { env.dispose() }
})

test('C2 (#153) case 3k: topic_queue INSERT / DELETE change etag', async () => {
  const env = makeEnv('ekko-todo-t153-3k-')
  try {
    const { topic } = seedBaseline(env.db)
    const e0 = (await env.callGetState({ ifNoneMatch: '' })).etag
    const item = env.db.enqueueTopicItem(U, PF, topic.id, { kind: 'user', text: 'queued follow-up' })
    const e1 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e1, e0, 'topic_queue INSERT must change etag')

    env.db.removeTopicQueueItem(U, PF, topic.id, item.id)
    const e2 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e2, e1, 'topic_queue DELETE must change etag')
  } finally { env.dispose() }
})

test('C2 (#153) case 3l: todo_watches active INSERT / deactivate change etag', async () => {
  const env = makeEnv('ekko-todo-t153-3l-')
  try {
    const { topic, todo } = seedBaseline(env.db)
    const e0 = (await env.callGetState({ ifNoneMatch: '' })).etag
    env.db.watchTodo(U, PF, topic.id, todo.id, 'tracking build')
    const e1 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e1, e0, 'todo_watches active INSERT must change etag')

    env.db.clearWatch(topic.id, todo.id)
    const e2 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e2, e1, 'todo_watches deactivate must change etag')
  } finally { env.dispose() }
})

test('C2 (#153) case 3m: schedules INSERT / UPDATE / DELETE change etag', async () => {
  const env = makeEnv('ekko-todo-t153-3m-')
  try {
    const { todo } = seedBaseline(env.db)
    const e0 = (await env.callGetState({ ifNoneMatch: '' })).etag
    const sc = env.db.createSchedule(U, PF, { todoId: todo.id, frequency: 'daily', hour: 9, minute: 0 })
    const e1 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e1, e0, 'schedules INSERT must change etag')

    env.db.updateSchedule(U, PF, sc.id, { enabled: false })
    const e2 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e2, e1, 'schedules UPDATE must change etag')

    env.db.deleteSchedule(U, PF, sc.id)
    const e3 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e3, e2, 'schedules DELETE must change etag')
  } finally { env.dispose() }
})

test('C2 (#153) case 3n: quota_providers UPDATE and snapshot save change etag', async () => {
  const env = makeEnv('ekko-todo-t153-3n-')
  try {
    seedBaseline(env.db)
    const snap0 = await env.callGetState({ ifNoneMatch: '' })
    const qp = snap0.quotaProviders[0]
    assert.ok(qp, 'default quota providers must exist')
    const e0 = snap0.etag

    env.db.upsertQuotaProvider(U, PF, { id: qp.id, enabled: !qp.enabled })
    const e1 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e1, e0, 'quota_providers UPDATE must change etag')

    env.db.saveQuotaProviderSnapshot(U, PF, qp.id, { status: 'ok', checkedAt: Date.now(), windows: [] })
    const e2 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e2, e1, 'quota_providers snapshot save must change etag')
  } finally { env.dispose() }
})

test('C2 (#153) case 3o: wake_log topic-adopt:* changes etag, while ordinary wake:* rows do not', async () => {
  const env = makeEnv('ekko-todo-t153-3o-')
  try {
    seedBaseline(env.db)
    const orphan = env.db.createTopic(U, PF, { projectId: '', title: 'Unbound Topic' })
    const e0 = (await env.callGetState({ ifNoneMatch: '' })).etag

    // Ordinary wake key does not enter getSnapshot -> must NOT bust etag.
    env.db.claimWakeKey('wake:todo-1:done:1', 'todo-1', orphan.id)
    const e1 = env.orchestrator.computeStateEtag(RUN)
    assert.equal(e1, e0, 'non-adopt wake_log row must not bust etag')

    // topic-adopt:<topicId> affects topics[].topicScopeReason.message -> MUST change etag.
    env.db.claimWakeKey(`topic-adopt:${orphan.id}`, '', orphan.id)
    const e2 = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(e2, e1, 'topic-adopt:* wake_log row must change etag')
  } finally { env.dispose() }
})

test('C2 (#153) case 3p: non-snapshot tables (todo_queue, usage_records) do not spuriously bust etag', async () => {
  const env = makeEnv('ekko-todo-t153-3p-')
  try {
    const { todo } = seedBaseline(env.db)
    const e0 = (await env.callGetState({ ifNoneMatch: '' })).etag
    env.db.enqueueTodoItem(U, PF, todo.id, { kind: 'message', text: 'worker queue item' })
    env.db.recordUsage(U, PF, { sessionId: 's1', model: 'gpt-5', inputTokens: 100, outputTokens: 50 })
    const e1 = env.orchestrator.computeStateEtag(RUN)
    assert.equal(e1, e0, 'tables that do not enter getSnapshot should not change etag')
  } finally { env.dispose() }
})

// ── Case 4: topic_messages insert without touching todos.updated_at or topics.updated_at ──

test('C2 (#153) case 4: inserting into topic_messages without changing todos.updated_at (or topics.updated_at) invalidates etag', async () => {
  const env = makeEnv('ekko-todo-t153-case4-')
  try {
    const { topic, todo } = seedBaseline(env.db)
    const snap0 = await env.callGetState({ ifNoneMatch: '' })
    const todoUpdatedBefore = env.db.getTodo(U, PF, todo.id).updatedAt
    const topicUpdatedBefore = env.db.getTopic(U, PF, topic.id).updatedAt

    // Backfill message with createdAt earlier than topic.updatedAt:
    // neither todos.updated_at nor topics.updated_at changes!
    env.db.addTopicMessage(U, PF, topic.id, {
      kind: 'chief',
      text: 'backfilled chief message without touching todo or topic timestamps',
      createdAt: topicUpdatedBefore - 1000,
    })

    const todoUpdatedAfter = env.db.getTodo(U, PF, todo.id).updatedAt
    const topicUpdatedAfter = env.db.getTopic(U, PF, topic.id).updatedAt
    assert.equal(todoUpdatedAfter, todoUpdatedBefore, 'todos.updated_at must remain unchanged')
    assert.equal(topicUpdatedAfter, topicUpdatedBefore, 'topics.updated_at must remain unchanged on backfill')

    const etagAfter = env.orchestrator.computeStateEtag(RUN)
    assert.notEqual(etagAfter, snap0.etag, 'etag MUST change when topic_messages gets a new row even if todos/topics updated_at stay identical')

    const snap1 = await env.callGetState({ ifNoneMatch: snap0.etag })
    assert.equal(snap1.notModified, undefined, 'get-state must return full snapshot, not notModified')
    assert.equal(snap1.etag, etagAfter)
    assert.ok(snap1.topics.find(t => t.id === topic.id).messages.some(m => m.text.includes('backfilled chief message')))
  } finally { env.dispose() }
})

// ── Case 5: Stable etag across consecutive reads without writes ─────────────

test('C2 (#153) case 5: consecutive reads with no writes produce identical etag (checkedAt excluded)', async () => {
  const env = makeEnv('ekko-todo-t153-case5-')
  try {
    seedBaseline(env.db)
    await env.warmRuntime()
    const r0 = await env.callGetState({ ifNoneMatch: '' })
    const r1 = await env.callGetState({ ifNoneMatch: r0.etag })
    await new Promise(r => setTimeout(r, 15))
    const r2 = await env.callGetState({ ifNoneMatch: r1.etag })

    assert.equal(r1.notModified, true)
    assert.equal(r2.notModified, true)
    assert.equal(r1.etag, r0.etag)
    assert.equal(r2.etag, r0.etag)
    assert.ok(r2.checkedAt > r1.checkedAt, `checkedAt must advance (${r2.checkedAt} > ${r1.checkedAt}) without changing etag`)
  } finally { env.dispose() }
})

// ── Case 6: Hidden tab = 0 RPCs over 60s, visible = immediate 1 RPC, debounce, idle 45s vs active 3s ──

test('C2 (#153) case 6a: visibility poller sends 0 RPCs while hidden for 60s, 1 immediately on visible, and debounces rapid flips', () => {
  const clock = makeFakeClock()
  const listeners = new Map()
  const fakeDoc = {
    visibilityState: 'visible',
    addEventListener: (type, fn) => { listeners.set(type, fn) },
    removeEventListener: (type) => { listeners.delete(type) },
  }
  const emitVis = nextState => {
    fakeDoc.visibilityState = nextState
    listeners.get('visibilitychange')?.()
  }

  let polls = 0
  let resumes = 0
  const poller = createVisibilityPoller({
    doc: fakeDoc,
    hasActiveRuntime: false,
    onPoll: () => { polls += 1 },
    onResume: () => { resumes += 1 },
    ...clock,
  })
  poller.start()
  assert.equal(poller.isTimerRunning(), true)
  assert.equal(poller.getIntervalMs(), IDLE_POLL_INTERVAL_MS)
  assert.equal(IDLE_POLL_INTERVAL_MS, 45000)
  assert.equal(ACTIVE_POLL_INTERVAL_MS, 3000)

  // Switch to hidden: timer cleared, 0 calls across full 60s.
  emitVis('hidden')
  assert.equal(poller.isTimerRunning(), false, 'interval timer must be cleared while hidden')
  assert.equal(clock.activeTimerCount(), 0, 'no active timers may remain while hidden')
  clock.advance(60_000)
  assert.equal(polls, 0, '0 polls during 60s hidden')
  assert.equal(resumes, 0, '0 resumes during 60s hidden')

  // Return to visible: immediate 1 resume call + timer re-armed.
  emitVis('visible')
  assert.equal(resumes, 1, 'must fire 1 immediate refresh upon returning visible')
  assert.equal(poller.isTimerRunning(), true)

  // Rapid tab switching (5 flips within 100ms): debounced, no burst.
  for (let i = 0; i < 5; i += 1) {
    clock.advance(10)
    emitVis('hidden')
    clock.advance(10)
    emitVis('visible')
  }
  assert.equal(resumes, 1, 'rapid switches within debounce window must not fire burst RPCs')
  clock.advance(VISIBILITY_RESUME_DEBOUNCE_MS)
  assert.equal(resumes, 2, 'at most 1 trailing coalesced resume after debounce settles')

  poller.dispose()
  assert.equal(clock.activeTimerCount(), 0)
})

test('C2 (#153) case 6b: idle 60s polling cadence matches 45s constant (~2 calls incl. mount), active building stays 3s', () => {
  // Idle 60s from mount: initial call at t=0 + 1 poll at t=45s = 2 total calls.
  {
    const clock = makeFakeClock()
    const fakeDoc = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
    let totalCalls = 0
    const poller = createVisibilityPoller({
      doc: fakeDoc,
      hasActiveRuntime: false,
      onPoll: () => { totalCalls += 1 },
      ...clock,
    })
    // Initial load at t=0
    totalCalls += 1
    poller.start()
    clock.advance(60_000)
    assert.equal(totalCalls, 2, `idle 60s should perform 2 get-state calls (t=0 + t=45s), got ${totalCalls}`)
    poller.dispose()
  }

  // Active runtime (building card): 3s interval = 20 timer ticks in 60s.
  {
    const clock = makeFakeClock()
    const fakeDoc = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
    let timerTicks = 0
    const poller = createVisibilityPoller({
      doc: fakeDoc,
      hasActiveRuntime: true,
      onPoll: () => { timerTicks += 1 },
      ...clock,
    })
    poller.start()
    assert.equal(pollIntervalMs(true), 3000)
    clock.advance(60_000)
    assert.equal(timerTicks, 20, `active runtime 60s must keep 3s cadence (20 ticks), got ${timerTicks}`)
    poller.dispose()
  }
})

test('C2 (#153) case 6c: mounted App.jsx carries ifNoneMatch, skips re-render on notModified, and sends 0 RPCs when hidden', async () => {
  const restore = installPageEnvironment()
  const prevVisDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  let visState = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visState })

  const clock = makeFakeClock()
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  const origDateNow = Date.now
  globalThis.setInterval = clock.setIntervalFn
  globalThis.clearInterval = clock.clearIntervalFn
  Date.now = clock.nowFn

  try {
    const mod = await loadClient({ App: 'App.jsx' })
    let boardListener = null
    const baseState = {
      settings: { onboardingCompleted: true }, concurrency: { active: 0, limit: 2, queued: 0 },
      counts: { humanAttention: 0, waitingTopics: 0, chiefTracked: 0, building: 0, queued: 0, done: 0, total: 0, memories: 0, schedules: 0 },
      projects: [], agents: [], memories: [], topics: [], todos: [], schedules: [], quotaProviders: [], runtime: {},
    }
    const calls = []
    let currentEtag = 'e'.repeat(64)
    const ctx = {
      slot: 'page', view: 'main', locale: 'zh-CN', host: {},
      messages: { on: (name, fn) => { if (name === 'board.updated') boardListener = fn; return () => {} } },
      ui: { notify: () => {} },
      rpc: {
        call: (name, input) => {
          calls.push({ name, input, at: clock.nowFn() })
          if (name === 'get-state') {
            if (input && input.ifNoneMatch === currentEtag) {
              return Promise.resolve({ notModified: true, etag: currentEtag, checkedAt: clock.nowFn() })
            }
            return Promise.resolve({ ...baseState, etag: currentEtag })
          }
          return Promise.resolve({})
        },
      },
    }

    let renders = 0
    const CountingApp = props => {
      renders += 1
      return mod.React.createElement(mod.App, props)
    }
    const view = await mountElement(mod, mod.React.createElement(CountingApp, { ctx }))
    try {
      assert.equal(calls.length, 1, 'initial mount fires exactly 1 get-state')
      assert.deepEqual(calls[0].input, { ifNoneMatch: '' })

      // Advance 60s while visible & idle -> exactly 1 poll at 45s carrying cached etag, returning notModified.
      const rendersBeforePoll = renders
      clock.advance(60_000)
      await view.settle()
      assert.equal(calls.length, 2, 'idle 60s from mount must total 2 get-state calls (t=0 and t=45s)')
      assert.deepEqual(calls[1].input, { ifNoneMatch: currentEtag })
      assert.equal(renders, rendersBeforePoll, 'notModified: true must NOT trigger parent/state re-render')

      // Switch to hidden: advance 60s AND emit board.updated -> 0 RPCs!
      const callsBeforeHidden = calls.length
      visState = 'hidden'
      dispatch(document, 'visibilitychange')
      boardListener?.({ data: { reason: 'todo.updated:td-1' } })
      clock.advance(60_000)
      await view.settle()
      assert.equal(calls.length, callsBeforeHidden, '0 RPC calls allowed while hidden for 60s (even on board.updated)')

      // Return to visible -> immediate 1 conditional get-state with ifNoneMatch!
      visState = 'visible'
      dispatch(document, 'visibilitychange')
      await view.settle()
      assert.equal(calls.length, callsBeforeHidden + 1, 'returning visible must immediately trigger 1 conditional get-state')
      assert.deepEqual(calls.at(-1).input, { ifNoneMatch: currentEtag })
    } finally {
      await view.unmount()
    }
  } finally {
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
    Date.now = origDateNow
    if (prevVisDesc) Object.defineProperty(document, 'visibilityState', prevVisDesc)
    else delete document.visibilityState
    restore()
  }
})

// ── Case 7: Backwards compatibility (omitting ifNoneMatch === exact C1 snapshot) ──

test('C2 (#153) case 7: omitting ifNoneMatch (null / undefined / {}) returns bit-for-bit identical C1 snapshot', async () => {
  const env = makeEnv('ekko-todo-t153-compat-')
  try {
    const { project, topic, todo } = seedBaseline(env.db)
    env.db.upsertMemory(U, PF, { scope: 'chief', category: 'convention', title: 'M1', content: 'Body' })
    env.db.createSchedule(U, PF, { todoId: todo.id, frequency: 'daily', hour: 10, minute: 30 })
    env.db.enqueueTopicItem(U, PF, topic.id, { kind: 'user', text: 'queued' })
    env.db.watchTodo(U, PF, topic.id, todo.id, 'watch')
    env.db.updateTodo(U, PF, todo.id, { phase: 'review', spec: 'detailed spec' })

    // Prime runtime caches so background engine/gh warming cannot race between calls.
    await env.warmRuntime()
    const c1Snap = await env.orchestrator.getSnapshot(RUN)
    const viaNull = await env.callGetState(null)
    const viaUndef = await env.callGetState(undefined)
    const viaEmptyObj = await env.callGetState({})

    assert.equal('etag' in viaNull, false, 'omitted ifNoneMatch must not attach etag')
    assert.deepStrictEqual(viaNull, c1Snap)
    assert.deepStrictEqual(viaUndef, c1Snap)
    assert.deepStrictEqual(viaEmptyObj, c1Snap)
    assert.equal(JSON.stringify(viaNull), JSON.stringify(c1Snap))

    // Invalid inputs must be rejected by contract validation.
    await assert.rejects(() => env.callGetState({ ifNoneMatch: 123 }), /expected string/)
    await assert.rejects(() => env.callGetState({ unknownKey: true }), /unknown property/)
  } finally { env.dispose() }
})

// ── Covering index plan verification for cheap etag SQL ─────────────────────

test('C2 (#153): etag SQL uses covering / partial indexes for todos and topic_messages', () => {
  const env = makeEnv('ekko-todo-t153-plan-')
  const raw = new DatabaseSync(env.db.dbPath)
  try {
    const planOf = sql => raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(r => r.detail).join(' | ')

    const pTodos = planOf("SELECT COUNT(*), MAX(updated_at), SUM(revision), MAX(rowid) FROM todos WHERE user_id = 1 AND profile = 'default' AND revision >= 0")
    assert.match(pTodos, /USING COVERING INDEX idx_todos_rev_scope/, `expected covering index on todos, got: ${pTodos}`)

    const pMsgs = planOf("SELECT COUNT(*), MAX(seq), SUM(seq), MAX(rowid), SUM(CASE WHEN host_message_id != '' THEN 1 ELSE 0 END) FROM topic_messages WHERE user_id = 1 AND profile = 'default'")
    assert.match(pMsgs, /USING COVERING INDEX idx_topic_msgs_scope_seq/, `expected covering index on topic_messages, got: ${pMsgs}`)

    const pSendErr = planOf("SELECT COUNT(*) FROM topic_messages WHERE user_id = 1 AND profile = 'default' AND send_error != ''")
    assert.match(pSendErr, /USING COVERING INDEX idx_topic_msgs_send_err/, `expected partial covering index on send_error, got: ${pSendErr}`)

    const pQTodo = planOf("SELECT COUNT(*) FROM topic_messages WHERE user_id = 1 AND profile = 'default' AND question_todo_id != ''")
    assert.match(pQTodo, /USING COVERING INDEX idx_topic_msgs_qtodo/, `expected partial covering index on question_todo_id, got: ${pQTodo}`)

    const pWatch = planOf("SELECT COUNT(*) FROM todo_watches WHERE user_id = 1 AND profile = 'default' AND active = 1")
    assert.match(pWatch, /USING COVERING INDEX idx_todo_watches_scope_active/, `expected partial covering index on todo_watches, got: ${pWatch}`)
  } finally {
    raw.close()
    env.dispose()
  }
})
