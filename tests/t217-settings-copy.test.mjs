// Todo 217: settings copy is one short line per field; long explanations live in a reusable ⓘ tooltip
// (UInfoTip). Locks: ① turnBudgetDetails keeps every host-cap fact; ② the cooldown hints are short and carry no
// numbers, and the turn note is no longer rendered as one long resident text; ③ the spoken-style phrases are gone.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import * as tb from '../src/shared/turn-budget.mjs'
import { readBundleText } from './helpers/dist-text.mjs'

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const read = rel => readFileSync(join(pkgRoot, rel), 'utf8')
/** Visible length of a help line: every character except whitespace. */
const visibleLen = s => String(s).replace(/\s+/g, '').length
const hanCount = s => (String(s).match(/\p{Script=Han}/gu) || []).length

test('① turnBudgetDetails: one entry per fact, stable ids, every host-cap fact present for every source', () => {
  assert.equal(typeof tb.turnBudgetDetails, 'function')
  for (const budget of [
    tb.hostTurnBudget({ configured: 500 }),
    tb.hostTurnBudget({ configured: 0 }),
    tb.hostTurnBudget({ configured: 500, envOverride: '7' }),
  ]) {
    const details = tb.turnBudgetDetails(budget)
    assert.ok(Array.isArray(details) && details.every(d => typeof d.id === 'string' && typeof d.text === 'string' && d.text))
    assert.deepEqual(details.map(d => d.id), ['effective', 'order', 'agent-value', 'raise', 'zero', 'range'])
    const all = details.map(d => d.text).join('\n')
    assert.match(all, new RegExp(`宿主实际生效上限：${budget.effective} 轮`))
    assert.match(all, /HERMES_BRIDGE_MAX_TURNS/)
    assert.match(all, /~\/\.hermes\/config\.yaml 的 agent\.max_turns/)
    assert.match(all, /写 0 会被当成 90/)
    assert.match(all, /如 100000/)
    assert.match(all, /新建的会话生效/)
    assert.match(all, /不接受单个 Agent 的轮次设置/)
    assert.match(all, /0–2000，0 = 不限/)
  }
  assert.deepEqual(tb.turnBudgetDetails(null).map(d => d.id), ['range'])
  assert.equal(tb.turnBudgetHint(tb.hostTurnBudget({ configured: 500 })), '宿主上限 500 轮')
  assert.equal(tb.turnBudgetHint(null), '')
  assert.ok(visibleLen(tb.turnBudgetHint(tb.hostTurnBudget({ configured: 100000 }))) <= 12)
  // The collapsed summary is unchanged: 「N 轮（实际 M）」.
  assert.equal(tb.turnSummary(7, tb.hostTurnBudget({ configured: 500 })), '7 轮（实际 500）')
})

test('② AgentManager: cooldown hints ≤24 characters without ranges / current values; long text only in the ⓘ', () => {
  const jsx = read('src/client/components/AgentManager.jsx')
  const hint = name => {
    const m = jsx.match(new RegExp(`const ${name} = '([^']*)'`))
    assert.ok(m, `${name} is declared`)
    return m[1]
  }
  const fail = hint('COOLDOWN_HINT')
  const quota = hint('QUOTA_COOLDOWN_HINT')
  assert.equal(fail, '失败后跳过该模型，0 = 不跳过')
  assert.equal(quota, '额度耗尽后冻结，0 = 沿用上行')
  for (const h of [fail, quota]) {
    assert.ok(visibleLen(h) <= 24, `${h} ≤ 24`)
    assert.doesNotMatch(h, /43200|当前|（/, 'no range, no current value in the sentence')
  }
  // Facts that left the sentence are kept in the ⓘ.
  assert.match(jsx, /从下一套起跑/)
  assert.match(jsx, /构建、审查与总管起跑/)
  assert.match(jsx, /quota \/ usage limit \/ plan limit/)
  assert.match(jsx, /重置卡恢复额度后，可在下方逐套「解除」/)
  assert.match(jsx, /范围 0–\$\{MAX_COOLDOWN_MINUTES\} 分钟/)
  // Chips carry the current value.
  assert.match(jsx, /chipTestId="agent-cooldown-current"/)
  assert.match(jsx, /chipTestId="agent-quota-cooldown-current"/)
  // The four-sentence note is not rendered as resident text any more.
  assert.doesNotMatch(jsx, /turnBudgetNote/)
  assert.match(jsx, /<UInfoTip content=\{\{ title: '轮次上限', lines: details\.map\(d => d\.text\) \}\}/)
  // No inline font-size on the replaced help lines.
  assert.doesNotMatch(jsx, /0 为不限，范围 1–/)
})

