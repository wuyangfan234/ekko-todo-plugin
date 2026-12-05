// Todo #220: 大总管对话栏方案 C 极光流体 —— 三态背景层 + 连续段头像占位。
// 纯函数（showsChiefAvatar / chiefAvatarFlags）、样式源码（团数、手机取舍、降级、禁 blur、仅 token 配色）、
// 接线源码（三态表达式）与 ChatPane 静态渲染（连续第二条只有占位 + 细竖线）四层。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { showsChiefAvatar, chiefAvatarFlags, chatRoleOfMessage } from '../src/client/chief-avatar-group.mjs'

const pkgRoot = new URL('../', import.meta.url).pathname
const read = p => readFileSync(join(pkgRoot, p), 'utf8')
const css = read('src/client/styles.css')
// 区块标题不写「#220」：t142 的「零硬编码颜色」断言会把 #220 当成十六进制色（仓库惯例写 Todo NNN）。
const START = '/* ---------- Todo 220: Chief aurora (方案 C) ----------'
const END = '/* ---------- Todo 220: Chief aurora (方案 C) end ---------- */'
const block = css.slice(css.indexOf(START), css.indexOf(END) + END.length)
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '')

// ---------- 1. 连续段首条判定 ----------
test('#220 showsChiefAvatar: first row, run continuation, after human / system / divider, empty list', () => {
  const rows = ['chief', 'chief', 'chief', 'human', 'chief', 'system', 'chief', 'divider', 'chief']
  assert.equal(showsChiefAvatar(rows, 0), true, '首条显示头像')
  assert.equal(showsChiefAvatar(rows, 1), false, '连续第 2 条不显示')
  assert.equal(showsChiefAvatar(rows, 2), false, '连续第 3 条不显示')
  assert.equal(showsChiefAvatar(rows, 4), true, '用户消息之后重新显示')
  assert.equal(showsChiefAvatar(rows, 6), true, '系统消息之后重新显示')
  assert.equal(showsChiefAvatar(rows, 8), true, '时间分隔之后重新显示')
  assert.equal(showsChiefAvatar([], 0), true, '空列表：越界一律显示（安全默认）')
  assert.deepEqual(chiefAvatarFlags([]), [])
  assert.deepEqual(chiefAvatarFlags(rows), [true, false, false, true, true, true, true, true, true])
  assert.deepEqual(chiefAvatarFlags([{ role: 'chief' }, { role: 'chief' }]), [true, false], '对象形式 {role}')
})

test('#220 chatRoleOfMessage: human / system break a run, every other kind renders as a Chief row', () => {
  assert.equal(chatRoleOfMessage({ kind: 'human' }), 'human')
  assert.equal(chatRoleOfMessage({ kind: 'system' }), 'system')
  assert.equal(chatRoleOfMessage({ kind: 'chief' }), 'chief')
  assert.equal(chatRoleOfMessage({ kind: 'wake' }), 'chief')
})

// ---------- 2. 光斑参数表：桌面 5 团 / 手机 3 团 ----------
test('#220 aurora blobs: 5 on desktop, c3 hidden on the ≤780px phone viewport (2 resident blobs on phone)', async () => {
  const src = read('src/client/components/ChiefAurora.jsx')
  assert.match(src, /AURORA_BLOBS = \['c1', 'c2', 'c3', 'run', 'wait'\]/)
  const body = stripComments(block)
  for (const b of ['c1', 'c2', 'c3', 'run', 'wait']) assert.match(body, new RegExp(`\\.ot-aurora-${b} \\{`), `.ot-aurora-${b} 规则存在`)
  // 手机取舍按视口（仓库「手机」= 780px，PHONE_MAX_WIDTH），不按栏宽：桌面默认对话栏轨道就是 396px，
  // 用 420px 容器查询会让默认桌面也丢掉青色光斑。
  assert.doesNotMatch(body, /@container/, '光斑区块不用容器查询')
  const cq = [...body.matchAll(/@media \(max-width: 780px\) \{([\s\S]*?)\n\}/g)].find(m => m[1].includes('.ot-aurora-c3'))
  assert.ok(cq, '有含 .ot-aurora-c3 的 @media (max-width: 780px) 块')
  assert.match(cq[1], /\.ot-aurora-c3 \{ display: none; \}/)
  assert.match(cq[1], /--c-w: 150%/)
  // Todo 223：原来的 90s 在手机上每秒不到 2px、看起来静止；改为 ≤60s（现 46s）。
  const phoneDur = cq[1].match(/\.ot-aurora-c1, \.ot-aurora-c2 \{ animation-duration: (\d+(?:\.\d+)?)s; \}/)
  assert.ok(phoneDur, '手机分支覆盖 c1/c2 的 animation-duration')
  assert.ok(Number(phoneDur[1]) >= 40 && Number(phoneDur[1]) <= 60, `手机 c1/c2 单程 40–60s（见到 ${phoneDur[1]}s）`)
  // 团数：桌面 5 个元素（常驻 3 团 + 运行中 + 等待确认），手机隐藏 c3 → 4 个元素（常驻 2 团）。
  const all = ['c1', 'c2', 'c3', 'run', 'wait']
  const hiddenOnPhone = all.filter(n => new RegExp(`\\.ot-aurora-${n} \\{ display: none; \\}`).test(cq[1]))
  assert.deepEqual(hiddenOnPhone, ['c3'])
  assert.equal(all.length, 5)
  assert.equal(all.length - hiddenOnPhone.length, 4)
  assert.equal(['c1', 'c2', 'c3'].filter(n => !hiddenOnPhone.includes(n)).length, 2)
})

