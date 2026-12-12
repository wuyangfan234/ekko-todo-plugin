// A topic's Chief session is bound to the engine the host created it on. When the Chief config now names another
// engine (live case: the session was opened on Antigravity, the Chief was later switched to hermes/deepseek-flash),
// reusing the session only swaps the model inside the old engine, and the agy CLI rejected every turn with
// `invalid model selection (--model "deepseek-flash" --effort "max")`. Such a turn must open a new session.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-engine-mismatch-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, {})
  const orch = createOrchestrator({ db, dataDir, config: {}, log: { warn() {}, info() {} }, settleDelaysMs: [0, 0, 0, 0] })
  let seq = 0
  const sessions = new Map()
  const calls = { create: [], setModel: [], run: [], get: [] }
  const host = {
    agents: {
      async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } },
      async models() { return { models: [] } },
    },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) {
        const id = `sess-${++seq}`
        calls.create.push(input)
        sessions.set(id, { id, ...input, messages: [], is_running: false })
        return { session: { id } }
      },
      async setWorkspace() { return { ok: true } },
      async setModel(id, payload) { calls.setModel.push({ id, payload }); return { ok: true } },
      async run(id) {
        calls.run.push(id)
        const s = sessions.get(id)
        if (s) s.is_running = true
        return { run_id: `run-${++seq}` }
      },
      async stop(id) { const s = sessions.get(id); if (s) s.is_running = false; return { ok: true } },
      async get(id) { calls.get.push(id); const s = sessions.get(id); return s ? { session: s, is_running: s.is_running } : null },
      async messages() { return { messages: [], total: 0, offset: 0, limit: 80, hasMore: false } },
    },
  }
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {} } }
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { db, orch, run, sessions, calls, cleanup }
}

// The Chief's own engine, whatever the defaults picked for this fake host.
async function chiefEngine(ctx) {
  const snap = await ctx.orch.getSnapshot(ctx.run)
  const chiefId = snap.settings?.chiefAgentId
  const chief = ctx.db.listAgents(1, 'default').find(a => a.id === chiefId) || ctx.db.listAgents(1, 'default').find(a => a.role === 'chief')
  const cfg = chief.modelConfigs?.[0] || chief
  return cfg.engine || chief.engine || 'hermes'
}

// A topic whose Chief session already exists on the host with the given `agent` field.
async function topicOnExistingSession(ctx, agent) {
  const { topic } = await ctx.orch.createTopic(ctx.run, {})
  const sid = 'sess-existing'
  ctx.sessions.set(sid, { id: sid, ...(agent === undefined ? {} : { agent }), messages: [], is_running: false })
  ctx.db.updateTopic(1, 'default', topic.id, { chiefSessionId: sid })
  return { topic, sid }
}

test('engine mismatch: a Chief session on another engine is not reused, the turn opens a new one', async () => {
  const ctx = setup()
  try {
    const engine = await chiefEngine(ctx)
    const other = engine === 'antigravity' ? 'claude-code' : 'antigravity'
    const { topic, sid } = await topicOnExistingSession(ctx, other)
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续', clientNonce: 'cn-mm-1' })
    assert.equal(ctx.calls.create.length, 1, 'a new session was created')
    assert.equal(ctx.calls.create[0].agent, engine, 'on the Chief config engine')
    const newSid = ctx.db.getTopic(1, 'default', topic.id).chiefSessionId
    assert.notEqual(newSid, sid, 'the topic now points to the new session')
    assert.deepEqual(ctx.calls.run, [newSid], 'the turn ran on the new session only')
    assert.equal(ctx.calls.setModel.filter(c => c.id === sid).length, 0, 'the old session was not told to switch model')
  } finally { ctx.cleanup() }
})

test('engine match: a Chief session on the same engine is reused as before', async () => {
  const ctx = setup()
  try {
    const engine = await chiefEngine(ctx)
    const { topic, sid } = await topicOnExistingSession(ctx, engine)
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续', clientNonce: 'cn-same-1' })
    assert.equal(ctx.calls.create.length, 0, 'no new session')
    assert.equal(ctx.db.getTopic(1, 'default', topic.id).chiefSessionId, sid)
    assert.deepEqual(ctx.calls.run, [sid])
  } finally { ctx.cleanup() }
})

test('engine unknown: a host that does not report the session engine keeps the session (fail-open)', async () => {
  const ctx = setup()
  try {
    const { topic, sid } = await topicOnExistingSession(ctx, undefined)
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续', clientNonce: 'cn-unk-1' })
    assert.equal(ctx.calls.create.length, 0, 'no new session when the engine is not known')
    assert.deepEqual(ctx.calls.run, [sid])
  } finally { ctx.cleanup() }
})

test('engine read failure: sessions.get throwing keeps the session (fail-open)', async () => {
  const ctx = setup()
  try {
    const { topic, sid } = await topicOnExistingSession(ctx, 'antigravity')
    ctx.run.host.sessions.get = async () => { throw new Error('host down') }
    await ctx.orch.sendTopicMessage(ctx.run, { topicId: topic.id, text: '继续', clientNonce: 'cn-err-1' })
    assert.equal(ctx.calls.create.length, 0)
    assert.deepEqual(ctx.calls.run, [sid])
  } finally { ctx.cleanup() }
})
