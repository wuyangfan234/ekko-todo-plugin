import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readBundleText } from './helpers/dist-text.mjs'

// Todo #199: two layout combinations the earlier cards did not cover.
// A. Chief running + a draft waiting adds the 「排队」 pill to the one-line tool row (#195). In a narrow chat column
//    that pill used to be paid for by the context capsule (cut to 「上」 at 390) and AUTO (cut to 「AUT」 at 240).
//    The wrap is marked .has-queue exactly when the pill renders, and the row gives room back in steps per
//    chat-column width; the idle / no-draft row is untouched (rendered pixel-identical in the evidence run).
// B. Immersive mode (#198) + phone expanded editor (#197): the fixed editor's first row clears Studio's floating
//    navigation button, only under .ot-shell[data-host-immersive="nav"].

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8')
const chat = read('../src/client/components/ChatPane.jsx')
const rawCss = read('../src/client/styles.css')
const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')
const QUEUE_COND = '(draft.trim() || attachedCards.length > 0 || sendableFileCount > 0)'

// Body of the top-level `@container ot-chat (max-width: Npx) { ... }` blocks (closing brace at column 0).
const containerBlocks = w => [...css.matchAll(new RegExp(`\\n@container ot-chat \\(max-width: ${w}px\\) \\{([\\s\\S]*?)\\n\\}`, 'g'))].map(m => m[1])
const section199 = css.slice(css.indexOf('@media (min-width: 781px) {\n  @container ot-chat (max-width: 420px)'))
// #199 desktop steps live in one `@media (min-width: 781px)` wrapper (closing brace at column 0) so they never reach
// the phone, whose capsule is a different shape; the phone steps live in the following `@media (max-width: 780px)`.
const desktopStart = css.indexOf('@media (min-width: 781px) {\n  @container ot-chat (max-width: 420px)')
const desktopEnd = css.indexOf('\n}', desktopStart) + 2
const desktop = css.slice(desktopStart, desktopEnd)
const nested = (block, w) => [...block.matchAll(new RegExp(`\\n  @container ot-chat \\(max-width: ${w}px\\) \\{([\\s\\S]*?)\\n  \\}`, 'g'))].map(m => m[1])

test('#199 A: the composer wrap carries has-queue under the same condition that renders the queue pill', () => {
  assert.ok(chat.includes(`\${chiefRunning && ${QUEUE_COND} ? ' has-queue' : ''}`), 'wrap class: running + draft/cards/files')
  const running = chat.slice(chat.indexOf('{chiefRunning ? ('))
  assert.ok(running.startsWith('{chiefRunning ? ('))
  assert.ok(running.includes(`{${QUEUE_COND} && (`), 'queue pill renders on the same draft condition while running')
  const pill = running.slice(running.indexOf('className="ot-queue-send-pill"'), running.indexOf('</m.button>'))
  assert.match(pill, /title="加入队列，本轮结束后执行"/)
  assert.match(pill, /aria-label="排队"/, 'icon-only pill keeps an accessible name')
  assert.match(pill, /<span>排队<\/span>/, 'label still rendered for wide columns')
})

// #199's own desktop step blocks (inside the min-width: 781px wrapper).
const own = w => nested(desktop, w)

