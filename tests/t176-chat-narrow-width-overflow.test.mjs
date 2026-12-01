import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Todo #176: text ran out of the chat bubbles when the chat column was dragged narrow.
// Measured in the real built page at 400 / 280 / 200 / 160 px (overflow scan of every element in the chat
// column). The causes, each locked below:
// - `.ot-md code { white-space: nowrap }` was only released inside p/li/td/th, so an identifier in a Markdown
//   heading never wrapped and pushed the whole stream sideways (stream scrollWidth 494 at a 400px column).
// - the progress notice button in the action bar (`.ot-progress-trace`) could not shrink below its text;
// - tool pills kept a 180px name, the thinking trigger, the streaming bar, the run banner and the status
//   line never wrapped; the composer tool row hid its own buttons and the context capsule behind overflow:hidden.
// - at 160px the Chief bubble had 58px for text, so a very narrow column hides the avatar column and paddings.
// These assertions read the real src/client/styles.css cascade for the exact selectors the chat uses.

const root = new URL('../', import.meta.url).pathname
const css = readFileSync(join(root, 'src/client/styles.css'), 'utf8')
const chatPane = readFileSync(join(root, 'src/client/components/ChatPane.jsx'), 'utf8')

// Top-level rules and the rules inside each at-rule block, in source order: [{ at, selectors, decls }].
function parseCss(text) {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  let i = 0
  const readBlock = (at) => {
    while (i < src.length) {
      const open = src.indexOf('{', i)
      const close = src.indexOf('}', i)
      if (close !== -1 && (open === -1 || close < open)) { i = close + 1; return }
      if (open === -1) { i = src.length; return }
      const head = src.slice(i, open).trim()
      i = open + 1
      if (head.startsWith('@')) {
        if (/^@(media|container|supports|layer)\b/.test(head)) { readBlock(head); continue }
        // keyframes / font-face etc.: skip the whole nested block.
        let depth = 1
        while (i < src.length && depth > 0) { if (src[i] === '{') depth++; else if (src[i] === '}') depth--; i++ }
        continue
      }
      const end = src.indexOf('}', i)
      const body = src.slice(i, end)
      i = end + 1
      const decls = {}
      for (const part of body.split(';')) {
        const c = part.indexOf(':')
        if (c === -1) continue
        decls[part.slice(0, c).trim()] = part.slice(c + 1).trim()
      }
      rules.push({ at, selectors: head.split(',').map(s => s.replace(/\s+/g, ' ').trim()), decls })
    }
  }
  readBlock('')
  return rules
}
const RULES = parseCss(css)

// Last value of `prop` for an exact selector among rules in the given at-rule context ('' = top level).
function decl(selector, prop, at = '') {
  let value
  for (const r of RULES) if (r.at === at && r.selectors.includes(selector) && prop in r.decls) value = r.decls[prop]
  return value
}
const has = (selector, prop, at = '') => decl(selector, prop, at) !== undefined

test('inline code in chat Markdown wraps everywhere, not only in p/li/td/th (headings were the stream-wide overflow)', () => {
  assert.notEqual(decl('.ot-md code', 'white-space'), 'nowrap', '`.ot-md code` must not be nowrap')
  assert.equal(decl('.ot-md code', 'white-space'), 'normal')
  assert.equal(decl('.ot-md code', 'overflow-wrap'), 'anywhere')
  // code blocks keep their own wrapping (pre-wrap from <pre>), see chat-code-block-wraps.test.mjs
  assert.equal(decl('.ot-md pre code', 'white-space'), 'inherit')
})

test('progress notice in the action bar shrinks and wraps inside the bubble', () => {
  assert.equal(decl('.ot-progress-trace', 'min-width'), '0')
  assert.equal(decl('.ot-progress-trace', 'max-width'), '100%')
  assert.equal(decl('.ot-progress-trace > span', 'min-width'), '0')
  assert.equal(decl('.ot-progress-trace > span', 'overflow-wrap'), 'anywhere')
  assert.equal(decl('.ot-msg-actionbar-left', 'min-width'), '0')
  assert.equal(decl('.ot-msg-actionbar-left', 'max-width'), '100%')
})

test('status line ends in a real ellipsis instead of running out of the bubble', () => {
  assert.equal(decl('.ot-msg-act-status', 'min-width'), '0')
  assert.equal(decl('.ot-msg-act-status', 'max-width'), '100%')
  assert.equal(decl('.ot-msg-act-status', 'text-overflow'), 'ellipsis')
})

