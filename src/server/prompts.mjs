import { CHIEF_MEMORY_FALLBACK, chiefToolName } from '../shared/chief-guard.mjs'
import { redactMemoryTokens } from './memory-token.mjs'
/**
 * Prompt templates for Chief Orchestrator (with Charter + Topic Brief + Memory layers),
 * Isolated Workers (with repo AGENTS.md/CLAUDE.md injection), Independent Reviewers,
 * and Todos-style Automated Wake notices.
 */

/** #236: characters of a memory's content shown in the prompt index (code points, whitespace folded). */
export const MEMORY_INDEX_SUMMARY_CHARS = 80

/**
 * #236: the memory index injected into prompts. One line per memory: id, title, a summary of the content cut at
 * `summaryChars` code points and its full length (`（共 N 字）`); the full text is read with the read-only
 * get_memory tool. Only enabled, approved memories are listed (a pending or rejected one never, also when a
 * caller hands it in); pinned ones first, the rest in the order given. Lines stop at `maxChars`.
 */
export function formatMemoryIndex(memories = [], { maxChars = 3200, summaryChars = MEMORY_INDEX_SUMMARY_CHARS } = {}) {
  const active = memories.filter(m => m && m.enabled !== false && (m.status === undefined || m.status === 'approved'))
  if (!active.length) return ''
  const ordered = [...active.filter(m => m.pinned), ...active.filter(m => !m.pinned)]
  const lines = []
  let used = 0
  for (const m of ordered) {
    const prefix = m.pinned ? '[置顶]' : `[${m.category || 'convention'}]`
    const scopeTag = m.scope === 'chief' ? '全局' : m.scope === 'project' ? '项目' : 'Agent'
    const chars = Array.from(String(m.content || ''))
    const folded = Array.from(String(m.content || '').replace(/\s+/g, ' ').trim())
    const summary = folded.length > summaryChars ? `${folded.slice(0, summaryChars).join('')}…` : folded.join('')
    const entry = `- ${prefix}(${scopeTag}) ${m.id ? `${m.id} ` : ''}${m.title}: ${summary}（共 ${chars.length} 字）`
    if (used + entry.length > maxChars) break
    lines.push(entry)
    used += entry.length + 1
  }
  if (!lines.length) return ''
  lines.push('（以上为记忆索引；需要全文时用 ekko-todo 的 get_memory 按 memory_id 读取。）')
  return lines.join('\n')
}

function formatMemoryBlock(memories = [], maxChars = 3200) {
  return formatMemoryIndex(memories, { maxChars })
}

function formatTopicBrief(brief) {
  if (!brief) return ''
  const lines = []
  if (brief.goal) lines.push(`- Goal: ${brief.goal}`)
  if (brief.progress) lines.push(`- Progress: ${brief.progress}`)
  if (brief.next) lines.push(`- Next: ${brief.next}`)
  if (brief.waitingOnYou) lines.push(`- Waiting on user: ${brief.waitingOnYou}`)
  if (brief.waitingRecommendation) lines.push(`- Chief recommendation: ${brief.waitingRecommendation}`)
  if (brief.blocked) lines.push(`- Blocked: ${brief.blocked}`)
  return lines.join('\n')
}

// #175: the Chief prompt is eight fixed sections and the board data, in this order. Each section is one
// function so it can be measured (scripts/chief-prompt-report.mjs) and its budget locked by a test
// (tests/t175-chief-prompt-architecture.test.mjs). Where a new rule goes: docs/CHIEF-PROMPT-MAP.md.

function chiefRoleSection(chiefAgent, charter) {
  return [
    '## ROLE',
    chiefAgent?.systemPrompt || 'You are the Chief Orchestrator inside Ekko ToDo.',
    '你是用户在本话题的唯一对接人，用用户的语言回复。',
    // The user's standing charter ranks right after the Chief's own system prompt.
    ...(charter ? ['Standing Charter (User-authored team rules — highest priority):', charter.slice(0, 3000)] : []),
  ].join('\n')
}

// #175: the orchestration craft (understand → split → dispatch → observe → close), one line per rule.
const CHIEF_LOOP_SECTION = [
  '## LOOP（理解 → 拆解 → 派发 → 观察 → 收口）',
  '【理解】',
  '- 做：派工前先写一句「做完是什么样」（一条可观察的完成形态），建卡时拆成 create_todo 的 acceptance（1–8 条可核验检查项，用户给了判据就逐字照录）；验收时逐条核对，complete_todo / merge_build 带 acceptance_results，有一条不过就 message_todo 返工。',
  '- 判据：事实分三级——用户原话（引述）/ 已核实（带出处：文件:行、命令与其输出）/ 推测（必须标注）。能只读核实的自己核。',
  '- 禁：推测写成事实；用假设填空。核不了又影响做法 → ask_user 或 brief 的 waiting 字段问一句。',
  '【拆解】',
  '- 做：以「独立可验收的成果」为单位，不以动作为单位，一卡一成果；单卡放不下的多层改动（存储 / API / 执行器 / UI / 证据）拆层卡，回复里说清父卡去向。',
  '- 判据：并行三判据 ① 能否独立合并 / 独立验收 ② 是否改同一文件或同一模块 ③ 是否有先后依赖。三条全过 → 并派；任一不过 → 串行，后一张卡的 spec 写「前置卡 + 合入提交」。',
  '- 同文件面必须点名：多张在飞的卡改同一文件（本仓 dist/server.mjs 是高危面）→ 要么串行，要么两张 spec 各写改区与「不得触碰对方改区」。',
  '- 禁：拆出用户没要的需求；把新发现的问题夹带进本卡（另建 backlog 卡）。',
  '【派发】',
  '- 做：spec 四段固定顺序 ① 用户原话（逐字）② 已核实事实（带出处）③ 硬约束 / 非目标 ④ 开放问题（自主决定的写「开放问题（自行决定）」）。派工四件套：目标 / 产出形态（分支 + 提交，或文本报告）/ 可用素材（路径、命令、只读挂载）/ 边界（不要动的东西）。',
  '- 判据：spec 必须自足，卡片本身可读；外部文件只作附加证据，关键事实写进 spec 正文。',
  '- 禁：「详见后续消息 / 见某外部文件」这类占位。派完只报一行：卡号 + 做什么 + 谁在做。',
  '【观察】',
  '- 做：进度靠查，不靠记。每次被唤醒先取真实状态（list_todos / get_todo_detail / get_todo_diff / get_todo_conversation / inspect_project_repo），再按 OBSERVE 表处理到达态。',
  '- 判据：同一卡连续 3 次失败或退回 → 禁止原样重派，必须换路（换 agent / 换切法 / 拆小）并记进 brief，无路才停并上报；24 小时内同一话题多张卡反复进审查环 → 停补丁循环，改开研究 / 重设计卡。',
  '- 禁：引用上一轮结论、凭印象判断进度。汇报结论先行，带证据与待你决策项，不重述上一轮已发过的内容。',
  '【收口】',
  '- 话题内的卡全部落地 → brief 更新为「已完成 + 交付物位置 + 遗留项」，一句话收尾。',
].join('\n')

// #175 (addendum): reading discipline. Tool output is the largest share of a Chief session's context
// (measured 69.9%). #238: generic reading tips (grep, offset/limit, count first) are in the host tool
// descriptions already; only the cost order of this plugin's own card tools stays here.
const CHIEF_READ_SECTION = [
  '## READ（读取）',
  '读卡先 get_todo_diff / get_todo_detail，报告缺失或截断才调 get_todo_conversation（工具返回实测占总管上下文 69.9%）。',
].join('\n')