test('② UInfoTip is reused by ≥4 settings and keeps its a11y contract', () => {
  const tip = read('src/client/components/UInfoTip.jsx')
  assert.match(tip, /role="tooltip"/)
  assert.match(tip, /aria-describedby=\{open \? tipId : undefined\}/)
  assert.match(tip, /e\.key === 'Escape'/)
  // Esc is caught on window capture so it closes the tip, not the settings dialog around it.
  assert.match(tip, /window\.addEventListener\('keydown', onKey, true\)/)
  assert.match(tip, /pointerType === 'mouse'/, 'hover opens only for a mouse, a tap toggles')
  assert.match(tip, /'pointerdown', onDown/, 'a click outside closes it')
  assert.match(tip, /createPortal\(/)
  const uses = ['src/client/components/AgentManager.jsx', 'src/client/components/SettingsPanel.jsx']
    .map(f => read(f))
    .reduce((n, src) => n + (src.match(/tipTestId="|<UInfoTip /g) || []).length, 0)
  assert.ok(uses >= 4, `UInfoTip used ${uses} times`)
  const css = read('src/client/styles.css')
  assert.match(css, /\.ot-field-hint \{[^}]*white-space: nowrap;[^}]*text-overflow: ellipsis;/)
  assert.match(css, /\.ot-info-tip-pop \{[^}]*position: fixed;/)
  assert.match(css, /\.ot-info-tip-pop \{[^}]*var\(--ot-surface-2\)[^}]*var\(--ot-text-2\)[^}]*var\(--ot-border-soft\)/)
})

test('② settings / trust / danger copy: each rewritten line within its budget and facts kept', async () => {
  const settings = read('src/client/components/SettingsPanel.jsx')
  const lit = name => settings.match(new RegExp(`const ${name} = '([^']*)'`))?.[1]
  assert.ok(visibleLen(lit('CHIEF_STRICT_HINT')) <= 22)
  assert.ok(visibleLen(lit('STALL_HINT')) <= 22 && hanCount(lit('STALL_HINT')) <= 18)
  assert.match(settings, /读项目资料不限次数/)
  assert.match(settings, /自行改文件、跑命令或开子代理时，对话里出现提醒，本轮不中止/)
  assert.match(settings, /保留工作树与分支/)
  const tv = await import('../src/client/trust-view.js')
  assert.ok(hanCount(tv.SETTING_EFFECT.chiefAuthority) <= 20)
  assert.match(tv.SETTING_EFFECT.chiefAuthority, /^即改即存/)
  const calm = tv.autoWatchSummary({ autopilot: true })
  const manual = tv.autoWatchSummary({ autopilot: false })
  assert.ok(hanCount(calm.title) <= 24 && hanCount(manual.title) <= 24)
  assert.match(calm.title, /部署放行/)
  assert.match(manual.title, /各关口等人工确认/)
  const { dangerCopy } = await import('../src/client/interaction.js')
  for (const kind of ['agent', 'topic', 'quota']) {
    const first = dangerCopy(kind, { name: 'x', title: 'x' }).body[0]
    assert.ok(hanCount(first) <= 22, `${kind}: ${first}`)
    assert.match(first, /无法恢复/)
  }
  assert.match(dangerCopy('agent', {}).body[1], /任务不会被删除/)
  assert.match(dangerCopy('topic', {}).body[1], /任务保留在看板上/)
})

test('③ spoken-style phrases are gone from the UI sources', () => {
  const banned = ['这么久', '要放宽', '不是不限', '会在对话里提醒你', '但不会中止这一轮', '用了重置卡']
  const files = []
  const walkDir = dir => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) walkDir(p)
      else if (/\.(jsx?|mjs)$/.test(name)) files.push(p)
    }
  }
  walkDir(join(pkgRoot, 'src/client'))
  walkDir(join(pkgRoot, 'src/shared'))
  const hits = []
  for (const f of files) {
    const src = readFileSync(f, 'utf8')
    for (const b of banned) if (src.includes(b)) hits.push(`${f.slice(pkgRoot.length + 1)}: ${b}`)
  }
  assert.deepEqual(hits, [])
  // The built bundle follows the sources. Its Chinese is stored as \uXXXX, so compare the decoded text (#218):
  // on the raw file every `!includes` here passed on any bundle, the one from before #217 too.
  const bundle = readBundleText('dist/client.mjs')
  for (const b of banned) assert.ok(!bundle.includes(b), `dist/client.mjs has no 「${b}」`)
  // Control: the new help text is in the bundle, so this check can turn red as well as green.
  for (const s of ['失败后跳过该模型', '额度耗尽后冻结', '宿主上限', '即改即存；工具下次调用']) assert.ok(bundle.includes(s), `dist/client.mjs has 「${s}」`)
})

