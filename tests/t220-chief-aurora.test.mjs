// Todo #220: 大总管对话栏方案 C 极光流体 —— 三态背景层 + 连续段头像占位；Todo #226 把常驻光斑改成横向流动的极光带。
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

// ---------- 2. 光带清单：桌面与手机都是 5 个元素（Todo 226 起手机不再隐藏 c3） ----------
// 共用小工具：去注释后的区块、按选择器取规则体、秒数、关键帧 opacity 分点。
const rule = (body, sel) => (body.match(new RegExp(`(?:^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`)) || [])[1]
const secs = v => Number(String(v).replace(/s$/, ''))
const pct = v => Number(String(v).replace(/%$/, '')) / 100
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
const vars = r => Object.fromEntries([...r.matchAll(/(--[a-z-]+): ([^;]+);/g)].map(m => [m[1], m[2].trim()]))

test('#226 aurora bands: 5 elements on desktop and phone, no viewport or container branch hides a band', () => {
  const src = read('src/client/components/ChiefAurora.jsx')
  assert.match(src, /AURORA_BLOBS = \['c1', 'c2', 'c3', 'run', 'wait'\]/)
  const body = stripComments(block)
  for (const b of ['c1', 'c2', 'c3', 'run', 'wait']) assert.ok(rule(body, `.ot-aurora-${b}`) !== undefined, `.ot-aurora-${b} 规则存在`)
  assert.doesNotMatch(body, /@container/, '光带区块不用容器查询（桌面默认对话栏轨道就是 396px）')
  assert.doesNotMatch(body, /\.ot-aurora-(c1|c2|c3|run|wait) \{ display: none; \}/, '手机也保留三条常驻光带：两条时总会有一段时间两条都在栏外')
  // 区块里唯一的手机分支只管头像占位宽度，不再覆盖光带参数（覆盖 animation-duration 会让手机进出断点时光带瞬移）
  for (const m of body.matchAll(/@media \(max-width: 780px\) \{([\s\S]*?)\n\}/g)) assert.doesNotMatch(m[1], /ot-aurora/, '手机分支不改光带')
})

// ---------- 2b. 几何：竖长倾斜光带 + 半尺寸放大 + 两端完全出栏 ----------
// 用户报「极光没动起来」：旧的三团圆光斑每秒只漂约 2px。Todo 226 改成 linear 横向流过整栏，
// 按 396px 栏折算单程速度落在 25–45px/s（够肉眼看见，又不至于刺眼），2 秒至少 40px。
test('#226 geometry: half-size bands scaled 2.3×, centred by left/top, loop ends fully outside the column', () => {
  const body = stripComments(block)
  const base = rule(body, '.ot-aurora-blob')
  assert.ok(base, '.ot-aurora-blob 基础规则')
  const v = vars(base)
  assert.match(base, /left: calc\(50% - var\(--b-w\) \/ 4\.6\);/, '水平居中：小元素宽 = --b-w / 2.3，左缘 = 50% - 宽/2')
  assert.match(base, /top: calc\(var\(--b-y\) - var\(--b-h\) \/ 4\.6\);/, '纵向用 top 锚点对齐中心（不用 bottom：窄高栏里会被推出可视区）')
  assert.match(base, /width: calc\(var\(--b-w\) \/ 2\.3\);/, '元素做成设计尺寸的 1/2.3')
  assert.match(base, /height: calc\(var\(--b-h\) \/ 2\.3\);/)
  assert.match(base, /transform: scale\(2\.3\) translate3d\(var\(--b-x\), 0, 0\) rotate\(var\(--b-r\)\);/, '静态态也放大 2.3，旋转在位移之后（位移保持水平）')
  assert.doesNotMatch(base, /bottom:|margin-|aspect-ratio|border-radius/, '不再用圆形光斑与外边距对齐')
  assert.match(base, /radial-gradient\(closest-side, color-mix\(in srgb, var\(--c-col\) var\(--c-a\), transparent\), color-mix\(in srgb, var\(--c-col\) calc\(var\(--c-a\) \* \.55\), transparent\) 55%, transparent\)/)
  const bw = pct(v['--b-w']); const bt = pct(v['--b-t']); const bh = pct(v['--b-h'])
  assert.ok(bw >= 0.4 && bw <= 0.7, `光带宽 40–70% 栏宽（见到 ${v['--b-w']}）`)
  assert.ok(bh >= 0.5 && bh <= 0.8, `光带高 50–80% 栏高（见到 ${v['--b-h']}）`)
  // 单程半行程（栏宽倍数）= --b-t × --b-w；≥ 0.9 个栏宽时两端光带完全在栏外，循环回起点那一帧看不到跳变
  assert.ok(bt * bw >= 0.9, `半行程 ≥ 0.9 栏宽（见到 ${(bt * bw).toFixed(3)}）`)
  for (const n of ['c1', 'c2', 'c3']) {
    const r = vars(rule(body, `.ot-aurora-${n}`))
    assert.ok(r['--b-y'] && r['--b-r'] && r['--b-x'], `${n} 设了纵向位置、倾角与静止位置`)
    const deg = Math.abs(Number(r['--b-r'].replace('deg', '')))
    assert.ok(deg >= 6 && deg <= 25, `${n} 轻微倾斜 6–25°（见到 ${r['--b-r']}）`)
  }
})

