// #171: the Chief is told where each kind of record goes (topic brief / plugin memory by scope / host memory
// read-only), checks for duplicates before writing, and has a fallback chain when a write is refused — the
// same chain the refusal and correction texts carry. The host memory excerpt reaches every Chief prompt built
// while the switch is on, the model-failover retry included, and none while it is off.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { buildChiefInstructions } from '../src/server/prompts.mjs'
import * as guard from '../src/shared/chief-guard.mjs'

const { formatChiefHostMemoryDeny, formatChiefMemoryCorrection } = guard
const CHIEF_MEMORY_FALLBACK = guard.CHIEF_MEMORY_FALLBACK

const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

const prompt = (settings = { chiefStrictOrchestration: true, chiefAuthority: {} }) => buildChiefInstructions({
  topic: { id: 'tp-1', title: 't', autopilot: false, isUserNamed: false, brief: {} },
  projects: [], agents: [], activeTodos: [], memories: [],
  chiefAgent: { memoryEnabled: true }, settings,
  hostMemorySnippet: '用户偏好：结论先行',
})

function chain(text, label) {
  assert.match(text, /① 先 update_topic_brief/, label)
  assert.match(text, /② 属于长期规则的再 manage_memory/, label)
  assert.match(text, /③ 两条都写不进去（工具报错或被拒）→ 在回复里用一行「待记：<内容>」如实告诉用户/, label)
  assert.match(text, /不要反复重试同一个被拒的工具/, label)
}

test('#171: the Chief prompt carries the placement table: brief, chief / project / agent scopes, host read-only', () => {
  for (const strict of [true, false]) {
    const text = prompt({ chiefStrictOrchestration: strict, chiefAuthority: {} })
    const label = `strict=${strict}`
    assert.match(text, /进度 \/ 当前在等什么 \/ 下一步 → update_topic_brief（goal \/ progress \/ next \/ waiting_on_you \/ blocked）/, label)
    assert.match(text, /只对本插件有意义的约定（合并、dist、派工习惯、审查口径）→ manage_memory scope=chief/, label)
    assert.match(text, /某项目的专属约束 → manage_memory scope=project \+ scope_id=项目 id/, label)
    assert.match(text, /某 Agent 的专属约束 → manage_memory scope=agent \+ scope_id=Agent id/, label)
    assert.match(text, /宿主记忆（用户全局）→ 只读：照常读下方 Host Memory Excerpt 段落；不写、不改、不删/, label)
    assert.match(text, /写之前先 list_memories 查重，同一件事只留一条/, label)
    chain(text, label)
    // The #133 ban is not loosened and the excerpt is still read.
    assert.match(text, /NEVER call the host `memory` tool or any host `memory_\*` tool/, label)
    assert.match(text, /Host Memory Excerpt \(read-only reference\):\n用户偏好：结论先行/, label)
  }
})

test('#171: the fallback chain in the prompt is the same text the refusal and the correction carry', () => {
  assert.equal(typeof CHIEF_MEMORY_FALLBACK, 'string')
  assert.ok(prompt().includes(CHIEF_MEMORY_FALLBACK))
  const deny = formatChiefHostMemoryDeny('memory')
  const fix = formatChiefMemoryCorrection('memory')
  for (const [text, label] of [[deny, 'deny'], [fix, 'correction']]) {
    assert.ok(text.includes(CHIEF_MEMORY_FALLBACK), label)
    chain(text, label)
    assert.match(text, /scope=project \+ scope_id/, label)
    assert.match(text, /scope=agent \+ scope_id/, label)
    assert.match(text, /先 list_memories 查重/, label)
    assert.match(text, /宿主记忆只作只读参考/, label)
    assert.doesNotMatch(text, /。。/, label)
  }
  // #133 wording kept.
  assert.match(deny, /^已拒绝：总管不能调用宿主 memory，本次调用没有执行、没有写入任何内容。/)
  assert.match(fix, /也不要去修改或删除已经写进去的条目/)
  assert.doesNotMatch(fix, /已拒绝/)
})