// ---------- 2b. 常驻三团纵向锚点 ----------
// 光斑尺寸按栏宽解析、bottom/top 百分比按栏高解析：窄而高的默认栏（396×800）里 c3 的 bottom:-55% 会把它推出可视区
// （只剩 15px 露头）。三团统一用 top 锚点 + margin-top:var(--c-m)，不再用 bottom。
test('#220 resident and waiting blobs anchor vertically by top only (c1 -25%, c2 12%, c3 66%, wait 62%)', () => {
  const body = stripComments(block)
  const rule = n => (body.match(new RegExp(`\\.ot-aurora-${n} \\{([^}]*)\\}`)) || [])[1] || ''
  assert.match(rule('c1'), /left: -45%; top: -25%;/)
  assert.match(rule('c2'), /right: -50%; top: 12%;/)
  assert.match(rule('c3'), /left: -20%; top: 66%;/)
  // 等待确认光斑同理：bottom:-38% 在 396×900 只露 54px、396×1100 为 0；改 top:62%。
  assert.match(rule('wait'), /left: 0; top: 62%;/)
  for (const n of ['c1', 'c2', 'c3', 'wait']) {
    assert.doesNotMatch(rule(n), /bottom:|margin-bottom:/, `${n} 不用 bottom 锚点`)
    assert.match(rule(n), /margin-top: var\(--c-m\);/, `${n} 用 margin-top 对齐中心`)
  }
})

