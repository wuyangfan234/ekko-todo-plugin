import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { registerMcpTools } from '../src/server/mcp-tools.mjs'

const U = 1
const PF = 'default'
const RUN = { identity: { userId: U, profile: PF }, host: {} }

function makeTempDir(prefix = 'ekko-todo-t152-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function createToolHarness(db, orchestrator) {
  const tools = new Map()
  const fakeCtx = {
    extensions: {
      tools: {
        register: def => {
          tools.set(def.name, def)
          return () => tools.delete(def.name)
        },
      },
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  }
  registerMcpTools(fakeCtx, { db, orchestrator })
  return tools
}

test('C1 (#152): PRAGMA tuning applies read-only-safe settings and leaves auto_vacuum untouched', () => {
  const dir = makeTempDir()
  const db = createDatabase(dir, {})
  try {
    const p = db.getPragmaState()
    assert.equal(p.journalMode.toLowerCase(), 'wal')
    assert.equal(p.synchronous, 1, 'WAL synchronous must be NORMAL (1), never OFF (0)')
    assert.equal(p.cacheSize, -32768, 'cache_size should be -32768 (32 MiB)')
    assert.ok(p.mmapSize >= 0, 'mmap_size must be a valid non-negative integer')
    assert.equal(p.mmapSize, 67108864, 'mmap_size should read back 67108864 on local macOS/Linux FS')
    assert.equal(p.tempStore, 2, 'temp_store must be MEMORY (2)')
    assert.equal(p.autoVacuum, 0, 'auto_vacuum must remain untouched (0 / NONE)')
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('C1 (#152): composite indexes are idempotent and used by EXPLAIN QUERY PLAN', () => {
  const dir = makeTempDir()
  const db1 = createDatabase(dir, {})
  db1.close()
  // Re-open to verify idempotency of CREATE INDEX IF NOT EXISTS migrations.
  const db2 = createDatabase(dir, {})
  const raw = new DatabaseSync(db2.dbPath)
  try {
    const planOf = sql => raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(r => r.detail).join(' | ')

    const pPhase = planOf("SELECT id FROM todos WHERE user_id = 1 AND profile = 'default' AND phase = 'done' ORDER BY updated_at DESC, number DESC")
    assert.match(pPhase, /USING INDEX idx_todos_scope_phase_updated/, `phase query should use composite index, got: ${pPhase}`)
    assert.doesNotMatch(pPhase, /TEMP B-TREE/, `phase query should avoid temp B-tree sort, got: ${pPhase}`)

    const pProject = planOf("SELECT id FROM todos WHERE user_id = 1 AND profile = 'default' AND project_id = 'p1' ORDER BY updated_at DESC, number DESC")
    assert.match(pProject, /USING INDEX idx_todos_scope_project_updated/, `project query should use composite index, got: ${pProject}`)
    assert.doesNotMatch(pProject, /TEMP B-TREE/, `project query should avoid temp B-tree sort, got: ${pProject}`)

    const pTopic = planOf("SELECT id FROM todos WHERE user_id = 1 AND profile = 'default' AND topic_id = 't1' ORDER BY updated_at DESC, number DESC")
    assert.match(pTopic, /USING INDEX idx_todos_scope_topic_updated/, `topic query should use composite index, got: ${pTopic}`)
    assert.doesNotMatch(pTopic, /TEMP B-TREE/, `topic query should avoid temp B-tree sort, got: ${pTopic}`)

    const pMsgTodo = planOf("SELECT id FROM topic_messages WHERE user_id = 1 AND profile = 'default' AND todo_id = 'td-1' AND todo_id != '' ORDER BY created_at DESC")
    assert.match(pMsgTodo, /USING INDEX idx_topic_msgs_todo/, `topic_messages todo_id query should use partial index, got: ${pMsgTodo}`)
  } finally {
    raw.close()
    db2.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('C1 (#152): listTodosLight omits large TEXT/JSON columns, computes SQL summaries, and supports filters', () => {
  const dir = makeTempDir()
  const db = createDatabase(dir, {})
  const raw = new DatabaseSync(db.dbPath)
  try {
    const p1 = db.createProject(U, PF, { name: 'Alpha', repoPath: '/tmp/alpha' })
    const p2 = db.createProject(U, PF, { name: 'Beta', repoPath: '/tmp/beta' })
    const tp = db.createTopic(U, PF, { projectId: p1.id, title: 'Topic A' })

    const t1 = db.createTodo(U, PF, { projectId: p1.id, topicId: tp.id, title: 'Heavy card', spec: 'S'.repeat(5000) })
    db.updateTodo(U, PF, t1.id, {
      phase: 'done',
      plan: 'P'.repeat(2000),
      diffs: [{ path: 'a.js', status: 'M', additions: 10, deletions: 2, hunk: '+const x = 1;\n'.repeat(900) }, { path: 'b.js', status: 'A', additions: 5, deletions: 0, hunk: '+ok' }],
      buildChat: [{ role: 'assistant', text: 'first' }, { role: 'assistant', text: 'second' }, { role: 'assistant', text: 'third' }],
      timeline: [{ time: 1, event: 'created', actor: 'user' }, { time: 2, event: 'done', actor: 'system' }],
      fallbackHistory: [{ configId: 'c1', reason: 'timeout' }],
    })
    const t2 = db.createTodo(U, PF, { projectId: p2.id, title: 'Empty card', spec: '' })
    db.updateTodo(U, PF, t2.id, { phase: 'queued' })
    // Corrupt JSON on a third card to confirm SQL count expressions never throw.
    const t3 = db.createTodo(U, PF, { projectId: p1.id, topicId: tp.id, title: 'Malformed json card' })
    raw.prepare("UPDATE todos SET diffs_json = '{bad', build_chat_json = 'not-json' WHERE id = ?").run(t3.id)

    const light = db.listTodosLight(U, PF)
    assert.equal(light.length, 3)
    const l1 = light.find(r => r.id === t1.id)
    assert.ok(l1)
    assert.equal(l1.title, 'Heavy card')
    assert.equal(l1.phase, 'done')
    assert.equal(l1.hasDiffs, true)
    assert.equal(l1.hasBuildChat, true)
    assert.equal(l1.hasPlan, true)
    assert.equal(l1.hasSpec, true)
    assert.equal(l1.hasTimeline, true)
    assert.equal(l1.hasFallbackHistory, true)
    assert.ok(l1.detailBytes.diffs > 10000)
    assert.ok(l1.detailBytes.spec === 5000)
    for (const forbidden of ['diffs', 'buildChat', 'spec', 'plan', 'evidence', 'timeline', 'question', 'fallbackHistory']) {
      assert.equal(Object.prototype.hasOwnProperty.call(l1, forbidden), false, `listTodosLight must not include ${forbidden}`)
    }

    const withCounts = db.listTodosLight(U, PF, { includeCounts: true })
    const c1 = withCounts.find(r => r.id === t1.id)
    assert.equal(c1.diffCount, 2)
    assert.equal(c1.buildChatCount, 3)
    assert.equal(c1.timelineCount, 2)
    const c3 = withCounts.find(r => r.id === t3.id)
    assert.equal(c3.diffCount, 0)
    assert.equal(c3.buildChatCount, 0)

    assert.equal(db.listTodosLight(U, PF, { projectId: p2.id }).length, 1)
    assert.equal(db.listTodosLight(U, PF, { phase: 'done' }).length, 1)
    assert.equal(db.listTodosLight(U, PF, { excludePhases: ['done'] }).length, 2)
    assert.equal(db.listTodosLight(U, PF, { topicId: tp.id }).length, 2)
    assert.equal(db.listTodosLight(U, PF, { limit: 1 }).length, 1)
  } finally {
    raw.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('C1 (#152): MCP read-only tools decouple from getSnapshot and full listTodos', async () => {
  const dir = makeTempDir()
  const db = createDatabase(dir, {})
  const orchestrator = createOrchestrator({ db, dataDir: dir, config: {}, pluginVersion: '0.9.86' })
  try {
    const project = db.createProject(U, PF, { name: 'Repo', repoPath: '/tmp/repo' })
    const topic = db.createTopic(U, PF, { projectId: project.id, title: 'Main Topic' })
    const todo = db.createTodo(U, PF, { projectId: project.id, topicId: topic.id, title: 'Sample task', spec: 'S'.repeat(4000) })
    db.upsertMemory(U, PF, { scope: 'chief', category: 'convention', title: 'Rule', content: 'Keep light' })
    db.createSchedule(U, PF, { todoId: todo.id, frequency: 'daily', hour: 9, minute: 0 })

    // Seed default agents before taking reference snapshot, and capture reference after tools run so
    // background probeLiveEngines warming cannot race between reference and tool calls.
    db.ensureDefaultAgents(U, PF, [])

    let snapshotCalls = 0
    let fullListTodosCalls = 0
    const spyOrchestrator = {
      ...orchestrator,
      getSnapshot: async (...args) => {
        snapshotCalls += 1
        return orchestrator.getSnapshot(...args)
      },
    }
    const spyDb = {
      ...db,
      listTodos: (...args) => {
        fullListTodosCalls += 1
        return db.listTodos(...args)
      },
    }
    const tools = createToolHarness(spyDb, spyOrchestrator)

    const rAgents = await tools.get('list_agents').execute({}, RUN)
    assert.equal(rAgents.ok, true)

    // #241: the Chief reads the config with its turn's memory token (data.memories is caller-gated).
    const rCfg = await tools.get('get_system_config').execute({ memory_token: db.issueMemoryToken(U, PF, 'chief', topic.id) }, RUN)
    assert.equal(rCfg.ok, true)

    const rTodos = await tools.get('list_todos').execute({}, RUN)
    assert.equal(rTodos.ok, true)
    assert.equal(rTodos.data.count, 1)
    assert.equal(rTodos.data.todos[0].id, todo.id)

    const rSchedules = await tools.get('list_schedules').execute({}, RUN)
    assert.equal(rSchedules.ok, true)
    assert.equal(rSchedules.data.schedules.length, 1)

    const rDetail = await tools.get('get_todo_detail').execute({ todo_id: todo.id }, RUN)
    assert.equal(rDetail.ok, true)
    assert.equal(rDetail.data.managingTopic.title, 'Main Topic')

    assert.equal(snapshotCalls, 0, 'read-only MCP tools must NOT invoke getSnapshot')
    assert.equal(fullListTodosCalls, 0, 'list_todos / list_schedules must use listTodosLight, not full listTodos')

    // Compare tool outputs directly against reference snapshot (taken on same un-warmed engine cache).
    const refSnap = await orchestrator.getSnapshot(RUN)
    assert.deepStrictEqual(rAgents.data.agents, refSnap.agents)
    assert.deepStrictEqual(rAgents.data.liveEngines, refSnap.runtime.liveEngines)
    assert.deepStrictEqual(rCfg.data.settings, refSnap.settings)
    assert.deepStrictEqual(rCfg.data.agents, refSnap.agents)
    assert.deepStrictEqual(rCfg.data.projects, refSnap.projects)
    assert.deepStrictEqual(rCfg.data.memories, refSnap.memories)
    assert.deepStrictEqual(rCfg.data.liveEngines, refSnap.runtime.liveEngines)
  } finally {
    orchestrator.dispose()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('C1 (#152) + C6A (#154): get-state workbench shell returns active cards full + newest 50 terminal summaries without calling listTodos', async () => {
  // 1) Small workspace: done card summary, inactive topic messages omitted
  {
    const dir = makeTempDir('ekko-todo-t152-eq-small-')
    const db = createDatabase(dir, {})
    const orch = createOrchestrator({ db, dataDir: dir, config: { useLightSnapshot: true }, pluginVersion: '0.9.86' })
    try {
      const p = db.createProject(U, PF, { name: 'Small', repoPath: '/tmp/small' })
      const tp = db.createTopic(U, PF, { projectId: p.id, title: 'Small topic' })
      for (let i = 0; i < 6; i += 1) {
        db.addTopicMessage(U, PF, tp.id, { kind: i % 2 ? 'chief' : 'human', text: `msg ${i}` })
      }
      const td = db.createTodo(U, PF, { projectId: p.id, topicId: tp.id, title: 'Card 1', spec: 'Small spec' })
      db.updateTodo(U, PF, td.id, {
        phase: 'done',
        diffs: [{ path: 'src/a.js', status: 'M', additions: 2, deletions: 1, hunk: '@@ -1 +1 @@\n-a\n+b' }],
        buildChat: [{ role: 'assistant', text: 'done' }],
      })
      db.ensureDefaultAgents(U, PF, [])
      const snap = await orch.getSnapshot(RUN)
      assert.equal(snap.todos.length, 1)
      assert.equal(snap.archivedTodosTotal, 1)
      assert.equal(snap.counts.done, 1)
      assert.equal(snap.counts.total, 1)
      assert.equal(snap.todos[0].stubbed, true)
      assert.equal(snap.snapshotTrimmed, undefined)
      assert.equal(snap.topics[0].messages.length, 0)
      assert.equal(snap.topics[0].messagesOmitted, 6)
    } finally {
      orch.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 2) Large workspace (160 cards: 4 active + 156 done) stays bounded to 54 cards without triggering fitSnapshotBudget
  {
    const dir = makeTempDir('ekko-todo-t152-eq-large-')
    const db = createDatabase(dir, {})
    const raw = new DatabaseSync(db.dbPath)
    const orch = createOrchestrator({ db, dataDir: dir, config: { useLightSnapshot: true }, pluginVersion: '0.9.86' })
    try {
      const p1 = db.createProject(U, PF, { name: 'LargeA', repoPath: '/tmp/large-a' })
      const p2 = db.createProject(U, PF, { name: 'LargeB', repoPath: '/tmp/large-b' })
      const tp1 = db.createTopic(U, PF, { projectId: p1.id, title: 'Large Topic 1' })
      const tp2 = db.createTopic(U, PF, { projectId: p2.id, title: 'Large Topic 2' })
      for (let i = 0; i < 65; i += 1) {
        db.addTopicMessage(U, PF, tp1.id, { kind: i % 2 ? 'chief' : 'human', text: `t1-msg-${i} ` + 'z'.repeat(600) })
      }
      for (let i = 0; i < 45; i += 1) {
        db.addTopicMessage(U, PF, tp2.id, { kind: 'chief', text: `t2-msg-${i} ` + 'w'.repeat(400) })
      }

      const baseTs = 1_700_000_000_000
      const largeHunk = '+export const line = true;\n'.repeat(800)
      for (let i = 0; i < 160; i += 1) {
        const mismatchTopic = i === 3 ? tp2.id : tp1.id
        const td = db.createTodo(U, PF, {
          projectId: p1.id,
          topicId: mismatchTopic,
          title: `Task ${i}`,
          spec: `Spec ${i}: ` + 'S'.repeat(16000),
          tags: i % 5 === 0 ? ['perf', 'c1'] : [],
        })
        const phase = i === 159 ? 'building' : i === 158 ? 'review' : i === 155 ? 'failed' : i === 154 ? 'todo' : 'done'
        db.updateTodo(U, PF, td.id, {
          phase,
          plan: i % 4 === 0 ? `Plan ${i}: ` + 'P'.repeat(2000) : '',
          diffs: i % 2 === 0
            ? [{ path: `src/f${i}.mjs`, status: 'M', additions: 50, deletions: 10, hunk: `@@ -1 +1 @@ // ${i}\n${largeHunk}` }]
            : [],
          buildChat: Array.from({ length: 8 }, (_, k) => ({ role: 'assistant', text: `turn ${i}-${k}: ` + 'C'.repeat(1500) })),
          timeline: Array.from({ length: 10 }, (_, k) => ({ time: baseTs + i * 1000 + k, event: `ev ${i}-${k}`, actor: 'system' })),
          evidence: {
            commitSha: `abc${i}`,
            filesChanged: i % 7,
            testRc: 0,
            testSummary: 'T'.repeat(500),
            reviewSummary: i % 3 === 0 ? 'R'.repeat(300) : 'short ok',
            reviewVerdict: 'approved',
            customBoolTrue: true,
            customBoolFalse: false,
            emojiLong: '😀'.repeat(100),
          },
        })
        raw.prepare('UPDATE todos SET updated_at = ? WHERE id = ?').run(baseTs + i * 1000, td.id)
      }
      const oldestId = db.listTodosLight(U, PF).at(-1).id
      raw.prepare("UPDATE todos SET diffs_json = 'broken', build_chat_json = '{bad', evidence_json = 'bad' WHERE id = ?").run(oldestId)

      db.ensureDefaultAgents(U, PF, [])
      const snap = await orch.getSnapshot(RUN)
      assert.equal(snap.todos.length, 54, '4 active + 50 newest terminal cards')
      assert.equal(snap.archivedTodosTotal, 156)
      assert.equal(snap.counts.done, 156)
      assert.equal(snap.counts.total, 160)
      assert.equal(snap.snapshotTrimmed, undefined, 'shell snapshot stays well under 1.5 MB budget')
      assert.equal(snap.topics.find(t => t.id === tp1.id).messages.length, 20, 'active topic capped at 20 messages')
      assert.equal(snap.topics.find(t => t.id === tp2.id).messages.length, 0, 'inactive topic omits messages')
    } finally {
      raw.close()
      orch.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('C1 (#152): no SELECT * remains against todos, topics, or topic_messages in src/server/db.mjs', () => {
  const src = readFileSync(new URL('../src/server/db.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /SELECT\s+\*\s+FROM\s+todos\b/i)
  assert.doesNotMatch(src, /SELECT\s+\*\s+FROM\s+topics\b/i)
  assert.doesNotMatch(src, /SELECT\s+\*\s+FROM\s+topic_messages\b/i)
})

test('C1 (#152): getTodoStubSummariesByIds handles 120/121 char boundaries, emoji UTF-16 length, booleans, and malformed JSON', async () => {
  const dir = makeTempDir('ekko-todo-t152-prestub-')
  const db = createDatabase(dir, {})
  const raw = new DatabaseSync(db.dbPath)
  try {
    const p1 = db.createProject(U, PF, { name: 'PreStubA', repoPath: '/tmp/prestub-a' })
    const tp1 = db.createTopic(U, PF, { projectId: p1.id, title: 'PreStub Topic 1' })
    const exact120 = 'e'.repeat(120)
    const exact121 = 'x'.repeat(121)
    const td1 = db.createTodo(U, PF, { projectId: p1.id, topicId: tp1.id, title: 'Boundary card', spec: 'S'.repeat(2000) })
    db.updateTodo(U, PF, td1.id, {
      phase: 'done',
      diffs: [{ path: 'src/a.mjs', status: 'M', additions: 5, deletions: 1, hunk: '@@ -1 +1 @@\n-a\n+b' }],
      buildChat: [{ role: 'assistant', text: 'ok' }],
      evidence: {
        commitSha: 'sha-1',
        filesChanged: 1,
        testRc: 0,
        exact120,
        exact121,
        emojiLong: '😀'.repeat(100),
        flagTrue: true,
        flagFalse: false,
      },
    })
    const td2 = db.createTodo(U, PF, { projectId: p1.id, topicId: tp1.id, title: 'Corrupt card' })
    raw.prepare("UPDATE todos SET diffs_json = 'not-json', build_chat_json = '{bad', evidence_json = 'oops' WHERE id = ?").run(td2.id)

    const summaries = db.getTodoStubSummariesByIds(U, PF, [td1.id, td2.id])
    assert.equal(summaries.size, 2)
    const s1 = summaries.get(td1.id)
    assert.equal(s1.diffCount, 1)
    assert.equal(s1.hasBuildChat, true)
    assert.equal(s1.evidence.exact120, exact120)
    assert.equal(s1.evidence.exact121, null)
    assert.equal(s1.evidence.flagTrue, true)
    assert.equal(s1.evidence.flagFalse, false)
    const s2 = summaries.get(td2.id)
    assert.equal(s2.diffCount, 0)
    assert.equal(s2.hasBuildChat, false)
  } finally {
    raw.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
