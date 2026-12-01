#!/usr/bin/env node
/**
 * #175: section-by-section size report of the Chief prompt (buildChiefInstructions), with the budgets that
 * keep it from growing back. Re-runnable: `node scripts/chief-prompt-report.mjs` prints the table and exits 1
 * when a hard budget is broken. The fixture is a fixed, realistic stub (one owned project, four agents, eight
 * active cards, a brief, three memories, a short host-memory excerpt); a real board renders more data lines,
 * so the budgets are measured on this fixture, never on a live database. See docs/CHIEF-PROMPT-MAP.md.
 */
import { pathToFileURL } from 'node:url'
import { buildChiefInstructions } from '../src/server/prompts.mjs'

/** Section order of the prompt; every name is a `## NAME` line. DATA holds the board data. */
export const CHIEF_SECTION_ORDER = ['ROLE', 'LOOP', 'READ', 'OBSERVE', 'RECORD', 'SCOPE', 'GUARD', 'TOOLS', 'DATA']

/** Hard budgets (asserted here and in tests/t175-chief-prompt-architecture.test.mjs). TOOLS was 3,200; the
 * READ section (≤250) added later was taken out of it, so the total stays 10,500. */
export const CHIEF_HARD_BUDGETS = { totalMax: 10500, toolsMax: 2950, loopObserveMin: 1600 }

/** Per-section targets from the #175 spec (characters, measured on the fixture). */
export const CHIEF_SECTION_TARGETS = { ROLE: 300, LOOP: 1800, READ: 250, OBSERVE: 900, RECORD: 900, SCOPE: 800, GUARD: 900, TOOLS: 2950 }

const CHIEF_SYSTEM_PROMPT = '你是 Ekko ToDo 的大总管，作为用户跨项目的统一编排入口。负责拆解目标、在隔离 Git Worktree 中调度开发 Agent 执行、安排跨引擎独立审查，并可在授权范围内管理 Agent 配置、主备模型链、总管章程与持久记忆；仅在真正需要人工决策或部署红线处暂停询问用户。'

/** The fixed input of the report. `overrides` replaces top-level keys (used by the tests' counter-examples). */
export function chiefPromptFixture(overrides = {}) {
  const project = {
    id: 'proj-0001', name: 'ekko-todo', displayName: 'Ekko ToDo', defaultBranch: 'main', repoPath: '/repo/ekko-todo',
    githubRepo: 'owner/ekko-todo',
    autopilot: { autoDispatch: true, autoAnswerRoutine: true, autoMergeAfterReview: true, requireHumanForDeploy: true },
  }
  const agent = (id, name, role, roleLabel, model) => ({
    id, name, role, roleLabel, engine: 'hermes', mode: 'session', provider: 'custom', model,
    reasoningEffort: 'high', modelConfigs: [{}, {}], autoFallback: true, sandboxMode: 'workspace-write',
  })
  const titles = [
    '重构总管底层提示词：写进编排协议并锁住字符预算', 'get-state 列表/详情分离与 Keyset 分页',
    '看门狗：宿主不可用时不批量退回', '话题消息冷表迁移（只删 system 回执）',
    '审查停轮后卡片回退补一行时间线', '设置面板：卡住自愈阈值说明文案',
    'dist 合并冲突的重建核对脚本', '手机端看板泳道滑动卡顿排查',
  ]
  const phases = [['building', 'agent', 'build'], ['review', 'chief', 'approved'], ['queued', 'agent', 'build'], ['confirm', 'chief', 'plan']]
  return {
    topic: {
      id: 'tp-0001', title: '优化总管提示词', autopilot: true, isUserNamed: true, projectId: project.id,
      brief: {
        goal: '总管提示词写进理解/拆解/观察协议，并用测试锁住字符预算',
        progress: '#175 已派发（分支 ekko-todo/proj-0001-175）',
        next: '等 #175 回交后核对 diff 与预算表（总管）',
      },
    },
    projects: [project],
    agents: [
      agent('agent-chief', '大总管', 'chief', '总管', 'claude-opus'),
      agent('agent-builder', '平台主程', 'builder', '主程', 'claude-opus'),
      agent('agent-reviewer', '独立审查', 'reviewer', '审查', 'gpt-codex'),
      agent('agent-writer', '文案', 'custom', '文案编辑', 'claude-sonnet'),
    ],
    activeTodos: titles.map((title, i) => {
      const [phase, gateOwner, gateKind] = phases[i % phases.length]
      return { number: 168 + i, id: `td-000${i}`, phase, gateOwner, gateKind, title }
    }),
    chiefAgent: { systemPrompt: CHIEF_SYSTEM_PROMPT, memoryEnabled: true },
    settings: { chiefStrictOrchestration: true, chiefAuthority: {} },
    memories: [
      { scope: 'chief', category: 'convention', title: '派工前先合 main', content: '碰 src/ 的卡，任务书第一条写 git merge origin/main；交付前再核 merge-base。' },
      { scope: 'project', category: 'decision', title: 'dist 冲突只重建', content: 'dist/** merge=binary，冲突一律 npm run build 重建后提交，禁止手工解。' },
      { scope: 'chief', pinned: true, title: '汇报口径', content: '结论先行，附命令与输出；未验证写未验证。' },
    ],
    hostMemorySnippet: '用户偏好：结论先行；中文简体；北京时间。反感空转与重复确认。',
    firstCardBinds: false,
    ...overrides,
  }
}

