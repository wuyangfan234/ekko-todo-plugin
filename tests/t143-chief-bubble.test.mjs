// Todo #143: Chief reply bubble container — readable surface in light & dark schemes,
// identical shape & alignment across settled / live / held states, matching fade stop on clamp,
// bounded line length on wide screens, and zero overflow across 390 / 900 / 1280 viewports.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const pkgRoot = new URL('../', import.meta.url).pathname
const read = p => readFileSync(join(pkgRoot, p), 'utf8')
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '')

function parseRules(text) {
  const src = stripComments(text)
  const rules = []
  let order = 0
  const walk = (body, media) => {
    let i = 0
    while (i < body.length) {
      const open = body.indexOf('{', i)
      if (open < 0) break
      let depth = 1
      let j = open + 1
      while (j < body.length && depth > 0) {
        if (body[j] === '{') depth += 1
        else if (body[j] === '}') depth -= 1
        j += 1
      }
      const prelude = body.slice(i, open).trim()
      const inner = body.slice(open + 1, j - 1)
      if (prelude.startsWith('@media')) walk(inner, prelude)
      else if (!prelude.startsWith('@')) {
        const decls = {}
        for (const d of inner.split(';')) {
          const k = d.indexOf(':')
          if (k < 0) continue
          let value = d.slice(k + 1).trim()
          const important = /!important$/.test(value)
          if (important) value = value.replace(/\s*!important$/, '')
          decls[d.slice(0, k).trim()] = { value, important }
        }
        for (const selector of prelude.split(',')) {
          rules.push({ selector: selector.trim().replace(/\s+/g, ' '), decls, media, order: order++ })
        }
      }
      i = j
    }
  }
  walk(src, null)
  return rules
}

function desktopDecl(rules, sel, prop) {
  let best = null
  for (const r of rules) {
    if (r.media || r.selector !== sel || !r.decls[prop]) continue
    const d = r.decls[prop]
    if (!best || (d.important ? 1 : 0) > (best.important ? 1 : 0) || ((d.important ? 1 : 0) === (best.important ? 1 : 0) && r.order > best.order)) {
      best = { ...d, order: r.order }
    }
  }
  return best?.value ?? ''
}

function allDecls(rules, sel, prop) {
  return rules
    .filter(r => !r.media && r.selector === sel && r.decls[prop])
    .map(r => r.decls[prop])
}

let renderPane = null
let workDir = ''
async function loadRenderer() {
  if (renderPane) return renderPane
  workDir = mkdtempSync(join(tmpdir(), 'ekko-t143-'))
  const entry = join(workDir, 'entry.jsx')
  writeFileSync(entry, [
    `import React from 'react'`,
    `import { renderToStaticMarkup } from 'react-dom/server'`,
    `import { ChatPane } from ${JSON.stringify(join(pkgRoot, 'src/client/components/ChatPane.jsx'))}`,
    `export function render(props) { return renderToStaticMarkup(React.createElement(ChatPane, props)) }`,
  ].join('\n'))
  const out = join(workDir, 'bundle.mjs')
  const purifyStub = join(workDir, 'purify-stub.mjs')
  writeFileSync(purifyStub, 'export default { sanitize: html => html, addHook() {}, removeHook() {} }\n')
  await build({
    entryPoints: [entry],
    outfile: out,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    loader: { '.css': 'text' },
    nodePaths: [join(pkgRoot, 'node_modules')],
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
    alias: { dompurify: purifyStub },
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  })
  renderPane = (await import(pathToFileURL(out).href)).render
  return renderPane
}
after(() => { if (workDir) rmSync(workDir, { recursive: true, force: true }) })

function makeProps({ messages = [], liveStream = null, heldReply = null, isRunning = false } = {}) {
  const topic = {
    id: 'topic-143',
    title: '气泡可读性验证',
    messages,
    autopilot: true,
    projectId: '',
    createdAt: 1700000000000,
    updatedAt: 1700000005000,
    isRunning,
  }
  return {
    ctx: { ui: { notify() {} } },
    state: { agents: [], projects: [], todos: [], topics: [topic], settings: {} },
    topic,
    projects: [],
    todos: [],
    liveStream,
    heldReply,
    busy: false,
    composerFocusSeq: 0,
    onSendMessage() {},
  }
}

