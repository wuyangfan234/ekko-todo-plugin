import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Todo #228: immersive mode on a phone lets Studio's own navigation button (fixed, top-left, 36px) float over the
// plugin frame. #198 moved the phone bar out of its way with variables written on .ot-shell, but Radix portals
// mount on <body>, outside .ot-shell, so the sidebar drawer's 「新建」 (8..89 under the button's 12..48 at 390x844)
// and the full-screen command palette's search row (input 38..375) stayed covered. App now hands the same attribute
// and variables to those two Dialog.Content layers, and a phone-only rule pads their first row by the inset.

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8')
const app = read('../src/client/App.jsx')
const palette = read('../src/client/components/CommandPalette.jsx')
const rawCss = read('../src/client/styles.css')
const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')

test('#228 wiring: drawer and command palette get the host-nav attribute + inset variables from the live rect', () => {
  assert.match(app, /const hostNavLayerProps = shellImmersiveStyle \? \{ 'data-host-immersive': 'nav', style: shellImmersiveStyle \} : null/,
    'built from the same style object as .ot-shell (button right + 8, top - 10), null when no button is visible')
  const drawer = app.slice(app.indexOf('className="ot-drawer ot-drawer--left"'), app.indexOf('<Dialog.Title className="ot-sr-only">项目与话题'))
  assert.ok(drawer.includes('{...hostNavLayerProps}'), 'drawer Dialog.Content spreads the props')
  const cmdk = app.slice(app.indexOf('<CommandPalette'), app.indexOf('/>', app.indexOf('<CommandPalette')))
  assert.ok(cmdk.includes('hostNavLayerProps={hostNavLayerProps}'), 'App passes the props to the palette')
  assert.match(palette, /hostNavLayerProps = null,\n\}\) \{/, 'palette prop defaults to null')
  assert.match(palette, /<Dialog\.Content className="ot-cmdk-modal"[^>]*\{\.\.\.hostNavLayerProps\}>/, 'palette Dialog.Content spreads the props')
})

