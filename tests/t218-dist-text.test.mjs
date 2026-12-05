// Todo #218: text checks against the built bundles must decode \uXXXX first.
//
// esbuild stores every non-ASCII character of dist/*.mjs as \uXXXX, so `raw.includes('中文')` is always false and a
// "the bundle no longer has X" check passes on any bundle (t217 ③ did, on the pre-#217 bundle too). This file
//   1. tests tests/helpers/dist-text.mjs (surrogate pairs, an escaped backslash before `u`, \u{…});
//   2. guards the test sources: a comparison against a raw bundle whose line carries non-ASCII text, or a
//      hand-written \uXXXX decoder, is refused. Exempt one line with `// dist-unicode-ok: <reason>`.
// Limitation of 2: the scan reads lines; a needle defined on another line (a list in a variable) is only caught
// when the comparing line itself carries non-ASCII (a message such as `has no 「${b}」` does).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unescapeBundleText, readBundleText } from './helpers/dist-text.mjs'

const testsDir = fileURLToPath(new URL('.', import.meta.url))
const BS = '\\'

// ── 1. the helper ────────────────────────────────────────────────────────────────────────────────────

test('#218 unescapeBundleText decodes \\uXXXX, keeps plain text and other escapes', () => {
  assert.equal(unescapeBundleText(`${BS}u8fd9${BS}u4e48${BS}u4e45`), '这么久')
  assert.equal(unescapeBundleText(`a${BS}u4E2Db`), 'a中b', 'upper-case hex')
  assert.equal(unescapeBundleText(`x ${BS}n ${BS}" ${BS}x41 y`), `x ${BS}n ${BS}" ${BS}x41 y`, 'other escapes stay as written')
  assert.equal(unescapeBundleText('纯文本 plain'), '纯文本 plain')
  assert.equal(unescapeBundleText(`${BS}u{1F600}!`), '😀!', '\\u{…} code point escape')
})

test('#218 a surrogate pair becomes one character, not two halves', () => {
  const out = unescapeBundleText(`<${BS}uD83D${BS}uDE00>`)
  assert.equal(out, '<😀>')
  assert.equal([...out].length, 3, 'one code point between the brackets')
  assert.equal(out.codePointAt(1), 0x1f600)
  assert.equal(unescapeBundleText(`${BS}ud83d${BS}ude00`), '😀', 'lower-case pair')
  // A lone half stays a lone code unit; it does not swallow the next character.
  assert.equal(unescapeBundleText(`${BS}uD83Dz`), '\uD83Dz')
  assert.equal(unescapeBundleText(`${BS}uDE00${BS}uD83D`), '\uDE00\uD83D', 'low then high is not a pair')
})

test('#218 an escaped backslash before u is kept: \\\\u0041 decodes to the literal \\u0041', () => {
  assert.equal(unescapeBundleText(`${BS}${BS}u0041`), `${BS}u0041`)
  assert.equal(unescapeBundleText(`${BS}${BS}u00C0-${BS}${BS}u00D6`), `${BS}u00C0-${BS}u00D6`, 'as in a regex source in dist/client.mjs')
  assert.equal(unescapeBundleText(`${BS}${BS}${BS}u4e2d`), `${BS}中`, 'escaped backslash, then a real escape')
})

test('#218 readBundleText reads a bundle from the package root and decodes it', () => {
  const raw = readFileSync(new URL('../dist/server.mjs', import.meta.url), 'utf8')
  const text = readBundleText('dist/server.mjs')
  assert.equal(raw.includes('看板'), false, 'the raw bundle stores Chinese escaped (why the helper exists)')
  assert.equal(text.includes('看板'), true)
  assert.equal(text, unescapeBundleText(raw))
  assert.ok(readBundleText('dist/client.mjs').includes('即改即存'))
})

// ── 2. the guard over the test sources ───────────────────────────────────────────────────────────────

