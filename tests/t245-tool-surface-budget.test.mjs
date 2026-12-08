// #245: the model-visible MCP tool surface (name + description + inputSchema of every registered tool) is loaded into
// every Hermes session, ordinary conversations included. This locks its size, the usage scope of the eight action
// tools, and the refusal codes / card markers the shortened descriptions must still carry.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerMcpTools } from '../src/server/mcp-tools.mjs'

const contract = JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8'))

// 26,000 at first; raised to 26,500 when the value semantics of the configure_* cooldown / max_turns / avatar inputs
// and the purpose sentence of configure_chief were put back (the model reads them nowhere else). The extra room is for
// keeping field and tool-purpose semantics only, not for new text of any other kind.
const TOTAL_LIMIT = 26500
const TOOL_LIMIT = 1200
// manage_memory carries the #236 / #241 / #242 / #243 contracts. configure_agent: its schema without any description
// text is already more than 1,200 characters (24 properties; see the skeleton test below), so it gets 1,800.
// configure_chief: its schema skeleton is about 1,040-1,140 characters, so any real purpose sentence takes it over 1,200.
const TOOL_LIMIT_EXCEPTIONS = { manage_memory: 1800, configure_agent: 1800, configure_chief: 1350 }
// What a tool is for must survive shortening: configure_chief once shrank to 'Chief super-admin.', which does not tell
// it apart from configure_agent. Case-insensitive words its description must hold; the limits it carries for inputs
// that have no description of their own (model_configs ≤8, max_concurrent_builds 1-8) are matched literally.
const TOOL_PURPOSE = { configure_chief: { words: ['charter', 'memory', 'concurrency', 'binding'], literals: ['≤8', '1-8'] } }
// Inputs whose value semantics are not what a model would guess (0 is not "none"). The tool schema is the only place a
// model reads them (docs and contracts/plugin.json are not shown to it), so each must keep its description and the
// `0 =` / omit sentence. #239 removed these from the Chief prompt because the configure_agent schema states them.
const FIELD_SEMANTICS = {
  configure_agent: { avatar: 'Omit =', max_turns: '0 = unlimited', model_cooldown_minutes: '0 = off', quota_cooldown_minutes: '0 = follow model_cooldown_minutes (not off)' },
  configure_chief: { model_cooldown_minutes: '0 = off', quota_cooldown_minutes: '0 = follow model_cooldown_minutes (not off)' },
}
const BOARD_SCOPE = 'Use only when the user is working the Ekko ToDo board (a card, topic or agent they name); in an ordinary conversation do not offer to create cards or dispatch builds.'
const ACTION_TOOLS = ['create_todo', 'update_todo', 'run_build', 'run_review', 'merge_build', 'complete_todo', 'message_todo', 'watch_todos']
// Strings every tool's visible text must still hold after #245 (refusal codes and card markers it had before).
const REQUIRED = {
  list_todos: ['TOPIC_PROJECT_MISMATCH', 'CALLER_AMBIGUOUS', '#201', '#202'],
  create_todo: ['#192', 'acceptanceMissing', 'topicBoundProjectId'],
  update_todo: ['#192', 'CALLER_AMBIGUOUS'],
  merge_build: ['#192 required', 'ACCEPTANCE_INCOMPLETE', 'ACCEPTANCE_FAILED', 'ACCEPTANCE_MISSING'],
  complete_todo: ['#192 required', 'COMPLETE_REFUSED', 'ACCEPTANCE_INCOMPLETE', 'ACCEPTANCE_FAILED', 'ACCEPTANCE_MISSING'],
  retry_merge: ['仅当卡片因合并失败而停在 failed 时可用'],
  watch_todos: ['TODO_TOPIC_NOT_MANAGER', '#123', 'take_over'],
  set_topic_project: ['CALLER_AMBIGUOUS', 'NOT_TOPIC_CHIEF', 'PROJECT_NOT_FOUND', 'TOPIC_ARCHIVED', 'TOPIC_HAS_OTHER_CARDS', 'tool_call wrapper'],
  get_system_config: ['#241', '#242', '#243', 'memory_token'],
  list_memories: ['#236', '#241', '#242', 'MEMORY_CALLER_UNKNOWN', 'MEMORY_TOKEN_INVALID', 'memory_token'],
  get_memory: ['#236', '#241', '#242', 'MEMORY_NOT_FOUND', 'MEMORY_SCOPE_DENIED', 'MEMORY_CALLER_UNKNOWN', 'MEMORY_TOKEN_INVALID', 'MEMORY_CALLER_UNVERIFIED', 'memory_token'],
  manage_memory: ['#236', '#241', '#242', '#243', 'MEMORY_PROJECT_DENIED', 'MEMORY_SCOPE_DENIED', 'MEMORY_ACTION_DENIED', 'MEMORY_CALLER_DENIED', 'MEMORY_CALLER_UNKNOWN', 'MEMORY_TOKEN_INVALID', 'MEMORY_CALLER_UNVERIFIED', 'MEMORY_PROMOTE_NOT_PROJECT', 'MEMORY_PROMOTE_NOT_APPROVED', 'MEMORY_PROMOTE_REASON_REQUIRED', 'MEMORY_PROMOTE_REASON_TOO_LONG', 'MEMORY_ALREADY_PROMOTED', 'memory_token'],
}