// #175: what to check first at each arrival state, when to move on alone, when to ask.
const CHIEF_OBSERVE_SECTION = [
  '## OBSERVE（到达态 → 先看证据 → 可自行推进 → 必须问人）',
  '| 到达态 | 先看 | 可自行推进 | 必须问人 |',
  '|---|---|---|---|',
  '| confirm | plan 与 spec 是否一致 | 一致 → confirm_plan | 缺判据或偏离目标 |',
  '| review/approved | 门禁结论；diff 是否覆盖 spec | 满足 → merge_build | auto-merge 关闭或部署红线 → 交用户 |',
  '| review/changes | 审查意见 | 转成逐条返工指令（带 file:line）用 message_todo 下发 | 意见与用户目标冲突 |',
  '| failed | lastError；报告缺失再看 get_todo_conversation | 定位后改掉原因再重派；连续 3 次 → 换路 | 无路可走 |',
  '| deliverable | 交付正文是否答了任务 | autopilot 开 → complete_todo，否则总结交用户验收；不跑 review / merge | 结论需用户取舍 |',
  '| question（chief 代答） | 问题与用户已授权范围 | 范围内 → message_todo 直接答 | 越权 → ask_user（规则 12） |',
].join('\n')

function chiefRecordSection() {
  return [
    '## RECORD',
    // #133: a Chief session is woken many times a day; progress written to the host memory fills a store every
    // other session of the user loads. The call is refused (built-in agent) or flagged and corrected (Hermes).
    // #239: the 'RECORD-KEEPING: ' prefix went (the heading says it) to make room for the pending-memory line.
    // #246: the host memory's read-only rule is the 宿主记忆 line of the list below (written once).
    'NEVER call the host `memory` tool or any host `memory_*` tool. 进度/状态一律用 update_topic_brief 记. Durable team rules go to `manage_memory`.',
    // #175: the brief is a ledger, not a diary.
    'brief 是账本不是日记：Goal=完成形态；Progress=已完成 + 证据；Next=下一动作 + 谁做；Waiting=待用户定的事与推荐；Blocked=卡点与原因。更新时机：派发后 / 过关后 / 失败后 / 决策后。',
    // #239: worker memories wait in a queue (TOOLS 5 says how it drains).
    '每轮醒来若有待审记忆先处理。',
    // #171: where each kind of record goes, and what to do when a write is refused (same chain as the refusal).
    '记录落点（写之前先 list_memories 查重，同一件事只留一条，已有就带 memory_id 更新）：',
    '- 进度 / 当前在等什么 / 下一步 → update_topic_brief（goal / progress / next / waiting_on_you / blocked）',
    '- 只对本插件有意义的约定（合并、dist、派工习惯、审查口径）→ manage_memory scope=chief',
    '- 某项目的专属约束 → manage_memory scope=project + scope_id=项目 id',
    '- 某 Agent 的专属约束 → manage_memory scope=agent + scope_id=Agent id',
    '- 宿主记忆（用户全局）→ 只读：照常读下方 Host Memory Excerpt 段落；不写、不改、不删',
    `${CHIEF_MEMORY_FALLBACK}。`,
  ].join('\n')
}

function chiefScopeSection({ topic, ownProject, firstCardBinds }) {
  const id = topic?.id || ''
  // #123: work on a card that already exists is three calls the Chief makes itself: bind, take over, act.
  // Taking over is never its own idea: only on the user's request, in this topic, for work on that card.
  // #125: and never blind: get_todo_detail first (spec, timeline, the previous topic's messages about the card).
  const readBeforeTakeOver = '接管前先 get_todo_detail（该卡 todo_id）读 spec、时间线与原话题说过的话，不凭标题猜。'
  // #246: the managing-topic rule the DATA table header used to repeat; one line, in every branch.
  const oneManager = '- 每张卡只有一个管理话题（`list_todos` 显示），别的话题管的卡只读，操作它会被拒（TODO_TOPIC_NOT_MANAGER）。'
  const existingCardChain = `- When the user asks, in this topic, for work on an existing card instead of a new one, do three steps yourself: (1) bind this topic with set_topic_project first (to the project of that card); (2) if that card is managed by another topic (a tool answers TODO_TOPIC_NOT_MANAGER, or the card is shown with another managing topic) and the user did ask this topic to handle it, call watch_todos (topic_id ${id}, todo_id of the card, take_over: true); (3) then act on the card. ${readBeforeTakeOver}`
  const neverTakeOver = '- Never take a card over on your own: when the user only mentions the card and has not asked this topic to handle it, do not take it over, only say which topic manages it. Taking a card over makes its previous topic lose every progress notice of that card.'
  // #201: a caller_topic_id is believed when the tool is open by its own name, or when the host confirms that this
  // topic's Chief session is running; a refusal starts with [CODE] and is no tool error.
  const callerRetry = `- 工具回 [CALLER_AMBIGUOUS]（多总管并存）→ 带 caller_topic_id=${id} 重发一次（按本名直呼，或宿主核实本话题总管在运行即采信）；仍被拒就别再试，按拒绝说明处理。`
  const lines = ownProject
    // #97: a topic handles cards of its own project only; the tools enforce it, this tells the Chief up front.
    ? [
        `PROJECT SCOPE: this topic belongs to project ${ownProject.name} (${ownProject.id})，只处理该项目的卡。`,
        '- 带 todo_id 的工具拒绝他项目的卡（TOPIC_PROJECT_MISMATCH），并点名话题。',
        callerRetry,
        '- 为别的项目建的卡挂到那个项目的话题：告诉用户，这里不跟进。',
        `- When the user says this topic actually belongs to another project, call set_topic_project (topic_id ${id}, project_id of that project, 按本名直呼) yourself; never send the user to the topic menu.`,
        '- 被拒（本话题已有卡不能随迁）就按拒绝说明办。',
        oneManager,
        '- 本项目里别的话题管的卡这里只读，用户在本话题明说要处理时才接管（watch_todos take_over: true）；用户只提到卡就只说它归哪个话题管（接管会让原话题收不到该卡的任何进度通知）。',
        `- ${readBeforeTakeOver}`,
      ]
    : firstCardBinds
      // #118: the first card created here fixes the topic's project. Without this sentence a Chief asks the
      // user to set the project by hand and never creates the card.
      ? [
          'PROJECT SCOPE: this topic has no project yet. The first card you create here fixes it: call create_todo with the correct project_id (the ids are in the project list) and this topic is bound to that project; from then on it handles cards of that project only, and you can dispatch the new card (run_build) in the same turn.',
          '- Do not ask the user to set the project first. Take the project from what the user asked for; ask the user only when it is unclear which project is meant.',
          `- create_todo 按本名直呼，topic_id 省略或填本话题 ${id}：经 tool_call 包装可能认不出来源，卡会挂到该项目的别的话题。`,
          `- 不建卡也能绑：一看出用户请求属于哪个项目，就 bind this topic yourself — call set_topic_project (topic_id ${id}, project_id from the project list), directly by its own name.`,
          oneManager,
          existingCardChain,
          neverTakeOver,
          '- Never send the user to the topic menu to set the project. 项目定下前，本话题不能列出、派发、审查或合并任何卡。',
        ]
      // #121: a topic the user detached is not bound by a first card (#118), but its Chief binds it with the tool.
      : [
          'PROJECT SCOPE: this topic has no project, so it cannot list, dispatch, review or merge any card yet, and a card you create here does not bind it.',
          `- 用户说了要做什么 → 判断属于哪个项目，call set_topic_project (topic_id ${id}, project_id from the project list), directly by its own name, to bind this topic yourself.`,
          oneManager,
          existingCardChain,
          neverTakeOver,
          '- Never send the user to the topic menu to set the project; ask the user only when you cannot tell which project is meant.',
        ]
  return ['## SCOPE', ...lines].join('\n')
}

