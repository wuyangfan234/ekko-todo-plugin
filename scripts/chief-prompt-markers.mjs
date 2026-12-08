#!/usr/bin/env node
/**
 * #246: semantic zero-loss check of a Chief prompt rewrite. Renders the Chief instructions of a base commit and of
 * the working tree on the same inputs (the #175 fixture in four scope/guard branches, each with a real-format
 * Chief memory token), pulls every marker out of each `## NAME` section — tool names, refusal/error codes, state
 * names, field names, key=value settings, backticked names — and asserts that every base marker is still in the
 * same section after the rewrite. A marker may change section only when MARKER_MOVES names the move; it must then
 * be in the target section; it may be re-worded only when MARKER_REWORDS names the new wording, which must then be
 * in the same section. A second pass checks the constant names of src/server/prompts.mjs (source level).
 *
 *   node scripts/chief-prompt-markers.mjs [--base <git-rev>] [--json]
 *
 * --base defaults to HEAD (working tree against the last commit). Exit 1 when a marker is lost.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { chiefPromptFixture, chiefFixtureToken, splitChiefSections } from './chief-prompt-report.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Words that name a card / gate / memory state; counted as markers when they appear as a whole word. */
export const STATE_WORDS = ['confirm', 'queued', 'building', 'review', 'approved', 'changes', 'failed', 'deliverable', 'question', 'pending', 'approve', 'reject', 'promote', 'merged', 'done', 'chief', 'human', 'deploy', 'plan', 'build']

/**
 * Markers that a rewrite moved on purpose (#246: the DATA table header repeated SCOPE's managing-topic rule; the
 * rule now lives in SCOPE only). `{ marker, from, to }`: in every variant where the base had it in `from`, the new
 * prompt must have it in `to`.
 */
export const MARKER_MOVES = [
  { marker: 'TODO_TOPIC_NOT_MANAGER', from: 'DATA', to: 'SCOPE' },
  { marker: 'list_todos', from: 'DATA', to: 'SCOPE' },
]

/**
 * Markers that a rewrite re-worded on purpose: `{ marker, section, now }` — the base marker may leave `section`
 * only when `now` (the new wording) is in that section of every variant that had the marker. #246: RECORD's
 * English "The host memory is a read-only reference" went; its 宿主记忆 line says 只读.
 */
export const MARKER_REWORDS = [
  { marker: 'read-only', section: 'RECORD', now: '宿主记忆（用户全局）→ 只读' },
]

