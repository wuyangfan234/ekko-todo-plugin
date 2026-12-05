// 截图脚本（Todo #216）。不引入依赖：通过环境变量指向本机已有的 playwright-core 与 headless shell。
//   PW_CORE=/path/to/node_modules/playwright-core PW_CHROME=/path/to/chrome-headless-shell node shoot.mjs
// 输出到上级目录 docs/design/chief-visuals/*.raw.png，再由 Pillow 调色板压缩为同名 .png。
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PW_CORE)
const here = path.dirname(fileURLToPath(import.meta.url))
const out = path.resolve(here, '..')
const page = (f, q) => pathToFileURL(path.join(here, f)).href + '?' + new URLSearchParams(q)

// 定格时间点：A 心跳峰值 0.45s；B 波形任意相位；C 漂移中段；D 漂移 4s
const T = { A: 0.75, B: 1.1, C: 20, D: 4, NONE: 0 }
const shots = []
for (const fx of ['A', 'B', 'C', 'D']) {
  shots.push({ name: `${fx}-desktop-dark`, file: 'index.html', q: { fx, scheme: 'dark', state: 'run', w: 620, h: 820, t: T[fx] }, vp: [1440, 820], clip: [620, 820], dsf: 1 })
  shots.push({ name: `${fx}-phone-light`, file: 'index.html', q: { fx, scheme: 'light', state: 'run', w: 390, h: 844, t: T[fx] }, vp: [390, 844], dsf: 1.5 })
  shots.push({ name: `${fx}-states-dark`, file: 'states.html', q: { fx, t: T[fx] }, vp: [1384, 640], dsf: 1 })
}
shots.push({ name: 'E-desktop-dark', file: 'index.html', q: { fx: 'none', e: 1, scheme: 'dark', state: 'run', w: 620, h: 820 }, vp: [1440, 820], clip: [620, 820], dsf: 1 })
shots.push({ name: 'E-phone-light', file: 'index.html', q: { fx: 'none', e: 1, scheme: 'light', state: 'run', w: 390, h: 844 }, vp: [390, 844], dsf: 1.5 })
shots.push({ name: 'AE-desktop-dark', file: 'index.html', q: { fx: 'A', e: 1, scheme: 'dark', state: 'run', w: 620, h: 820, t: T.A }, vp: [1440, 820], clip: [620, 820], dsf: 1 })
shots.push({ name: 'BE-desktop-dark', file: 'index.html', q: { fx: 'B', e: 1, scheme: 'dark', state: 'run', w: 620, h: 820, t: T.B }, vp: [1440, 820], clip: [620, 820], dsf: 1 })
shots.push({ name: 'baseline-desktop-dark', file: 'index.html', q: { fx: 'none', scheme: 'dark', state: 'run', w: 620, h: 820 }, vp: [1440, 820], clip: [620, 820], dsf: 1 })
shots.push({ name: 'overview-dark', file: 'overview.html', q: {}, vp: [1800, 700], dsf: 1 })
shots.push({ name: 'A-reduced-motion-dark', file: 'index.html', q: { fx: 'A', scheme: 'dark', state: 'run', w: 620, h: 820 }, vp: [1440, 820], clip: [620, 820], dsf: 1, reduce: true })

const browser = await chromium.launch({ executablePath: process.env.PW_CHROME })
const only = process.argv.slice(2)
for (const s of shots) {
  if (only.length && !only.includes(s.name)) continue
  const ctx = await browser.newContext({ viewport: { width: s.vp[0], height: s.vp[1] }, deviceScaleFactor: s.dsf, reducedMotion: s.reduce ? 'reduce' : 'no-preference' })
  const p = await ctx.newPage()
  const errors = []
  p.on('pageerror', e => errors.push(String(e)))
  p.on('requestfailed', r => errors.push('requestfailed ' + r.url()))
  await p.goto(page(s.file, s.q))
  await p.waitForLoadState('networkidle')
  await p.waitForTimeout(600)
  // 桌面栏：视口按 1440 宽（真实三栏窗口，避免命中窄视口 @media），只裁出 620px 的对话栏
  await p.screenshot({ path: path.join(out, `${s.name}.raw.png`), ...(s.clip ? { clip: { x: 0, y: 0, width: s.clip[0], height: s.clip[1] } } : {}) })
  console.log(s.name, errors.length ? 'ERR ' + errors.join(' | ') : 'ok')
  await ctx.close()
}
await browser.close()