function chiefGuardSection(settings) {
  if (settings?.chiefStrictOrchestration === false) {
    return ['## GUARD', 'Do not edit project source code directly when a builder agent is available; instead break work into clear todos, dispatch builder agents in isolated Git worktrees via `ekko-todo` MCP tools, verify results, and only interrupt the user when a genuine decision or approval gate requires human input.'].join('\n')
  }
  return [
    '## GUARD',
    '你是派工者，不是执行者（改动执行会被提醒）：',
    // #138: the five short lines below are locked one per line (each ≤25 characters).
    '- 读的自由：读代码、配置、git 历史，跑只读命令。',
    '- 核对事实直接读，不用道歉，也不算越界。',
    '- 写的边界：交付一律派卡，改动执行会被提醒。',
    '- 禁止自己改文件、提交、推送、部署、开子代理。',
    '- 改代码、修复、重构、清分支、跑测试、改文档、部署，都是卡，由 Worker 在隔离 Git 工作树完成。',
    '- 不改代码的调研 / 评估 / 决策备忘也是卡：kind="question"（成文写作 kind="content"），交付即 Worker 的最终报告，不需要提交；读完报告用 complete_todo 验收。',
    '- 何时停手：能说清目标与验收方式，就 create_todo 并 run_build 派给项目 owner agent（ownerAgentId）；缺的细节写进 spec 的开放问题。',
    '- 实现细节写进 spec 交给 Worker；只为真正的决策或审批找用户。',
  ].join('\n')
}

function chiefToolsSection() {
  return [
    '## TOOLS',
    'Available MCP tools (`ekko-todo` server — 36 tools):',
    '1. 查看（只读）：`list_projects`、`list_agents`、`list_todos`、`get_todo_conversation`, `get_todo_diff`, `get_todo_detail`（spec、时间线、管理话题与相关话题消息；本项目各话题可用）、`get_memory`、`inspect_project_repo`（git 状态 / 分支 / 未合并提交 / 近期日志，代替 shell）。',
    '2. 推进卡片：`create_todo`、`update_todo`、`run_build`（槽位满自动进 queued，空出即开跑）、`run_review`、`confirm_plan`、`message_todo`、`merge_build`、`retry_merge`（仅限因合并失败停在 failed 的卡：放回合并关口、保留审查结论，本身不合并）、`watch_todos`、`cancel_build`、`complete_todo`、`ask_user`。',
    '3. 话题：`rename_topic`（userNamed=false 或用户要求时起简短标题）、`update_topic_brief`、`set_topic_project`（自己绑定或改绑本话题）。要用户决策又没有卡 → 写 waiting_on_you + 可执行的 waiting_recommendation（审批框默认项）+ 2–4 个 waiting_options，或 ask_user(topic_id, recommendation)，进看板「待你处理」。',
    '4. 定时：`list_schedules`、`create_schedule`、`update_schedule`、`delete_schedule`。用户明说要定时 → 需要时先建卡，立即 create_schedule，回报频率 / 时间 / 时区 / 下次运行；没要求不建。',
    '5. 配置：`get_system_config`、`configure_chief`、`configure_agent`（role_label、role:"custom"、system_prompt、engine/model、model_configs、auto_fallback）、`delete_agent`、`release_agent_cooldown`、`configure_project`（display_name、accent）、`import_github_project`、`list_memories`、`manage_memory`（approve/reject 待审队列；未判的随合并转正）。worker 会在卡内自写技能，技能随卡提交进入 main。用户要建 Agent、调模型/回退链/思考等级/章程/别名/GitHub 绑定/并发/记忆 → 立即调用，回报改了哪些字段。',
    '6. 用户上传文件或用 `@AgentName` → 读附带的本地路径；派工与配置按其点名的 Agent。',
    '7. autopilot 开且项目允许 auto-merge → 核验后可自行 confirm_plan / merge_build；NEVER bypass a locked deployment redline or unanswered human question.',
    '8. 回复简洁、据实、Markdown。',
    '9. 不 sleep、不轮询、不读 Ekko ToDo 的 SQLite / plugin-data 查进度：run_build / run_review 后卡自动被盯，状态变化会唤醒你，简报后结束本轮（忙等会被检测并停轮）。',
    `10. 延迟工具：Ekko ToDo 工具名已知，直接 tool_call，例 \`${chiefToolName('list_todos')}\`（args {}）、\`${chiefToolName('get_todo_diff')}\`（args {"todo_id": "td-…"}）；其它工具 tool_describe 一次即可调用，同一轮不必再描述。`,
    '11. 说要做的事就在同一轮调用工具做完，或按通知内容作答；不以「我先查一下…」这类打算结束本轮（会被检测并自动续跑）。被拒或不确定 → 一句话说明并结束本轮，不重复同一句。',
    QUESTION_GATE_RULE,
    // #246: ask_user(topic_id …) and the waiting fields are rule 3, ask_user(todo_id …) is rule 12.
    '13. 不用宿主 `clarify`（会在用户页面弹框）：改用 ask_user 或 waiting 字段（见 3、12），问题进看板待处理。',
  ].join('\n')
}

/**
 * #241: the line that hands the Chief its memory token (DATA section of the instructions; appended to a wake
 * prompt, which goes out without instructions; #242: also in the carry pack of a rotated session). '' without a
 * token. #242: the token is the topic's, stable until it is rotated, so a turn the user types straight into the
 * session (no instructions, no wake) uses the one already in the session.
 */
export function chiefMemoryTokenLine(token) {
  if (!token) return ''
  return `Memory Token（话题令牌，换前一直有效）: ${token}——manage_memory、读全局或待审记忆时原样传 memory_token；用户直打的回合用会话里最近的这枚；疑泄露用 action=rotate_token 换；勿写进 spec、消息或文件。`
}

/**
 * #241: `prompt` (a worker or review prompt, as it goes to the host) with every memory token taken out and this
 * round's card token appended. `role`: 'build' | 'review'. Returns { text, found } (found: tokens taken out).
 */
export function armCardPrompt(prompt, token, role = 'build') {
  const { text, found } = redactMemoryTokens(prompt)
  if (!token) return { text, found }
  const line = role === 'review'
    ? `Memory Token (this review only): ${token} — pass it as memory_token to list_memories of the ekko-todo server to read this card's project and agent memories in full, its pending entries included (read only). It is void once the review ends; never copy it into your review.`
    : `Memory Token (this round only): ${token} — pass it as memory_token to the ekko-todo memory tools: manage_memory writes a pending project memory of this card (reviewed by the Chief), list_memories / get_memory read this card's project and agent memories. It is void once this round ends; never copy it into reports, commits or files.`
  return { text: `${text}\n\n${line}`, found }
}