const PATTERNS = [
  /`([^`\n]+)`/g, // backticked names
  /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, // CODES and CONSTANT_NAMES
  /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, // snake_case tool and field names
  /\b[a-z]+(?:-[a-z]+)+\b/g, // kebab-case names
  /\b[a-z]+[A-Z][A-Za-z0-9]*\b/g, // camelCase field names
  /\b[a-zA-Z_]+[=:]"?[A-Za-z0-9_/.-]+"?/g, // key=value / key:"value"
  /\b[a-z]+\/[a-z]+\b/g, // state pairs (review/approved, chief/question)
]

/** Marker → count in `text`. */
export function extractMarkers(text) {
  const out = new Map()
  const add = m => out.set(m, (out.get(m) || 0) + 1)
  for (const re of PATTERNS) for (const m of String(text).matchAll(re)) add(m[1] ?? m[0])
  for (const w of STATE_WORDS) {
    const n = (String(text).match(new RegExp(`(?<![A-Za-z_/-])${w}(?![A-Za-z_-])`, 'g')) || []).length
    if (n) out.set(`state:${w}`, n)
  }
  return out
}

/** Per-section markers of a rendered prompt: Map(section → Map(marker → count)). */
export function sectionMarkers(text) {
  return new Map(splitChiefSections(text).map(s => [s.name, extractMarkers(s.text)]))
}

/**
 * Compares base and new renders of the same variants. Returns { rows, lost }: rows = one per (variant, section,
 * marker) of the base with { before, after, movedTo? }; lost = rows whose marker is gone from its section.
 */
export function compareRenders(base, next, moves = MARKER_MOVES, rewords = MARKER_REWORDS) {
  const rows = []
  for (const [variant, baseText] of Object.entries(base)) {
    const b = sectionMarkers(baseText)
    const n = sectionMarkers(next[variant] || '')
    for (const [section, markers] of b) {
      for (const [marker, before] of markers) {
        const after = n.get(section)?.get(marker) || 0
        const move = moves.find(m => m.marker === marker && m.from === section)
        const row = { variant, section, marker, before, after }
        if (move) {
          row.movedTo = move.to
          row.afterInTarget = n.get(move.to)?.get(marker) || 0
        }
        const reword = rewords.find(m => m.marker === marker && m.section === section)
        if (reword && !after) {
          row.rewordedAs = reword.now
          row.rewordFound = splitChiefSections(next[variant] || '').some(s => s.name === section && s.text.includes(reword.now))
        }
        rows.push(row)
      }
    }
  }
  const lost = rows.filter(r => (r.movedTo ? r.after + r.afterInTarget : r.after) === 0 && !r.rewordFound)
  return { rows, lost }
}

/** CONSTANT_NAMES of a source file (prompts.mjs): Map(name → count). */
export function sourceConstants(src) {
  const out = new Map()
  for (const m of String(src).matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) out.set(m[0], (out.get(m[0]) || 0) + 1)
  return out
}

/** The variants rendered for the comparison, each with a real-format Chief token (mat.<topicId>.<32hex>). */
export function markerVariants() {
  const f = chiefPromptFixture()
  const token = chiefFixtureToken(f.topic.id)
  const unbound = { ...f.topic, projectId: '' }
  return {
    owned: { ...f, memoryToken: token },
    firstCardBinds: { ...f, topic: unbound, firstCardBinds: true, memoryToken: token },
    unbound: { ...f, topic: unbound, firstCardBinds: false, memoryToken: token },
    looseGuard: { ...f, settings: { chiefStrictOrchestration: false, chiefAuthority: {} }, memoryToken: token },
  }
}

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 })

/** Imports prompts.mjs of `rev` (with its two siblings) from a temp copy. */
async function promptsAt(rev) {
  const dir = mkdtempSync(join(tmpdir(), 'ekko-246-markers-'))
  try {
    mkdirSync(join(dir, 'src', 'server'), { recursive: true })
    mkdirSync(join(dir, 'src', 'shared'), { recursive: true })
    const src = {}
    for (const rel of ['src/server/prompts.mjs', 'src/server/memory-token.mjs', 'src/shared/chief-guard.mjs']) {
      src[rel] = git('show', `${rev}:${rel}`)
      writeFileSync(join(dir, rel), src[rel])
    }
    const mod = await import(pathToFileURL(join(dir, 'src/server/prompts.mjs')).href)
    return { mod, source: src['src/server/prompts.mjs'] }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

async function main() {
  const argv = process.argv.slice(2)
  const base = argv.includes('--base') ? argv[argv.indexOf('--base') + 1] : 'HEAD'
  const json = argv.includes('--json')
  const baseSha = git('rev-parse', base).trim()
  const old = await promptsAt(baseSha)
  const cur = await import(pathToFileURL(join(ROOT, 'src/server/prompts.mjs')).href)
  const variants = markerVariants()
  const render = mod => Object.fromEntries(Object.entries(variants).map(([k, v]) => [k, mod.buildChiefInstructions(v)]))
  const { rows, lost } = compareRenders(render(old.mod), render(cur))

  const curSource = readFileSync(join(ROOT, 'src/server/prompts.mjs'), 'utf8')
  const oldConst = sourceConstants(old.source)
  const newConst = sourceConstants(curSource)
  const constRows = [...oldConst].map(([name, before]) => ({ name, before, after: newConst.get(name) || 0 }))
  const constLost = constRows.filter(r => r.after === 0)

  // One line per distinct (section, marker), counts summed over the variants.
  const agg = new Map()
  for (const r of rows) {
    const key = `${r.section}\t${r.marker}`
    const a = agg.get(key) || { section: r.section, marker: r.marker, before: 0, after: 0, movedTo: r.movedTo, afterInTarget: 0, rewordedAs: r.rewordedAs }
    a.before += r.before
    a.after += r.after
    a.afterInTarget += r.afterInTarget || 0
    agg.set(key, a)
  }
  const distinct = new Set(rows.map(r => r.marker))
  const summary = {
    base: baseSha, variants: Object.keys(variants), markers: distinct.size, sectionMarkers: agg.size,
    rows: rows.length, lost: lost.length, constants: constRows.length, constantsLost: constLost.length,
  }
  if (json) {
    console.log(JSON.stringify({ summary, markers: [...agg.values()], lost, constants: constRows, constantsLost: constLost }, null, 2))
  } else {
    console.log(`base ${baseSha}  variants ${summary.variants.join(',')}`)
    console.log('section   marker                                           before→after')
    for (const a of [...agg.values()].sort((x, y) => x.section.localeCompare(y.section) || x.marker.localeCompare(y.marker))) {
      const tail = a.movedTo ? `  (moved → ${a.movedTo}: ${a.afterInTarget})` : a.rewordedAs ? `  (reworded → 「${a.rewordedAs}」)` : ''
      console.log(`${a.section.padEnd(9)} ${a.marker.slice(0, 48).padEnd(48)} ${String(a.before).padStart(3)}→${String(a.after).padEnd(3)}${tail}`)
    }
    console.log('\nsource constants of src/server/prompts.mjs (before→after):')
    console.log(constRows.map(r => `${r.name} ${r.before}→${r.after}`).join(', '))
    console.log(`\nmarkers: ${summary.markers} distinct, ${summary.sectionMarkers} (section, marker) pairs, ${summary.rows} (variant, section, marker) rows; constants: ${summary.constants}`)
    console.log(`lost: ${lost.length} prompt markers, ${constLost.length} constants`)
    for (const r of lost) console.log(`LOST ${r.variant}/${r.section}: ${r.marker}`)
    for (const r of constLost) console.log(`LOST constant: ${r.name}`)
  }
  if (lost.length || constLost.length) process.exitCode = 1
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await main()