test('tool pills shrink to the strip; the 180px name cap is only an upper bound', () => {
  assert.equal(decl('.ot-tool-pill', 'min-width'), '0')
  assert.equal(decl('.ot-tool-pill', 'max-width'), '100%')
  assert.equal(decl('.ot-tool-name', 'min-width'), '0', 'flex item min-width:auto kept the 180px name wider than the strip')
  assert.equal(decl('.ot-tool-name', 'text-overflow'), 'ellipsis')
  assert.equal(decl('.ot-tool-pill > svg', 'flex'), 'none')
})

test('thinking trigger, streaming bar and run banner wrap instead of overflowing', () => {
  assert.equal(decl('.ot-thinking-trigger', 'flex-wrap'), 'wrap')
  assert.equal(decl('.ot-thinking-left', 'min-width'), '0')
  assert.equal(decl('.ot-thinking-meta', 'min-width'), '0')
  // the meta group next to the label may shrink (it was an inline `flex: 'none'`)
  assert.match(chatPane, /gap: 6, flex: '0 1 auto', minWidth: 0 \}\}>\s*<span className="ot-thinking-meta">/)
  assert.equal(decl('.ot-streaming-bar', 'flex-wrap'), 'wrap')
  assert.equal(decl('.ot-streaming-bar', 'max-width'), '100%')
  assert.equal(decl('.ot-streaming-bar > span:not(.ot-pulse-dot)', 'min-width'), '0')
  assert.equal(decl('.ot-chief-run-banner', 'flex-wrap'), 'wrap')
  assert.equal(decl('.ot-chief-run-right', 'flex-wrap'), 'wrap')
  assert.equal(decl('.ot-chief-run-right', 'max-width'), '100%')
})

test('composer rows wrap and shrink instead of clipping their own buttons', () => {
  // #195: the tool row now carries AUTO and must stay on one line (user request: AUTO must not drop to another row).
  // It still does not clip its own buttons: the context capsule is the shrinking item (asserted next line) and the
  // icons / AUTO are flex: none, so the capsule gives up width first.
  assert.equal(decl('.ot-composer-tools', 'flex-wrap'), 'nowrap')
  assert.equal(decl('.ot-composer-tools .ot-auto-pill', 'flex'), 'none')
  assert.notEqual(decl('.ot-composer-tools .ot-ctx-capsule', 'flex'), 'none', 'the context capsule must be able to shrink')
  assert.equal(decl('.ot-composer-context', 'flex-wrap'), 'wrap')
  assert.equal(decl('.ot-chief-line', 'max-width'), '100%')
  assert.equal(decl('.ot-chief-line-name', 'min-width'), '0')
  assert.equal(decl('.ot-chief-line-name', 'text-overflow'), 'ellipsis')
})

test('attachment chips stay inside the bubble (relative cap on the chip, name ellipsizes)', () => {
  assert.equal(decl('.ot-msg-att-chip', 'max-width'), '100%')
  assert.equal(decl('.ot-msg-att-name', 'text-overflow'), 'ellipsis')
})

test('very narrow chat column: the column is a size container and gives the avatar/padding room back to the text', () => {
  assert.match(decl('.ot-chat', 'container') || '', /^ot-chat \/ inline-size$/)
  const AT = '@container ot-chat (max-width: 240px)'
  assert.ok(RULES.some(r => r.at === AT), `${AT} block exists`)
  assert.equal(decl('.ot-msg-chief-avatar', 'display', AT), 'none')
  assert.ok(has('.ot-msg-chief', 'padding', AT))
  assert.ok(has('.ot-chat-stream', 'padding-left', AT))
  assert.equal(decl('.ot-msg-att-size', 'display', AT), 'none')
  // never hide the problem: no overflow clipping and no smaller type inside the narrow block
  for (const r of RULES.filter(x => x.at === AT)) {
    for (const p of ['overflow', 'overflow-x', 'font-size']) assert.ok(!(p in r.decls), `${r.selectors.join(',')} sets ${p} in ${AT}`)
  }
})

test('the human bubble keeps its wrapping and its 86% cap at normal widths', () => {
  assert.equal(decl('.ot-msg-human', 'max-width'), '86%')
  assert.equal(decl('.ot-msg-human', 'word-break'), 'break-word')
  assert.equal(decl('.ot-msg-human', 'white-space'), 'pre-wrap')
})