// ---------- 3. 样式约束与接线 ----------
test('#220 styles: transform/opacity only, half-size + scale(2.3), no blur, token colours, reduced motion', () => {
  const body = stripComments(block)
  assert.ok(block.length > 200, '找到 #220 区块')
  assert.equal(css.split(END).length, 2, '区块只有一处')
  assert.ok(css.trimEnd().endsWith(END), '区块在文件末尾')
  assert.doesNotMatch(body, /filter\s*:/, '区块内无 filter（含 filter: blur）')
  assert.doesNotMatch(body, /box-shadow/, '区块内无 box-shadow')
  assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b/, '区块内无十六进制硬编码颜色')
  assert.match(body, /\.ot-aurora \{[^}]*position: absolute; inset: 0;[^}]*pointer-events: none;[^}]*overflow: hidden;/)
  assert.match(body, /width: calc\(var\(--c-w\) \/ 2\.3\);/, '元素做成设计尺寸的 1/2.3')
  assert.match(body, /transform: scale\(2\.3\);/, '静态态也放大 2.3')
  assert.match(body, /will-change: transform;/)
  assert.match(body, /radial-gradient\(closest-side, color-mix\(in srgb, var\(--c-col\) var\(--c-a\), transparent\), transparent\)/)
  assert.match(body, /:root\[data-scheme="dark"\] \.ot-aurora-blob \{ --c-a: 30%; \}/)
  for (const tok of ['--ek-brand', '--ek-wisteria', '--ek-teal', '--ot-dot-doing', '--ot-dot-confirm', '--ek-ease']) assert.ok(body.includes(`var(${tok})`), tok)
  // 关键帧只动 transform / opacity
  for (const kf of body.matchAll(/@keyframes (\w+) \{([^\n]*)\}/g)) {
    const props = [...kf[2].matchAll(/([a-z-]+)\s*:/g)].map(m => m[1])
    for (const p of props) assert.ok(p === 'transform' || p === 'opacity', `${kf[1]} 只动 transform/opacity（见到 ${p}）`)
  }
  // 三态
  // Todo 223：空闲态不再暂停（用户在手机上看到的是完全静止），全区块不再有任何 paused 规则。
  assert.doesNotMatch(body, /animation-play-state: paused/, '空闲态与运行光斑都不靠暂停')
  assert.match(body, /\.ot-aurora\[data-state="run"\] \.ot-aurora-run \{ opacity: 1; \}/)
  assert.match(body, /\.ot-aurora\[data-state="wait"\] \.ot-aurora-c1, \.ot-aurora\[data-state="wait"\] \.ot-aurora-c2 \{ opacity: \.55; \}/)
  assert.match(body, /\.ot-aurora\[data-state="wait"\] \.ot-aurora-wait \{ opacity: 1; animation: otAuroraBreath 5s/)
  const rm = body.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)
  assert.ok(rm, '有 prefers-reduced-motion 降级块')
  assert.match(rm[1], /\.ot-aurora-blob \{ animation: none !important;/)
  // Todo 223：位移全停，但保留品牌光斑一条缓慢的明暗呼吸（不是完全静止）。
  assert.match(rm[1], /\.ot-aurora:not\(\[data-state="wait"\]\) \.ot-aurora-c1 \{ animation: otAuroraGlow (\d+)s ease-in-out infinite !important; \}/)
  assert.match(rm[1], /will-change: auto !important;/, '降级时不提升合成层')
  assert.match(rm[1], /\.ot-aurora\[data-state="wait"\] \.ot-aurora-wait \{ opacity: \.8; \}/)
  // 不给子元素改 position（手机展开态输入区是 position:fixed）
  assert.doesNotMatch(body, /\.ot-composer-wrap/, '区块不碰 .ot-composer-wrap')
  assert.match(body, /\.ot-chat \{ position: relative; isolation: isolate; \}/)
  assert.match(body, /\.ot-aurora \{[^}]*z-index: -1;/)
  // 头像占位
  assert.match(body, /\.ot-msg-chief-avatar\.is-continued \{ width: 26px; \}/)
  assert.match(body, /@media \(max-width: 780px\) \{\s*\.ot-msg-chief-avatar\.is-continued \{ width: 22px; \}/)
  assert.match(body, /\.ot-msg-chief-thread \{[^}]*width: 1px; height: 18px; background: var\(--ot-border\); margin: 2px auto 0;/)
})

test('#220 wiring: ChatPane renders <ChiefAurora> first in .ot-chat with the three-state expression', () => {
  const src = read('src/client/components/ChatPane.jsx')
  assert.match(src, /const auroraState = topic\?\.brief\?\.waitingOnYou \? 'wait' : chiefRunning \? 'run' : 'idle'/)
  assert.match(src, /<section className="ot-chat" data-testid="todos-chat">\s*<ChiefAurora state=\{auroraState\} \/>/)
  assert.equal((src.match(/<AgentAvatar agent=\{chiefAgent\} role="chief" size=\{26\} \/>/g) || []).length, 1, '三处头像收敛到 ChiefRowAvatar 一处')
  assert.match(src, /<ChiefMessage[\s\S]*?showAvatar=\{avatarFlags\[msgPos\[idx\]\]\}/)
  assert.match(src, /<LiveStreamBlock [^>]*showAvatar=\{livePos < 0 \|\| avatarFlags\[livePos\]\}/)
  assert.match(src, /showAvatar=\{heldPos < 0 \|\| avatarFlags\[heldPos\]\}/)
})

