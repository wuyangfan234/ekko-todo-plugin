#!/usr/bin/env node
/**
 * #175: section-by-section size report of the Chief prompt (buildChiefInstructions), with the budgets that
 * keep it from growing back. Re-runnable: `node scripts/chief-prompt-report.mjs` prints the table and exits 1
 * when a hard budget is broken. The fixture is a fixed, realistic stub (one owned project, four agents, eight
 * active cards, a brief, three memories, a short host-memory excerpt); a real board renders more data lines,
 * so the budgets are measured on this fixture, never on a live database. See docs/CHIEF-PROMPT-MAP.md.
 * #246: prints two budget groups (STATIC = the eight fixed sections, TOTAL with and without a real-format Chief
 * token line); `--json` prints the same as JSON.
 */
import { pathToFileURL } from 'node:url'
import { buildChiefInstructions } from '../src/server/prompts.mjs'

/** Section order of the prompt; every name is a `## NAME` line. DATA holds the board data. */
export const CHIEF_SECTION_ORDER = ['ROLE', 'LOOP', 'READ', 'OBSERVE', 'RECORD', 'SCOPE', 'GUARD', 'TOOLS', 'DATA']

/** Hard budgets (asserted here and in tests/t175-chief-prompt-architecture.test.mjs). TOOLS was 3,200; the
 * READ section (≤250) added later was taken out of it, so the total stayed 10,500. #238 trimmed the wording
 * (fixture total 10,428 → 9,408, TOOLS 2,947 → 2,541, READ 250 → 101) and tightened the budgets to match.
 * #246 split the model in two: `staticMax` caps the eight fixed sections (ROLE … TOOLS; DATA excluded, it grows
 * with projects, cards and memories), `totalMax` caps the whole prompt. Static 6,865 → 6,486 after the second trim;
 * staticMax 6,520 keeps the trim locked (34 to spare: a new rule of 50 characters needs a trim elsewhere or an
 * explicit raise of this number). totalMax 10,800 = staticMax + the fixture DATA with a real Chief token line
 * (2,364) + the longest SCOPE branch over the fixture's (+942, first card binds) + ~970 for a larger board.
 * toolsMax and loopObserveMin are unchanged. */
export const CHIEF_HARD_BUDGETS = { staticMax: 6520, totalMax: 10800, toolsMax: 2650, loopObserveMin: 1600 }

/** The eight fixed sections whose sum `staticMax` caps (every section but DATA). */
export const CHIEF_STATIC_SECTIONS = CHIEF_SECTION_ORDER.filter(name => name !== 'DATA')

/** Per-section targets from the #175 spec (characters, measured on the fixture). */
export const CHIEF_SECTION_TARGETS = { ROLE: 300, LOOP: 1800, READ: 150, OBSERVE: 900, RECORD: 900, SCOPE: 800, GUARD: 900, TOOLS: 2650 }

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

/** Sum of the eight fixed sections (DATA excluded) of a rendered prompt. */
export function chiefStaticChars(text) {
  return splitChiefSections(text).filter(s => CHIEF_STATIC_SECTIONS.includes(s.name)).reduce((n, s) => n + s.chars, 0)
}

/** Hard budget check: returns a list of failures ('' entries never appear). */
export function checkChiefPromptBudget(text) {
  const sections = splitChiefSections(text)
  const size = name => sections.filter(s => s.name === name).reduce((n, s) => n + s.chars, 0)
  const failures = []
  const names = sections.map(s => s.name)
  if (names.join(',') !== CHIEF_SECTION_ORDER.join(',')) failures.push(`section order ${names.join(',')} ≠ ${CHIEF_SECTION_ORDER.join(',')}`)
  const staticChars = CHIEF_STATIC_SECTIONS.reduce((n, name) => n + size(name), 0)
  if (staticChars > CHIEF_HARD_BUDGETS.staticMax) failures.push(`static ${staticChars} > ${CHIEF_HARD_BUDGETS.staticMax}`)
  if (text.length > CHIEF_HARD_BUDGETS.totalMax) failures.push(`total ${text.length} > ${CHIEF_HARD_BUDGETS.totalMax}`)
  if (size('TOOLS') > CHIEF_HARD_BUDGETS.toolsMax) failures.push(`TOOLS ${size('TOOLS')} > ${CHIEF_HARD_BUDGETS.toolsMax}`)
  if (size('LOOP') + size('OBSERVE') < CHIEF_HARD_BUDGETS.loopObserveMin) failures.push(`LOOP+OBSERVE ${size('LOOP') + size('OBSERVE')} < ${CHIEF_HARD_BUDGETS.loopObserveMin}`)
  return failures
}

/** A real-format Chief memory token for the fixture topic (mat.<topicId>.<32 hex>), as a launch sends it. */
export function chiefFixtureToken(topicId = chiefPromptFixture().topic.id) {
  return `mat.${topicId}.${'0123456789abcdef'.repeat(2)}`
}

function main() {
  const json = process.argv.includes('--json')
  const text = buildChiefInstructions(chiefPromptFixture())
  const withToken = buildChiefInstructions(chiefPromptFixture({ memoryToken: chiefFixtureToken() }))
  const sections = splitChiefSections(text)
  const staticChars = chiefStaticChars(text)
  const failures = [...checkChiefPromptBudget(text), ...checkChiefPromptBudget(withToken).map(f => `with token: ${f}`)]
  if (json) {
    console.log(JSON.stringify({
      sections: Object.fromEntries(sections.map(s => [s.name, s.chars])),
      static: { chars: staticChars, max: CHIEF_HARD_BUDGETS.staticMax },
      total: { chars: text.length, withToken: withToken.length, max: CHIEF_HARD_BUDGETS.totalMax, marginWithToken: CHIEF_HARD_BUDGETS.totalMax - withToken.length },
      budgets: CHIEF_HARD_BUDGETS, failures,
    }, null, 2))
    if (failures.length) process.exitCode = 1
    return
  }
  const rows = sections.map(s => {
    const target = CHIEF_SECTION_TARGETS[s.name]
    return `${s.name.padEnd(12)} ${String(s.chars).padStart(6)}  ${target ? `≤${target}${s.chars > target ? '  (over target)' : ''}` : ''}`
  })
  console.log(`section      chars  target\n${rows.join('\n')}`)
  console.log(`${'STATIC'.padEnd(12)} ${String(staticChars).padStart(6)}  ≤${CHIEF_HARD_BUDGETS.staticMax}  (eight fixed sections, DATA excluded)`)
  console.log(`${'TOTAL'.padEnd(12)} ${String(text.length).padStart(6)}  ≤${CHIEF_HARD_BUDGETS.totalMax}`)
  console.log(`${'TOTAL+TOKEN'.padEnd(12)} ${String(withToken.length).padStart(6)}  ≤${CHIEF_HARD_BUDGETS.totalMax}  (real-format Chief token line; margin ${CHIEF_HARD_BUDGETS.totalMax - withToken.length})`)
  const loopObserve = sections.filter(s => s.name === 'LOOP' || s.name === 'OBSERVE').reduce((n, s) => n + s.chars, 0)
  console.log(`LOOP+OBSERVE ${String(loopObserve).padStart(6)}  ≥${CHIEF_HARD_BUDGETS.loopObserveMin}`)
  if (failures.length) {
    console.error(`FAIL: ${failures.join('; ')}`)
    process.exitCode = 1
  } else console.log('OK: all hard budgets hold')
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main()
