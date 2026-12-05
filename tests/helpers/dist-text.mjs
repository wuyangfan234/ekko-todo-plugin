// Todo #218: the one way tests read the text of a built bundle.
//
// esbuild writes every non-ASCII character of dist/client.mjs and dist/server.mjs as a `\uXXXX` escape, so
// `readFileSync('dist/client.mjs').includes('中文')` is always false: a "the bundle no longer has X" check passes
// on any bundle and a "the bundle has X" check can never pass. Compare Chinese (or any non-ASCII) text against
// readBundleText() instead. ASCII-only needles (tool names, test ids, CSS) can use either form.
//
// Decoding follows JavaScript string-literal rules for the sequences that matter here:
//   \uXXXX        -> that UTF-16 code unit; a high surrogate followed by \uDC00-\uDFFF becomes one character
//   \u{X…}        -> that code point
//   \\            -> one backslash, so `\\u0041` stays the six characters `\u0041` and is not decoded
// Every other character, and every other escape (\n, \", \x41 …), is kept as it is in the file.
import { readFileSync } from 'node:fs'

const root = new URL('../../', import.meta.url)
const TOKEN = /\\(?:\\|u([0-9a-fA-F]{4})|u\{([0-9a-fA-F]{1,6})\})/g

export function unescapeBundleText (s) {
  const text = String(s)
  let out = ''
  let last = 0
  let pendingHigh = -1 // a high surrogate waiting for its low half
  const flushHigh = () => { if (pendingHigh >= 0) { out += String.fromCharCode(pendingHigh); pendingHigh = -1 } }
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > last) { flushHigh(); out += text.slice(last, m.index) }
    last = m.index + m[0].length
    if (m[1] !== undefined) {
      const unit = parseInt(m[1], 16)
      if (pendingHigh >= 0 && unit >= 0xdc00 && unit <= 0xdfff) {
        out += String.fromCodePoint(0x10000 + ((pendingHigh - 0xd800) << 10) + (unit - 0xdc00))
        pendingHigh = -1
      } else {
        flushHigh()
        if (unit >= 0xd800 && unit <= 0xdbff) pendingHigh = unit
        else out += String.fromCharCode(unit)
      }
    } else if (m[2] !== undefined) {
      flushHigh()
      const cp = parseInt(m[2], 16)
      out += cp <= 0x10ffff ? String.fromCodePoint(cp) : m[0]
    } else {
      flushHigh()
      out += '\\'
    }
  }
  flushHigh()
  return out + text.slice(last)
}

// relPath is relative to the package root, e.g. 'dist/client.mjs'.
export function readBundleText (relPath) {
  return unescapeBundleText(readFileSync(new URL(relPath, root), 'utf8'))
}
