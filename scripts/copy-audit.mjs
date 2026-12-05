#!/usr/bin/env node
// Todo 217: settings copy audit. Compares the resident help text of the rewritten settings (what is on screen
// without opening any ⓘ) between a git ref (default `main`) and the working tree, counts Han characters, checks
// the banned spoken-style phrases, and checks that every key fact can still be found somewhere in the UI sources
// (resident line or ⓘ). Exit 1 when the reduction is below 45 %, a banned phrase is found or a fact is missing.
//   node scripts/copy-audit.mjs [--ref main] [--json]
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const ref = args.includes('--ref') ? args[args.indexOf('--ref') + 1] : 'main'
const asJson = args.includes('--json')

const han = s => (String(s).match(/\p{Script=Han}/gu) || []).length
const atRef = rel => execFileSync('git', ['show', `${ref}:${rel}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 })
const now = rel => readFileSync(join(root, rel), 'utf8')

/** Imports a module of `ref` (its whole src/ tree extracted into a temp dir) or of the working tree. */
const tmp = mkdtempSync(join(tmpdir(), 'copy-audit-'))
let extracted = false
async function importAt(which, rel) {
  if (which === 'now') return import(pathToFileURL(join(root, rel)).href)
  if (!extracted) {
    const tar = execFileSync('git', ['archive', '--format=tar', ref, 'src'], { cwd: root, maxBuffer: 256 << 20 })
    execFileSync('tar', ['-x', '-C', tmp], { input: tar })
    extracted = true
  }
  return import(pathToFileURL(join(tmp, rel)).href)
}

const budget500 = { effective: 500, source: 'config', configured: 500 }

/**
 * Each entry: the text a user reads without opening anything, before and after. `probe` strings must exist in the
 * matching source, so the table cannot drift from the code.
 */
async function entries() {
  const tbOld = await importAt('ref', 'src/shared/turn-budget.mjs')
  const tbNew = await importAt('now', 'src/shared/turn-budget.mjs')
  const tvOld = await importAt('ref', 'src/client/trust-view.js')
  const tvNew = await importAt('now', 'src/client/trust-view.js')
  const ixOld = await importAt('ref', 'src/client/interaction.js')
  const ixNew = await importAt('now', 'src/client/interaction.js')
  const AM = 'src/client/components/AgentManager.jsx'
  const SP = 'src/client/components/SettingsPanel.jsx'
  return [
    { id: 'Agent · 失败冷却', file: AM,
      before: '限流、报错等失败后，这段时间内新任务直接从下一套起跑（0–43200，0 = 不冷却；当前 1 小时）',
      beforeProbe: '限流、报错等失败后，这段时间内新任务直接从下一套起跑（0–43200，0 = 不冷却；当前 ',
      after: '失败后跳过该模型，0 = 不跳过 · 当前 1 小时', afterProbe: "'失败后跳过该模型，0 = 不跳过'" },
    { id: 'Agent · 额度耗尽冷却', file: AM,
      before: '配额、周额度等用尽时冻结这么久（0–43200，0 = 沿用普通冷却；当前 7 天）。用了重置卡可在下方逐套「解除」',
      beforeProbe: '配额、周额度等用尽时冻结这么久（0–43200，0 = 沿用普通冷却；当前 ',
      after: '额度耗尽后冻结，0 = 沿用上行 · 当前 7 天', afterProbe: "'额度耗尽后冻结，0 = 沿用上行'" },
    { id: 'Agent · 轮次上限', file: AM,
      before: `0 为不限，范围 1–2000。${tbOld.turnBudgetNote(budget500)}`, beforeProbe: '0 为不限，范围 1–',
      after: tbNew.turnBudgetHint(budget500), afterProbe: 'turnBudgetHint(budget)' },
    { id: '配置中心 · 总管不直接改代码', file: SP,
      before: '总管只理解需求、写任务书、派工和验收，读项目资料不限次数。它若自己改文件、跑命令或开子代理，会在对话里提醒你，但不会中止这一轮。',
      after: '总管只派工验收；越界改动仅提醒，不中止本轮' },
    { id: '配置中心 · 卡住自愈', file: SP,
      before: '构建/审查长时间没有任何事件时先提示，超过上限自动退回（保留工作树与分支）',
      after: '无事件先提示，超阈值自动退回（保留工作树）' },
    { id: '配置中心 · 总管权限生效说明', file: 'src/client/trust-view.js',
      before: tvOld.SETTING_EFFECT.chiefAuthority, after: tvNew.SETTING_EFFECT.chiefAuthority },
    { id: '看板 · AUTO 值守说明', file: 'src/client/trust-view.js',
      before: tvOld.autoWatchSummary({ autopilot: true }).title, after: tvNew.autoWatchSummary({ autopilot: true }).title },
    { id: '看板 · AUTO 关说明', file: 'src/client/trust-view.js',
      before: tvOld.autoWatchSummary({ autopilot: false }).title, after: tvNew.autoWatchSummary({ autopilot: false }).title },
    ...['agent', 'topic', 'quota'].map(kind => ({
      id: `删除确认 · ${kind}`, file: 'src/client/interaction.js',
      before: ixOld.dangerCopy(kind, {}).body[0], after: ixNew.dangerCopy(kind, {}).body[0],
    })),
  ]
}

const BANNED = ['这么久', '要放宽', '不是不限', '会在对话里提醒你', '但不会中止这一轮', '用了重置卡']
/** Key facts that must stay findable in the UI sources (resident line or ⓘ). */
const FACTS = [
  ['HERMES_BRIDGE_MAX_TURNS', 'src/shared/turn-budget.mjs'],
  ['~/.hermes/config.yaml 的 agent.max_turns', 'src/shared/turn-budget.mjs'],
  ['写 0 会被当成 ${HOST_BRIDGE_DEFAULT_TURNS}', 'src/shared/turn-budget.mjs'],
  ['如 100000），对新建的会话生效', 'src/shared/turn-budget.mjs'],
  ['宿主按默认 90', 'src/shared/turn-budget.mjs'],
  ['当前宿主不接受单个 Agent 的轮次设置', 'src/shared/turn-budget.mjs'],
  ['从下一套起跑', 'src/client/components/AgentManager.jsx'],
  ['构建、审查与总管起跑', 'src/client/components/AgentManager.jsx'],
  ['quota / usage limit / plan limit', 'src/client/components/AgentManager.jsx'],
  ['可在下方逐套「解除」', 'src/client/components/AgentManager.jsx'],
  ['范围 0–${MAX_COOLDOWN_MINUTES} 分钟', 'src/client/components/AgentManager.jsx'],
  ['读项目资料不限次数', 'src/client/components/SettingsPanel.jsx'],
  ['本轮不中止', 'src/client/components/SettingsPanel.jsx'],
  ['保留工作树与分支', 'src/client/components/SettingsPanel.jsx'],
  ['部署放行', 'src/client/trust-view.js'],
  ['输入框工具条打开 AUTO', 'src/client/trust-view.js'],
  ['无法恢复', 'src/client/interaction.js'],
]

function uiFiles() {
  const out = []
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (/\.(jsx?|mjs)$/.test(name)) out.push(p)
    }
  }
  walk(join(root, 'src/client'))
  walk(join(root, 'src/shared'))
  return out
}

try {
  const rows = await entries()
  const problems = []
  for (const r of rows) {
    const probeOld = r.beforeProbe || r.before
    const probeNew = r.afterProbe || r.after
    if (r.file && !atRef(r.file).includes(probeOld) && !r.file.endsWith('.js')) problems.push(`${r.id}: before text not found in ${ref}:${r.file}`)
    if (r.file && !now(r.file).includes(probeNew) && !r.file.endsWith('.js')) problems.push(`${r.id}: after text not found in ${r.file}`)
  }
  const before = rows.reduce((n, r) => n + han(r.before), 0)
  const afterN = rows.reduce((n, r) => n + han(r.after), 0)
  const drop = before ? (before - afterN) / before : 0
  const bannedHits = []
  for (const f of uiFiles()) {
    const src = readFileSync(f, 'utf8')
    for (const b of BANNED) if (src.includes(b)) bannedHits.push(`${f.slice(root.length + 1)}: ${b}`)
  }
  const missingFacts = FACTS.filter(([needle, file]) => !now(file).includes(needle)).map(([n, f]) => `${f}: ${n}`)
  if (drop < 0.45) problems.push(`reduction ${(drop * 100).toFixed(1)}% < 45%`)
  if (bannedHits.length) problems.push(`banned phrases: ${bannedHits.join('; ')}`)
  if (missingFacts.length) problems.push(`missing facts: ${missingFacts.join('; ')}`)
  const report = { ref, rows: rows.map(r => ({ id: r.id, before: r.before, beforeHan: han(r.before), after: r.after, afterHan: han(r.after) })), before, after: afterN, dropPct: Number((drop * 100).toFixed(1)), bannedHits, missingFacts, problems }
  if (asJson) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(`| 位置 | 改前（汉字） | 改后（汉字） |\n|---|---|---|`)
    for (const r of report.rows) console.log(`| ${r.id} | ${r.before}（${r.beforeHan}） | ${r.after}（${r.afterHan}） |`)
    console.log(`| 合计 | ${before} | ${afterN}（下降 ${report.dropPct}%） |`)
    console.log(`banned phrases: ${bannedHits.length}; facts kept: ${FACTS.length - missingFacts.length}/${FACTS.length}`)
    if (problems.length) console.log(`FAIL: ${problems.join(' | ')}`)
    else console.log('OK')
  }
  process.exitCode = problems.length ? 1 : 0
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