// ---------- 4. 渲染：连续第二条只有占位 + 细竖线 ----------
let renderPane = null
let workDir = ''
async function loadRenderer() {
  if (renderPane) return renderPane
  workDir = mkdtempSync(join(tmpdir(), 'ekko-t220-'))
  const entry = join(workDir, 'entry.jsx')
  writeFileSync(entry, [
    `import React from 'react'`,
    `import { renderToStaticMarkup } from 'react-dom/server'`,
    `import { ChatPane } from ${JSON.stringify(join(pkgRoot, 'src/client/components/ChatPane.jsx'))}`,
    `import { ChiefAurora } from ${JSON.stringify(join(pkgRoot, 'src/client/components/ChiefAurora.jsx'))}`,
    `export function render(props) { return renderToStaticMarkup(React.createElement(ChatPane, props)) }`,
    `export function renderAurora(state) { return renderToStaticMarkup(React.createElement(ChiefAurora, { state })) }`,
  ].join('\n'))
  const out = join(workDir, 'bundle.mjs')
  const purifyStub = join(workDir, 'purify-stub.mjs')
  writeFileSync(purifyStub, 'export default { sanitize: html => html, addHook() {}, removeHook() {} }\n')
  await build({
    entryPoints: [entry], outfile: out, bundle: true, format: 'esm', platform: 'node', jsx: 'automatic',
    loader: { '.css': 'text' }, nodePaths: [join(pkgRoot, 'node_modules')],
    define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent', alias: { dompurify: purifyStub },
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  })
  renderPane = await import(pathToFileURL(out).href)
  return renderPane
}
after(() => { if (workDir) rmSync(workDir, { recursive: true, force: true }) })

function makeProps({ messages = [], liveStream = null, isRunning = false, brief = null } = {}) {
  const topic = { id: 'topic-220', title: '极光', messages, autopilot: true, projectId: '', createdAt: 1700000000000, updatedAt: 1700000005000, isRunning, brief }
  return {
    ctx: { ui: { notify() {} } },
    state: { agents: [], projects: [], todos: [], topics: [topic], settings: {} },
    topic, projects: [], todos: [], liveStream, heldReply: null, busy: false, composerFocusSeq: 0, onSendMessage() {},
  }
}

const rowsOf = html => html.split('class="ot-msg-chief-row"').slice(1)
const t0 = 1700000001000