function registeredTools() {
  const defs = new Map()
  const ctx = {
    extensions: { tools: { register(d) { defs.set(d.name, d); return () => {} } } },
  }
  registerMcpTools(ctx, { db: { getSettings: () => ({}) }, orchestrator: {} })
  return defs
}

/** What the model sees of one tool, as the host lists it. */
const visible = d => JSON.stringify({ name: d.name, description: d.description || '', inputSchema: d.inputSchema || {} })

function stripDescriptions(o) {
  if (Array.isArray(o)) return o.map(stripDescriptions)
  if (o && typeof o === 'object') return Object.fromEntries(Object.entries(o).filter(([k, v]) => !(k === 'description' && typeof v === 'string')).map(([k, v]) => [k, stripDescriptions(v)]))
  return o
}

/** Every way the surface breaks the #245 rules, as readable lines (empty = holds). */
function surfaceProblems(defs) {
  const out = []
  let total = 0
  for (const d of defs.values()) {
    const size = visible(d).length
    total += size
    const limit = TOOL_LIMIT_EXCEPTIONS[d.name] ?? TOOL_LIMIT
    if (size > limit) out.push(`${d.name}: ${size} > ${limit}`)
  }
  if (total > TOTAL_LIMIT) out.push(`total: ${total} > ${TOTAL_LIMIT}`)
  for (const name of ACTION_TOOLS) {
    if (!String(defs.get(name)?.description || '').includes(BOARD_SCOPE)) out.push(`${name}: no board scope sentence`)
  }
  for (const [name, d] of defs) {
    if (!ACTION_TOOLS.includes(name) && String(d.description || '').includes(BOARD_SCOPE)) out.push(`${name}: board scope sentence on a tool that is not an action tool`)
  }
  for (const [name, needles] of Object.entries(REQUIRED)) {
    const text = defs.has(name) ? visible(defs.get(name)) : ''
    for (const needle of needles) if (!text.includes(needle)) out.push(`${name}: lost ${needle}`)
  }
  for (const [name, { words, literals }] of Object.entries(TOOL_PURPOSE)) {
    const desc = String(defs.get(name)?.description || '')
    for (const w of words) if (!desc.toLowerCase().includes(w)) out.push(`${name}: purpose lost ${w}`)
    for (const l of literals) if (!desc.includes(l)) out.push(`${name}: limit lost ${l}`)
  }
  for (const [name, fields] of Object.entries(FIELD_SEMANTICS)) {
    for (const [field, needle] of Object.entries(fields)) {
      const desc = defs.get(name)?.inputSchema?.properties?.[field]?.description
      if (typeof desc !== 'string' || !desc.trim()) out.push(`${name}.${field}: no description`)
      else if (!desc.includes(needle)) out.push(`${name}.${field}: lost ${needle}`)
    }
  }
  return out
}