// ── Real component render: resident text only, the ⓘ closed by default ──
let workDir = ''
after(() => { if (workDir) rmSync(workDir, { recursive: true, force: true }) })
async function renderFrom(exportName, props) {
  workDir = workDir || mkdtempSync(join(tmpdir(), 'ekko-t217-'))
  const entry = join(workDir, `entry-${exportName}.jsx`)
  const src = exportName === 'TurnBudgetPresets' ? 'AgentManager.jsx' : 'UInfoTip.jsx'
  writeFileSync(entry, [
    `import React from 'react'`,
    `import { renderToStaticMarkup } from 'react-dom/server'`,
    `import { ${exportName} } from ${JSON.stringify(join(pkgRoot, 'src/client/components', src))}`,
    `export function render(props) { return renderToStaticMarkup(React.createElement(${exportName}, props)) }`,
  ].join('\n'))
  const out = join(workDir, `bundle-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`)
  await build({
    entryPoints: [entry], outfile: out, bundle: true, format: 'esm', platform: 'node', jsx: 'automatic',
    loader: { '.css': 'text' }, nodePaths: [join(pkgRoot, 'node_modules')],
    define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  })
  return (await import(pathToFileURL(out).href)).render(props)
}

test('render: the turn block shows one resident line and a closed ⓘ; the four sentences are not in the markup', async () => {
  const html = await renderFrom('TurnBudgetPresets', { value: 0, onPick() {}, budget: { effective: 500, source: 'config', configured: 500 } })
  assert.match(html, /data-testid="agent-host-turn-budget">宿主上限 500 轮<\/span>/)
  assert.match(html, /<button type="button" class="ot-info-tip "[^>]*aria-label="详情"[^>]*aria-expanded="false"[^>]*data-testid="tip-agent-turn-budget"/)
  for (const s of ['HERMES_BRIDGE_MAX_TURNS', 'agent.max_turns', '100000', '会被当成 90', '范围 1–']) assert.ok(!html.includes(s), s)
  assert.doesNotMatch(html, /role="tooltip"/)
})

test('render: FieldHint = ellipsis line with full title + chip + ⓘ', async () => {
  const html = await renderFrom('FieldHint', { text: '失败后跳过该模型，0 = 不跳过', chip: '当前 1 小时', chipTestId: 'c', tip: { title: 't', lines: ['a'] }, tipTestId: 'tip' })
  assert.match(html, /<span class="ot-field-hint" title="失败后跳过该模型，0 = 不跳过">失败后跳过该模型，0 = 不跳过<\/span>/)
  assert.match(html, /<span class="ot-pill-soft ot-field-chip" data-testid="c">当前 1 小时<\/span>/)
  assert.match(html, /data-testid="tip"/)
  const empty = await renderFrom('UInfoTip', { content: { title: '', lines: [] } })
  assert.equal(empty, '', 'no content, no button')
})
