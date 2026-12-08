/**
 * #175: the Chief prompt is seven fixed sections (ROLE, LOOP, OBSERVE, RECORD, SCOPE, GUARD, TOOLS) and the
 * board data (DATA), with the orchestration protocol written in and the size budgets locked.
 * Section map and where new rules go: docs/CHIEF-PROMPT-MAP.md. Report: node scripts/chief-prompt-report.mjs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildChiefInstructions } from '../src/server/prompts.mjs'
import { CHIEF_MEMORY_FALLBACK } from '../src/shared/chief-guard.mjs'
import { MEMORY_TOKEN_SHAPE } from '../src/server/memory-token.mjs'
import {
  CHIEF_SECTION_ORDER, CHIEF_HARD_BUDGETS, CHIEF_SECTION_TARGETS, CHIEF_STATIC_SECTIONS,
  chiefPromptFixture, chiefFixtureToken, chiefStaticChars, splitChiefSections, checkChiefPromptBudget,
} from '../scripts/chief-prompt-report.mjs'
import { compareRenders, markerVariants, MARKER_MOVES } from '../scripts/chief-prompt-markers.mjs'

const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
const render = (overrides = {}) => buildChiefInstructions(chiefPromptFixture(overrides))
const section = (text, name) => splitChiefSections(text).find(s => s.name === name)?.text || ''

test('#175 order: eight fixed sections then DATA, each a `## NAME` line, in every scope branch and strict mode', () => {
  assert.deepEqual(CHIEF_SECTION_ORDER, ['ROLE', 'LOOP', 'READ', 'OBSERVE', 'RECORD', 'SCOPE', 'GUARD', 'TOOLS', 'DATA'])
  const variants = [
    render(),
    render({ topic: { ...chiefPromptFixture().topic, projectId: '' }, firstCardBinds: true }),
    render({ topic: { ...chiefPromptFixture().topic, projectId: '' }, firstCardBinds: false }),
    render({ settings: { chiefStrictOrchestration: false, chiefAuthority: {} } }),
  ]
  for (const text of variants) {
    assert.deepEqual(splitChiefSections(text).map(s => s.name), CHIEF_SECTION_ORDER)
    assert.ok(text.startsWith('## ROLE\n'), 'nothing before ROLE')
  }
})

test('#175 ROLE: the Chief system prompt first, the charter right after it (#238: the GUARD-duplicate line is gone)', () => {
  const text = render({ settings: { chiefStrictOrchestration: true, chiefAuthority: {}, charter: '章程：先合 main 再派工' } })
  const role = section(text, 'ROLE')
  const sys = chiefPromptFixture().chiefAgent.systemPrompt
  assert.equal(role.split('\n')[1], sys, 'the system prompt is the first line under ## ROLE')
  assert.ok(role.indexOf(sys) < role.indexOf('Standing Charter (User-authored team rules — highest priority):'))
  assert.ok(role.includes('章程：先合 main 再派工'))
  // #238 R4: the line repeated GUARD's write boundary; GUARD keeps it.
  assert.doesNotMatch(role, /产出是判断、拆解、派发与验收，不是代码/)
  assert.match(section(text, 'GUARD'), /写的边界/)
  assert.ok(section(render(), 'ROLE').length <= CHIEF_SECTION_TARGETS.ROLE, 'ROLE within its target without a charter')
})

test('#175 budget: total ≤ 10,800 on the fixture (13,714 before #175; 10,500 until #238; 9,600 until #246 split static from total)', () => {
  const text = render()
  assert.ok(text.length <= CHIEF_HARD_BUDGETS.totalMax, `total ${text.length}`)
  assert.equal(CHIEF_HARD_BUDGETS.totalMax, 10800)
})

test('#246 budget: the eight fixed sections (DATA excluded) sum to ≤ 6,520 (6,865 before #246)', () => {
  assert.deepEqual(CHIEF_STATIC_SECTIONS, ['ROLE', 'LOOP', 'READ', 'OBSERVE', 'RECORD', 'SCOPE', 'GUARD', 'TOOLS'])
  assert.equal(CHIEF_HARD_BUDGETS.staticMax, 6520)
  const text = render()
  const n = chiefStaticChars(text)
  assert.equal(n, CHIEF_STATIC_SECTIONS.reduce((sum, name) => sum + section(text, name).length, 0))
  assert.ok(n <= CHIEF_HARD_BUDGETS.staticMax, `static ${n}`)
  assert.ok(n <= 6865 - 350, `the #246 trim holds: static ${n}`)
  // DATA does not count: a much larger board leaves the static sum as it is.
  const big = render({ activeTodos: Array.from({ length: 15 }, (_, i) => ({ number: i, id: `td-${i}`, phase: 'queued', gateOwner: 'agent', gateKind: 'build', title: '很长的标题'.repeat(8) })) })
  assert.equal(chiefStaticChars(big), n)
  assert.ok(checkChiefPromptBudget(big).every(f => !f.startsWith('static ')))
})

test('#246 budget: with a real-format Chief token (mat.<topicId>.<32hex>) the total keeps ≥ 400 under totalMax', () => {
  const token = chiefFixtureToken()
  assert.match(token, MEMORY_TOKEN_SHAPE)
  assert.ok(token.startsWith(`mat.${chiefPromptFixture().topic.id}.`))
  const text = render({ memoryToken: token })
  assert.ok(text.includes(token))
  assert.ok(CHIEF_HARD_BUDGETS.totalMax - text.length >= 400, `margin ${CHIEF_HARD_BUDGETS.totalMax - text.length}`)
  assert.deepEqual(checkChiefPromptBudget(text), [])
})

test('#175 budget: TOOLS ≤ 2,650 (2,950 until #238 trimmed it to 2,541), READ ≤ 150', () => {
  const n = section(render(), 'TOOLS').length
  assert.ok(n > 0 && n <= CHIEF_HARD_BUDGETS.toolsMax, `TOOLS ${n}`)
  assert.equal(CHIEF_HARD_BUDGETS.toolsMax, 2650)
  assert.equal(CHIEF_SECTION_TARGETS.READ, 150)
  assert.equal(CHIEF_SECTION_TARGETS.TOOLS, CHIEF_HARD_BUDGETS.toolsMax, 'the TOOLS target is the hard budget')
})

test('#175 budget: LOOP + OBSERVE ≥ 1,600, and every protocol section within its target', () => {
  const text = render()
  const n = section(text, 'LOOP').length + section(text, 'OBSERVE').length
  assert.ok(n >= CHIEF_HARD_BUDGETS.loopObserveMin, `LOOP+OBSERVE ${n}`)
  for (const [name, max] of Object.entries(CHIEF_SECTION_TARGETS)) {
    assert.ok(section(text, name).length <= max, `${name} ${section(text, name).length} > ${max}`)
  }
  assert.deepEqual(checkChiefPromptBudget(text), [])
})

test('#175 understand: three levels of fact, unverified guesses marked, acceptance checklist written by the Chief (#192)', () => {
  const loop = section(render(), 'LOOP')
  assert.match(loop, /事实分三级——用户原话（引述）\/ 已核实（带出处：文件:行、命令与其输出）\/ 推测（必须标注）/)
  assert.match(loop, /禁：推测写成事实；用假设填空/)
  assert.match(loop, /做完是什么样/)
  // #192: the Chief now writes the checklist itself (create_todo acceptance) and checks it item by item.
  assert.match(loop, /create_todo 的 acceptance（1–8 条可核验检查项，用户给了判据就逐字照录）/)
  assert.match(loop, /complete_todo \/ merge_build 带 acceptance_results/)
})

test('#175 dispatch: the spec is self-contained (no "see a later message" placeholder) in four fixed parts', () => {
  const loop = section(render(), 'LOOP')
  assert.match(loop, /spec 必须自足/)
  assert.match(loop, /「详见后续消息 \/ 见某外部文件」这类占位/)
  assert.match(loop, /外部文件只作附加证据，关键事实写进 spec 正文/)
  assert.match(loop, /① 用户原话（逐字）② 已核实事实（带出处）③ 硬约束 \/ 非目标 ④ 开放问题/)
  assert.match(loop, /目标 \/ 产出形态[^\n]*\/ 可用素材[^\n]*\/ 边界/)
  assert.match(loop, /只报一行：卡号 \+ 做什么 \+ 谁在做/)
})

test('#175 split: three criteria decide parallel or serial; serial cards name the prior card and its commit', () => {
  const loop = section(render(), 'LOOP')
  assert.match(loop, /并行三判据 ① 能否独立合并 \/ 独立验收 ② 是否改同一文件或同一模块 ③ 是否有先后依赖/)
  assert.match(loop, /三条全过 → 并派；任一不过 → 串行[^\n]*「前置卡 \+ 合入提交」/)
  assert.match(loop, /一卡一成果/)
})

test('#175 split: the same file touched by cards in flight must be named (dist/server.mjs)', () => {
  const loop = section(render(), 'LOOP')
  assert.match(loop, /同文件面必须点名[^\n]*dist\/server\.mjs[^\n]*要么串行，要么两张 spec 各写改区与「不得触碰对方改区」/)
})

test('#175 observe: progress is queried, not remembered; three failures force another route', () => {
  const loop = section(render(), 'LOOP')
  assert.match(loop, /进度靠查，不靠记/)
  assert.match(loop, /list_todos \/ get_todo_detail \/ get_todo_diff \/ get_todo_conversation \/ inspect_project_repo/)
  assert.match(loop, /同一卡连续 3 次失败或退回 → 禁止原样重派，必须换路（换 agent \/ 换切法 \/ 拆小）并记进 brief/)
})

test('#175 observe: a review loop of 24 hours in one topic stops the patch cycle', () => {
  assert.match(section(render(), 'LOOP'), /24 小时内同一话题多张卡反复进审查环 → 停补丁循环，改开研究 \/ 重设计卡/)
})

test('#175 report (#238 R12): conclusion first with evidence and pending decisions, nothing repeated from the last turn', () => {
  const loop = section(render(), 'LOOP')
  assert.match(loop, /汇报结论先行，带证据与待你决策项/)
  assert.doesNotMatch(loop, /汇报五段|≤6 行/)
  assert.match(loop, /派完只报一行：卡号 \+ 做什么 \+ 谁在做/)
  assert.doesNotMatch(loop, /派完重述 spec/)
  assert.match(loop, /不重述上一轮已发过的内容/)
  assert.match(loop, /【收口】\n- 话题内的卡全部落地 → brief 更新为「已完成 \+ 交付物位置 \+ 遗留项」/)
})

test('#175 READ (#238 R5): right after LOOP, ≤150 chars, only the cost order of the plugin\'s own card tools', () => {
  const text = render()
  const names = splitChiefSections(text).map(s => s.name)
  assert.equal(names[names.indexOf('LOOP') + 1], 'READ')
  const read = section(text, 'READ')
  assert.ok(read.length > 0 && read.length <= CHIEF_SECTION_TARGETS.READ, `READ ${read.length}`)
  const lines = read.split('\n').filter(Boolean)
  assert.equal(lines.length, 2, 'heading + one rule')
  for (const w of ['get_todo_diff', 'get_todo_detail', '缺失', '截断', 'get_todo_conversation', '69.9%']) assert.ok(lines[1].includes(w), `READ lacks ${w}`)
  // The generic reading tips are in the host tool descriptions; they must not come back here.
  assert.doesNotMatch(read, /References|grep -n|offset\/limit|wc -l|--stat|不重读/)
  const removed = text.replace(read + '\n', '')
  assert.ok(checkChiefPromptBudget(removed).some(f => f.startsWith('section order')), 'missing READ breaks the order')
})

test('#175 OBSERVE: a table of the six arrival states, each with evidence / move on / ask', () => {
  const obs = section(render(), 'OBSERVE')
  assert.match(obs, /\| 到达态 \| 先看 \| 可自行推进 \| 必须问人 \|/)
  const rows = obs.split('\n').filter(l => l.startsWith('| ') && !l.startsWith('| 到达态'))
  assert.deepEqual(rows.map(r => r.split('|')[1].trim()), ['confirm', 'review/approved', 'review/changes', 'failed', 'deliverable', 'question（chief 代答）'])
  for (const r of rows) assert.equal(r.split('|').length, 6, `four cells: ${r}`)
  assert.match(obs, /confirm_plan/)
  assert.match(obs, /merge_build/)
  assert.match(obs, /逐条返工指令（带 file:line）用 message_todo 下发 \|/)
  assert.doesNotMatch(obs, /请按意见修改/, '#238 R10')
  assert.match(obs, /不跑 review \/ merge/)
  assert.match(obs, /越权 → ask_user（规则 12）/)
})

test('#175 RECORD: the brief is a ledger with update moments; #171 fallback single-sourced', () => {
  const rec = section(render(), 'RECORD')
  assert.match(rec, /brief 是账本不是日记：Goal=完成形态；Progress=已完成 \+ 证据；Next=下一动作 \+ 谁做/)
  assert.match(rec, /Waiting=[^；]+；Blocked=/)
  assert.match(rec, /更新时机：派发后 \/ 过关后 \/ 失败后 \/ 决策后/)
  assert.ok(rec.includes(CHIEF_MEMORY_FALLBACK))
  assert.equal(render().split(CHIEF_MEMORY_FALLBACK).length - 1, 1, 'the fallback appears once')
  const src = read('src/server/prompts.mjs')
  assert.equal((src.match(/CHIEF_MEMORY_FALLBACK/g) || []).length, 2, 'imported once, used once')
  assert.equal((src.match(/injectHostMemory/g) || []).length, 1, 'one host-memory switch')
})

test('#175 SCOPE: short lines, every earlier meaning kept', () => {
  const owned = section(render(), 'SCOPE')
  assert.ok(owned.split('\n').every(l => l.length <= 260), 'no long single-sentence block')
  assert.match(owned, /CALLER_AMBIGUOUS[^\n]*caller_topic_id=tp-0001[^\n]*本名直呼/)
  assert.match(owned, /actually belongs to another project, call set_topic_project/)
  assert.match(owned, /never send the user to the topic menu/)
  assert.match(owned, /只读，用户在本话题明说要处理时才接管/)
  assert.match(owned, /挂到那个项目的话题/)
  const open = section(render({ topic: { ...chiefPromptFixture().topic, projectId: '' }, firstCardBinds: true }), 'SCOPE')
  assert.match(open, /The first card you create here fixes it/)
  assert.match(open, /Never take a card over on your own/)
})

test('#175 GUARD: read freedom / write boundary / when to stop, behind the strict switch', () => {
  const guard = section(render(), 'GUARD')
  assert.match(guard, /你是派工者，不是执行者（改动执行会被提醒）/)
  assert.doesNotMatch(guard, /IRON LAW|Keep reasoning short|Dispatch rule/)
  assert.match(guard, /读的自由/)
  assert.match(guard, /写的边界/)
  assert.match(guard, /何时停手：能说清目标与验收方式，就 create_todo 并 run_build 派给项目 owner agent（ownerAgentId）/)
  assert.match(guard, /实现细节写进 spec 交给 Worker；只为真正的决策或审批找用户/)
  const loose = section(render({ settings: { chiefStrictOrchestration: false, chiefAuthority: {} } }), 'GUARD')
  assert.doesNotMatch(loose, /你是派工者/)
  assert.match(loose, /Do not edit project source code directly when a builder agent is available/)
})

test('#175 TOOLS: grouped, every routing meaning kept, the old duplicated deferred-tool text merged', () => {
  const tools = section(render(), 'TOOLS')
  assert.match(tools, /`run_build`（槽位满自动进 queued/)
  assert.match(tools, /`retry_merge`（仅限因合并失败停在 failed 的卡/)
  assert.match(tools, /不用宿主 `clarify`[^\n]*改用 ask_user/)
  assert.match(tools, /`list_schedules`、`create_schedule`、`update_schedule`、`delete_schedule`/)
  assert.match(tools, /`get_system_config`、`configure_chief`、`configure_agent`/)
  assert.match(tools, /`@AgentName`[^\n]*本地路径/)
  assert.match(tools, /autopilot 开且项目允许 auto-merge[^\n]*NEVER bypass a locked deployment redline/)
  // #238 R6/R7: no capitals; the facts and the detection notice stay.
  assert.match(tools, /^9\. 不 sleep、不轮询、不读 Ekko ToDo 的 SQLite[^\n]*状态变化会唤醒你，简报后结束本轮（忙等会被检测并停轮）/m)
  assert.doesNotMatch(tools, /NEVER busy-wait|END your turn|IMMEDIATELY|NEVER describe/)
  assert.equal((tools.match(/^6\. /gm) || []).length, 1, 'the duplicated rule 6 is gone')
  assert.equal((tools.match(/延迟工具/g) || []).length, 1, 'deferred tools described once')
  assert.match(tools, /^10\. 延迟工具：Ekko ToDo 工具名已知，直接 tool_call[^\n]*tool_describe 一次即可调用，同一轮不必再描述/m)
  const nums = (tools.match(/^(\d+)\. /gm) || []).map(s => Number(s))
  assert.deepEqual(nums, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])
})

test('#175 counter-example: a longer TOOLS section or a missing LOOP turns the budget check red', () => {
  const text = render()
  assert.deepEqual(checkChiefPromptBudget(text), [])
  const longer = text.replace('## TOOLS\n', `## TOOLS\n${'x'.repeat(400)}\n`)
  assert.ok(checkChiefPromptBudget(longer).some(f => f.startsWith('TOOLS ')), 'TOOLS +400 is caught')
  const sections = splitChiefSections(text)
  const noLoop = sections.filter(s => s.name !== 'LOOP').map(s => s.text).join('\n')
  const failures = checkChiefPromptBudget(noLoop)
  assert.ok(failures.some(f => f.startsWith('section order')), 'missing LOOP breaks the order')
  assert.ok(failures.some(f => f.startsWith('LOOP+OBSERVE')), 'missing LOOP breaks the protocol floor')
  const bloated = text.replace('## DATA\n', `## DATA\n${'y'.repeat(2200)}\n`)
  assert.ok(checkChiefPromptBudget(bloated).some(f => f.startsWith('total ')), 'total +2200 is caught')
  assert.ok(checkChiefPromptBudget(bloated).every(f => !f.startsWith('static ')), 'DATA growth is not static growth')
  // #246: 50 more characters in any fixed section break the static budget.
  for (const name of CHIEF_STATIC_SECTIONS) {
    const sec = section(text, name)
    const longer50 = text.replace(sec, `${sec}${'s'.repeat(50)}`)
    assert.equal(chiefStaticChars(longer50), chiefStaticChars(text) + 50)
    assert.ok(checkChiefPromptBudget(longer50).some(f => f.startsWith('static ')), `${name} +50 is caught`)
  }
})

test('#175 counter-example on the source: a mutant prompts.mjs without LOOP or with padded TOOLS fails the check', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t175-'))
  try {
    mkdirSync(join(root, 'server'))
    mkdirSync(join(root, 'shared'))
    writeFileSync(join(root, 'shared', 'chief-guard.mjs'), read('src/shared/chief-guard.mjs'))
    // #241: prompts.mjs imports the token shape from its sibling.
    writeFileSync(join(root, 'server', 'memory-token.mjs'), read('src/server/memory-token.mjs'))
    const src = read('src/server/prompts.mjs')
    const mutants = {
      'no-loop': src.replace('    CHIEF_LOOP_SECTION,\n', ''),
      'long-tools': src.replace("    'Available MCP tools (`ekko-todo` server — 36 tools):',\n", `    'Available MCP tools (\`ekko-todo\` server — 36 tools):',\n    '${'z'.repeat(400)}',\n`),
      // #246: a GUARD line 50 characters longer.
      'long-static': src.replace("    '- 实现细节写进 spec 交给 Worker；只为真正的决策或审批找用户。',\n", `    '- 实现细节写进 spec 交给 Worker；只为真正的决策或审批找用户。${'g'.repeat(50)}',\n`),
    }
    for (const [name, body] of Object.entries(mutants)) {
      assert.notEqual(body, src, `${name}: the mutation applied`)
      const file = join(root, 'server', `prompts-${name}.mjs`)
      writeFileSync(file, body)
      const mod = await import(pathToFileURL(file).href)
      const failures = checkChiefPromptBudget(mod.buildChiefInstructions(chiefPromptFixture()))
      assert.ok(failures.length > 0, `${name} must turn red`)
      if (name === 'long-static') assert.ok(failures.some(f => f.startsWith('static ')), failures.join('; '))
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('#175 docs: the prompt map exists, is short, and names every section with its budget', () => {
  const map = read('docs/CHIEF-PROMPT-MAP.md')
  assert.ok(map.split('\n').length <= 120, 'map ≤ 120 lines')
  for (const name of CHIEF_SECTION_ORDER) assert.match(map, new RegExp(`\\b${name}\\b`), name)
  assert.match(map, /≤10,800/)
  assert.match(map, /≤6,520/)
  assert.match(map, /≤2,650/)
  assert.match(map, /1,600|1600/)
  assert.match(read('docs/CHIEF-PROMPT-SAMPLE.md'), /## ROLE[\s\S]*## LOOP[\s\S]*## TOOLS[\s\S]*## DATA/)
})

test('#246 markers: the zero-loss check catches a lost marker, honours a declared move, and is clean on the current prompt', () => {
  const variants = markerVariants()
  const texts = Object.fromEntries(Object.entries(variants).map(([k, v]) => [k, buildChiefInstructions(v)]))
  assert.deepEqual(Object.keys(texts), ['owned', 'firstCardBinds', 'unbound', 'looseGuard'])
  assert.deepEqual(compareRenders(texts, texts).lost, [])
  const lossy = Object.fromEntries(Object.entries(texts).map(([k, t]) => [k, t.replaceAll('CALLER_AMBIGUOUS', 'X')]))
  assert.ok(compareRenders(texts, lossy).lost.some(r => r.marker === 'CALLER_AMBIGUOUS' && r.section === 'SCOPE'))
  // A moved marker counts in its target section only when the move is declared.
  const before = { v: '## SCOPE\nx\n## DATA\nTODO_TOPIC_NOT_MANAGER' }
  const after = { v: '## SCOPE\nTODO_TOPIC_NOT_MANAGER\n## DATA\ny' }
  assert.deepEqual(compareRenders(before, after).lost, [])
  assert.equal(compareRenders(before, after, []).lost.length, 1)
  assert.ok(MARKER_MOVES.every(m => m.from === 'DATA' && m.to === 'SCOPE'))
  // The DATA table header points to SCOPE and no longer repeats its rule.
  const data = section(texts.owned, 'DATA')
  assert.ok(data.includes('Current Active Todos（本话题管理的卡；归属与接管见 SCOPE）:'))
  assert.doesNotMatch(data, /TODO_TOPIC_NOT_MANAGER/)
  for (const text of Object.values(texts)) assert.match(section(text, 'SCOPE'), /TODO_TOPIC_NOT_MANAGER/)
})