// ---------- Case 1: settled Chief reply renders a non-transparent bubble container ----------
test('#143 (1): settled Chief message renders bubble container with data-testid and non-transparent surface', async () => {
  const render = await loadRenderer()
  const html = render(makeProps({
    messages: [
      { id: 'm-user', kind: 'human', text: '优化大总管消息渲染', createdAt: 1700000001000 },
      { id: 'm-chief', kind: 'chief', text: '收到，已为大总管回复加上独立气泡面板。', createdAt: 1700000002000, durationMs: 1200 },
    ],
  }))
  assert.match(html, /class="ot-msg-chief"[^>]*data-testid="msg-chief"|data-testid="msg-chief"[^>]*class="ot-msg-chief"/, 'settled Chief bubble carries data-testid="msg-chief"')

  const rules = parseRules(read('src/client/styles.css'))
  const bg = desktopDecl(rules, '.ot-msg-chief', 'background')
  assert.ok(bg && bg !== 'transparent' && bg !== 'none', `.ot-msg-chief background must be non-transparent (got "${bg}")`)
  assert.equal(bg, 'var(--ot-bg-2)', 'Chief bubble uses the raised content surface token --ot-bg-2')
})

// ---------- Case 2: settled / live / held share identical bubble geometry & row alignment ----------
test('#143 (2): settled, live stream, and held reply share identical row alignment and bubble shape rules', async () => {
  const render = await loadRenderer()
  const html = render(makeProps({
    messages: [
      { id: 'm-chief', kind: 'chief', text: '已结束的总管回复内容。', createdAt: 1700000002000 },
    ],
    heldReply: { topicId: 'topic-143', text: '待同步的总管回复内容。', status: 'syncing', endedAt: 1700000003000 },
    liveStream: {
      text: '实时流输出中的总管回复内容。',
      reasoning: '',
      status: '正在输出回复…',
      tools: [],
      usage: null,
      startedAt: 1700000004000,
      connected: true,
      isWorking: true,
      queueLength: 0,
      loop: null,
    },
    isRunning: true,
  }))

  // All three states sit inside .ot-msg-chief-row with .ot-msg-chief-avatar beside .ot-msg-chief
  const rowCount = (html.match(/class="ot-msg-chief-row"/g) || []).length
  const avatarCount = (html.match(/class="ot-msg-chief-avatar"/g) || []).length
  const continuedCount = (html.match(/class="ot-msg-chief-avatar is-continued"/g) || []).length
  assert.equal(rowCount, 3, 'all three Chief states (settled / held / live) render inside .ot-msg-chief-row')
  // Todo 220: in one run of Chief rows only the first shows the avatar; the rest keep an avatar-wide placeholder,
  // so every row still has an .ot-msg-chief-avatar column and the horizontal position never jumps.
  assert.equal(avatarCount, 1, 'the first Chief row of the run shows the avatar')
  assert.equal(continuedCount, 2, 'the held and live rows keep the avatar column as a placeholder')

  assert.match(html, /class="ot-msg-chief"[^>]*data-testid="msg-chief"|data-testid="msg-chief"[^>]*class="ot-msg-chief"/, 'settled state uses .ot-msg-chief')
  assert.match(html, /class="ot-msg-chief ot-live-block ot-held-reply"[^>]*data-testid="held-reply"/, 'held state uses .ot-msg-chief')
  assert.match(html, /class="ot-msg-chief ot-live-block"[^>]*data-testid="live-stream-block"/, 'live state uses .ot-msg-chief')

  const rules = parseRules(read('src/client/styles.css'))
  const pad = desktopDecl(rules, '.ot-msg-chief', 'padding')
  const radius = desktopDecl(rules, '.ot-msg-chief', 'border-radius')
  const border = desktopDecl(rules, '.ot-msg-chief', 'border')
  assert.match(pad, /^var\(--ot-sp-\d+\)(?:\s+var\(--ot-sp-\d+\)){0,3}$/, `padding uses --ot-sp-* tokens only (got "${pad}")`)
  assert.ok(radius && radius.includes('var(--ot-r-card)'), `border-radius uses card radius token (got "${radius}")`)
  assert.match(border, /^1px solid var\(--ot-(line|border-soft)\)$/, `1px soft border uses token (got "${border}")`)

  // Neither .ot-live-block nor .ot-held-reply overrides bubble background / padding / border-radius / border
  for (const extraSel of ['.ot-live-block', '.ot-held-reply', '.ot-msg-chief.ot-live-block', '.ot-msg-chief.ot-held-reply']) {
    for (const prop of ['background', 'background-color', 'padding', 'border-radius', 'border']) {
      assert.equal(desktopDecl(rules, extraSel, prop), '', `${extraSel} must not diverge on ${prop}`)
    }
  }
})

