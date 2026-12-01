// #193: the Studio host refuses to load the plugin when a registered tool / action inputSchema uses a JSON
// Schema keyword it does not support (HTTP 400 `Unsupported schema keyword: minItems`, code PLUGIN_INVALID,
// on POST /api/studio/plugins/ekko-todo/development). harness:check did not see it, so #192 was merged and could
// not be deployed. This gate walks every schema the plugin hands to the host and fails, naming the tool and the
// path, on any keyword outside the host whitelist.
//
// Whitelist source (read 2026-11-30): the schema check `_5` in
// /opt/homebrew/lib/node_modules/hermes-web-ui/dist/server/index.js, called from tools.register(n) and
// actions.register(n) on n.inputSchema, and on the manifest configSchema. It recurses into `properties` values and
// `items`, requires `type` in the list below on every node and an object root. Update both lists only from the host
// implementation, never to let a schema through.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as mcpTools from '../src/server/mcp-tools.mjs'

const HOST_SCHEMA_KEYWORDS = new Set([
  'type', 'title', 'description', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'default',
  'minimum', 'maximum', 'minLength', 'maxLength', 'maxItems', 'secret',
])
const HOST_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

/** Problems of one schema, as `<path>: <problem>` strings ([] when the host would accept the keywords). */
function hostSchemaProblems(schema, path = '$') {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return [`${path}: not a schema object`]
  const out = []
  for (const key of Object.keys(schema)) {
    if (!HOST_SCHEMA_KEYWORDS.has(key)) out.push(`${path}.${key}: unsupported schema keyword`)
  }
  if (!HOST_SCHEMA_TYPES.has(schema.type)) out.push(`${path}.type: unsupported type ${JSON.stringify(schema.type)}`)
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    out.push(`${path}.additionalProperties: must be a boolean`)
  }
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [name, sub] of Object.entries(schema.properties)) out.push(...hostSchemaProblems(sub, `${path}.properties.${name}`))
  }
  if (schema.items !== undefined) out.push(...hostSchemaProblems(schema.items, `${path}.items`))
  return out
}

function registeredTools() {
  const tools = new Map()
  mcpTools.registerMcpTools(
    { extensions: { tools: { register(def) { tools.set(def.name, def); return () => {} } } } },
    { db: { getSettings: () => ({}), getTodo: () => null }, orchestrator: {} },
  )
  return tools
}

function problemsOfTools(tools) {
  const out = []
  for (const [name, def] of tools) {
    if (def.inputSchema?.type !== 'object') out.push(`${name}: $.type: root schema must be an object`)
    for (const p of hostSchemaProblems(def.inputSchema)) out.push(`${name}: ${p}`)
  }
  return out
}

test('#193 every registered tool inputSchema uses only keywords the host accepts', () => {
  const tools = registeredTools()
  const contract = JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8'))
  // The registered tools are the ones declared in the contract, so the walk covers every declared tool.
  assert.deepEqual([...tools.keys()].sort(), Object.keys(contract.tools).sort())
  assert.deepEqual(problemsOfTools(tools), [])
})

test('#193 every schema declared in contracts/plugin.json uses only keywords the host accepts', () => {
  const contract = JSON.parse(readFileSync(new URL('../contracts/plugin.json', import.meta.url), 'utf8'))
  const out = []
  for (const [name, schema] of Object.entries(contract.models || {})) {
    for (const p of hostSchemaProblems(schema)) out.push(`models.${name}: ${p}`)
  }
  assert.deepEqual(out, [])
})

test('#193 the manifest configSchema (when present) uses only keywords the host accepts', () => {
  const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))
  if (manifest.configSchema === undefined) return
  assert.deepEqual(hostSchemaProblems(manifest.configSchema), [])
})

test('#193 the built server bundle carries no JSON Schema keyword the host refuses', () => {
  // Covers schemas registered outside mcp-tools.mjs too (actions in src/server/index.mjs). Only names that are
  // JSON-Schema-specific are scanned, so ordinary code cannot match.
  const bundle = readFileSync(new URL('../dist/server.mjs', import.meta.url), 'utf8')
  const hits = bundle.match(/\b(minItems|minProperties|maxProperties|uniqueItems|patternProperties|exclusiveMinimum|exclusiveMaximum|oneOf|anyOf|allOf)\s*:/g) || []
  assert.deepEqual(hits, [])
})

test('#193 self-check: the gate turns red on minItems, oneOf, $ref and minProperties and names tool and path', () => {
  const tools = registeredTools()
  const create = tools.get('create_todo')
  const broken = structuredClone({ inputSchema: create.inputSchema })
  broken.inputSchema.properties.acceptance.minItems = 1
  broken.inputSchema.oneOf = []
  broken.inputSchema.properties.title.$ref = '#/x'
  broken.inputSchema.properties.acceptance.items.minProperties = 1
  assert.deepEqual(problemsOfTools(new Map([['create_todo', { ...create, ...broken }]])), [
    'create_todo: $.oneOf: unsupported schema keyword',
    'create_todo: $.properties.title.$ref: unsupported schema keyword',
    'create_todo: $.properties.acceptance.minItems: unsupported schema keyword',
    'create_todo: $.properties.acceptance.items.minProperties: unsupported schema keyword',
  ])
  assert.deepEqual(hostSchemaProblems({ type: 'object', additionalProperties: {} }), ['$.additionalProperties: must be a boolean'])
})

test('#193 create_todo refuses an empty acceptance list (the "at least 1 item" rule moved from the schema to the server)', async () => {
  let created = 0
  const tools = new Map()
  mcpTools.registerMcpTools(
    { extensions: { tools: { register(def) { tools.set(def.name, def); return () => {} } } } },
    { db: { getSettings: () => ({}), getTodo: () => null }, orchestrator: { async createTodo() { created++; throw new Error('not reached') } } },
  )
  const run = { identity: { userId: 1, profile: 'default' } }
  for (const acceptance of [[], ['   ', '']]) {
    const res = await tools.get('create_todo').execute({ project_id: 'p', title: 't', acceptance }, run)
    assert.deepEqual([res.ok, res.error], [false, 'ACCEPTANCE_INVALID'])
  }
  assert.equal(created, 0, 'no card is created')
  // Still refused as before: a list that is not an array of strings.
  await assert.rejects(tools.get('create_todo').execute({ project_id: 'p', title: 't', acceptance: 'x' }, run))
  assert.equal(created, 0)
})