/** Splits a rendered prompt into its `## NAME` sections. Text before the first header goes to '(preamble)'. */
export function splitChiefSections(text) {
  const out = []
  let cur = { name: '(preamble)', lines: [] }
  for (const line of String(text).split('\n')) {
    const m = /^## ([A-Z]+)\b/.exec(line)
    if (m) {
      out.push(cur)
      cur = { name: m[1], lines: [line] }
    } else cur.lines.push(line)
  }
  out.push(cur)
  return out
    .filter(s => s.name !== '(preamble)' || s.lines.join('\n').trim())
    .map(s => ({ name: s.name, text: s.lines.join('\n'), chars: s.lines.join('\n').length }))
}

/** Hard budget check: returns a list of failures ('' entries never appear). */
export function checkChiefPromptBudget(text) {
  const sections = splitChiefSections(text)
  const size = name => sections.filter(s => s.name === name).reduce((n, s) => n + s.chars, 0)
  const failures = []
  const names = sections.map(s => s.name)
  if (names.join(',') !== CHIEF_SECTION_ORDER.join(',')) failures.push(`section order ${names.join(',')} ≠ ${CHIEF_SECTION_ORDER.join(',')}`)
  if (text.length > CHIEF_HARD_BUDGETS.totalMax) failures.push(`total ${text.length} > ${CHIEF_HARD_BUDGETS.totalMax}`)
  if (size('TOOLS') > CHIEF_HARD_BUDGETS.toolsMax) failures.push(`TOOLS ${size('TOOLS')} > ${CHIEF_HARD_BUDGETS.toolsMax}`)
  if (size('LOOP') + size('OBSERVE') < CHIEF_HARD_BUDGETS.loopObserveMin) failures.push(`LOOP+OBSERVE ${size('LOOP') + size('OBSERVE')} < ${CHIEF_HARD_BUDGETS.loopObserveMin}`)
  return failures
}

function main() {
  const text = buildChiefInstructions(chiefPromptFixture())
  const sections = splitChiefSections(text)
  const rows = sections.map(s => {
    const target = CHIEF_SECTION_TARGETS[s.name]
    return `${s.name.padEnd(12)} ${String(s.chars).padStart(6)}  ${target ? `≤${target}${s.chars > target ? '  (over target)' : ''}` : ''}`
  })
  console.log(`section      chars  target\n${rows.join('\n')}\n${'TOTAL'.padEnd(12)} ${String(text.length).padStart(6)}  ≤${CHIEF_HARD_BUDGETS.totalMax}`)
  const loopObserve = sections.filter(s => s.name === 'LOOP' || s.name === 'OBSERVE').reduce((n, s) => n + s.chars, 0)
  console.log(`LOOP+OBSERVE ${String(loopObserve).padStart(6)}  ≥${CHIEF_HARD_BUDGETS.loopObserveMin}`)
  const failures = checkChiefPromptBudget(text)
  if (failures.length) {
    console.error(`FAIL: ${failures.join('; ')}`)
    process.exitCode = 1
  } else console.log('OK: all hard budgets hold')
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main()