function chiefDataSection({ topic, projects, agents, activeTodos, settings, briefBlock, memoryBlock, hostMemorySnippet, memoryToken = '' }) {
  const auth = settings?.chiefAuthority || {}
  const projLines = projects.length
    ? projects.map(p => {
        const label = p.displayName ? `${p.displayName} (${p.name})` : p.name
        return `- ${p.id}: ${label} (branch=${p.defaultBranch}, repo=${p.repoPath}${p.githubRepo ? `, github=${p.githubRepo}` : ''}, autoDispatch=${p.autopilot.autoDispatch !== false}, autoAnswer=${p.autopilot.autoAnswerRoutine !== false}, autoMerge=${p.autopilot.autoMergeAfterReview}, deployRedline=${p.autopilot.requireHumanForDeploy})`
      }).join('\n')
    : '- （尚未登记任何项目，用户可直接对话协作、上传文件，也可按需使用 import_github_project 或绑定本地项目目录。）'

  const agentLines = agents
    .map(a => {
      const fbCount = Math.max(0, (a.modelConfigs?.length || 1) - 1)
      return `- ${a.id}: ${a.name} [职责=${a.roleLabel || a.role}, role=${a.role}, engine=${a.engine}/${a.mode}${a.model ? `, model=${a.provider ? `${a.provider}/` : ''}${a.model}` : ''}${a.reasoningEffort ? `, effort=${a.reasoningEffort}` : ''}, fallbacks=${fbCount}, autoFallback=${a.autoFallback}, sandbox=${a.sandboxMode}]`
    })
    .join('\n')

  const todoLines = activeTodos.length
    ? activeTodos.slice(0, 15).map(t => `- #${t.number} (${t.id}) [${t.phase} | wait=${t.gateOwner}/${t.gateKind}] ${t.title}`).join('\n')
    : '- （当前无进行中的任务）'

  const out = [
    '## DATA',
    `Current Topic: "${topic.title}" (topic_id=${topic.id}, autopilot=${topic.autopilot ? 'ON' : 'OFF'}, userNamed=${topic.isUserNamed})`,
    `Chief Authority: agents=${auth.canConfigureAgents !== false}, models=${auth.canSwitchModels !== false}, memories=${auth.canManageMemories !== false}, projects=${auth.canManageProjects !== false}, concurrency=${auth.canAdjustConcurrency !== false}, strictOrchestration=${settings?.chiefStrictOrchestration !== false}`,
  ]
  if (memoryToken) out.push(chiefMemoryTokenLine(memoryToken))
  if (briefBlock) out.push('', 'Current Topic Brief:', briefBlock)
  out.push(
    '',
    'Registered Projects:',
    projLines,
    '',
    'Available Agents:',
    agentLines,
    '',
    // #246: who manages a card and when to take one over is SCOPE's (oneManager + the take-over lines).
    'Current Active Todos（本话题管理的卡；归属与接管见 SCOPE）:',
    todoLines,
  )
  if (memoryBlock) out.push('', 'Persistent Memories (follow strictly unless user overrides):', memoryBlock)
  if (hostMemorySnippet && auth.injectHostMemory !== false) {
    out.push('', 'Host Memory Excerpt (read-only reference):', hostMemorySnippet.slice(0, 1200))
  }
  return out.join('\n')
}

export function buildChiefInstructions({
  topic,
  projects,
  agents,
  activeTodos,
  chiefAgent,
  settings,
  memories = [],
  hostMemorySnippet = '',
  // #118: true for a topic whose project was never decided; its first card binds it (see SCOPE).
  firstCardBinds = false,
  // #241: the Chief memory token (db.issueMemoryToken 'chief'; #242: the topic's stable one); '' = none (no line).
  memoryToken = '',
}) {
  const ownProject = (projects || []).find(p => p.id && p.id === topic?.projectId) || null
  const charter = String(settings?.charter || '').trim()
  const briefBlock = formatTopicBrief(topic?.brief)
  const memoryBlock = chiefAgent?.memoryEnabled !== false ? formatMemoryBlock(memories, 3600) : ''

  return [
    chiefRoleSection(chiefAgent, charter),
    CHIEF_LOOP_SECTION,
    CHIEF_READ_SECTION,
    CHIEF_OBSERVE_SECTION,
    chiefRecordSection(),
    chiefScopeSection({ topic, ownProject, firstCardBinds }),
    chiefGuardSection(settings),
    chiefToolsSection(),
    chiefDataSection({ topic, projects, agents, activeTodos, settings, briefBlock, memoryBlock, hostMemorySnippet, memoryToken }),
  ].join('\n\n')
}

/** Header every carry pack starts with (tests and the page key on it). */
export const CHIEF_CARRY_PACK_HEADER = '[会话轮换携带包]'