const clone = defs => new Map([...defs].map(([k, d]) => [k, { ...d, inputSchema: structuredClone(d.inputSchema) }]))

test('#245: the 36 tools are the contract\'s tools, none added or removed', () => {
  const defs = registeredTools()
  assert.equal(defs.size, 36)
  assert.deepEqual([...defs.keys()].sort(), Object.keys(contract.tools).sort())
})

test('#245: the visible surface holds its budget, the scope sentence and every required code / marker', () => {
  const defs = registeredTools()
  assert.deepEqual(surfaceProblems(defs), [])
  const total = [...defs.values()].reduce((n, d) => n + visible(d).length, 0)
  assert.ok(total <= TOTAL_LIMIT, `total ${total}`)
})

test('#245: the scope sentence is the exact text, once per action tool, and absent on read-only tools', () => {
  const defs = registeredTools()
  for (const name of ACTION_TOOLS) {
    const desc = defs.get(name).description
    assert.equal(desc.split(BOARD_SCOPE).length - 1, 1, name)
    assert.equal(defs.get(name).readOnly, false, name)
  }
  for (const name of ['list_todos', 'get_todo_detail', 'get_todo_diff', 'get_todo_conversation', 'list_memories', 'get_memory']) {
    assert.ok(!defs.get(name).description.includes(BOARD_SCOPE), name)
  }
})

// Measured as JSON.stringify({ name, description: '', inputSchema }) with every string `description` key removed
// from the schema (keys and all): 1,316. Leaving the keys with empty strings, or counting other ways, gives other
// numbers (1,284 was measured another way); every way is over 1,200.
test('#245: configure_agent needs its exception: its schema without any description is over 1,200 characters', () => {
  const d = registeredTools().get('configure_agent')
  const skeleton = JSON.stringify({ name: d.name, description: '', inputSchema: stripDescriptions(d.inputSchema) }).length
  assert.ok(skeleton > TOOL_LIMIT, `skeleton ${skeleton}`)
  assert.ok(skeleton < TOOL_LIMIT_EXCEPTIONS.configure_agent)
})

test('#245: counter-intuitive input values keep their description on configure_agent and configure_chief', () => {
  const defs = registeredTools()
  for (const [name, fields] of Object.entries(FIELD_SEMANTICS)) {
    for (const [field, needle] of Object.entries(fields)) {
      const desc = defs.get(name).inputSchema.properties[field].description
      assert.ok(typeof desc === 'string' && desc.includes(needle), `${name}.${field}: ${desc}`)
    }
  }
  assert.match(defs.get('configure_agent').inputSchema.properties.quota_cooldown_minutes.description, /default 10080/)
  assert.match(defs.get('configure_chief').inputSchema.properties.quota_cooldown_minutes.description, /default 10080/)
  assert.match(defs.get('configure_agent').inputSchema.properties.model_cooldown_minutes.description, /default 60/)
  assert.match(defs.get('configure_chief').inputSchema.properties.model_cooldown_minutes.description, /default 60/)
})

test('#245: configure_chief says what it configures (binding, Charter, memory, concurrency)', () => {
  const desc = registeredTools().get('configure_chief').description
  for (const w of ['charter', 'memory', 'concurrency', 'binding']) assert.ok(desc.toLowerCase().includes(w), `configure_chief lacks ${w}: ${desc}`)
  assert.doesNotMatch(desc, /^Chief super-admin\.\s/)
})

test('#245: configure_chief keeps the model_configs ≤8 and builds 1-8 limits in its description', () => {
  const d = registeredTools().get('configure_chief')
  assert.ok(d.description.includes('≤8') && d.description.includes('1-8'), d.description)
  // they live in the main description because the two inputs carry none of their own
  assert.equal(d.inputSchema.properties.model_configs.description, undefined)
  assert.equal(d.inputSchema.properties.max_concurrent_builds.description, undefined)
})