test('#228 rules: phone only, scoped to [data-host-immersive="nav"], only the two corner layers', () => {
  const rules = [...css.matchAll(/^\s*([^{}\n]*\[data-host-immersive="nav"\][^{}\n]*)\{/gm)].map(m => m[1].trim())
  const own = rules.filter(s => /ot-drawer--left|ot-cmdk-modal/.test(s))
  assert.deepEqual(own, [
    '.ot-drawer--left[data-host-immersive="nav"]',
    '.ot-drawer--left[data-host-immersive="nav"] .ot-col-bar',
    '.ot-cmdk-modal[data-host-immersive="nav"]',
    '.ot-cmdk-modal[data-host-immersive="nav"] .ot-cmdk-input-wrap',
  ])
  const at = css.indexOf('.ot-drawer--left[data-host-immersive="nav"]')
  const media = css.lastIndexOf('@media', at)
  assert.equal(css.slice(media, css.indexOf('{', media)).trim(), '@media (max-width: 780px)', 'inside the phone media query')
  assert.doesNotMatch(css, /\.ot-modal[^{]*\[data-host-immersive/, 'centred dialogs (settings, shortcuts) are not padded')
})

// ---- rendered check: real Chrome, the real stylesheet, getComputedStyle + getBoundingClientRect ----

// Convention (Todo #229): a browser-backed test may skip only on a developer machine. Under CI (env CI truthy, as
// GitHub Actions sets CI=true) a missing browser is a hard failure, otherwise an image change would skip the
// assertions silently and the gate would stay green. Any new `skip:` in tests/ must follow the same rule.
// CHROME_BIN, when set, is the only candidate (no fallback probing), so `CI=1 CHROME_BIN=/nonexistent` forces the
// "no browser" path deterministically on any machine.
function findChrome(env = process.env) {
  if (env.CHROME_BIN) return existsSync(env.CHROME_BIN) ? env.CHROME_BIN : null
  // Headless shells first: `--dump-dom` exits as soon as the page has loaded. (Chrome for Testing on macOS was seen
  // to hang on --dump-dom, so it is not on the list.) CI (ubuntu-latest) ships /usr/bin/google-chrome.
  const home = homedir()
  const shells = []
  for (const cache of [join(home, 'Library/Caches/ms-playwright'), join(home, '.cache/ms-playwright')]) {
    let dirs = []
    try { dirs = readdirSync(cache).filter(d => d.startsWith('chromium_headless_shell-')).sort().reverse() } catch {}
    for (const d of dirs) {
      for (const sub of ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell-mac-x64', 'chrome-headless-shell-linux64', 'chrome-linux']) {
        shells.push(join(cache, d, sub, sub === 'chrome-linux' ? 'headless_shell' : 'chrome-headless-shell'))
      }
    }
  }
  const list = [
    ...shells,
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ]
  return list.find(p => existsSync(p)) || null
}

const isCI = env => !!env.CI && !/^(0|false)$/i.test(String(env.CI).trim())

// Returns the node:test options for a browser-backed test plus, under CI, the reason it must fail.
function browserGate(bin, env = process.env) {
  if (bin) return { options: { skip: false }, missing: null }
  const why = 'no Chrome/Chromium binary found (set CHROME_BIN)'
  if (isCI(env)) return { options: { skip: false }, missing: `${why}; CI must not skip browser-backed tests (Todo #229)` }
  return { options: { skip: why }, missing: null }
}

const PAGE = (inset, safeTop) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style>${rawCss}</style></head><body>
<div class="ot-drawer ot-drawer--left" id="drawer" data-host-immersive="nav" style="--ot-host-nav-inset:${inset}px;--ot-host-safe-top:${safeTop}px">
  <aside class="ot-left ot-left--drawer"><div class="ot-col-bar" id="bar"><button type="button" class="ot-new-topic-btn ot-unified-new-btn" id="new">新建</button><button type="button" class="ot-icon-btn">x</button></div></aside>
</div>
<div class="ot-drawer ot-drawer--left" id="drawer0" style="visibility:hidden">
  <aside class="ot-left ot-left--drawer"><div class="ot-col-bar" id="bar0"><button type="button" class="ot-new-topic-btn ot-unified-new-btn" id="new0">新建</button></div></aside>
</div>
<div class="ot-cmdk-modal" id="cmdk" data-host-immersive="nav" style="--ot-host-nav-inset:${inset}px;--ot-host-safe-top:${safeTop}px;visibility:hidden">
  <div class="ot-cmdk-input-wrap" id="wrap"><svg id="icon" width="15" height="15"></svg><input class="ot-cmdk-input"></div>
</div>
<div class="ot-cmdk-modal" id="cmdk0" style="visibility:hidden"><div class="ot-cmdk-input-wrap" id="wrap0"><svg width="15" height="15"></svg><input class="ot-cmdk-input"></div></div>
<script>
const $ = id => document.getElementById(id)
const cs = id => getComputedStyle($(id))
const out = { w: innerWidth,
  barPadL: cs('bar').paddingLeft, bar0PadL: cs('bar0').paddingLeft, newLeft: $('new').getBoundingClientRect().left,
  drawerPadT: cs('drawer').paddingTop, drawer0PadT: cs('drawer0').paddingTop,
  wrapPadL: cs('wrap').paddingLeft, wrap0PadL: cs('wrap0').paddingLeft, iconLeft: $('icon').getBoundingClientRect().left,
  cmdkPadT: cs('cmdk').paddingTop, cmdk0PadT: cs('cmdk0').paddingTop }
parent.postMessage(JSON.stringify(out), '*')
</script></body></html>`

// The measured page runs inside an iframe exactly `width` CSS px wide: the iframe is its own viewport, so innerWidth,
// `@media (max-width: 780px)` and getBoundingClientRect are all evaluated against `width` (as in Studio, where the
// plugin is itself an iframe). The outer window is never narrower than 1100px because Linux Chrome / headless shell
// clamp --window-size to a 500px minimum (CI saw innerWidth 500 for --window-size=390,844); macOS has no such clamp.
// Rects stay relative to the iframe viewport, so no coordinate adjustment is needed; border:0 keeps innerWidth = width.
const HOST = width => `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}</style></head><body>
<iframe id="f" src="page.html" style="border:0;display:block;width:${width}px;height:844px"></iframe>
<script>
addEventListener('message', e => { const pre = document.createElement('pre'); pre.id = 'out'; pre.textContent = e.data; document.body.appendChild(pre) })
</script></body></html>`

function render(chrome, width, inset, safeTop) {
  const dir = mkdtempSync(join(tmpdir(), 't228-'))
  try {
    writeFileSync(join(dir, 'page.html'), PAGE(inset, safeTop))
    const file = join(dir, 'host.html')
    writeFileSync(file, HOST(width))
    const dom = execFileSync(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${join(dir, 'ud')}`,
      `--window-size=${Math.max(width, 1100)},900`, '--virtual-time-budget=2000', '--dump-dom', pathToFileURL(file).href],
    { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] })
    const m = dom.match(/<pre id="out">([^<]*)<\/pre>/)
    assert.ok(m, 'rendered page wrote its measurements')
    return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const chrome = findChrome()