test('#171: the existing numbered rules 10–13 keep their numbers and order', () => {
  const text = prompt()
  const at = n => text.indexOf(`\n${n}. `)
  for (const n of [10, 11, 12, 13]) assert.ok(at(n) > 0, `rule ${n}`)
  assert.ok(at(10) < at(11) && at(11) < at(12) && at(12) < at(13))
  assert.ok(text.indexOf('记录落点') > 0 && text.indexOf('记录落点') < at(10), 'the table sits with RECORD-KEEPING, before the numbered tools list')
})

/* ───────────────────────── host memory switch ───────────────────────── */

function makeOrch() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t171-'))
  const db = createDatabase(join(root, 'data'), { maxConcurrentBuilds: 2 })
  const orch = createOrchestrator({ db, dataDir: join(root, 'data'), config: { maxConcurrentBuilds: 2 }, log: { warn() {}, info() {} } })
  const requests = []
  const run = { identity: { userId: 1, profile: 'default' }, host: { async request(path) { requests.push(path); return { memory: 'M'.repeat(2000) } } } }
  return { db, orch, run, requests, cleanup: () => { try { orch.dispose?.() } catch {} ; try { db.close() } catch {} ; rmSync(root, { recursive: true, force: true }) } }
}

test('#171: the host memory excerpt is read when the switch is on and the Chief memory is enabled, never otherwise', async () => {
  const ctx = makeOrch()
  try {
    assert.equal(typeof ctx.orch.chiefHostMemorySnippet, 'function')
    // Settings as the database maps them: the default is on.
    const on = ctx.db.getSettings(1, 'default')
    assert.equal(on.chiefAuthority.injectHostMemory, true)
    assert.equal(await ctx.orch.chiefHostMemorySnippet(ctx.run, on, { memoryEnabled: true }), 'M'.repeat(1200))
    assert.deepEqual(ctx.requests, ['/api/hermes/memory'])
    ctx.db.updateSettings(1, 'default', { chiefAuthority: { ...on.chiefAuthority, injectHostMemory: false } })
    const off = ctx.db.getSettings(1, 'default')
    assert.equal(off.chiefAuthority.injectHostMemory, false)
    assert.equal(await ctx.orch.chiefHostMemorySnippet(ctx.run, off, { memoryEnabled: true }), '')
    assert.equal(await ctx.orch.chiefHostMemorySnippet(ctx.run, on, { memoryEnabled: false }), '')
    assert.equal(await ctx.orch.chiefHostMemorySnippet(ctx.run, {}, { memoryEnabled: true }), '', 'no settings: not read')
    assert.equal(ctx.requests.length, 1, 'nothing read while off')
    // A host without the endpoint: empty, no throw.
    assert.equal(await ctx.orch.chiefHostMemorySnippet({ host: {} }, on, { memoryEnabled: true }), '')
    // The prompt itself also drops a snippet when the switch is off.
    assert.doesNotMatch(buildChiefInstructions({ topic: { id: 't' }, projects: [], agents: [], activeTodos: [], memories: [], chiefAgent: {}, settings: off, hostMemorySnippet: 'X' }), /Host Memory Excerpt \(read-only reference\):/)
  } finally { ctx.cleanup() }
})

test('#171: every Chief prompt the orchestrator builds (model-failover retry included) gets the host memory excerpt', () => {
  const src = read('src/server/orchestrator.mjs')
  const calls = [...src.matchAll(/buildChiefInstructions\(\{([\s\S]*?)\n\s*\}\)/g)]
  assert.ok(calls.length >= 2, `found ${calls.length} call sites`)
  for (const [, body] of calls) assert.match(body, /\bhostMemorySnippet\b/, body)
  // One gate for all of them.
  assert.equal((src.match(/\.injectHostMemory\b/g) || []).length, 1)
})