test('#245 mutation: configure_chief shrunk back to a bare title is caught', () => {
  const defs = clone(registeredTools())
  defs.get('configure_chief').description = 'Chief super-admin. ≤8 model_configs; builds 1-8.'
  assert.deepEqual(surfaceProblems(defs), ['configure_chief: purpose lost charter', 'configure_chief: purpose lost memory', 'configure_chief: purpose lost concurrency', 'configure_chief: purpose lost binding'])
  defs.get('configure_chief').description = 'Chief super-admin: binding, Charter, memory, concurrency.'
  assert.deepEqual(surfaceProblems(defs), ['configure_chief: limit lost ≤8', 'configure_chief: limit lost 1-8'])
})

test('#245: acceptance_results says it is required on merge_build and complete_todo', () => {
  const defs = registeredTools()
  for (const name of ['merge_build', 'complete_todo']) {
    assert.match(defs.get(name).inputSchema.properties.acceptance_results.description, /^#192 required \(Chief, AUTO topic, checklist card\): each item once\./, name)
  }
})

test('#245: caller_topic_id and memory_token still ride on the same tools', () => {
  const defs = registeredTools()
  const withCaller = [...defs.values()].filter(d => d.inputSchema?.properties?.caller_topic_id).map(d => d.name).sort()
  assert.equal(withCaller.length, 16)
  for (const d of defs.values()) if (d.inputSchema?.properties?.todo_id) assert.ok(withCaller.includes(d.name), d.name)
  assert.ok(withCaller.includes('list_todos'))
  const withToken = [...defs.values()].filter(d => d.inputSchema?.properties?.memory_token).map(d => d.name).sort()
  assert.deepEqual(withToken, ['get_memory', 'get_system_config', 'list_memories', 'manage_memory'])
})

// Mutation self-check: each rule turns red when the surface breaks it.
test('#245 mutation: removing one scope sentence is caught', () => {
  const defs = clone(registeredTools())
  const d = defs.get('run_build')
  d.description = d.description.replace(BOARD_SCOPE, '').trim()
  assert.deepEqual(surfaceProblems(defs), ['run_build: no board scope sentence'])
})

test('#245 mutation: the scope sentence on a read-only tool is caught', () => {
  const defs = clone(registeredTools())
  defs.get('list_todos').description += ` ${BOARD_SCOPE}`
  assert.ok(surfaceProblems(defs).includes('list_todos: board scope sentence on a tool that is not an action tool'))
})

test('#245 mutation: a tool over its limit, and the total over 26,000, are caught', () => {
  const defs = clone(registeredTools())
  defs.get('list_projects').description += ' x'.repeat(600)
  assert.ok(surfaceProblems(defs).some(p => p.startsWith('list_projects: ') && p.endsWith('> 1200')))
  const big = clone(registeredTools())
  for (const d of big.values()) d.description += ' x'.repeat(20)
  assert.ok(surfaceProblems(big).some(p => p.startsWith('total: ')))
})

test('#245 mutation: a field description removed or its 0 = sentence lost is caught', () => {
  const defs = clone(registeredTools())
  delete defs.get('configure_agent').inputSchema.properties.quota_cooldown_minutes.description
  defs.get('configure_chief').inputSchema.properties.quota_cooldown_minutes.description = 'Default 10080.'
  assert.deepEqual(surfaceProblems(defs), ['configure_agent.quota_cooldown_minutes: no description', 'configure_chief.quota_cooldown_minutes: lost 0 = follow model_cooldown_minutes (not off)'])
})

test('#245 mutation: a lost refusal code or card marker is caught', () => {
  const defs = clone(registeredTools())
  const d = defs.get('manage_memory')
  d.description = d.description.replace('MEMORY_PROMOTE_REASON_TOO_LONG', 'REASON_LONG').replace('#242', '')
  d.inputSchema.properties.memory_token.description = d.inputSchema.properties.memory_token.description.replace('#242', '')
  assert.deepEqual(surfaceProblems(defs), ['manage_memory: lost #242', 'manage_memory: lost MEMORY_PROMOTE_REASON_TOO_LONG'])
})