const EXEMPT = /\/\/\s*dist-unicode-ok:\s*\S/
const NON_ASCII = /[^\x00-\x7f]/
// A variable that holds a bundle read from disk (a read call naming the bundle), not one that only mentions its path.
const RAW_BUNDLE_DECL = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^\n]*\b(?:read[\w$]*|readFileSync)\s*\([^\n]*\bdist\/(?:client|server)\.mjs/
const COMPARE = v => new RegExp(`\\b${v}\\s*\\.\\s*(?:includes|indexOf|lastIndexOf|match|matchAll|split|search|startsWith|endsWith)\\s*\\(|assert\\.(?:match|doesNotMatch)\\(\\s*${v}\\b|\\.(?:test|exec)\\(\\s*${v}\\s*\\)`)
const INLINE = /\bdist\/(?:client|server)\.mjs['"`]\s*\)\s*\)?\s*\.\s*(?:includes|indexOf|match|split|search)\s*\(/
const HAND_DECODER = /\\\\u(?:\(\[0-9a-fA-F\]|\$\{)/

function scanTestSource (source) {
  const hits = []
  const lines = source.split('\n')
  const rawVars = new Set()
  for (const line of lines) {
    const m = RAW_BUNDLE_DECL.exec(line)
    if (m && !line.includes('readBundleText')) rawVars.add(m[1])
  }
  lines.forEach((line, i) => {
    if (EXEMPT.test(line)) return
    if (HAND_DECODER.test(line)) hits.push({ line: i + 1, why: 'hand-written \\uXXXX decoding: use tests/helpers/dist-text.mjs' })
    if (!NON_ASCII.test(line)) return
    const raw = [...rawVars].some(v => COMPARE(v).test(line)) || (INLINE.test(line) && !line.includes('readBundleText'))
    if (raw) hits.push({ line: i + 1, why: 'non-ASCII text compared against a raw dist bundle: use readBundleText()' })
  })
  return hits
}

test('#218 guard: the scan catches the old t217 form and a hand-written decoder, and honours the exemption', () => {
  const oldT217 = [
    "  const bundle = read('dist/client.mjs')",
    '  for (const b of banned) assert.ok(!bundle.includes(b), `dist/client.mjs has no 「${b}」`)',
  ].join('\n')
  assert.deepEqual(scanTestSource(oldT217).map(h => h.line), [2])
  assert.deepEqual(scanTestSource("  const dist = read('../dist/client.mjs')\n  assert.ok(dist.includes('展开编辑'))").map(h => h.line), [2])
  assert.deepEqual(scanTestSource("  assert.ok(read('dist/server.mjs').includes('看板'))").map(h => h.line), [1], 'inline read')
  assert.deepEqual(scanTestSource("  const server = read('dist/server.mjs')\n  assert.match(server, /看板/)").map(h => h.line), [2], 'assert.match')
  assert.deepEqual(scanTestSource("  const decoded = dist.replace(/\\\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))").length, 1, 'naive decoder')
  assert.deepEqual(scanTestSource("  const esc = text => [...text].map(c => `\\\\u${c.charCodeAt(0).toString(16)}`)").length, 1, 'escaping the needle')
  // Not hits: the helper, ASCII needles, and an exempted line.
  assert.deepEqual(scanTestSource("  const bundle = readBundleText('dist/client.mjs')\n  assert.ok(!bundle.includes('这么久'))"), [])
  assert.deepEqual(scanTestSource("  const bundle = read('dist/server.mjs')\n  assert.ok(bundle.includes('set_topic_project'))"), [])
  assert.deepEqual(scanTestSource("  const bundle = read('dist/client.mjs')\n  assert.ok(bundle.includes('ⓘ')) // dist-unicode-ok: raw character emitted unescaped"), [])
})

test('#218 guard: no test compares non-ASCII text against a raw dist bundle or decodes \\uXXXX by hand', () => {
  const files = []
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (name.endsWith('.mjs')) files.push(p)
    }
  }
  walk(testsDir)
  const self = fileURLToPath(import.meta.url)
  const helper = fileURLToPath(new URL('./helpers/dist-text.mjs', import.meta.url))
  const hits = []
  for (const f of files) {
    if (f === self || f === helper) continue
    for (const h of scanTestSource(readFileSync(f, 'utf8'))) hits.push(`tests/${relative(testsDir, f)}:${h.line} ${h.why}`)
  }
  assert.ok(files.length > 100, `scanned ${files.length} test files`)
  assert.deepEqual(hits, [])
})