const gate = browserGate(chrome)

test('#229 browser gate: CI fails on a missing browser, a developer machine skips, CHROME_BIN is authoritative', () => {
  const missing = '/nonexistent/chrome-for-t229'
  assert.equal(findChrome({ CHROME_BIN: missing }), null, 'an explicit CHROME_BIN that does not exist disables auto-probing')
  assert.equal(findChrome({ CHROME_BIN: process.execPath }), process.execPath, 'an existing CHROME_BIN is used as is')
  for (const CI of ['true', '1', 'TRUE', 'yes']) {
    const g = browserGate(null, { CI })
    assert.equal(g.options.skip, false, `CI=${CI}: the rendered tests are not skipped`)
    assert.match(g.missing, /CI must not skip/, `CI=${CI}: they fail with a reason`)
  }
  for (const env of [{}, { CI: '' }, { CI: 'false' }, { CI: '0' }]) {
    const g = browserGate(null, env)
    assert.equal(typeof g.options.skip, 'string', `local ${JSON.stringify(env)}: skipped with a reason`)
    assert.equal(g.missing, null)
  }
  assert.deepEqual(browserGate('/usr/bin/google-chrome', { CI: 'true' }), { options: { skip: false }, missing: null })
  assert.deepEqual(browserGate('/usr/bin/google-chrome', {}), { options: { skip: false }, missing: null })
})

test('#228 rendered: phone drawer head and palette row start at the injected inset (getComputedStyle)', gate.options, t => {
  if (gate.missing) assert.fail(gate.missing)
  t.diagnostic(`browser: ${chrome}`) // names the binary in CI logs, so a runner image change is visible
  // Inset 61 / safe top 7 deliberately differ from the 56px fallback so a rule that ignores the variable fails.
  const r = render(chrome, 390, 61, 7)
  assert.equal(r.w, 390, 'viewport is the phone width')
  assert.equal(r.barPadL, '63px', 'drawer head padding = inset + 2 (pays back the button margin -2px)')
  assert.equal(Math.round(r.newLeft), 61, '「新建」 box starts exactly at the inset (= host button right + 8)')
  assert.equal(r.drawerPadT, '7px', 'drawer clears the safe area the host header used to pad')
  assert.equal(r.wrapPadL, '61px', 'palette search row padding = inset')
  assert.ok(r.iconLeft >= 61 && r.iconLeft <= 62, `palette search icon starts at the inset (+ the modal's 1px border): ${r.iconLeft}`)
  assert.equal(r.cmdkPadT, '7px')
  // Without the attribute (no visible host button, e.g. 769-780px) nothing changes: no empty gap.
  assert.equal(r.bar0PadL, '10px')
  assert.equal(r.wrap0PadL, '14px')
  assert.equal(r.drawer0PadT, '0px')
  assert.equal(r.cmdk0PadT, '0px')
})

test('#228 rendered: above the phone breakpoint the attribute changes nothing', gate.options, t => {
  if (gate.missing) assert.fail(gate.missing)
  t.diagnostic(`browser: ${chrome}`) // names the binary in CI logs, so a runner image change is visible
  for (const width of [781, 1024]) {
    const r = render(chrome, width, 61, 7)
    assert.equal(r.w, width)
    assert.equal(r.barPadL, r.bar0PadL, `${width}: drawer head padding unchanged`)
    assert.equal(r.wrapPadL, r.wrap0PadL, `${width}: palette row padding unchanged`)
    assert.equal(r.drawerPadT, r.drawer0PadT)
    assert.equal(r.cmdkPadT, r.cmdk0PadT)
  }
})