// ---------- 3. 样式约束 ----------
test('#220 styles: transform/opacity only, no blur, token colours, three states, avatar placeholder, block last', () => {
  const body = stripComments(block)
  assert.ok(block.length > 200, '找到 #220 区块')
  assert.equal(css.split(END).length, 2, '区块只有一处')
  assert.ok(css.trimEnd().endsWith(END), '区块在文件末尾')
  assert.doesNotMatch(body, /filter\s*:/, '区块内无 filter（含 filter: blur）')
  assert.doesNotMatch(body, /box-shadow/, '区块内无 box-shadow')
  assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b/, '区块内无十六进制硬编码颜色')
  assert.match(body, /\.ot-aurora \{[^}]*position: absolute; inset: 0;[^}]*pointer-events: none;[^}]*overflow: hidden;/)
  assert.match(body, /will-change: transform;/)
  // 亮色 30%、暗色 20%（暗色对比度探针：系统消息浅灰小字不得比 main 更差）、运行光带亮 36% / 暗 28%
  assert.match(rule(body, '.ot-aurora-blob'), /--c-a: 30%;/)
  assert.match(body, /:root\[data-scheme="dark"\] \.ot-aurora-blob \{ --c-a: 20%; \}/)
  assert.match(rule(body, '.ot-aurora-run'), /--c-a: 36%;/)
  assert.match(body, /:root\[data-scheme="dark"\] \.ot-aurora-run \{ --c-a: 28%; \}/)
  for (const tok of ['--ek-brand', '--ek-wisteria', '--ek-teal', '--ot-dot-doing', '--ot-dot-confirm', '--ek-ease']) assert.ok(body.includes(`var(${tok})`), tok)
  for (const kf of body.matchAll(/@keyframes (\w+) \{([^\n]*)\}/g)) {
    const props = [...kf[2].matchAll(/([a-z-]+)\s*:/g)].map(m => m[1])
    for (const p of props) assert.ok(p === 'transform' || p === 'opacity', `${kf[1]} 只动 transform/opacity（见到 ${p}）`)
  }
  assert.doesNotMatch(body, /animation-play-state: paused/, '空闲态不靠暂停')
  assert.match(body, /\.ot-aurora\[data-state="run"\] \.ot-aurora-run \{ opacity: 1; \}/)
  assert.match(body, /\.ot-aurora\[data-state="wait"\] \.ot-aurora-c1, \.ot-aurora\[data-state="wait"\] \.ot-aurora-c2 \{ opacity: \.55; \}/)
  assert.match(body, /\.ot-aurora\[data-state="wait"\] \.ot-aurora-wait \{ opacity: 1; animation: otAuroraBreath 5s/)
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

// ---------- 5. Todo 226：空闲匀速横向流动、回答中更快更亮、降级明暗波、低占用 ----------
const flowOf = (body, n) => {
  const m = rule(body, `.ot-aurora-${n}`).match(/animation: otAuroraFlow ([\d.]+)s linear (-[\d.]+)s infinite( reverse)?;/)
  assert.ok(m, `${n} 挂 otAuroraFlow linear infinite（无 alternate、无 ease-in-out 起步死区）`)
  return { dur: secs(m[1]), delay: secs(m[2]), reverse: Boolean(m[3]) }
}

test('#226 idle flow: one 24s linear loop for all three, centre passes spaced 1/3 apart, ≥40px per 2s at 396px', () => {
  const body = stripComments(block)
  const base = vars(rule(body, '.ot-aurora-blob'))
  const f = Object.fromEntries(['c1', 'c2', 'c3'].map(n => [n, flowOf(body, n)]))
  const dur = f.c1.dur
  assert.ok(['c2', 'c3'].every(n => f[n].dur === dur), '三条同一周期：相位关系永久固定，任何 2 秒窗口都有一条在栏中段')
  assert.equal(f.c2.reverse, true, 'c2 反向流动')
  assert.equal(f.c1.reverse || f.c3.reverse, false)
  // 单程速度（px/s，按默认 396px 对话栏）：行程 2 × --b-t × --b-w 个栏宽
  const speed = 2 * pct(base['--b-t']) * pct(base['--b-w']) * 396 / dur
  assert.ok(speed >= 25 && speed <= 45, `396px 栏单程 25–45px/s（见到 ${speed.toFixed(1)}）`)
  assert.ok(speed * 2 >= 40 && speed * 8 >= 140, '2 秒 ≥40px、8 秒 ≥140px（标称）')
  // 光带中心经过栏中线的时刻（页面打开后第几秒，取模周期）：progress = 0.5 时居中；reverse 时 progress = 1 - 方向进度
  const centreAt = ({ delay, reverse }) => { const p0 = (-delay / dur) % 1; const need = reverse ? (1 - 0.5 - p0 + 2) % 1 : (0.5 - p0 + 1) % 1; return need * dur }
  const t = ['c1', 'c2', 'c3'].map(n => centreAt(f[n])).sort((a, b) => a - b)
  const gaps = [t[1] - t[0], t[2] - t[1], dur - t[2] + t[0]].map(g => g / dur)
  for (const g of gaps) assert.ok(Math.abs(g - 1 / 3) <= 0.02, `三条居中时刻相隔 1/3 周期（见到 ${gaps.map(x => x.toFixed(3)).join(' / ')}）`)
  assert.ok(t[0] <= 3, `页面一打开 3 秒内就有一条经过栏中线（见到 ${t[0].toFixed(1)}s）`)
  assert.match(body, /@keyframes otAuroraFlow \{ from \{ transform: scale\(2\.3\) translate3d\(calc\(var\(--b-t\) \* -1\), 0, 0\) rotate\(var\(--b-r\)\); \} to \{ transform: scale\(2\.3\) translate3d\(var\(--b-t\), 0, 0\) rotate\(var\(--b-r\)\); \} \}/)
  assert.doesNotMatch(body.match(/@keyframes otAuroraFlow \{([^\n]*)\}/)[1], /opacity/, '常驻流动不写 opacity：等待态 .55 的压暗才能生效')
  // 运行/等待态不改常驻光带的动画：改周期会让进度按新周期重算，进出状态那一帧光带瞬移
  assert.doesNotMatch(body, /\[data-state="(run|wait)"\] \.ot-aurora-c[123][^{]*\{[^}]*animation/, '状态选择器不覆盖 c1/c2/c3 的动画')
})

test('#226 run: running band flows faster than the resident ones with a 2.8s opacity pulse (1 ↔ .7) in one animation', () => {
  const body = stripComments(block)
  assert.doesNotMatch(rule(body, '.ot-aurora-run'), /animation/, '运行光带平时不挂动画（空闲不计入动画数）')
  assert.doesNotMatch(rule(body, '.ot-aurora-wait'), /animation/, '等待光带平时不挂动画')
  const m = body.match(/\.ot-aurora\[data-state="run"\] \.ot-aurora-run \{ animation: otAuroraRun ([\d.]+)s linear (-[\d.]+)s infinite; \}/)
  assert.ok(m, '运行态才挂 otAuroraRun（负延迟：一进入运行态就在栏中段）')
  const dur = secs(m[1])
  const base = vars(rule(body, '.ot-aurora-blob')); const run = vars(rule(body, '.ot-aurora-run'))
  const resident = 2 * pct(base['--b-t']) * pct(base['--b-w']) / flowOf(body, 'c1').dur
  const running = 2 * pct(run['--b-t']) * pct(run['--b-w']) / dur
  assert.ok(running >= resident * 1.3 && running * 396 <= 70, `运行光带比常驻快 ≥1.3 倍且 ≤70px/s（见到 ${(running * 396).toFixed(1)} vs ${(resident * 396).toFixed(1)}px/s）`)
  assert.ok(pct(run['--b-t']) * pct(run['--b-w']) >= 0.9, '运行光带两端也完全出栏')
  const stops = opacityStops(body, 'otAuroraRun')
  const ops = stops.map(s => s[1])
  assert.ok(Math.min(...ops) <= 0.75 && Math.max(...ops) >= 0.95, `opacity 起伏 min≤.75 max≥.95（见到 ${Math.min(...ops)}–${Math.max(...ops)}）`)
  assert.ok(Math.max(...ops) - Math.min(...ops) <= 0.35, '振幅 ≤ .35，不做整屏闪烁')
  const lows = stops.filter(s => s[1] === Math.min(...ops)).map(s => s[0])
  assert.ok(lows.length >= 2)
  const period = (lows[1] - lows[0]) / 100 * dur
  assert.ok(period >= 2.6 && period <= 3.2, `呼吸周期 2.6–3.2s（见到 ${period}s）`)
  // transform 只在 0/100% 出现（linear 匀速），每个分点只出现一次
  const kf = body.match(/@keyframes otAuroraRun \{([^\n]*)\}/)[1]
  assert.equal((kf.match(/transform:/g) || []).length, 2)
  assert.match(kf, /0% \{ transform: scale\(2\.3\) translate3d\(calc\(var\(--b-t\) \* -1\), 0, 0\) rotate\(var\(--b-r\)\); opacity: 1; \}/)
  assert.match(kf, /100% \{ transform: scale\(2\.3\) translate3d\(var\(--b-t\), 0, 0\) rotate\(var\(--b-r\)\); opacity: 1; \}/)
  const offs = [...kf.matchAll(/([\d.%, ]+) \{/g)].flatMap(x => x[1].split(',').map(s => s.trim()).filter(Boolean))
  assert.equal(new Set(offs).size, offs.length, '关键帧分点不重复')
})

test('#226 reduced motion: no movement, one opacity wave ≤20s with amplitude ≥ .15 (waiting band takes over in wait)', () => {
  const body = stripComments(block)
  const rm = body.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)
  assert.ok(rm, '有 prefers-reduced-motion 降级块')
  assert.match(rm[1], /\.ot-aurora-blob \{ animation: none !important; transition: none !important; will-change: auto !important; \}/)
  const c1 = rm[1].match(/\.ot-aurora:not\(\[data-state="wait"\]\) \.ot-aurora-c1 \{ animation: otAuroraGlow ([\d.]+)s ease-in-out infinite !important; \}/)
  const w = rm[1].match(/\.ot-aurora\[data-state="wait"\] \.ot-aurora-wait \{ animation: otAuroraGlow ([\d.]+)s ease-in-out infinite !important; \}/)
  assert.ok(c1 && w, '空闲/运行由品牌光带、等待态由等待光带做明暗波')
  for (const g of [c1, w]) assert.ok(secs(g[1]) >= 6 && secs(g[1]) <= 20, `明暗波周期 6–20s（见到 ${g[1]}s）`)
  const ops = opacityStops(body, 'otAuroraGlow').map(s => s[1])
  assert.ok(Math.max(...ops) - Math.min(...ops) >= 0.15, `明暗波振幅 ≥ .15（见到 ${(Math.max(...ops) - Math.min(...ops)).toFixed(2)}）`)
  assert.doesNotMatch(body.match(/@keyframes otAuroraGlow \{([^\n]*)\}/)[1], /transform/, '明暗波不动位移')
  assert.doesNotMatch(rm[1], /transform/, '降级块不给任何光带加位移')
})

test('#226 low cost: ≤4 animations idle / ≤5 running, will-change only on state selectors, no JS animation', () => {
  const body = stripComments(block)
  assert.doesNotMatch(rule(body, '.ot-aurora-blob'), /will-change/, '基础光带规则不常驻 will-change')
  const wc = [...body.matchAll(/([^{}\n]+) \{ will-change: transform; \}/g)]
  assert.equal(wc.length, 1, '只有一条 will-change: transform 规则')
  for (const sel of wc[0][1].split(',').map(x => x.trim())) assert.match(sel, /^\.ot-aurora\[data-state(="run")?\] \.ot-aurora-(c1|c2|c3|run)$/, `will-change 挂在状态选择器上：${sel}`)
  assert.ok(wc[0][1].includes('.ot-aurora[data-state="run"] .ot-aurora-run'), '运行光带只在运行态提升')
  assert.doesNotMatch(body, /backdrop-filter/)
  assert.equal((body.match(/@keyframes /g) || []).length, 4, 'Flow + Breath + Run + Glow')
  // 动画条数：基础规则里挂动画的光带（空闲）+ 状态选择器额外挂的
  const idle = ['c1', 'c2', 'c3', 'run', 'wait'].filter(n => /animation:/.test(rule(body, `.ot-aurora-${n}`)))
  assert.deepEqual(idle, ['c1', 'c2', 'c3'])
  assert.ok(idle.length <= 4 && idle.length + 1 <= 5, '空闲 3 条、运行/等待各 4 条')
  const jsx = read('src/client/components/ChiefAurora.jsx')
  assert.doesNotMatch(jsx, /requestAnimationFrame|setTimeout|setInterval|requestIdleCallback|useEffect/, '极光组件没有 JS 动画')
})