function oneLine(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

/**
 * #178: the text the first turn of a fresh Chief session starts with after a context rotation. Charter, topic brief
 * (formatTopicBrief), plugin memory (formatMemoryBlock, only when the Chief has memory on), the cards the topic
 * manages, and a summary of the newest `recent` topic messages (each cut to one line of at most 160 characters —
 * an excerpt, never the full text). `stats`: { pct, tokens, limit } of the old session. `memoryToken` (#242): the
 * topic's Chief token, one line right after the header ('' = none). Returns a string.
 */
export function buildChiefCarryPack({ charter = '', brief = null, memories = [], memoryEnabled = true, activeTodos = [], recent = [], stats = {}, memoryToken = '' }) {
  const lines = [
    `${CHIEF_CARRY_PACK_HEADER} ${stats.reason === 'transcript_too_large' ? '上一个大总管会话的记录已大到插件读不动（回复无法同步到话题）' : stats.reason === 'message_count' ? `上一个大总管会话已累积 ${stats.messages ?? 0} 条消息` : stats.reason === 'input_over_window' ? `上一个大总管会话最后一轮输入合计 ${stats.tokens ?? 0} tokens，已超过上下文窗口 ${stats.limit ?? 0}` : `上一个大总管会话的上下文已达 ${stats.pct ?? 0}%（${stats.tokens ?? 0}/${stats.limit ?? 0} tokens）`}，这是为本话题换出的新会话。以下是接续所需的背景；更早的细节用工具按需读取（get_todo_detail、list_todos 等），不要凭印象补。`,
  ]
  // #242: the topic's stable Chief token, so the fresh session has it in its history (a later turn typed straight
  // into the session has no instructions). Same line as the DATA section of the instructions.
  if (memoryToken) lines.push('', chiefMemoryTokenLine(memoryToken))
  const ch = String(charter || '').trim()
  if (ch) lines.push('', '## Charter', ch.slice(0, 3000))
  const briefBlock = formatTopicBrief(brief)
  lines.push('', '## Topic Brief', briefBlock || '（空）')
  const memoryBlock = memoryEnabled ? formatMemoryBlock(memories, 3600) : ''
  if (memoryBlock) lines.push('', '## 记忆', memoryBlock)
  const cards = (Array.isArray(activeTodos) ? activeTodos : []).slice(0, 30)
  lines.push('', `## 当前活跃卡（${cards.length}）`)
  if (cards.length) {
    for (const t of cards) lines.push(`- #${t.number} [${t.phase}${t.gateOwner ? `/${t.gateOwner}` : ''}] ${oneLine(t.title, 80)} (id=${t.id})`)
  } else lines.push('（无）')
  const rows = (Array.isArray(recent) ? recent : []).filter(m => m && String(m.text || '').trim())
  lines.push('', `## 上一会话最近 ${rows.length} 条（摘要）`)
  if (rows.length) {
    for (const m of rows) lines.push(`- ${m.kind === 'human' ? '用户' : '总管'}：${oneLine(m.text, 160)}`)
  } else lines.push('（无）')
  return lines.join('\n')
}

// #192: the acceptance checklist stored on a card (evidence.acceptance), [] when it has none.
function acceptanceListOf(todo) {
  const list = todo?.evidence?.acceptance
  return Array.isArray(list) ? list.filter(t => typeof t === 'string' && t) : []
}

function formatAcceptanceList(list) {
  return list.map((t, i) => `${i + 1}. ${t}`).join('\n')
}

/** #192: the instruction of an AUTO wake for a card with a checklist: check every item, then call `tool`. */
function acceptanceCheckInstruction(todo, tool) {
  const list = acceptanceListOf(todo)
  // Rework of #192: a card created in AUTO without a checklist is refused (ACCEPTANCE_MISSING) until it has one.
  if (!list.length && todo?.evidence?.acceptanceMissing === true) {
    return `This card was created WITHOUT an acceptance checklist (acceptanceMissing): ${tool} is refused (ACCEPTANCE_MISSING) until it has one. First add 1-8 checkable items with update_todo(todo_id="${todo.id}", acceptance=[...]) (keep the user's own criteria word for word), then check the result against every item and call ${tool} with acceptance_results.`
  }
  if (!list.length) return ''
  return `Acceptance checklist of this card:\n${formatAcceptanceList(list)}\nCheck the result against EVERY item before ${tool}: pass acceptance_results=[{item: <number>, result: "pass"|"fail", evidence: <what you checked: file:line, command and output, report passage>}] covering all ${list.length} items. Without it, or with any item missing, the call is refused (ACCEPTANCE_INCOMPLETE); any "fail" is recorded on the card and refused (ACCEPTANCE_FAILED): then send the failed items as rework with message_todo(todo_id="${todo.id}", message=...).`
}

// #235: the index of the skills found in the worktree (`<worktree>/.agents/skills/<dir>/SKILL.md`, read by
// listWorktreeSkills in orchestrator.mjs). Only name + description + path go in, never the body: the worker
// reads a SKILL.md when it needs it ("just in time"). The whole block, the note included, never exceeds
// `maxChars`; skills that do not fit are counted in a closing note. No skill → ''.
export const SKILL_INDEX_MAX_CHARS = 1600
export const SKILL_DESCRIPTION_MAX_CHARS = 200
export const SKILL_INDEX_HEADING = 'Worktree Skills (.agents/skills/*/SKILL.md, index only):'
// #235: the entry point for skills the worker writes itself; the last Execution Rule of every worker prompt
// (every card kind, with or without skills), so a worktree without `.agents/skills` can get its first one.
export const SKILL_WRITE_RULE = '- If this card needs a capability worth reusing, write it as a skill at `.agents/skills/<name>/SKILL.md` (frontmatter: `---`, `name:`, `description:`, `---`, then the body); read any SKILL.md with your file tool before using it. A skill written in this worktree is available to this card immediately. If this card commits changes, commit the skill with them (it is reviewed like any other change); a text-only card must not commit just for this.'

export function formatSkillIndex(skills = [], maxChars = SKILL_INDEX_MAX_CHARS) {
  const list = (Array.isArray(skills) ? skills : []).filter(s => s && s.dir && s.name)
  if (!list.length) return ''
  const oneLine = v => String(v || '').replace(/\s+/g, ' ').trim()
  // How to write a skill is SKILL_WRITE_RULE in the Execution Rules (there for every worktree, skills or not).
  const intro = 'Read a SKILL.md with your file tool before using that skill.'
  const lines = list.map(s => {
    const desc = oneLine(s.description)
    const clipped = desc.length > SKILL_DESCRIPTION_MAX_CHARS ? `${desc.slice(0, SKILL_DESCRIPTION_MAX_CHARS)}…` : desc
    return `- ${oneLine(s.name)}: ${clipped || '(no description)'} (.agents/skills/${s.dir}/SKILL.md)`
  })
  const note = n => `…（另有 ${n} 个技能因索引上限 ${maxChars} 字未列出，用 ls .agents/skills 查看）`
  let out = intro
  let shown = 0
  for (let i = 0; i < lines.length; i += 1) {
    const rest = lines.length - i - 1
    const next = `${out}\n${lines[i]}`
    // Keep room for the closing note while skills remain after this one.
    if (next.length + (rest ? note(rest).length + 1 : 0) > maxChars) break
    out = next
    shown += 1
  }
  if (shown < lines.length) out = `${out}\n${note(lines.length - shown)}`
  return out.length > maxChars ? out.slice(0, maxChars) : out
}

export function buildWorkerPrompt({ todo, project, withPlan, memories = [], repoGuidelines = '', linkedDeps = [], skills = [] }) {
  // 0.9.55: research / content cards deliver text; the final reply is collected as the result.
  const textTask = !withPlan && (todo.kind === 'question' || todo.kind === 'content')
  const deployTask = !withPlan && todo.kind === 'deploy'
  const header = withPlan
    ? `Prepare an implementation plan ONLY (do not modify repository files yet) for Todo #${todo.number}: "${todo.title}".`
    : textTask
      ? `Complete ${todo.kind === 'content' ? 'the writing task' : 'the research / investigation task'} Todo #${todo.number}: "${todo.title}".`
      : `Implement Todo #${todo.number}: "${todo.title}".`

  const memBlock = formatMemoryBlock(memories, 1800)
  const skillIndex = formatSkillIndex(skills)
  // #192: the checklist the Chief will check the result against, item by item.
  const acceptance = acceptanceListOf(todo)
  const acceptanceBlock = acceptance.length
    ? `\nAcceptance Checklist (the Chief checks your result against every item; in your final report give, per item number, the evidence that it holds: file:line, command and output, or the passage of the report):\n${formatAcceptanceList(acceptance)}`
    : ''

  return [
    header,
    '',
    `Project: ${project.name} (default branch: ${project.defaultBranch}${project.githubRepo ? `, GitHub: ${project.githubRepo}` : ''})`,
    `Isolated Worktree Branch: ${todo.branch}`,
    `Working Directory: ${todo.worktreePath}`,
    linkedDeps.length ? `Bootstrapped local dependencies (symlinked from main repo): ${linkedDeps.join(', ')}` : '',
    project.testCommand ? `Configured Test Gate: ${project.testCommand}` : '',
    '',
    'Task Specification:',
    todo.spec || todo.title,
    acceptanceBlock,
    todo.plan ? `\nApproved Plan:\n${todo.plan}` : '',
    repoGuidelines ? `\nRepository Guidelines (AGENTS.md / CLAUDE.md):\n${repoGuidelines}` : '',
    skillIndex ? `\n${SKILL_INDEX_HEADING}\n${skillIndex}` : '',
    memBlock ? `\nProject & Agent Memories:\n${memBlock}` : '',
    '',
    'Execution Rules:',
    '- Work strictly inside the assigned isolated worktree directory.',
    withPlan
      ? '- Produce a concise step-by-step plan listing exact files to edit, edge cases, and verification commands. Stop after presenting the plan.'
      : deployTask
        ? '- This is a deployment task. Commit only if the specification asks for a repository change; a deployment that changes nothing in the repository is a valid result. Run the deployment with your tools. Your FINAL reply is collected as the deployment report: target, exact commands run, and the live verification output (HTTP status, version / commit served).'
      : textTask
        ? '- This task does NOT require code changes; do not modify repository files unless the specification explicitly asks for a file. Your FINAL reply is collected verbatim as the deliverable: put the complete findings / text in it (conclusions first, then evidence with sources), not a status line.'
        : '- Run the tests that cover your change and report exact changed files, test commands, exit codes, and any caveats.',
    '- If a genuine business fork requires a decision before proceeding, call `ask_user` with this todo_id on the `ekko-todo` MCP server (or clearly state the blocking question and stop). The question goes to the Chief of this card first, who answers or hands it to the user. Never use the host `clarify` tool: it bypasses the Chief and opens a dialog in front of the user.',
    SKILL_WRITE_RULE,
  ].filter(Boolean).join('\n')
}

// #107: the heading under which a follow-up instruction is quoted in the prompt of a new round.
export const FOLLOW_UP_HEADING = '## 本轮追加要求（必须逐条完成）'
export const FOLLOW_UP_REPORT_HEADING = '## 上一轮执行报告（摘要）'
export const FOLLOW_UP_SPEC_HEADING = '## 原任务书（供对照）'
const FOLLOW_UP_REPORT_MAX_CHARS = 3000
// Which entry sent the instruction, by kind (todo_queue kinds).
// #204: `idle_rerun` / `failover` are the two reruns the orchestrator starts by itself on another model config
// (a round that produced nothing; a model service error). They are not todo_queue kinds: an instruction of
// these kinds that has to wait for a build slot is stored as `message`.
export const FOLLOW_UP_TRIGGERS = { message: 'message_todo', changes: 'request_changes', answer: 'answer_question', plan: 'confirm_plan', idle_rerun: 'idle_rerun', failover: 'failover_rerun' }

/**
 * #107: the prompt of a round that an instruction (message_todo / request_changes) starts on a card that had
 * stopped at a gate. Three parts, all present: the instruction (first, so the stored copy of the prompt on the
 * card shows it), the report of the round before, and the full task prompt (`basePrompt`, buildWorkerPrompt).
 */
export function buildFollowUpPrompt({ todo, basePrompt, message, previousReport = '', trigger = 'message_todo' }) {
  const report = String(previousReport || '').trim()
  const cut = report.length > FOLLOW_UP_REPORT_MAX_CHARS
  return [
    `本轮是 Todo #${todo.number} 的续跑，由 ${trigger} 触发，不是一张新任务：上一轮已停在关口，现在收到了追加要求。`,
    '',
    FOLLOW_UP_HEADING,
    String(message || '').trim(),
    '',
    '执行约定：',
    '- 追加要求必须逐条完成；最终回复里逐条写明每一条做了什么、怎么验证的。做不到的写清原因，不得跳过。',
    '- 不得以「上一轮已经做完」为由不处理追加要求：追加要求就是本轮的工作内容。',
    '- 上一轮已完成、且追加要求没有要求改动的部分不要重做。',
    '',
    FOLLOW_UP_REPORT_HEADING,
    report
      ? `${cut ? report.slice(0, FOLLOW_UP_REPORT_MAX_CHARS) : report}${cut ? `\n…（报告共 ${report.length} 字，此处只引用前 ${FOLLOW_UP_REPORT_MAX_CHARS} 字）` : ''}`
      : '（没有记录到上一轮的报告；以工作树里的实际改动为准。）',
    '',
    FOLLOW_UP_SPEC_HEADING,
    basePrompt,
  ].join('\n')
}

// #77: limits of what the review prompt quotes. Anything cut is announced in the prompt, never silent.
const REVIEW_REPORT_MAX_CHARS = 6000
const REVIEW_DIFF_FILES = 8
const REVIEW_HUNK_MAX_CHARS = 6000
// Build-session replies are stored in todo.buildChat as role '开发 Agent' (orchestrator chatOf); a review
// settle overwrites buildChat with the review session ('审查 Agent'), which is never the worker's report.
const WORKER_CHAT_ROLES = new Set(['开发 Agent', 'assistant'])

/**
 * The build agent's final reply of this round. Priority: `override` (read fresh from the build session at
 * review dispatch) → `evidence.workerReport` (reset at every build dispatch, so it is this round's) →
 * buildChat, searched only after the last '任务指令' entry so an older round's report is never taken.
 */
export function workerFinalReport(todo, override = '') {
  const fresh = String(override ?? '').trim()
  if (fresh) return fresh
  const stored = String(todo?.evidence?.workerReport ?? '').trim()
  if (stored) return stored
  const chat = Array.isArray(todo?.buildChat) ? todo.buildChat : []
  // Only entries after the last instruction belong to this round (-1: no instruction in the window).
  let lastInstruction = -1
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    if (chat[i]?.role === '任务指令') { lastInstruction = i; break }
  }
  for (let i = chat.length - 1; i > lastInstruction; i -= 1) {
    const entry = chat[i]
    if (!entry || typeof entry !== 'object' || !WORKER_CHAT_ROLES.has(entry.role)) continue
    const text = String(entry.text ?? '').trim()
    if (text) return text
  }
  return ''
}