test('#220 render: in a Chief run only the first row has the avatar, later rows a placeholder thread', async () => {
  const { render } = await loadRenderer()
  const html = render(makeProps({
    messages: [
      { id: 'u1', kind: 'human', text: '开始', createdAt: t0 },
      { id: 'c1', kind: 'chief', text: '第一条', createdAt: t0 + 1000 },
      { id: 'c2', kind: 'chief', text: '第二条', createdAt: t0 + 2000 },
      { id: 'c3', kind: 'chief', text: '第三条', createdAt: t0 + 3000 },
      { id: 'u2', kind: 'human', text: '继续', createdAt: t0 + 4000 },
      { id: 'c4', kind: 'chief', text: '用户之后', createdAt: t0 + 5000 },
      { id: 's1', kind: 'system', text: '#12 已完成', createdAt: t0 + 6000 },
      { id: 'c5', kind: 'chief', text: '系统之后', createdAt: t0 + 7000 },
    ],
  }))
  const rows = rowsOf(html)
  assert.equal(rows.length, 5)
  const head = r => r.slice(0, r.indexOf('class="ot-msg-chief"'))
  const hasAvatar = r => /class="ot-msg-chief-avatar"/.test(head(r))
  assert.deepEqual(rows.map(hasAvatar), [true, false, false, true, true])
  for (const i of [1, 2]) {
    assert.match(head(rows[i]), /ot-msg-chief-avatar is-continued" aria-hidden="true"><span class="ot-msg-chief-thread"><\/span>/)
    assert.doesNotMatch(head(rows[i]), /<img|<svg|ot-avatar-notion|ot-avatar-img/, '占位里没有头像')
  }
  assert.doesNotMatch(head(rows[0]), /is-continued/)
  // 用户消息、系统消息本身不受影响
  assert.equal((html.match(/data-testid="msg-human"/g) || []).length, 2)
  assert.match(html, /#12 已完成/)
})

test('#220 render: the live stream block continues a Chief run; aurora state follows brief / running', async () => {
  const { render, renderAurora } = await loadRenderer()
  const live = { text: '流式中', reasoning: '', tools: [], isWorking: true, startedAt: t0 }
  const msgs = [{ id: 'u1', kind: 'human', text: '开始', createdAt: t0 }, { id: 'c1', kind: 'chief', text: '上一条', createdAt: t0 + 1000 }]
  const htmlRun = render(makeProps({ messages: msgs, liveStream: live, isRunning: true }))
  const rows = rowsOf(htmlRun)
  assert.equal(rows.length, 2)
  assert.match(rows[1].slice(0, rows[1].indexOf('live-stream-block')), /is-continued/, '流式块紧跟总管消息 → 占位')
  assert.match(htmlRun, /<section class="ot-chat" data-testid="todos-chat"><div class="ot-aurora ot-aurora--run" data-state="run"/)
  const htmlIdle = render(makeProps({ messages: msgs }))
  assert.match(htmlIdle, /class="ot-aurora ot-aurora--idle" data-state="idle"/)
  const htmlWait = render(makeProps({ messages: msgs, isRunning: true, brief: { goal: '目标', waitingOnYou: '选方案' } }))
  assert.match(htmlWait, /class="ot-aurora ot-aurora--wait" data-state="wait"/, '等待确认优先于运行中')
  const a = renderAurora('run')
  assert.equal((a.match(/class="ot-aurora-blob /g) || []).length, 5)
  assert.match(a, /aria-hidden="true"/)
  assert.match(renderAurora('bogus'), /data-state="idle"/)
})

// ---------- 5. Todo 223：空闲可见流动、回答中动效、降级呼吸、低占用 ----------
const rule223 = (body, sel) => (body.match(new RegExp(`(?:^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`)) || [])[1]
const secs = v => Number(String(v).replace(/s$/, ''))
const opacityStops = (body, name) => {
  const kf = body.match(new RegExp(`@keyframes ${name} \\{([^\\n]*)\\}`))
  assert.ok(kf, `有 @keyframes ${name}`)
  const stops = []
  for (const m of kf[1].matchAll(/([\d.%, a-z]+) \{([^}]*)\}/g)) {
    const op = m[2].match(/opacity: ([\d.]+)/)
    if (!op) continue
    for (const sel of m[1].split(',').map(x => x.trim()).filter(Boolean)) stops.push([sel === 'from' ? 0 : sel === 'to' ? 100 : Number(sel.replace('%', '')), Number(op[1])])
  }
  return stops.sort((a, b) => a[0] - b[0])
}

test('#223 idle drifts (no pause), resident periods 40–60s, drift amplitude unchanged, no snap on run', () => {
  const body = stripComments(block)
  for (const [n, kf] of [['c1', 'otAuroraDrift1'], ['c2', 'otAuroraDrift2'], ['c3', 'otAuroraDrift3']]) {
    const m = rule223(body, `.ot-aurora-${n}`).match(new RegExp(`animation: ${kf} ([\\d.]+)s ease-in-out (-[\\d.]+s )?infinite alternate;`))
    assert.ok(m, `${n} 常驻漂移`)
    assert.ok(secs(m[1]) >= 40 && secs(m[1]) <= 60, `${n} 单程 40–60s（见到 ${m[1]}s）`)
  }
  // 位移幅度不变（≤1.4 倍的上限由「关键帧原样保留」保证）
  assert.match(body, /@keyframes otAuroraDrift1 \{ from \{ transform: scale\(2\.3\) translate3d\(0, 0, 0\) scale\(1\); \} to \{ transform: scale\(2\.3\) translate3d\(18%, 12%, 0\) scale\(1\.08\); \} \}/)
  assert.match(body, /@keyframes otAuroraDrift2 \{ from \{ transform: scale\(2\.3\) translate3d\(0, 0, 0\) scale\(1\.05\); \} to \{ transform: scale\(2\.3\) translate3d\(-16%, 10%, 0\) scale\(\.95\); \} \}/)
  assert.match(body, /@keyframes otAuroraDrift3 \{ from \{ transform: scale\(2\.3\) translate3d\(0, 0, 0\); \} to \{ transform: scale\(2\.3\) translate3d\(14%, -10%, 0\); \} \}/)
  // 运行态不改常驻光斑的周期：改 animation-duration 会让进度按新周期重算，进出运行态那一帧光斑瞬移
  assert.doesNotMatch(body, /\[data-state="run"\] \.ot-aurora-c[123][^{]*\{[^}]*animation/, '运行态不覆盖 c1/c2/c3 的动画')
})

test('#223 run: running blob 22.4s round trip with a 2.8s opacity pulse (1 ↔ .78) in one animation', () => {
  const body = stripComments(block)
  assert.doesNotMatch(rule223(body, '.ot-aurora-run'), /animation/, '运行光斑平时不挂动画（空闲不计入动画数）')
  assert.doesNotMatch(rule223(body, '.ot-aurora-wait'), /animation/, '等待光斑平时不挂动画')
  const m = body.match(/\.ot-aurora\[data-state="run"\] \.ot-aurora-run \{ animation: otAuroraRun ([\d.]+)s ease-in-out infinite; \}/)
  assert.ok(m, '运行态才挂 otAuroraRun')
  const dur = secs(m[1])
  assert.ok(dur <= 26, `运行光斑周期 ≤26s（见到 ${dur}s）`)
  const stops = opacityStops(body, 'otAuroraRun')
  const ops = stops.map(s => s[1])
  assert.ok(Math.min(...ops) <= 0.82 && Math.max(...ops) >= 0.95, `opacity 起伏 min≤.82 max≥.95（见到 ${Math.min(...ops)}–${Math.max(...ops)}）`)
  assert.ok(Math.max(...ops) - Math.min(...ops) <= 0.35, '振幅 ≤ .35，不做整屏闪烁')
  // 相邻低谷的间隔 = 一次呼吸的周期
  const lows = stops.filter(s => s[1] === Math.min(...ops)).map(s => s[0])
  assert.ok(lows.length >= 2)
  const period = (lows[1] - lows[0]) / 100 * dur
  assert.ok(period >= 2.6 && period <= 3.2, `呼吸周期 2.6–3.2s（见到 ${period}s）`)
  // transform 只在 0/50/100% 出现：ease-in-out 按属性分段，位移是平滑的一去一回；幅度与 otAuroraDrift2 相同
  const kf = body.match(/@keyframes otAuroraRun \{([^\n]*)\}/)[1]
  assert.equal((kf.match(/transform:/g) || []).length, 2)
  assert.match(kf, /0%, 100% \{ transform: scale\(2\.3\) translate3d\(0, 0, 0\) scale\(1\.05\); opacity: 1; \}/)
  assert.match(kf, /50% \{ transform: scale\(2\.3\) translate3d\(-16%, 10%, 0\) scale\(\.95\); opacity: 1; \}/)
})

test('#223 reduced motion keeps one slow opacity breath (20–30s, amplitude ≥ .03), no movement', () => {
  const body = stripComments(block)
  const rm = body.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)[1]
  const g = rm.match(/otAuroraGlow (\d+(?:\.\d+)?)s/)
  assert.ok(secs(g[1]) >= 20 && secs(g[1]) <= 30, `呼吸周期 20–30s（见到 ${g[1]}s）`)
  const ops = opacityStops(body, 'otAuroraGlow').map(s => s[1])
  assert.ok(Math.max(...ops) - Math.min(...ops) >= 0.03, '呼吸振幅 ≥ .03')
  assert.doesNotMatch(body.match(/@keyframes otAuroraGlow \{([^\n]*)\}/)[1], /transform/, '降级呼吸不动位移')
  assert.doesNotMatch(rm, /transform/, '降级块不给任何光斑加位移')
})

test('#223 low cost: will-change only on animating state selectors, no backdrop-filter, no JS timers', () => {
  const body = stripComments(block)
  assert.doesNotMatch(rule223(body, '.ot-aurora-blob'), /will-change/, '基础光斑规则不常驻 will-change')
  const wc = [...body.matchAll(/([^{}\n]+) \{ will-change: transform; \}/g)]
  assert.equal(wc.length, 1, '只有一条 will-change: transform 规则')
  for (const sel of wc[0][1].split(',').map(x => x.trim())) assert.match(sel, /^\.ot-aurora\[data-state(="run")?\] \.ot-aurora-(c1|c2|c3|run)$/, `will-change 挂在状态选择器上：${sel}`)
  assert.ok(wc[0][1].includes('.ot-aurora[data-state="run"] .ot-aurora-run'), '运行光斑只在运行态提升')
  assert.doesNotMatch(body, /backdrop-filter/)
  assert.equal((body.match(/@keyframes /g) || []).length, 6, 'Drift1/2/3 + Breath + Run + Glow')
  const jsx = read('src/client/components/ChiefAurora.jsx')
  assert.doesNotMatch(jsx, /requestAnimationFrame|setTimeout|setInterval|requestIdleCallback|useEffect/, '极光组件没有 JS 动画')
})
