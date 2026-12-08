// Todo #244: docs/INFINITE-MODE.md is the overview of the skill / memory / token / promotion mechanisms. These
// checks keep it from drifting away from the repository:
//   - the doc exists, is not empty and names the key mechanisms;
//   - every docs/*.md, src/**/*.mjs, scripts/*.mjs and tests/*.mjs path it mentions exists (a renamed or deleted
//     file turns this red instead of leaving the doc silently wrong);
//   - every row of its 「引用索引」 table names a symbol that still appears in the file it points at (line numbers
//     there are a snapshot and are not compared, so unrelated edits that shift lines do not break this);
//   - AGENTS.md points at the doc and stays small enough for the review prompt (AGENTS.md is quoted there, 2400
//     characters at most).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DOC = 'docs/INFINITE-MODE.md'
const read = rel => readFileSync(join(ROOT, rel), 'utf8')

const KEYWORDS = ['SKILL_WRITE_RULE', 'formatMemoryIndex', 'MEMORY_CALLER_UNVERIFIED', 'rotate_token', 'memory_token', 'pending', 'CHIEF_HARD_BUDGETS', 'AGENTS.md']

const PATH_RE = /\b(?:docs\/[\w.-]+\.md|(?:src|scripts|tests)\/[\w./-]+\.mjs)\b/g
const INDEX_ROW_RE = /^\|\s*`([^`]+)`\s*\|\s*`([^`:]+):\d+`\s*\|/

/** Repository paths mentioned in `text` that do not exist under `root`. */
export function missingPaths(text, root = ROOT) {
  const paths = [...new Set(String(text).match(PATH_RE) || [])]
  return { paths, missing: paths.filter(p => !existsSync(join(root, p))) }
}

/** Rows of the 「引用索引」 table whose symbol no longer appears in the file they name (or whose file is gone). */
export function staleIndexRows(text, root = ROOT) {
  const rows = String(text).split('\n').map(line => INDEX_ROW_RE.exec(line)).filter(Boolean).map(m => ({ symbol: m[1], file: m[2] }))
  const stale = rows.filter(({ symbol, file }) => {
    const p = join(root, file)
    return !existsSync(p) || !readFileSync(p, 'utf8').includes(symbol)
  })
  return { rows, stale }
}

test('#244 docs/INFINITE-MODE.md exists, is not empty and names the key mechanisms', () => {
  assert.ok(existsSync(join(ROOT, DOC)), `${DOC} missing`)
  const doc = read(DOC)
  assert.ok(doc.trim().length > 1000, `${DOC} is (nearly) empty`)
  for (const k of KEYWORDS) assert.ok(doc.includes(k), `${DOC} does not mention ${k}`)
  for (const layer of ['技能层', '记忆层', '令牌层', '晋级层', '预算层', '回滚与开关']) assert.ok(doc.includes(layer), `${DOC} has no section for ${layer}`)
})

test('#244 every repository path the doc mentions exists', () => {
  const { paths, missing } = missingPaths(read(DOC))
  assert.ok(paths.length >= 10, `expected the doc to reference files, found ${paths.length}`)
  for (const p of ['docs/CONTRACTS.md', 'docs/FIELD_REFERENCE.md', 'docs/CAPABILITY-PROMOTION.md', 'src/server/prompts.mjs', 'src/server/mcp-tools.mjs']) {
    assert.ok(paths.includes(p), `doc should point at ${p}`)
  }
  assert.deepEqual(missing, [], `paths in ${DOC} that do not exist: ${missing.join(', ')}`)
})

test('#244 the path check turns red on a path that does not exist', () => {
  const { missing } = missingPaths('see docs/CONTRACTS.md and docs/NO-SUCH-FILE.md, src/server/no-such-module.mjs')
  assert.deepEqual(missing, ['docs/NO-SUCH-FILE.md', 'src/server/no-such-module.mjs'])
})

test('#244 every symbol in the reference index still appears in its file', () => {
  const { rows, stale } = staleIndexRows(read(DOC))
  assert.ok(rows.length >= 15, `expected the reference index to have rows, found ${rows.length}`)
  for (const k of ['SKILL_WRITE_RULE', 'formatMemoryIndex', 'MEMORY_CALLER_UNVERIFIED', 'CHIEF_HARD_BUDGETS']) {
    assert.ok(rows.some(r => r.symbol === k), `reference index has no row for ${k}`)
  }
  assert.deepEqual(stale, [], `reference index rows that no longer hold: ${stale.map(r => `${r.symbol} @ ${r.file}`).join(', ')}`)
})

test('#244 the index check turns red on a renamed symbol or a missing file', () => {
  const fake = [
    '| `SKILL_WRITE_RULE` | `src/server/prompts.mjs:1` | x |',
    '| `noSuchSymbolAnywhere` | `src/server/prompts.mjs:1` | x |',
    '| `SKILL_WRITE_RULE` | `src/server/gone.mjs:1` | x |',
  ].join('\n')
  const { rows, stale } = staleIndexRows(fake)
  assert.equal(rows.length, 3)
  assert.deepEqual(stale.map(r => `${r.symbol}@${r.file}`), ['noSuchSymbolAnywhere@src/server/prompts.mjs', 'SKILL_WRITE_RULE@src/server/gone.mjs'])
})

test('#244 AGENTS.md points at the doc and stays within budget', () => {
  const agents = read('AGENTS.md')
  const line = agents.split('\n').find(l => l.includes(DOC))
  assert.ok(line, `AGENTS.md has no pointer to ${DOC}`)
  assert.ok([...line].length <= 80, `pointer line is ${[...line].length} characters (≤80)`)
  assert.ok(Buffer.byteLength(agents, 'utf8') <= 1500, `AGENTS.md is ${Buffer.byteLength(agents, 'utf8')} bytes (≤1500)`)
})

test('#244 CONTRACTS.md indexes the doc', () => {
  assert.ok(read('docs/CONTRACTS.md').includes(DOC), `docs/CONTRACTS.md does not point at ${DOC}`)
})

test('#244 the doc carries no real memory token', () => {
  assert.doesNotMatch(read(DOC), /\bm(?:at|ct|rt)\.[A-Za-z0-9_-]{1,120}\.[0-9a-f]{32}\b/)
})