test('#199 A: running + narrow steps are scoped to .has-queue and never wrap or hide AUTO', () => {
  const steps = { 420: null, 380: null, 350: null, 300: null, 280: null }
  for (const w of Object.keys(steps)) {
    const blocks = own(w)
    assert.equal(blocks.length, 1, `one #199 desktop ${w}px block`)
    steps[w] = blocks[0]
    for (const line of blocks[0].split('\n').filter(l => l.includes('{'))) {
      assert.match(line, /^\s*\.ot-composer-wrap\.has-queue[ {]/, `${w}px rule scoped to the queue state: ${line.trim()}`)
    }
    assert.doesNotMatch(blocks[0], /flex-wrap/, 'the row never wraps (#195)')
    assert.doesNotMatch(blocks[0], /\.ot-auto-pill \{[^}]*display: none/, 'AUTO stays in the row')
  }
  assert.match(steps[420], /\.ot-queue-send-pill > span \{ display: none; \}/, '≤420: queue pill icon only')
  assert.match(steps[350], /\.ot-auto-pill::before \{ display: none; \}/, '≤350: AUTO without its dot')
  assert.match(steps[350], /\.ot-composer-tools \.ot-icon-btn \{ width: 26px; min-width: 26px; \}/)
  assert.match(steps[300], /\.ot-composer-wrap\.has-queue \{ padding-left: 6px; padding-right: 6px; \}/, '≤300: side paddings')
  assert.match(steps[300], /\.ot-composer-tools \{ gap: 2px !important; \}/, 'beats the global gap: 3px !important')
  assert.match(steps[300], /\.ot-composer-bar > div:not\(\.ot-composer-tools\) \{ gap: 4px !important; \}/, 'beats the inline gap of the queue/stop group')
  assert.doesNotMatch(section199, /\.ot-composer-tools \{[^}]*flex-wrap: wrap/)
  assert.doesNotMatch(section199, /\.ot-composer-tools \{[^}]*overflow: visible/)
})

test('#199 A rework: where the capsule label shrinks, the usage keeps a visible or reachable carrier', () => {
  const b380 = own(380)[0]
  // ≤380: only the long label goes; the short percent is shown, the label itself stays.
  assert.match(b380, /\.ot-composer-wrap\.has-queue \.ot-ctx-capsule:not\(\.is-busy\) \.ot-ctx-capsule-long \{ display: none; \}/)
  assert.match(b380, /\.ot-composer-wrap\.has-queue \.ot-ctx-capsule:not\(\.is-busy\) \.ot-ctx-capsule-short \{ display: inline; \}/)
  assert.doesNotMatch(b380, /\.ot-ctx-capsule-label \{[^}]*display: none/, '≤380 never hides the whole label')
  assert.doesNotMatch(b380, /\.ot-ctx-capsule-short \{[^}]*display: none/)
  assert.doesNotMatch(b380, /\.ot-ctx-compress-pct \{[^}]*display: none/)
  // ≤350 shows the label again where the #195 300px block hides it; whole-label hiding starts at 280 only.
  assert.match(own(350)[0], /\.ot-composer-wrap\.has-queue \.ot-composer-tools \.ot-ctx-capsule \.ot-ctx-capsule-label \{ display: inline-flex; \}/)
  const hides = [...section199.matchAll(/@container ot-chat \(max-width: (\d+)px\) \{([\s\S]*?)\n\s*\}/g)]
    .filter(m => /\.ot-ctx-capsule-label \{ display: none; \}/.test(m[2])).map(m => Number(m[1]))
  assert.deepEqual(hides, [280], 'the whole label is hidden only at ≤280')
  // Phone: the percent sits in the compress button and leaves only at ≤330.
  const phonePctHides = [...section199.matchAll(/@container ot-chat \(max-width: (\d+)px\) \{([\s\S]*?)\n\s*\}/g)]
    .filter(m => /\.ot-ctx-compress-pct \{ display: none; \}/.test(m[2])).map(m => Number(m[1]))
  assert.deepEqual(phonePctHides, [330])
  // Wherever the label is hidden, the compress button names the usage in its title and aria-label.
  const ui = read('../src/client/components/ChiefCommandUi.jsx')
  const btn = ui.slice(ui.indexOf('className="ot-ctx-compress-btn"'), ui.indexOf('data-testid="btn-compress-context"'))
  assert.match(btn, /title=\{compressing \? '正在压缩' : \(gate\.ok \? `\$\{capsule\.label\}。手动压缩大总管上下文` : `\$\{capsule\.label\}。\$\{gate\.reason\}`\)\}/)
  assert.match(btn, /aria-label=\{compressing \? '正在压缩上下文' : \(gate\.ok \? `压缩上下文（\$\{capsule\.label\}）` : `压缩不可用：\$\{gate\.reason\}（\$\{capsule\.label\}）`\)\}/)
})

test('#199 A rework: while compressing, 「压缩中 Ns」 is never hidden by the queue-state steps', () => {
  // The phone base rule shows the busy label; #199 rules hiding the label must exclude .is-busy.
  assert.match(css, /\.ot-ctx-capsule\.is-busy \.ot-ctx-capsule-label \{ display: inline-flex; padding: 0 6px; \}/)
  for (const m of section199.matchAll(/([^{}\n][^{}]*)\{([^{}]*)\}/g)) {
    const [sel, body] = [m[1].trim(), m[2]]
    if (/display: none/.test(body) && /ot-ctx-capsule-(label|long|short)\s*$/.test(sel)) {
      assert.match(sel, /:not\(\.is-busy\)/, `hides capsule text but keeps the busy label: ${sel}`)
    }
  }
  // Room for the busy label: the disabled compress button steps aside (desktop ≤380, phone ≤420), the spinner ≤350.
  assert.match(own(380)[0], /\.ot-composer-wrap\.has-queue \.ot-ctx-capsule\.is-busy \.ot-ctx-compress-btn \{ display: none; \}/)
  assert.match(own(350)[0], /\.ot-composer-wrap\.has-queue \.ot-ctx-capsule\.is-busy \.ot-ctx-capsule-label \.ot-spin \{ display: none; \}/)
  // The busy markup is unchanged: spinner + 「压缩中 Ns」, and the button stays disabled while compressing.
  const ui = read('../src/client/components/ChiefCommandUi.jsx')
  assert.match(ui, /<span>压缩中 \{seconds\}s<\/span>/)
  assert.match(ui, /disabled=\{compressing \|\| !gate\.ok\}/)
})

test('#199 rework 2: rules that make the capsule label visible never reach the phone', () => {
  // Phone capsule = one 40px button holding the percent, label hidden (phone header block). A #199 rule showing the
  // label at ≤350 once leaked into the phone and pushed the 335-350 queue row out.
  assert.ok(desktop.startsWith('@media (min-width: 781px) {') && desktop.endsWith('\n}'), 'desktop wrapper found')
  assert.ok(desktop.includes('@container ot-chat (max-width: 420px)') && desktop.includes('@container ot-chat (max-width: 280px)'), 'all desktop steps inside the wrapper')
  const showing = []
  for (const m of section199.matchAll(/([^{}\n;][^{}]*)\{([^{}]*)\}/g)) {
    const sel = m[1].trim()
    const display = /display:\s*([a-z-]+)/.exec(m[2])
    if (/\.ot-ctx-capsule-(label|short)\s*$/.test(sel) && display && display[1] !== 'none') showing.push({ sel, at: section199.indexOf(m[0]) })
  }
  assert.ok(showing.length >= 2, 'the ≤380 percent and ≤350 label rules are found')
  const dStart = 0
  const dEnd = desktop.length
  for (const r of showing) assert.ok(r.at > dStart && r.at < dEnd, `inside @media (min-width: 781px): ${r.sel}`)
  // And no phone block (max-width: 780px) anywhere in the #199 section shows the label.
  for (const pm of section199.matchAll(/@media \(max-width: 780px\) \{([\s\S]*?)\n\}/g)) {
    assert.doesNotMatch(pm[1], /\.ot-ctx-capsule-(label|short) \{[^}]*display: (?!none)/, 'phone block never shows the label')
  }
  // The two media ranges do not overlap: 781 is the first width the phone block (≤780) no longer covers.
  assert.match(css, /@media \(max-width: 780px\) \{\n  \.ot-composer-wrap\.has-queue \.ot-queue-send-pill \{ min-width: 40px; \}/)
})

test('#199 A: phone steps (40px targets) are nested under the phone media query and scoped to .has-queue', () => {
  const phone = /@media \(max-width: 780px\) \{\n  \.ot-composer-wrap\.has-queue \.ot-queue-send-pill \{ min-width: 40px; \}([\s\S]*?)\n\}/.exec(section199)
  assert.ok(phone, 'phone block: icon-only queue pill keeps a 40px target')
  const p420 = /@container ot-chat \(max-width: 420px\) \{([\s\S]*?)\n  \}/.exec(phone[1])
  const p380 = /@container ot-chat \(max-width: 380px\) \{([\s\S]*?)\n  \}/.exec(phone[1])
  const p350 = /@container ot-chat \(max-width: 350px\) \{([\s\S]*?)\n  \}/.exec(phone[1])
  const p330 = /@container ot-chat \(max-width: 330px\) \{([\s\S]*?)\n  \}/.exec(phone[1])
  assert.ok(p420 && p380 && p350 && p330, 'nested 420 / 380 / 350 / 330 steps')
  assert.match(p420[1], /\.ot-composer-wrap\.has-queue \.ot-queue-send-pill > span \{ display: none; \}/, 'phone ≤420: queue pill icon only (repeated, desktop steps do not reach the phone)')
  assert.match(p420[1], /\.ot-composer-wrap\.has-queue \.ot-composer-tools \.ot-auto-pill::before \{ display: none; \}/)
  assert.match(p350[1], /\.ot-composer-wrap\.has-queue \{ padding-left: 8px; padding-right: 8px; \}/, 'phone ≤350: side paddings, not touch targets')
  assert.match(p350[1], /\.ot-composer-wrap\.has-queue \.ot-composer-bar > div:not\(\.ot-composer-tools\) \{ gap: 4px !important; \}/)
  assert.match(p350[1], /\.ot-composer-wrap\.has-queue \.ot-ctx-capsule\.is-busy \.ot-ctx-capsule-label \.ot-spin \{ display: none; \}/)
  assert.doesNotMatch(phone[1], /\.ot-icon-btn \{[^}]*width/, 'phone keeps its 40px touch targets')
  assert.match(p420[1], /\.ot-composer-wrap\.has-queue \.ot-ctx-capsule\.is-busy \.ot-ctx-compress-btn \{ display: none; \}/)
  assert.match(p380[1], /\.ot-composer-wrap\.has-queue \.ot-ctx-capsule,\n\s*\.ot-composer-wrap\.has-queue \.ot-ctx-capsule\.is-busy \{ padding: 0; \}/, 'phone capsule keeps no side padding')
  assert.match(p330[1], /\.ot-composer-wrap\.has-queue \.ot-ctx-compress-pct \{ display: none; \}/)
  for (const line of phone[1].split('\n').filter(l => l.includes('{') && !l.includes('@container'))) {
    assert.match(line, /^\s*\.ot-composer-wrap\.has-queue /, `phone rule scoped: ${line.trim()}`)
  }
})

test('#199 A: the #195 300px block keeps its own rules next to the new steps', () => {
  const b300 = containerBlocks(300)
  assert.equal(b300.length, 1, 'one top-level 300px block: #195 (the #199 one is nested in the desktop wrapper)')
  assert.equal(b300[0].trim(), [
    '.ot-composer { padding-left: 8px; padding-right: 8px; }',
    '.ot-composer-bar { gap: 4px; }',
    '.ot-composer-tools .ot-icon-btn { width: 26px; min-width: 26px; }',
    '.ot-composer-tools .ot-auto-pill { padding: 0 6px; gap: 0; letter-spacing: 0; }',
    '.ot-composer-tools .ot-auto-pill::before { display: none; }',
    '.ot-composer-tools .ot-ctx-capsule { padding: 0 1px; }',
    '.ot-composer-tools .ot-ctx-capsule-label { display: none; }',
  ].join('\n  '))
  assert.equal(own(300).length, 1, '#199 desktop 300px block exists')
  assert.ok(own(300)[0].includes('.ot-composer-wrap.has-queue'))
  assert.ok(css.indexOf('@container ot-chat (max-width: 300px)') < css.indexOf('@container ot-chat (max-width: 420px)'), '#199 appended after #195')
  assert.match(css, /\.ot-composer-tools \{ display: inline-flex; flex-wrap: nowrap;/, '#195 single line kept')
})

test('#199 B: immersive + phone expanded editor clears the host nav button; non-immersive editor unchanged', () => {
  const m = /@media \(max-width: 780px\) \{\n  \.ot-shell\[data-host-immersive="nav"\] \.ot-composer-wrap\.is-expanded \{ ([^}]*) \}\n  \.ot-shell\[data-host-immersive="nav"\] \.ot-composer-wrap\.is-expanded > \.ot-queue-tray,\n  \.ot-shell\[data-host-immersive="nav"\] \.ot-composer-wrap\.is-expanded > \.ot-composer-context \{ ([^}]*) \}\n\}/.exec(css)
  assert.ok(m, 'both rules only under the immersive-with-nav selector')
  assert.equal(m[1], 'padding-top: max(10px, env(safe-area-inset-top), var(--ot-host-safe-top, 0px));')
  assert.equal(m[2], 'margin-left: max(2px, calc(var(--ot-host-nav-inset, 56px) - 14px));')
  // #197's own phone block is untouched: same padding-top, still unscoped.
  const p197 = /@media \(max-width: 780px\) \{\s*\.ot-composer-wrap\.is-expanded \{([^}]*)\}/.exec(css)
  assert.match(p197[1], /padding-top: max\(10px, env\(safe-area-inset-top\)\);/)
  // #198 rules untouched.
  assert.match(css, /\.ot-shell\[data-host-immersive="nav"\] \{ padding-top: var\(--ot-host-safe-top, 0px\); \}/)
  assert.match(css, /\.ot-shell\[data-host-immersive="nav"\] \.ot-mobile-bar \{ padding-left: var\(--ot-host-nav-inset, 56px\); min-height: 56px; \}/)
  // The values the CSS relies on are the ones App writes from the live nav rect.
  const app = read('../src/client/App.jsx')
  assert.match(app, /'--ot-host-nav-inset': `\$\{immersive\.hostNav\.right \+ 8\}px`/)
  assert.match(app, /'--ot-host-safe-top': `\$\{Math\.max\(0, immersive\.hostNav\.top - 10\)\}px`/)
  // 14px in the calc is the wrap's own side padding.
  assert.match(css, /\.ot-composer-wrap \{ padding: 8px 14px /)
})

test('#199: the built client carries #195, #197, #198 and #199 together', () => {
  // Chinese in the bundle is stored as \uXXXX: compare the decoded text (tests/helpers/dist-text.mjs, #218).
  const decoded = readBundleText('dist/client.mjs')
  for (const s of ['flex-wrap: nowrap', 'ekko-todo-immersive', 'ot-composer-expand', 'has-queue', '.ot-composer-wrap.has-queue .ot-queue-send-pill > span', '.ot-shell[data-host-immersive="nav"] .ot-composer-wrap.is-expanded > .ot-composer-context']) {
    assert.ok(decoded.includes(s), `dist/client.mjs contains ${s}`)
  }
})