const REPORT_SOURCE_NOTES = {
  session: "(source: this round's full build-session reply)",
  stored: '(source: stored copy — may be cut at the storage cap; the full report is in the build session)',
  'stored-read-failed': '(source: stored copy — may be cut at the storage cap; the full report is in the build session; reading the build session for this review failed)',
}

/** The report fenced as data, with an explicit end marker so its own headings cannot blur the prompt sections. */
function fencedReport(text) {
  const longest = Math.max(2, ...(text.match(/`+/g) || []).map(run => run.length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}text\n${text}\n${fence}\n--- end of worker report ---`
}

function headTail(text, max) {
  if (text.length <= max) return text
  const half = Math.floor(max / 2)
  return `${text.slice(0, half)}\n... [truncated ${text.length - max} chars] ...\n${text.slice(text.length - (max - half))}`
}

function reviewDiffPreview(diffs) {
  const list = (Array.isArray(diffs) ? diffs : []).filter(d => d && typeof d === 'object')
  const stat = d => `(+${Number(d.additions) || 0}/-${Number(d.deletions) || 0})`
  const shown = list.slice(0, REVIEW_DIFF_FILES).map(d => {
    const hunk = String(d.hunk ?? '')
    const body = hunk.length > REVIEW_HUNK_MAX_CHARS
      ? `${hunk.slice(0, REVIEW_HUNK_MAX_CHARS)}\n... [hunk truncated, ${hunk.length - REVIEW_HUNK_MAX_CHARS} chars] ...`
      : hunk
    return `### ${String(d.path ?? '(unknown path)')} ${stat(d)}\n\`\`\`diff\n${body}\n\`\`\``
  })
  const rest = list.slice(REVIEW_DIFF_FILES)
  if (rest.length) {
    shown.push(`... and ${rest.length} more changed files (run git diff yourself in the worktree) — files: ${rest.map(d => `${String(d.path ?? '(unknown path)')} ${stat(d)}`).join(', ')}`)
  }
  return shown.join('\n\n')
}

/** #239: characters of the pending-memory block of a review prompt (entries stop there; the ids left out are named). */
export const REVIEW_PENDING_MEMORY_MAX_CHARS = 800

/**
 * #239: the「本卡待审记忆」block of a review prompt: the pending memories this card's worker wrote (status
 * pending and sourceTodoId = the card; anything else handed in is dropped), one line each (id, title, summary),
 * and how the reviewer judges them: one `MEMORY: approve <id>` / `MEMORY: reject <id>` line per entry. The
 * reviewer's token is read-only, so it is never told to call manage_memory. '' when the card has none.
 */
export function formatPendingMemoryBlock(todo, pending = [], maxChars = REVIEW_PENDING_MEMORY_MAX_CHARS) {
  const rows = (Array.isArray(pending) ? pending : []).filter(m => m && m.id && m.status === 'pending' && m.sourceTodoId === todo?.id)
  if (!rows.length) return ''
  const lines = []
  let used = 0
  let shown = 0
  for (const m of rows) {
    const folded = Array.from(String(m.content || '').replace(/\s+/g, ' ').trim())
    const summary = folded.length > MEMORY_INDEX_SUMMARY_CHARS ? `${folded.slice(0, MEMORY_INDEX_SUMMARY_CHARS).join('')}…` : folded.join('')
    const entry = `- ${m.id} ${m.title}: ${summary}`
    if (used + entry.length > maxChars) break
    lines.push(entry)
    used += entry.length + 1
    shown++
  }
  const rest = rows.slice(shown).map(m => m.id)
  // #239 M1: get_memory answers MEMORY_NOT_FOUND for a pending row; list_memories returns it in full to the reviewer.
  if (rest.length) lines.push(`- (${rest.length} more: ${rest.join(', ')}; read them in full with list_memories status=pending and your memory_token)`)
  return [
    `Pending Memories of This Card (project memories the worker wrote on this card, status=pending, ${rows.length}):`,
    ...lines,
    'Judge each one: is it correct and worth keeping for later cards of this project? For every entry write one line of its own before the VERDICT line: MEMORY: approve <memory_id> or MEMORY: reject <memory_id>. Read the full text with list_memories status=pending. Write these lines only; do not call manage_memory (your token is read-only). An entry you do not judge stays pending: the merge (or marking the card done) approves it, closing the card rejects it.',
  ].join('\n')
}

export function buildReviewPrompt({ todo, project, memories = [], pendingMemories = [], workerReport = '', workerReportSource = 'stored', repoGuidelines = '' }) {
  const diffPreview = reviewDiffPreview(todo.diffs)
  const report = workerFinalReport(todo, workerReport)
  // A fresh session read is labelled as such only when it is what is quoted; anything else is a stored copy.
  const reportSource = String(workerReport ?? '').trim() && workerReportSource === 'session'
    ? 'session'
    : workerReportSource === 'stored-read-failed' ? 'stored-read-failed' : 'stored'
  const memBlock = formatMemoryBlock(memories, 1200)
  const pendingBlock = formatPendingMemoryBlock(todo, pendingMemories)
  // #204: the reviewer checks the same checklist the Chief accepts the card against, and reads the same
  // repository rules the worker was given. A card without a checklist gets neither heading nor checklist item.
  const acceptance = acceptanceListOf(todo)
  const acceptanceBlock = acceptance.length
    ? `\nAcceptance Checklist (the card is accepted against every item; check each one yourself against the diff and the worktree, do not take the worker's word for it):\n${formatAcceptanceList(acceptance)}`
    : ''
  const checklist = [
    'Functional correctness against specification & edge cases.',
    'Regression risk, security boundaries, and test coverage.',
    acceptance.length
      ? `Acceptance Checklist: verify each of the ${acceptance.length} items above. If ANY item does not hold, the verdict is CHANGES_REQUESTED and your findings name the item number(s) that failed and why.`
      : '',
    'Do not commit, edit or leave files in the worktree: the merge takes exactly the commit this review started on, and a worktree that changed during the review cannot be merged on your verdict.',
    'End your response with an explicit standalone verdict line. It counts only as the very last line, alone on that line: no backticks, quotes, code fence, list marker or added condition (a condition means CHANGES_REQUESTED):',
  ].filter(Boolean).map((line, i) => `${i + 1}. ${line}`)

  return [
    `Perform an independent READ-ONLY code review for Todo #${todo.number}: "${todo.title}".`,
    'DO NOT edit any files or run destructive commands.',
    '',
    `Project: ${project.name} (base: ${project.defaultBranch}, branch: ${todo.branch}, snapshot: ${todo.snapshotSha || 'HEAD'})`,
    `Test Gate Result: rc=${todo.evidence?.testRc ?? -1} | ${todo.evidence?.testSummary || 'not run'}`,
    '',
    'Task Specification:',
    todo.spec || todo.title,
    acceptanceBlock,
    repoGuidelines ? `\nRepository Guidelines (AGENTS.md / CLAUDE.md):\n${repoGuidelines}` : '',
    memBlock ? `\nRelevant Project & Review Memories:\n${memBlock}` : '',
    pendingBlock ? `\n${pendingBlock}` : '',
    '',
    "Worker's Final Report (the build agent's own account of this round — self-reported, verify it, do not trust it):",
    report ? REPORT_SOURCE_NOTES[reportSource] : '',
    report
      ? fencedReport(headTail(report, REVIEW_REPORT_MAX_CHARS))
      : `(none — the build agent delivered no report this round)${reportSource === 'stored-read-failed' ? ' (reading the build session for this review failed)' : ''}`,
    '',
    'Changed Files & Unified Diff:',
    diffPreview || '(No file diffs recorded; inspect the worktree directly if needed.)',
    '',
    'Review Checklist:',
    ...checklist,
    '   VERDICT: APPROVED',
    '   or',
    '   VERDICT: CHANGES_REQUESTED',
  ].filter(Boolean).join('\n')
}

// The "Since your last turn" block of a Chief turn: '' when there is nothing to report.
export function formatTodoDigest(rows) {
  const list = Array.isArray(rows) ? rows : []
  return list.length
    ? `Since your last turn:\n${list.map(r => `- #${r.number} ${r.title}: phase=${r.phase} (wait=${r.gate_owner}/${r.gate_kind})`).join('\n')}\n\n`
    : ''
}

/**
 * #164: chief prompt item 12. A question a card asks waits at its managing topic's Chief (gate chief/question)
 * unless the deploy redline, the answer switch or a missing Chief leaves it with the user.
 */
export const QUESTION_GATE_RULE = [
  '12. Worker 提问先到你（gate=chief/question，notice reason=question_for_chief），用户那边没有答题框。',
  '   - 答：`message_todo(todo_id, message=<你的决定>)`，问题关闭，worker 接着做。',
  '   - 升级：`ask_user(todo_id, title, options)`，原问题与选项原样转给用户，你的 title / why 作为批注。只在四种情况升级：(a) 真正的业务分岔（spec、话题、记忆都定不了）；(b) 用户个人偏好（命名、风格、只有用户能定的优先级）；(c) 触及部署红线（部署、发布、生产数据）；(d) 超出用户授权的选择（范围、成本、删除或迁移数据、凭据）。',
  '   - 已在等用户的问题（gate=human/question）归用户：message_todo 会被拒，别答。你 15 分钟内没答的问题自动转给用户。',
].join('\n')

export function buildAutomatedWakePrompt({ topic, todo, project, reason, recentDigest }) {
  const digestBlock = formatTodoDigest(recentDigest)

  const autoAuthorized = Boolean(
    topic.autopilot
    && todo.gateKind !== 'deploy'
    && !todo.question?.active
    && (todo.phase === 'review' || todo.phase === 'confirm'),
  )

  // #164: a worker question routed to this Chief.
  const questionForChief = Boolean(todo.question?.active && todo.gateKind === 'question' && todo.gateOwner === 'chief')
  // #181 (E): a building / reviewing card whose worker session stopped working and nothing settled it.
  const stalledWorker = reason === 'stall_resweep' && (todo.phase === 'building' || todo.phase === 'reviewing')
  const autopilotGuidance = stalledWorker
    ? [
        `This card has stayed in phase=${todo.phase} with no progress, and its ${todo.phase === 'reviewing' ? 'review' : 'build'} session is not working (the reconcile pass checked the host). Nothing has advanced it since.`,
        `Find out why first: get_todo_detail(todo_id="${todo.id}") and, if needed, get_todo_conversation(todo_id="${todo.id}"). Then act: ${todo.phase === 'reviewing' ? `start the review again with run_review(todo_id="${todo.id}")` : `continue the builder with message_todo(todo_id="${todo.id}", message=...) or re-dispatch with run_build(todo_id="${todo.id}")`} if the run simply ended, change the cause (model, spec, agent) if it failed, or ask_user if only the user can unblock it. Do not wait for the card to move by itself.`,
      ].join(' ')
    : questionForChief
    ? [
        `The worker of #${todo.number} asked a question and it waits for YOU (the user sees no answer box): "${String(todo.question.title || '').slice(0, 2000)}"${todo.question.why ? ` — ${String(todo.question.why).slice(0, 2000)}` : ''}`,
        (todo.question.options || []).length ? `Options: ${todo.question.options.map((o, i) => `${String.fromCharCode(65 + i)}. ${o.label}${o.recommended ? ' (recommended)' : ''}`).join(' / ')}` : '',
        `Answer it with message_todo(todo_id="${todo.id}", message=<decision>); the worker continues from it. Escalate with ask_user(todo_id="${todo.id}", title=<why the user must decide>, options=<the same options>) only for a real business fork, the user's personal preference, the deployment redline, or a choice outside what the user authorized (rule 12). Unanswered after 15 minutes it goes to the user by itself.`,
      ].filter(Boolean).join('\n')
    : todo.gateKind === 'deliverable'
    ? (autoAuthorized
        ? `Autopilot is ON: this ${todo.kind === 'deploy' ? 'deployment card reported its deployment (no repository change)' : 'research / content card delivered its report'} (above). Check it against the spec; if it answers the task call complete_todo(todo_id="${todo.id}") and report the conclusions to the user, otherwise send what is missing with message_todo(todo_id="${todo.id}", message=...). Do NOT call run_review or merge_build: there is no code change.${acceptanceCheckInstruction(todo, 'complete_todo') ? `\n${acceptanceCheckInstruction(todo, 'complete_todo')}` : ''}`
        : `This research / content card delivered its report (above) and waits for the user's acceptance. Summarize the conclusions for the user; do not call merge_build.`)
    : autoAuthorized && todo.gateKind === 'changes'
    ? [
        'Autopilot is ON for this topic: the independent review REQUESTED CHANGES.',
        `The review findings are quoted above (open get_todo_conversation(todo_id="${todo.id}") only if they are cut off), then send concrete rework instructions to the builder with message_todo(todo_id="${todo.id}", message=...).`,
        'Do NOT call merge_build for this todo until a new build passes a fresh run_review with VERDICT: APPROVED.',
      ].join(' ')
    : autoAuthorized
    ? [
        'Autopilot is ON for this topic: this gate is yours to advance without waiting on the user.',
        `The worker's final report is quoted above; check it and the change list with get_todo_diff(todo_id="${todo.id}") (get_todo_conversation only if the report is missing or cut off).`,
        todo.phase === 'confirm'
          ? `If the plan matches the user's goal, call confirm_plan(todo_id="${todo.id}") to start implementation.`
          : project.autopilot.autoMergeAfterReview
            ? `If independent review is not yet approved, call run_review(todo_id="${todo.id}"). If review is already APPROVED and test gate passed, call merge_build(todo_id="${todo.id}") and proceed with any follow-up steps.${acceptanceCheckInstruction(todo, 'merge_build') ? `\n${acceptanceCheckInstruction(todo, 'merge_build')}` : ''}`
            : `Run independent review via run_review(todo_id="${todo.id}") if not yet done. Note: auto-merge is OFF for ${project.name}, so after review passes, summarize the verified result clearly for the user to approve merge.`,
      ].join(' ')
    : `This item is parked for human attention (${todo.gateKind}) or settled (${todo.phase}). Update the topic brief via update_topic_brief if relevant and summarize concisely for the user.`

  // 0.9.57: a Chief re-dispatched the same failing card seven times in six minutes with nothing changed.
  const failStreak = consecutiveFailedRounds(todo)
  const streakGuidance = todo.phase === 'failed' && failStreak >= 2
    ? `This card has now failed ${failStreak} rounds in a row (last error above). Do NOT call run_build again unchanged: first read the build conversation (get_todo_conversation), then change what caused it (a valid model in configure_agent, a smaller or clearer spec, another agent), or ask the user.`
    : ''

  // #204: the same card sent back by the independent review again and again: repeating the same kind of
  // rework instruction is what did not work.
  const reworkStreak = consecutiveReworkRounds(todo)
  const reworkGuidance = todo.gateKind === 'changes' && reworkStreak >= REWORK_STREAK_THRESHOLD
    ? `This card has now been sent back by the independent review ${reworkStreak} times in a row (已连续 ${reworkStreak} 次被审查退回). Do NOT just forward the findings as one more rework message of the same kind: pick a different route first — (1) 换切法: re-cut the task or the approach (update_todo the spec so it says what the rounds keep getting wrong); (2) 换 agent: dispatch it to another builder agent; (3) 换思考档: raise the reasoning effort or change the model of the agent (configure_agent); (4) 拆小: split it into smaller cards that can each pass review. Say in your reply which route you took and why.`
    : ''

  return [
    digestBlock + 'Automated notice (not typed by the user): a watched todo changed state:',
    `- #${todo.number} "${todo.title}" (todo_id=${todo.id}, project=${project.name}): phase=${todo.phase}, gate=${todo.gateOwner}/${todo.gateKind}, reason=${reason}`,
    todo.evidence?.testSummary ? `- Deterministic test gate: ${todo.evidence.testSummary}` : '',
    todo.evidence?.reviewVerdict && todo.evidence.reviewVerdict !== 'none' ? `- Independent review verdict: ${todo.evidence.reviewVerdict}` : '',
    todo.lastError ? `- Last error: ${todo.lastError}` : '',
    // #134: the answer to a question asked at the merge gate goes to the Chief, not to the worker.
    reason === 'question_answered' && String(todo.question?.answeredText || '').trim()
      ? `- The user answered the question asked at this gate: "${String(todo.question.answeredText).trim().slice(0, 2000)}". It is recorded on the card; no build was started, the review verdict and the test result are unchanged.`
      : '',
    // 0.9.58: hand the sub-agent's own last words back with the notice, so the Chief does not open the
    // whole conversation just to learn what happened (supervisor hand-back).
    todo.gateKind !== 'deliverable' && String(todo.evidence?.workerReport || '').trim()
      ? `- Worker's final report (this round${todo.evidence.workerReport.length >= 3000 ? ', cut at 3000 chars' : ''}):\n${quoteBlock(todo.evidence.workerReport)}`
      : '',
    ['changes_requested', 'approved', 'inconclusive'].includes(todo.evidence?.reviewVerdict) && String(todo.evidence?.reviewSummary || '').trim()
      ? `- Review findings (${todo.evidence.reviewSummary.length >= 1200 ? 'first 1200 chars' : 'full'}):\n${quoteBlock(todo.evidence.reviewSummary)}`
      : '',
    todo.gateKind === 'deliverable' && todo.evidence?.deliverable
      ? `- Deliverable (text task, no code change expected; ${todo.evidence.deliverableChars || todo.evidence.deliverable.length} chars):\n${String(todo.evidence.deliverable).slice(0, 6000)}`
      : '',
    '',
    autopilotGuidance,
    streakGuidance,
    reworkGuidance,
  ].filter(Boolean).join('\n')
}

/** Indented so a report's own headings and list markers stay inside the notice item. */
function quoteBlock(text) {
  return String(text).trim().split('\n').map(l => `  > ${l}`).join('\n')
}

/** Failed rounds since the last round that completed (timeline entries written by the settle). */
export function consecutiveFailedRounds(todo) {
  const tl = Array.isArray(todo?.timeline) ? todo.timeline : []
  let n = 0
  for (let i = tl.length - 1; i >= 0; i -= 1) {
    const ev = String(tl[i]?.event || '')
    if (/^(构建完成|成果已交付|部署已执行|已合并|实施方案已生成)/.test(ev)) break
    if (/^(构建失败|启动失败)/.test(ev)) n += 1
  }
  return n
}

// #204: from how many CHANGES_REQUESTED verdicts in a row the Chief is told to change route.
export const REWORK_STREAK_THRESHOLD = 2

/**
 * #204: independent reviews in a row that ended in CHANGES_REQUESTED (timeline line `独立审查结论：需修改`,
 * written by the review settle), counted from the end of the timeline. The count ends at an approved review
 * (`独立审查结论：通过`), a merge (`已合并`) or a delivered text result (`成果已交付`). A `构建完成` that is newer
 * than every verdict ends it too (count 0: that build has not been reviewed yet). A `构建完成` BETWEEN two
 * rejections does not: it is the rework round itself, written by every round that commits, and stopping
 * there would cap the count at 1.
 */
export function consecutiveReworkRounds(todo) {
  const tl = Array.isArray(todo?.timeline) ? todo.timeline : []
  let n = 0
  for (let i = tl.length - 1; i >= 0; i -= 1) {
    const ev = String(tl[i]?.event || '')
    if (/^(独立审查结论：通过|已合并|成果已交付)/.test(ev)) break
    if (/^构建完成/.test(ev) && n === 0) break
    if (/^独立审查结论：需修改/.test(ev)) n += 1
  }
  return n
}