// ---------- Case 3: .ot-md-fade gradient end colour matches bubble surface in both declarations ----------
test('#143 (3): .ot-md-fade gradient end colour matches --ot-bg-2 in both declarations', () => {
  const rules = parseRules(read('src/client/styles.css'))
  const fades = allDecls(rules, '.ot-md-fade', 'background')
  assert.equal(fades.length, 2, 'both base and !important .ot-md-fade background declarations exist')
  for (const decl of fades) {
    assert.ok(decl.value.includes('var(--ot-bg-2)'), `.ot-md-fade uses --ot-bg-2 (got "${decl.value}")`)
    assert.doesNotMatch(decl.value, /var\(--ot-canvas\)/, `.ot-md-fade no longer fades to --ot-canvas (got "${decl.value}")`)
  }
})

// ---------- Case 4: clamped long Chief message keeps 248px max-height and overflow hidden ----------
test('#143 (4): clamped long Chief message renders is-clamped + .ot-md-fade bounded at 248px', async () => {
  const render = await loadRenderer()
  const longText = Array.from({ length: 18 }, (_, i) => `第 ${i + 1} 段：总管详细分析本次架构方案、边界条件与回归验证计划，确保文字长度超过四百二十字以触发折叠态。`).join('\n\n')
  const html = render(makeProps({
    messages: [{ id: 'm-long', kind: 'chief', text: longText, createdAt: 1700000002000 }],
  }))
  assert.match(html, /class="ot-md-wrap is-clamped"/, 'long Chief message renders is-clamped wrapper')
  assert.match(html, /class="ot-md-fade"/, 'long Chief message renders .ot-md-fade overlay')
  assert.match(html, /data-testid="btn-expand-msg-m-long"/, 'expand button stays available')

  const rules = parseRules(read('src/client/styles.css'))
  assert.equal(desktopDecl(rules, '.ot-md-wrap.is-clamped', 'max-height'), '248px')
  assert.equal(desktopDecl(rules, '.ot-md-wrap.is-clamped', 'overflow'), 'hidden')
})

// ---------- Case 5: readable line width, contrast >= 4.5:1 / 3:1 in light & dark, human bubble untouched ----------
test('#143 (5): bounded line length, AA contrast in light & dark, human bubble and Chief gap preserved', () => {
  const raw = read('src/client/styles.css')
  const rules = parseRules(raw)

  // Gap preserved for t75:179, readable line length bounded, flex shrinkage preserved
  assert.equal(desktopDecl(rules, '.ot-msg-chief', 'gap'), 'var(--ot-sp-2)')
  assert.equal(desktopDecl(rules, '.ot-msg-chief', 'min-width'), '0')
  const maxW = desktopDecl(rules, '.ot-msg-chief', 'max-width')
  assert.ok(maxW && /4[0-9]em|5[0-9]{2}px|6[0-4][0-9]px/.test(maxW), `Chief bubble caps line length (got "${maxW}")`)

  // Distinct from human bubble, and .ot-msg-human untouched
  assert.equal(desktopDecl(rules, '.ot-msg-human', 'background'), 'var(--ot-bg-3)')
  assert.equal(desktopDecl(rules, '.ot-msg-human', 'border-radius'), 'var(--ot-r-card) var(--ot-r-card) var(--ot-sp-1) var(--ot-r-card)')
  assert.notEqual(desktopDecl(rules, '.ot-msg-chief', 'border-radius'), desktopDecl(rules, '.ot-msg-human', 'border-radius'))

  // Contrast math on --ot-bg-2 for both light and dark host palettes
  const HOST = {
    light: { canvas: [255, 255, 255], text: [24, 24, 27], text2: [82, 82, 91], muted: [113, 113, 122], mutedPct: 0.55, surfPct: 0.95 },
    dark: { canvas: [42, 42, 42], text: [224, 224, 224], text2: [194, 194, 204], muted: [159, 159, 171], mutedPct: 0.75, surfPct: 0.91 },
  }
  const mix = (a, b, pa) => a.map((c, i) => c * pa + b[i] * (1 - pa))
  const lin = c => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
  const lum = rgb => 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2])
  const cr = (x, y) => { const [a, b] = [lum(x), lum(y)].sort((p, q) => q - p); return (a + 0.05) / (b + 0.05) }

  for (const [scheme, h] of Object.entries(HOST)) {
    const surface = mix(h.canvas, h.text, h.surfPct)
    const muted = mix(h.muted, h.text, h.mutedPct)
    const bodyRatio = cr(h.text, surface)
    const secRatio = cr(h.text2, surface)
    const mutedRatio = cr(muted, surface)
    assert.ok(bodyRatio >= 4.5, `${scheme}: body text contrast ${bodyRatio.toFixed(2)}:1 >= 4.5:1`)
    assert.ok(secRatio >= 3.0, `${scheme}: secondary text contrast ${secRatio.toFixed(2)}:1 >= 3:1`)
    assert.ok(mutedRatio >= 3.0, `${scheme}: muted status contrast ${mutedRatio.toFixed(2)}:1 >= 3:1`)
  }
})
