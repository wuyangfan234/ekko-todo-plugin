import { formatScheduleRuleLabel } from './schedule-engine.mjs'
import { normalizeAcceptance } from './acceptance.mjs'
import { formatPolicyRefusal, isPolicyRefusalCode } from '../shared/loop-guard.mjs'
import { formatShanghaiTime } from '../shared/shanghai-time.mjs'

/**
 * #201: the answer of an identity / scope refusal (POLICY_REFUSAL_CODES in loop-guard.mjs). ok: true, because the
 * host MCP bridge turns every ok: false into an MCP isError and Hermes counts those towards the server's circuit
 * breaker (3 in a row pause the whole ekko-todo server for about 60 s). Nothing ran: data.refused is true,
 * data.code the code, content `[<code>] <reason>`; `error` repeats the code for readers keyed on it (whether a
 * call failed is decided by ok). A failure of the tool itself stays ok: false + error.
 */
export function refusedToolResult(code, text, extra = {}) {
  return { ok: true, content: formatPolicyRefusal(code, text), error: code, data: { ...extra, refused: true, code } }
}

/** #201: a coded refusal as refusedToolResult, any other code as the tool error it was (ok: false). */
export function codedToolResult(code, text, extra = {}) {
  if (isPolicyRefusalCode(code)) return refusedToolResult(code, text, extra)
  return { ok: false, content: text, error: code, ...(Object.keys(extra).length ? { data: extra } : {}) }
}

/**
 * Registers 36 MCP tools on the dedicated `ekko-todo` MCP server:
 * - 19 core Todos-grade task orchestration + read-only repo inspection tools (#125: `get_todo_detail`)
 * - 3 topic governance tools (`rename_topic`, `update_topic_brief`, `set_topic_project`)
 * - 9 Chief Super-Admin tools for full Agent (with primary/fallback chains), Charter, GitHub Project, and Memory governance (#236: `get_memory`)
 * - 4 Schedules management tools (`list_schedules`, `create_schedule`, `update_schedule`, `delete_schedule`)
 */
/**
 * #102: what merge_build answers, read from the card as mergeBuild returned it. Only a card in `done` whose
 * merge was proven (`evidence.mergeVerify: passed`) is reported as merged. A card still in `merging` (another
 * call holds the merge), a card another write took over, or a card without that proof is reported as what it
 * is; `data.commitSha` is filled for a proven merge only.
 */
export function mergeBuildToolResult(todo) {
  const phase = String(todo?.phase || '')
  const evidence = todo?.evidence || {}
  const data = { id: todo?.id, phase, commitSha: '', merged: false }
  if (phase === 'done' && evidence.mergeVerify === 'passed' && evidence.mergedSha) {
    const how = evidence.mergeKind === 'already_merged'
      ? 'the branch was already contained in the base branch, nothing new was merged'
      : evidence.mergeKind === 'fast_forward' ? 'fast-forward' : 'new merge commit'
    return {
      ok: true,
      content: `Merged #${todo.number} (${evidence.mergedSha}; ${how}; verified as an ancestor of the base branch) and marked done.`,
      data: { ...data, commitSha: evidence.mergedSha, merged: true, mergeKind: evidence.mergeKind || '' },
    }
  }
  if (phase === 'done') {
    return {
      ok: true,
      content: `#${todo.number} is already done; this call merged nothing and the card carries no merge proof from this plugin version (it was finished earlier or marked done by hand).`,
      data,
    }
  }
  if (phase === 'merging') {
    return {
      ok: true,
      content: `Merge of #${todo.number} is not finished: the card is in "merging" (another call holds the merge, or its result has not been written). It is NOT marked done. Read the card and its timeline again later.`,
      data,
    }
  }
  return {
    ok: false,
    content: `#${todo.number} was not marked done by this call: the card is now in phase "${phase}" (another write took it over, or the merge was not completed). Read the card and its timeline before acting.`,
    error: 'MERGE_NOT_COMPLETED',
    data,
  }
}

/**
 * #125: the bounds of get_todo_detail. Everything it returns is capped, so one call never pours a whole
 * card history or a whole topic into the caller's context.
 */
export const TODO_DETAIL_LIMITS = Object.freeze({
  /** Timeline events returned (the latest ones). */
  timeline: 50,
  /** Topic messages about the card returned (the latest ones). */
  topicMessages: 40,
  /** Characters of the spec returned; the same limit as on create_todo / update_todo. */
  specChars: 20000,
  /** Characters of one topic message in data; content shortens each line further. */
  messageChars: 2000,
})

const DETAIL_LINE_CHARS = { timeline: 200, message: 300, error: 600 }

function detailStamp(ms) {
  const d = new Date(Number(ms) || 0)
  if (!Number(ms) || Number.isNaN(d.getTime())) return '--'
  const p = n => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function detailLine(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…（共 ${flat.length} 字）` : flat
}

/**
 * #125: what get_todo_detail answers for a stored card. Reads only (db.getProject, db.getTopic,
 * db.listTopicMessagesForTodo); the caller has been checked by the wrapper of registerMcpTools.
 * `content` is the text the caller reads; `data` is the same, structured.
 */
export function todoDetailToolResult(db, identity, todo) {
  const { userId, profile } = identity
  const L = TODO_DETAIL_LIMITS
  const project = todo.projectId ? db.getProject(userId, profile, todo.projectId) : null
  const projectName = project?.name || ''
  const titles = new Map()
  const topicOf = id => {
    if (!titles.has(id)) titles.set(id, id ? (typeof db.getTopicMeta === 'function' ? db.getTopicMeta(userId, profile, id) : db.getTopic(userId, profile, id)) : null)
    return titles.get(id)
  }
  const manager = topicOf(todo.topicId || '')
  const managingTopic = manager ? { id: manager.id, title: manager.title, archived: Boolean(manager.archived) } : null

  const rawSpec = String(todo.spec ?? '')
  const specTruncated = rawSpec.length > L.specChars
  const spec = specTruncated ? rawSpec.slice(0, L.specChars) : rawSpec

  const allTimeline = Array.isArray(todo.timeline) ? todo.timeline : []
  const timeline = allTimeline.slice(-L.timeline).map(e => ({ time: Number(e?.time) || 0, event: String(e?.event ?? ''), actor: String(e?.actor ?? '') }))
  const timelineTruncated = allTimeline.length > timeline.length

  // Only the messages whose todo_id is this card (the filter is the query of listTopicMessagesForTodo);
  // ordinary chat of any topic is never read.
  const found = db.listTopicMessagesForTodo(userId, profile, todo.id, L.topicMessages)
  const topicMessages = found.messages.map(m => {
    const text = String(m.text ?? '')
    const cut = text.length > L.messageChars
    return { id: m.id, topicId: m.topicId, topicTitle: topicOf(m.topicId)?.title || '', kind: m.kind, text: cut ? text.slice(0, L.messageChars) : text, textLength: text.length, textTruncated: cut, createdAt: m.createdAt }
  })
  const topicMessagesTruncated = found.total > topicMessages.length

  const q = todo.question?.active ? todo.question : null
  const question = q ? { title: String(q.title || ''), why: String(q.why || ''), options: (Array.isArray(q.options) ? q.options : []).map(o => ({ label: String(o?.label ?? ''), recommended: Boolean(o?.recommended) })) } : null
  const lastError = String(todo.lastError || '')
  const acceptance = Array.isArray(todo.evidence?.acceptance) ? todo.evidence.acceptance.map(String) : []
  const acceptanceResults = todo.evidence?.acceptanceResults && Array.isArray(todo.evidence.acceptanceResults.items) ? todo.evidence.acceptanceResults : null

  const data = {
    id: todo.id, number: todo.number, title: todo.title, kind: todo.kind, phase: todo.phase,
    gateOwner: todo.gateOwner, gateKind: todo.gateKind, projectId: todo.projectId, projectName,
    agentId: todo.agentId || '', reviewerId: todo.reviewerId || '', tags: Array.isArray(todo.tags) ? todo.tags : [],
    withPlan: Boolean(todo.withPlan), createdAt: todo.createdAt, updatedAt: todo.updatedAt,
    spec, specLength: rawSpec.length, specTruncated,
    managingTopic,
    timeline, timelineTotal: allTimeline.length, timelineTruncated,
    topicMessages, topicMessagesTotal: found.total, topicMessagesTruncated,
    ...(question ? { question } : {}),
    ...(lastError ? { lastError } : {}),
    // #192: present only on a card that has them.
    ...(acceptance.length ? { acceptance } : {}),
    ...(todo.evidence?.acceptanceMissing ? { acceptanceMissing: true } : {}),
    ...(acceptanceResults ? { acceptanceResults } : {}),
  }

  const count = (total, shown, truncated) => truncated ? `共 ${total} 条，显示最近 ${shown} 条` : `${total} 条`
  const managerLine = managingTopic
    ? `管理话题：话题「${managingTopic.title}」（${managingTopic.id}${managingTopic.archived ? '，已归档' : ''}）`
    : (todo.topicId ? `管理话题：无（原话题 ${todo.topicId} 已不存在）` : '管理话题：无')
  const lines = [
    `#${todo.number} ${todo.title}（${todo.id}）[${todo.phase} | wait=${todo.gateOwner}/${todo.gateKind} | ${projectName || todo.projectId || '无项目'}]`,
    managerLine,
    ...(question ? [`在等用户答复：${detailLine(question.title, DETAIL_LINE_CHARS.error)}${question.options.length ? `（选项：${question.options.map(o => detailLine(o.label, 80)).join(' / ')}）` : ''}`] : []),
    ...(lastError ? [`最近错误：${detailLine(lastError, DETAIL_LINE_CHARS.error)}`] : []),
    ...(acceptance.length ? [`验收清单（${acceptance.length} 条）：`, ...acceptance.map((t, i) => `  ${i + 1}. ${t}`)] : []),
    ...(todo.evidence?.acceptanceMissing && !acceptance.length ? ['验收清单：缺（建卡时未提供，可用 update_todo 补 acceptance）'] : []),
    ...(acceptanceResults ? [`验收核对（${detailStamp(acceptanceResults.at)}）：${acceptanceResults.passed}/${acceptanceResults.total} 通过`, ...acceptanceResults.items.map(r => `  ${r.item}. [${r.result}] ${detailLine(r.evidence, DETAIL_LINE_CHARS.timeline)}`)] : []),
    spec ? `Spec:\n${spec}` : 'Spec: （空）',
    ...(specTruncated ? [`（任务书共 ${rawSpec.length} 字，已截断，只显示前 ${L.specChars} 字）`] : []),
    `时间线（${count(allTimeline.length, timeline.length, timelineTruncated)}）：`,
    ...timeline.map(e => `  - ${detailStamp(e.time)} ${detailLine(e.event, DETAIL_LINE_CHARS.timeline)}`),
    `话题里针对本卡的对话（${count(found.total, topicMessages.length, topicMessagesTruncated)}）：`,
    ...topicMessages.map(m => `  - ${detailStamp(m.createdAt)} [${m.kind}] ${detailLine(m.text, DETAIL_LINE_CHARS.message)}`),
  ]
  return { ok: true, content: lines.join('\n'), data }
}

export function registerMcpTools(ctx, { db, orchestrator }) {
  if (!ctx.extensions?.tools?.register) return []
  const disposers = []

  // #97: every tool that names a card (todo_id in its schema) goes through the same guard: a Chief may act
  // only on cards of its own topic's project. Callers that are not a Chief session are not restricted.
  // #117: and only on cards its own topic manages (todos.topic_id); a Chief of another topic of the project
  // is refused with TODO_TOPIC_NOT_MANAGER. get_todo_conversation, get_todo_diff, get_todo_detail (read only)
  // and watch_todos (which decides itself, see there) stay open to every Chief topic of the project.
  // #202: the three read-only ones (readOnly: true) are not refused because the caller is unknown either: with
  // several possible callers they pass when one of them is a topic of the card's project, and their
  // caller_topic_id is accepted but takes no part (no host query; only an id that is no topic of this account and
  // profile, or an archived one, is refused). See readOnlyTodoScopeCheck in orchestrator.mjs. Everything below
  // about CALLER_AMBIGUOUS applies to the tools that write.
  // The caller is identified by its session; when the call carries none and several Chief sessions may be
  // making it, the call is refused (CALLER_AMBIGUOUS) until the Chief names its own topic in caller_topic_id.
  // #108: the named topic is believed only when it is one of the candidates and its Chief session has this
  // tool open under its own name (a tool_call wrapper is no evidence); any other value is refused with CALLER_AMBIGUOUS.
  // #245: the model sees this text on every tool that names a card; the full rule is docs/CONTRACTS.md (#108 / #201 / #202).
  const CALLER_TOPIC_ID = { type: 'string', maxLength: 120, description: 'Only after CALLER_AMBIGUOUS: your own topic id; the refusal says when it counts (#201). #202: read-only tools ignore it.' }
  // #245: the usage scope of the board's action tools, so an ordinary conversation is not steered towards dispatching.
  const BOARD_SCOPE = ' Use only when the user is working the Ekko ToDo board (a card, topic or agent they name); in an ordinary conversation do not offer to create cards or dispatch builds.'
  // #245: the acceptance_results text shared by merge_build and complete_todo.
  const ACCEPTANCE_RESULTS_TEXT = '#192 required (Chief, AUTO topic, checklist card): each item once. Gaps ACCEPTANCE_INCOMPLETE, a fail ACCEPTANCE_FAILED, no checklist ACCEPTANCE_MISSING.'
  const reg = def => {
    if (!def.inputSchema?.properties?.todo_id) {
      disposers.push(ctx.extensions.tools.register(def))
      return
    }
    const inputSchema = { ...def.inputSchema, properties: { ...def.inputSchema.properties, caller_topic_id: CALLER_TOPIC_ID } }
    const execute = async (input, run) => {
      const { caller_topic_id: callerTopicId = '', ...rest } = input || {}
      // #201: a declared caller without session id is checked against the host once per call; the same answer
      // decides the guard below and the tool's own caller checks (watch_todos).
      // #202: a read-only tool ignores the declaration, so the host is not asked for it.
      const caller = rest.todo_id && callerTopicId && !def.readOnly && typeof orchestrator.confirmChiefCaller === 'function'
        ? await orchestrator.confirmChiefCaller(run, def.name, callerTopicId)
        : null
      const refusal = rest.todo_id && typeof orchestrator.chiefTodoScopeCheck === 'function'
        ? orchestrator.chiefTodoScopeCheck(run, def.name, rest.todo_id, callerTopicId, caller ? { caller } : {})
        : null
      if (refusal) return codedToolResult(refusal.code, refusal.text)
      return def.execute(rest, run, { callerTopicId, ...(caller ? { caller } : {}) })
    }
    disposers.push(ctx.extensions.tools.register({ ...def, inputSchema, execute }))
  }

  const assertAuthority = (run, permKey, label) => {
    const settings = db.getSettings(run.identity.userId, run.identity.profile)
    if (settings.chiefAuthority && settings.chiefAuthority[permKey] === false) {
      throw new Error(`总管权限「${label}」已在设置中关闭，如需执行请让用户在「总管与记忆」中开启。`)
    }
    return settings
  }

  // Project autopilot switches enforced server-side for Chief-initiated actions (UI actions are the user's own).
  const assertProjectPolicy = (run, todoId, policy) => {
    const todo = db.getTodo(run.identity.userId, run.identity.profile, todoId)
    if (!todo) return null
    const project = db.getProject(run.identity.userId, run.identity.profile, todo.projectId)
    if (!project) return todo
    if (policy === 'dispatch' && project.autopilot.autoDispatch === false) {
      throw new Error(`项目 ${project.name} 已关闭「允许总管直接派工」，请告诉用户在看板上手动开始 #${todo.number}。`)
    }
    if (policy === 'answer' && todo.question?.active && project.autopilot.autoAnswerRoutine === false) {
      throw new Error(`项目 ${project.name} 已关闭「允许总管代答待确认的问题」，#${todo.number} 的问题需要用户本人答复。`)
    }
    return todo
  }

  reg({
    name: 'list_projects',
    description: 'List registered projects: paths, default branches, test gates, autopilot policies.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    async execute(_input, run) {
      const projects = db.listProjects(run.identity.userId, run.identity.profile)
      if (!projects.length) {
        return { ok: true, content: '尚未登记任何项目。请调用 import_github_project 或引导用户添加 Git 仓库。', data: { projects: [] } }
      }
      const lines = projects.map(p => {
        const label = p.displayName ? `${p.displayName} (${p.name})` : p.name
        return `${p.id} | ${label}${p.githubRepo ? ` (${p.githubRepo})` : ''} | branch=${p.defaultBranch} | repo=${p.repoPath} | autoDispatch=${p.autopilot.autoDispatch !== false} | autoAnswer=${p.autopilot.autoAnswerRoutine !== false} | autoMerge=${p.autopilot.autoMergeAfterReview}`
      })
      return { ok: true, content: lines.join('\n'), data: { projects } }
    },
  })

  reg({
    name: 'inspect_project_repo',
    description: 'Read-only repo inspection: branch, HEAD, clean state, recent commits, unmerged branches, AGENTS.md / CLAUDE.md.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
      },
      required: ['project_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      const info = await orchestrator.inspectProjectRepo(run, { projectId: input.project_id })
      const lines = [
        `项目：${info.projectName} (${info.projectId})`,
        `路径：${info.repoPath} · 当前分支：${info.currentBranch} @ ${info.headSha} · 默认分支：${info.defaultBranch}`,
        `工作树状态：${info.isClean ? '干净 (clean)' : `有 ${info.dirtyFiles.length} 项未提交改动`}`,
        info.dirtyFiles.length ? `未提交文件：\n${info.dirtyFiles.slice(0, 15).map(f => `  ${f}`).join('\n')}` : '',
        `未合入分支 (${info.unmergedBranches.length})：${info.unmergedBranches.length ? '\n' + info.unmergedBranches.map(b => `  - ${b.branch} (+${b.aheadCount} commits · ${b.tip})`).join('\n') : '无'}`,
        `最近提交：\n${info.recentCommits.slice(0, 8).map(c => `  ${c}`).join('\n')}`,
      ].filter(Boolean)
      return { ok: true, content: lines.join('\n'), data: info }
    },
  })

  reg({
    name: 'list_agents',
    description: 'List agents: role labels, model chains (config_id, cooldowns), effort, sandbox, memory.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    async execute(_input, run) {
      const { agents, liveEngines } = orchestrator.listAgentsView(run)
      const now = Date.now()
      const lines = agents.flatMap(a => {
        const fbCount = Math.max(0, (a.modelConfigs?.length || 1) - 1)
        const head = `${a.id} | ${a.name} | 职责=${a.roleLabel || a.role}(${a.role}) | engine=${a.engine}/${a.mode} | model=${a.provider ? `${a.provider}/` : ''}${a.model || 'default'} | effort=${a.reasoningEffort || 'default'} | fallbacks=${fbCount}(auto=${a.autoFallback}) | sandbox=${a.sandboxMode} | 冷却=${a.modelCooldownMinutes ?? 60}分钟/额度${a.quotaCooldownMinutes ?? 10080}分钟`
        // #214: one line per config with its id (for release_agent_cooldown) and, while cooling, the end time.
        const cooling = new Map((a.cooldowns || []).filter(cd => Number(cd.untilMs) > now).map(cd => [cd.configId, cd]))
        const cfgLines = (Array.isArray(a.modelConfigs) ? a.modelConfigs : []).map((c, i) => {
          const cd = cooling.get(c.id)
          const kind = cd ? (cd.category === 'quota_spent' ? '额度耗尽' : '失败') : ''
          return `  - config_id=${c.id} | ${i === 0 ? '首选' : `备选#${i}`} | model=${c.provider ? `${c.provider}/` : ''}${c.model || 'default'}${cd ? ` | ${kind}冷却至 ${formatShanghaiTime(cd.untilMs)}` : ''}`
        })
        return [head, ...cfgLines]
      })
      return { ok: true, content: lines.join('\n'), data: { agents, liveEngines } }
    },
  })

  reg({
    name: 'list_todos',
    description: 'List todos with their managing topic (topicId); a Chief acts only on its own topic\'s cards. From a Chief topic only its project is listed; another project_id / topic_id or all_projects: TOPIC_PROJECT_MISMATCH.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        topic_id: { type: 'string' },
        phase: { type: 'string', description: 'todo/confirm/building/reviewing/review/failed/done/closed.' },
        all_projects: { type: 'boolean', description: 'Every project; refused for a Chief.' },
        caller_topic_id: CALLER_TOPIC_ID,
      },
      required: [],
      additionalProperties: false,
    },
    async execute(input, run) {
      const wanted = { projectId: input?.project_id || '', topicId: input?.topic_id || '', phase: input?.phase || '', allProjects: Boolean(input?.all_projects), callerTopicId: input?.caller_topic_id || '' }
      // #201: a declared caller without session id is checked against the host once (see confirmChiefCaller).
      const caller = wanted.callerTopicId && typeof orchestrator.confirmChiefCaller === 'function'
        ? await orchestrator.confirmChiefCaller(run, 'list_todos', wanted.callerTopicId)
        : null
      const scope = typeof orchestrator.chiefListScope === 'function'
        ? orchestrator.chiefListScope(run, 'list_todos', { ...wanted, ...(caller ? { caller } : {}) })
        : { filter: wanted }
      // A refusal and an empty list always say why: data.topicScopeReason is the structured reason of the topic.
      if (scope.error) return codedToolResult(scope.code || 'TOPIC_PROJECT_MISMATCH', scope.error, scope.topicScopeReason ? { topicScopeReason: scope.topicScopeReason } : {})
      const scopeNote = scope.chief && scope.topicScopeReason ? `\n（${scope.topicScopeReason.message}）` : ''
      const rows = db.listTodosLight(run.identity.userId, run.identity.profile, {
        projectId: scope.filter.projectId || undefined,
        topicId: scope.filter.topicId || undefined,
        phase: scope.filter.phase || undefined,
      })
      // #117: a Chief is shown which topic manages each card; cards of another topic are read-only for it.
      const titles = new Map()
      const topicTitle = id => {
        if (!titles.has(id)) {
          const meta = typeof db.getTopicMeta === 'function'
            ? db.getTopicMeta(run.identity.userId, run.identity.profile, id)
            : db.getTopic(run.identity.userId, run.identity.profile, id)
          titles.set(id, meta?.title || '')
        }
        return titles.get(id)
      }
      const managedBy = t => {
        if (!scope.chief) return ''
        if (typeof orchestrator.topicManagesTodo === 'function' && orchestrator.topicManagesTodo(scope.topic, t)) return ' | 本话题管理'
        return t.topicId ? ` | 只读·由话题「${topicTitle(t.topicId) || t.topicId}」（${t.topicId}）管理` : ' | 只读·无管理话题'
      }
      const lines = rows.map(t => `#${t.number} (${t.id}) [${t.phase} | wait=${t.gateOwner}/${t.gateKind} | ${t.engine}${managedBy(t)}] ${t.title}`)
      const empty = scope.chief ? `本话题所属项目（${scope.filter.projectId}）下暂无匹配的任务；本话题只列出该项目的卡片。` : '暂无匹配的任务。'
      return { ok: true, content: `${lines.join('\n') || empty}${scopeNote}`, data: { count: rows.length, todos: rows.map(r => ({ id: r.id, number: r.number, title: r.title, phase: r.phase, gateOwner: r.gateOwner, gateKind: r.gateKind, topicId: r.topicId || '' })), ...(scope.chief ? { projectId: scope.filter.projectId } : {}), ...(scope.chief && scope.topicScopeReason ? { topicScopeReason: scope.topicScopeReason } : {}) } }
    },
  })

  reg({
    name: 'create_todo',
    description: 'Create a backlog todo (built only via run_build); the first card of a project-less topic binds that topic to its project (data.topicBoundProjectId).' + BOARD_SCOPE,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        topic_id: { type: 'string', maxLength: 120, description: 'Default: the calling Chief\'s; pass it after topicResolvedBy "unattended".' },
        title: { type: 'string', maxLength: 200 },
        spec: { type: 'string', maxLength: 20000 },
        kind: { type: 'string', enum: ['feature', 'bug', 'question', 'deploy', 'content'], description: "'question' = research report, no code; 'content' = writing." },
        with_plan: { type: 'boolean', description: 'Plan first.' },
        agent_id: { type: 'string', maxLength: 120 },
        acceptance: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 4, maxLength: 300 }, description: '#192: 1-8 checkable items; in AUTO the Chief covers each in acceptance_results (none → acceptanceMissing).' },
      },
      required: ['project_id', 'title'],
      additionalProperties: false,
    },
    async execute(input, run) {
      // #193: the host schema whitelist has no minimum item count, so "at least 1 item" is checked here: an acceptance list that is
      // given but empty (or only blank items) is refused, nothing is created. Leaving the field out is still allowed.
      if (input.acceptance !== undefined && !normalizeAcceptance(input.acceptance).length) {
        return { ok: false, content: 'acceptance 至少 1 条可核验的检查项；没有可核验项时不要传 acceptance 字段', error: 'ACCEPTANCE_INVALID' }
      }
      // #118: only this tool may bind a topic without a project to the card's project (the page RPC never
      // does). There is deliberately no caller_topic_id here: the calling topic is taken from host evidence
      // only, never from the caller's own word, because the binding is written into the topic.
      const { todo, topicResolvedBy, topicCandidates = 0, topicRedirectedFrom = null, topicBoundProject = null } = await orchestrator.createTodo(run, {
        projectId: input.project_id,
        topicId: input.topic_id || '',
        title: input.title,
        spec: input.spec || '',
        kind: input.kind || '',
        withPlan: Boolean(input.with_plan),
        agentId: input.agent_id || '',
        ...(input.acceptance !== undefined ? { acceptance: input.acceptance } : {}),
        startImmediately: false,
        actor: 'chief',
      }, { bindCallerTopic: true, linkTurnMessage: true })
      // #118: the instructions of this turn still say that the topic has no project, so the answer says it.
      const boundHint = topicBoundProject
        ? `\n本话题原先没有项目，已绑定到项目 ${topicBoundProject.name}（${topicBoundProject.id}，仓库 ${topicBoundProject.repoPath || '未登记路径'}），依据是这张卡的 project_id；之后本话题只处理该项目的卡片，现在可以直接对 #${todo.number} 派工（run_build）。如挂错可在话题菜单「改挂项目」更换，请把绑定结果告诉用户。`
        : ''
      // Said in the answer itself, not only in the topic: a card in a topic without a Chief wakes nobody.
      // #97: the calling topic is not of the card's project, so the card went to a topic of its project.
      const redirectHint = topicRedirectedFrom
        ? `\n当前话题「${topicRedirectedFrom.title}」不属于该项目，卡片已转到该项目的话题 ${todo.topicId}${topicResolvedBy === 'unattended' ? '（没有总管会话，进展只记录不唤醒）' : ''}。本话题不会收到它的进展，也不能对它派工、审查或合并；请让用户到那个话题跟进。`
        : ''
      const unattendedHint = topicResolvedBy === 'unattended' && !topicRedirectedFrom
        ? `\n未能识别调用方话题，卡片挂在没有总管会话的话题 ${todo.topicId}，进展不会唤醒总管。请显式传 topic_id 重新指定。`
        : ''
      // Several Chiefs were running and none could be identified as the caller: the topic is a guess.
      const ambiguousHint = topicResolvedBy === 'active-run' && topicCandidates > 1
        ? `\n当前有 ${topicCandidates} 个总管会话在运行，无法确定建卡归属，请显式传 topic_id。卡片暂挂在话题 ${todo.topicId}（取最近开始的总管运行），可能不是你的话题。`
        : ''
      // #192: an AUTO-topic card without a checklist is created, and the answer says what it lacks.
      const acceptanceCount = Array.isArray(todo.evidence?.acceptance) ? todo.evidence.acceptance.length : 0
      const acceptanceHint = todo.evidence?.acceptanceMissing
        ? `\n本卡没有验收清单（acceptance）：AUTO 下验收将没有逐条判据。请用 update_todo(todo_id="${todo.id}", acceptance=[...]) 补 1–8 条可核验的检查项。`
        : ''
      return {
        ok: true,
        content: `Created #${todo.number} (${todo.id}): ${todo.title}${acceptanceCount ? `（验收清单 ${acceptanceCount} 条）` : ''}${boundHint}${redirectHint}${unattendedHint}${ambiguousHint}${acceptanceHint}`,
        data: { id: todo.id, number: todo.number, phase: todo.phase, topicId: todo.topicId, topicResolvedBy, acceptanceCount, ...(todo.evidence?.acceptanceMissing ? { acceptanceMissing: true } : {}), ...(topicRedirectedFrom ? { topicRedirectedFrom: topicRedirectedFrom.topicId } : {}), ...(topicBoundProject ? { topicBoundProjectId: topicBoundProject.id } : {}) },
      }
    },
  })

  reg({
    name: 'update_todo',
    description: 'Update title, spec, kind or acceptance of a todo.' + BOARD_SCOPE,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string' },
        title: { type: 'string', maxLength: 200 },
        spec: { type: 'string', maxLength: 20000 },
        kind: { type: 'string', enum: ['feature', 'bug', 'question', 'deploy', 'content'] },
        acceptance: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 4, maxLength: 300 }, description: '#192: replace the checklist (cannot remove); clears acceptanceMissing and acceptanceResults. Refused when done / merging / closed. Keep user criteria verbatim, never easier.' },
      },
      required: ['todo_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      const fields = {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.spec !== undefined ? { spec: input.spec } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
      }
      let updated
      if (input.acceptance !== undefined) {
        // #192: the checklist and the other fields of the call are one card write; a refusal writes none of them.
        try {
          updated = orchestrator.setTodoAcceptance(run, { todoId: input.todo_id, acceptance: input.acceptance, actor: 'chief', patch: fields })
        } catch (err) {
          return { ok: false, content: err?.message || String(err), error: 'ACCEPTANCE_INVALID' }
        }
      } else {
        updated = db.updateTodo(run.identity.userId, run.identity.profile, input.todo_id, fields)
      }
      return { ok: true, content: `Updated #${updated.number} (${updated.id})`, data: { id: updated.id, revision: updated.revision } }
    },
  })

  reg({
    name: 'run_build',
    description: 'Dispatch an agent to build a todo in an isolated Git worktree.' + BOARD_SCOPE,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string' },
        agent_id: { type: 'string' },
        config_id: { type: 'string', description: 'From list_agents.' },
        with_plan: { type: 'boolean', description: 'Plan first.' },
        fresh: { type: 'boolean', description: 'New worktree from the default branch.' },
      },
      required: ['todo_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      assertProjectPolicy(run, input.todo_id, 'dispatch')
      const todo = await orchestrator.startBuild(run, {
        todoId: input.todo_id,
        agentId: input.agent_id,
        configId: input.config_id,
        // #213: a config_id named in this call is the user's choice (kept even while cooling).
        explicitConfig: Boolean(input.config_id),
        withPlan: input.with_plan,
        fresh: Boolean(input.fresh),
      })
      // 0.9.49: the card was deleted while the dispatch waited (a taken-over dispatch answers with the stored card).
      if (!todo) return { ok: true, content: '卡片已不存在，本次派发已丢弃', data: { id: input.todo_id, discarded: true } }
      return {
        ok: true,
        content: `Dispatched #${todo.number} (${todo.id}) on branch ${todo.branch} (${todo.engine}).`,
        data: { id: todo.id, phase: todo.phase, branch: todo.branch, worktreePath: todo.worktreePath, activeConfigId: todo.activeConfigId },
      }
    },
  })

  reg({
    name: 'get_todo_conversation',
    description: 'Read a todo\'s worker / reviewer transcript and status.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { todo_id: { type: 'string' } },
      required: ['todo_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      const todo = db.getTodo(run.identity.userId, run.identity.profile, input.todo_id)
      if (!todo) return { ok: false, content: `Todo not found: ${input.todo_id}`, error: 'NOT_FOUND' }
      const chat = (todo.buildChat || []).map(c => `[${c.time}] ${c.role}: ${c.text}`).join('\n\n')
      return {
        ok: true,
        content: chat || '(No worker messages yet.)',
        data: { id: todo.id, phase: todo.phase, plan: todo.plan, lastError: todo.lastError, fallbackHistory: todo.fallbackHistory },
      }
    },
  })

  // #125: what a Chief reads before it takes a card of another topic over. Read only; open to every Chief
  // topic of the card's project (TODO_PROJECT_SCOPED_TOOLS), refused for another project by the wrapper.
  reg({
    name: 'get_todo_detail',
    description: 'Read-only card detail: gate, spec, managing topic, last 50 timeline events and 40 topic messages about it. Open to every Chief topic of the project; read it before watch_todos take_over.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { todo_id: { type: 'string' } },
      required: ['todo_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      const todo = input.todo_id ? db.getTodo(run.identity.userId, run.identity.profile, input.todo_id) : null
      if (!todo) return { ok: false, content: `Todo not found: ${input.todo_id}`, error: 'NOT_FOUND' }
      return todoDetailToolResult(db, run.identity, todo)
    },
  })

  reg({
    name: 'get_todo_diff',
    description: 'Fresh worktree snapshot: file stats, unified diff, test gate evidence.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { todo_id: { type: 'string' } },
      required: ['todo_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      const todo = await orchestrator.refreshTodoDiff(run, { todoId: input.todo_id })
      const summary = [
        `#${todo.number} (${todo.branch} @ ${todo.snapshotSha || 'HEAD'})`,
        `Files: ${todo.evidence.filesChanged} (+${todo.evidence.additions}/-${todo.evidence.deletions})`,
        `Test Gate: rc=${todo.evidence.testRc} | ${todo.evidence.testSummary || 'not run'}`,
        '',
        ...(todo.diffs || []).map(d => `--- ${d.path} (+${d.additions}/-${d.deletions}) ---\n${d.hunk}`),
      ].join('\n')
      return { ok: true, content: summary, data: { evidence: todo.evidence, fileCount: todo.diffs.length } }
    },
  })

  reg({
    name: 'run_review',
    description: 'Dispatch an independent read-only reviewer on a todo\'s diff and tests.' + BOARD_SCOPE,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string' },
        reviewer_agent_id: { type: 'string' },
      },
      required: ['todo_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      const todo = await orchestrator.runIndependentReview(run, { todoId: input.todo_id, reviewerAgentId: input.reviewer_agent_id })
      if (!todo) return { ok: true, content: '卡片已不存在，本次审查派发已丢弃', data: { id: input.todo_id, discarded: true } }
      return { ok: true, content: `Dispatched independent review for #${todo.number} (${todo.id}).`, data: { id: todo.id, phase: todo.phase } }
    },
  })

    reg({
    name: 'ask_user',
    description: 'Ask a 2-4 option question, recommendation first. topic_id: a topic decision for the user (待处理). todo_id: to the card\'s Chief first (the user sees it after escalation or 15 min); straight to the user under the deploy redline, when the project bars Chief answers, or with no Chief. That Chief calling it on a waiting question escalates it unchanged; others are refused.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string' },
        topic_id: { type: 'string' },
        title: { type: 'string', maxLength: 2000 },
        why: { type: 'string', maxLength: 2000 },
        recommendation: { type: 'string', maxLength: 2000, description: 'Prefilled in the approval box.' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', maxLength: 120 },
              label: { type: 'string', maxLength: 2000 },
              recommended: { type: 'boolean' },
            },
            required: ['label'],
            additionalProperties: false,
          },
        },
      },
      required: ['title', 'options'],
      additionalProperties: false,
    },
    async execute(input, run) {
      if (!input.todo_id && !input.topic_id) {
        return { ok: false, content: '请至少提供 todo_id 或 topic_id 之一。', error: 'MISSING_TARGET' }
      }
      let res
      try {
        res = await orchestrator.askUserQuestion(run, {
          todoId: input.todo_id || '',
          topicId: input.topic_id || '',
          title: input.title,
          why: input.why || '',
          recommendation: input.recommendation || '',
          options: input.options,
        })
      } catch (err) {
        // #164: a second question while the first waits at the Chief, or an escalation by a caller that is not
        // the card's Chief: refused, nothing written.
        if (err?.code === 'QUESTION_AT_CHIEF') return { ok: false, content: err.message, error: 'QUESTION_AT_CHIEF' }
        throw err
      }
      if (!input.todo_id) {
        return { ok: true, content: `已在话题 ${input.topic_id} 及看板「待你处理」列发布待批复决策卡片。`, data: res }
      }
      // #164: the receipt says where the question went; the worker reads it to know who will answer.
      if (res.gateOwner === 'chief') {
        return { ok: true, content: `Question for #${res.number} handed to the Chief of its topic, waiting for the Chief to answer (or to escalate it to the user). End your turn now; the answer arrives as a new instruction. Do not ask again.`, data: { id: res.id, phase: res.phase, gateOwner: res.gateOwner } }
      }
      return { ok: true, content: `Posted question card for #${res.number} and parked at human confirmation gate.`, data: { id: res.id, phase: res.phase, gateOwner: res.gateOwner } }
    },
  })

  reg({
    name: 'confirm_plan',
    description: 'Approve a todo\'s plan at the confirm gate and start implementation.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string' },
        note: { type: 'string' },
      },
      required: ['todo_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      assertProjectPolicy(run, input.todo_id, 'dispatch')
      const todo = await orchestrator.confirmPlan(run, { todoId: input.todo_id, note: input.note || '' })
      if (todo.queued) return { ok: true, content: `Plan confirmation for #${todo.number} is queued: the worker session is busy and gets it when its current turn ends.`, data: { id: todo.id, phase: todo.phase, queued: true } }
      if (todo.duplicate) return { ok: true, content: `#${todo.number}: the same confirmation was already accepted moments ago; nothing was sent again.`, data: { id: todo.id, phase: todo.phase, duplicate: true } }
      if (todo.launchPending) return { ok: true, content: `Confirmed plan for #${todo.number}. The worker run is still starting in the background; do not send it again.`, data: { id: todo.id, phase: todo.phase, starting: true } }
      return { ok: true, content: `Confirmed plan and started build for #${todo.number}.`, data: { id: todo.id, phase: todo.phase } }
    },
  })

  reg({
    name: 'message_todo',
    description: 'Send a follow-up instruction to a todo\'s worker session.' + BOARD_SCOPE,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['todo_id', 'message'],
      additionalProperties: false,
    },
    async execute(input, run, { callerTopicId = '' } = {}) {
      assertProjectPolicy(run, input.todo_id, 'answer')
      const todo = await orchestrator.messageTodo(run, { todoId: input.todo_id, note: input.message, caller: 'chief' })
      // #125: the user message this turn answers is a later instruction for this card.
      orchestrator.linkTurnMessageToTodo?.(run, 'message_todo', input.todo_id, callerTopicId)
      // The host can take minutes to accept a run into a busy session; the call does not wait for that.
      if (todo.queued) {
        return { ok: true, content: `Message for #${todo.number} queued: the worker session is busy and gets it when its current turn ends. Do not send it again.`, data: { id: todo.id, phase: todo.phase, accepted: true, starting: false, queued: true } }
      }
      if (todo.duplicate) {
        return { ok: true, content: `#${todo.number}: the same message was already accepted moments ago; nothing was sent again.`, data: { id: todo.id, phase: todo.phase, accepted: true, starting: Boolean(todo.launchPending), duplicate: true } }
      }
      if (todo.launchPending) {
        return { ok: true, content: `Message for #${todo.number} accepted. The worker run is still starting in the background; do not send it again. The card timeline shows whether it was delivered.`, data: { id: todo.id, phase: todo.phase, accepted: true, starting: true } }
      }
      // #107: no build slot was free. The card waits in `queued` and no run was sent; the message is stored
      // with the card and goes out with the task prompt when the card is started.
      if (todo.phase === 'queued') {
        return { ok: true, content: `Message for #${todo.number} saved, but NOT delivered yet: every build slot is taken, so the card waits in the queue. The message is sent together with the task specification when a slot frees up (the card timeline then says 本轮由 message_todo 触发). Do not send it again.`, data: { id: todo.id, phase: todo.phase, accepted: true, starting: false, parked: true } }
      }
      return { ok: true, content: `Sent message to #${todo.number} and resumed execution. The card timeline quotes what was delivered (本轮由 message_todo 触发，追加要求 N 字).`, data: { id: todo.id, phase: todo.phase, accepted: true, starting: false } }
    },
  })

  reg({
    name: 'merge_build',
    description: 'Merge a verified todo branch into the default branch and clean up the worktree.' + BOARD_SCOPE,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string' },
        commit_message: { type: 'string' },
        acceptance_results: {
          type: 'array',
          maxItems: 8,
          description: ACCEPTANCE_RESULTS_TEXT,
          items: {
            type: 'object',
            properties: {
              item: { type: 'integer', minimum: 1, maximum: 8 },
              result: { type: 'string', enum: ['pass', 'fail'] },
              evidence: { type: 'string', maxLength: 1000, description: 'file:line or command output.' },
            },
            required: ['item', 'result', 'evidence'],
            additionalProperties: false,
          },
        },
      },
      required: ['todo_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      let todo
      try {
        todo = await orchestrator.mergeBuild(run, {
          todoId: input.todo_id,
          commitMessage: input.commit_message || '',
          caller: 'chief',
          asyncMode: false,
          ...(input.acceptance_results !== undefined ? { acceptanceResults: input.acceptance_results } : {}),
        })
      } catch (err) {
        if (err?.acceptanceRefused) return { ok: false, content: err.message, error: err.code }
        return { ok: false, content: err?.message || String(err), error: 'MERGE_REFUSED' }
      }
      return mergeBuildToolResult(todo)
    },
  })

  reg({
    name: 'retry_merge',
    description: 'Put a todo whose merge failed back at the merge gate, keeping verdict, branch and worktree. 仅当卡片因合并失败而停在 failed 时可用（lastError 以「合并失败」开头）；构建失败请用 run_build。It does not merge: fix the cause, call retry_merge, then merge_build.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { todo_id: { type: 'string' } },
      required: ['todo_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      let todo
      try {
        todo = await orchestrator.retryMerge(run, { todoId: input.todo_id, caller: 'chief' })
      } catch (err) {
        return { ok: false, content: err?.message || String(err), error: 'RETRY_MERGE_REFUSED' }
      }
      const verdict = todo.evidence?.reviewVerdict || 'none'
      return {
        ok: true,
        content: `#${todo.number} is back at the merge gate (review verdict kept: ${verdict}; gate held by ${todo.gateOwner}). Nothing was merged: call merge_build, or hand it to the user when the gate is theirs.`,
        data: { id: todo.id, phase: todo.phase, gateOwner: todo.gateOwner, reviewVerdict: verdict },
      }
    },
  })

  reg({
    name: 'watch_todos',
    description: 'Wake a topic when a todo reaches a gate or settles. Only the card\'s managing topic may watch (else TODO_TOPIC_NOT_MANAGER, naming it); another project\'s topic is refused. take_over: true moves management to topic_id, only when the user in this topic asked (#123: no project → set_topic_project first).' + BOARD_SCOPE,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        topic_id: { type: 'string', description: 'A Chief: its own.' },
        todo_id: { type: 'string' },
        reason: { type: 'string' },
        take_over: { type: 'boolean', description: 'Default false. Never on your own.' },
      },
      required: ['topic_id', 'todo_id'],
      additionalProperties: false,
    },
    async execute(input, run, meta = {}) {
      // #97: a card is watched only from a topic of its own project. #117: only from its managing topic.
      let res
      try {
        res = orchestrator.watchTodoFromTopic(run, { topicId: input.topic_id, todoId: input.todo_id, reason: input.reason || 'Watched by chief', takeOver: input.take_over === true, callerTopicId: meta.callerTopicId || '', ...(meta.caller ? { caller: meta.caller } : {}) })
      } catch (err) {
        // #201: a coded identity / scope refusal answers as a refusal; an uncoded error (unknown card or topic) stays ok: false.
        if (err?.code) return codedToolResult(err.code, err.message)
        return { ok: false, content: err?.message || String(err), error: 'TOPIC_PROJECT_MISMATCH' }
      }
      if (res?.tookOver) {
        return { ok: true, content: `Topic ${res.topicId} now manages ${input.todo_id} (taken over from ${res.fromTopicId || 'no topic'}) and watches it. The previous topic no longer receives its progress.`, data: { topicId: res.topicId, todoId: res.todoId, tookOver: true, fromTopicId: res.fromTopicId } }
      }
      return { ok: true, content: `Watching ${input.todo_id} from topic ${input.topic_id}.` }
    },
  })

  reg({
    name: 'cancel_build',
    description: 'Stop an active build / review and return the todo to rest.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string' },
        discard: { type: 'boolean', description: 'Also remove worktree and branch.' },
      },
      required: ['todo_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      const todo = await orchestrator.cancelBuild(run, { todoId: input.todo_id, discard: Boolean(input.discard) })
      if (!todo) return { ok: true, content: '卡片已不存在，本次停止已丢弃', data: { id: input.todo_id, discarded: true } }
      return { ok: true, content: `Cancelled #${todo.number} (phase=${todo.phase}).`, data: { id: todo.id, phase: todo.phase } }
    },
  })

  reg({
    name: 'complete_todo',
    description: 'Mark a non-code or accepted todo done. COMPLETE_REFUSED: an unmerged code card (merge_build or cancel), or one awaiting an answer / plan approval.' + BOARD_SCOPE,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string' },
        acceptance_results: {
          type: 'array',
          maxItems: 8,
          description: ACCEPTANCE_RESULTS_TEXT,
          items: {
            type: 'object',
            properties: {
              item: { type: 'integer', minimum: 1, maximum: 8 },
              result: { type: 'string', enum: ['pass', 'fail'] },
              evidence: { type: 'string', maxLength: 1000, description: 'file:line or command output.' },
            },
            required: ['item', 'result', 'evidence'],
            additionalProperties: false,
          },
        },
      },
      required: ['todo_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      let todo
      try {
        // #104: the completion is recorded as the Chief's, and the gate check answers as a tool result.
        todo = await orchestrator.completeTodo(run, { todoId: input.todo_id, caller: 'chief', ...(input.acceptance_results !== undefined ? { acceptanceResults: input.acceptance_results } : {}) })
      } catch (err) {
        if (err?.completeRefused) return { ok: false, content: err.message, error: 'COMPLETE_REFUSED' }
        if (err?.acceptanceRefused) return { ok: false, content: err.message, error: err.code }
        throw err
      }
      if (!todo) return { ok: true, content: '卡片已不存在，本次标记完成已丢弃', data: { id: input.todo_id, discarded: true } }
      return { ok: true, content: `Completed #${todo.number}.`, data: { id: todo.id, phase: todo.phase } }
    },
  })

  // ===== 3 TOPIC GOVERNANCE TOOLS =====

  reg({
    name: 'rename_topic',
    description: 'Rename a Chief topic concisely; a user-named topic only with force=true.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        topic_id: { type: 'string' },
        title: { type: 'string', maxLength: 160, description: '4-14 Chinese chars or 2-5 English words.' },
        force: { type: 'boolean', description: 'Only when the user asked to rename.' },
      },
      required: ['topic_id', 'title'],
      additionalProperties: false,
    },
    async execute(input, run) {
      const cur = db.getTopic(run.identity.userId, run.identity.profile, input.topic_id)
      if (!cur) return { ok: false, content: `Topic not found: ${input.topic_id}`, error: 'NOT_FOUND' }
      if (cur.isUserNamed && !input.force) {
        return { ok: true, content: `保留用户手动命名的话题标题「${cur.title}」。` }
      }
      await orchestrator.renameTopic(run, { topicId: input.topic_id, title: input.title, isUserNamed: Boolean(input.force) })
      return { ok: true, content: `已更新话题标题为「${input.title}」` }
    },
  })

  reg({
    name: 'update_topic_brief',
    description: 'Update the Topic Brief. A non-empty waiting_on_you shows as an approval card in Kanban 待你处理.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        topic_id: { type: 'string' },
        goal: { type: 'string', maxLength: 2000 },
        progress: { type: 'string', maxLength: 2000 },
        next: { type: 'string', maxLength: 2000 },
        waiting_title: { type: 'string', maxLength: 2000 },
        waiting_on_you: { type: 'string', maxLength: 2000, description: 'User decision; "" clears it.' },
        waiting_recommendation: { type: 'string', maxLength: 2000, description: 'Prefilled answer.' },
        waiting_options: {
          type: 'array',
          description: '2-4 decision buttons.',
          items: { type: 'string', maxLength: 2000 },
        },
        blocked: { type: 'string', maxLength: 2000 },
      },
      required: ['topic_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      const patch = {}
      if (input.goal !== undefined) patch.goal = String(input.goal)
      if (input.progress !== undefined) patch.progress = String(input.progress)
      if (input.next !== undefined) patch.next = String(input.next)
      if (input.waiting_title !== undefined) patch.waitingTitle = String(input.waiting_title)
      if (input.waiting_on_you !== undefined) patch.waitingOnYou = String(input.waiting_on_you)
      if (input.waiting_recommendation !== undefined) patch.waitingRecommendation = String(input.waiting_recommendation)
      if (input.waiting_options !== undefined) patch.waitingOptions = input.waiting_options
      if (input.blocked !== undefined) patch.blocked = String(input.blocked)
      await orchestrator.updateTopicMeta(run, { topicId: input.topic_id, brief: patch })
      return { ok: true, content: `已更新话题 ${input.topic_id} 的主题简报。` }
    },
  })

  // #121: the Chief binds its own topic to a project itself. No caller_topic_id: the caller is taken from
  // the session identity or from the one Chief session that has this tool open by name, never from its word.
  reg({
    name: 'set_topic_project',
    description: 'Bind or move your own topic to a registered project yourself (never send the user to the topic menu): when it has no project and the user asks for work, or the user says it belongs elsewhere. Call it by its own name (a tool_call wrapper is refused). Refused, nothing written: CALLER_AMBIGUOUS, NOT_TOPIC_CHIEF, PROJECT_NOT_FOUND, TOPIC_ARCHIVED, TOPIC_HAS_OTHER_CARDS.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        topic_id: { type: 'string', minLength: 1, maxLength: 120, description: 'Your own topic (Current Topic topic_id).' },
        project_id: { type: 'string', maxLength: 120 },
        reason: { type: 'string', maxLength: 500 },
      },
      required: ['topic_id', 'project_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      let done
      try {
        done = await orchestrator.setTopicProject(run, { topicId: input.topic_id, projectId: input.project_id, reason: input.reason })
      } catch (err) {
        // #201: CALLER_AMBIGUOUS / NOT_TOPIC_CHIEF / TOPIC_ARCHIVED answer as a refusal; PROJECT_NOT_FOUND and
        // TOPIC_HAS_OTHER_CARDS stay ok: false.
        if (err?.code) return codedToolResult(err.code, err.message)
        throw err
      }
      const { topic, project, previousProjectId, previousName, changed, foreignTodoCount } = done
      const data = { topicId: topic.id, projectId: project.id, previousProjectId, changed }
      if (!changed) return { ok: true, content: `话题「${topic.title}」已经是项目 ${project.name}（${project.id}），未做任何改动。`, data }
      const where = `${project.name}（${project.id}，仓库 ${project.repoPath || '未登记路径'}）`
      const lead = previousProjectId ? `已把话题「${topic.title}」从项目 ${previousName} 改绑到项目 ${where}` : `已把话题「${topic.title}」绑定到项目 ${where}`
      const stray = foreignTodoCount ? `本话题有 ${foreignTodoCount} 张卡片不属于该项目，不在本话题处理，可请用户点「修复话题归属」迁到各自项目的话题。` : ''
      return {
        ok: true,
        content: `${lead}。本轮指令里的项目范围是改动前的，以本回答为准：之后本话题只处理该项目的卡片，现在可以直接 list_todos、建卡和派工。${stray}已有卡片仍由它所在的话题管理：某张卡被拒绝为 TODO_TOPIC_NOT_MANAGER 时按拒绝里的说明处理。`,
        data,
      }
    },
  })

  // ===== 8 CHIEF SUPER-ADMIN CONFIGURATION & MEMORY TOOLS =====

  // #241: the memory token input of the memory tools (and of get_system_config, whose data lists memories).
  const memoryTokenProperty = {
    type: 'string',
    maxLength: 200,
    description: '#241: your prompt\'s Memory Token as given (Chief: newest, #242 valid until rotated; card: this round\'s).',
  }

  reg({
    name: 'get_system_config',
    description: 'Full config: Chief, Charter, authority, agents, projects, memories, live engines. #243: data.teamSkills = per-project skills on the default branch (.agents/skills). #241: data.memories follows list_memories\' caller rule.',
    readOnly: true,
    inputSchema: { type: 'object', properties: { memory_token: memoryTokenProperty }, required: [], additionalProperties: false },
    async execute(input, run) {
      const cfg = orchestrator.getSystemConfigView(run)
      // #243: the team-level skills on each project's default branch (read-only; read from git on each call).
      const teamSkills = await orchestrator.listTeamSkillsView(run)
      const teamSkillCount = teamSkills.reduce((n, p) => n + p.skills.length, 0)
      // #241: the memory list is a read of memories like list_memories: the same caller rule.
      const caller = memoryCaller(run, input)
      const memories = caller.kind === 'chief'
        ? cfg.memories
        : caller.kind === 'unknown' || caller.kind === 'invalid'
          ? []
          : cfg.memories.filter(m => (!cardBound(caller) || m.status !== 'rejected') && memoryReadableBy(run, caller, m))
      const hiddenMemories = cfg.memories.length - memories.length
      const chief = cfg.agents.find(a => a.id === cfg.settings.chiefAgentId) || cfg.agents[0]
      const lines = [
        `Chief: ${chief?.name || 'none'} (${chief?.id || ''}) · engine=${chief?.engine || ''} · model=${chief?.model || 'default'} · effort=${chief?.reasoningEffort || 'default'} · fallbacks=${Math.max(0, (chief?.modelConfigs?.length || 1) - 1)}`,
        `Concurrency: ${cfg.concurrency.active}/${cfg.concurrency.limit}`,
        `Charter: ${cfg.settings.charter ? `${cfg.settings.charter.length} chars` : 'empty'}`,
        `Authority: ${JSON.stringify(cfg.settings.chiefAuthority)}`,
        `Agents (${cfg.agents.length}): ${cfg.agents.map(a => `${a.name}[${a.id}:${a.engine}/${a.model || 'default'}/${a.reasoningEffort || 'default'}+${Math.max(0, (a.modelConfigs?.length || 1) - 1)}fb]`).join(', ')}`,
        `Projects (${cfg.projects.length}): ${cfg.projects.map(p => `${p.name}[${p.id}${p.githubRepo ? `:${p.githubRepo}` : ''}]`).join(', ') || 'none'}`,
        `Team skills (${teamSkillCount}): ${teamSkills.filter(p => p.skills.length).map(p => `${p.projectName}@${p.branch}[${p.skills.map(k => `${k.dir}${k.sourceCard ? `←#${k.sourceCard}` : ''}`).join(', ')}]`).join('; ') || 'none'}`,
        `Memories (${cfg.memories.length}, enabled=${cfg.enabledMemoriesCount})${hiddenMemories ? `; ${hiddenMemories} not listed in data.memories (${caller.kind === 'invalid' ? 'memory_token invalid' : caller.kind === 'unknown' ? 'session not recognised' : cardBound(caller) ? 'outside this card' : 'no identity evidence: pass memory_token'})` : ''}`,
      ]
      return {
        ok: true,
        content: lines.join('\n'),
        data: {
          settings: cfg.settings,
          agents: cfg.agents,
          projects: cfg.projects,
          memories,
          teamSkills,
          liveEngines: cfg.liveEngines,
        },
      }
    },
  })

  reg({
    name: 'configure_chief',
    description: 'Chief super-admin: update the Chief\'s agent binding, models & reasoning effort, Charter, memory flag, concurrency limit and clone root. ≤8 model_configs; builds 1-8.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        chief_agent_id: { type: 'string', maxLength: 120 },
        engine: { type: 'string' },
        mode: { type: 'string', enum: ['global', 'scoped'] },
        provider: { type: 'string', maxLength: 160 },
        model: { type: 'string', maxLength: 240 },
        api_mode: { type: 'string', maxLength: 60 },
        base_url: { type: 'string', maxLength: 500 },
        custom_model: { type: 'boolean' },
        reasoning_effort: { type: 'string', maxLength: 40 },
        model_configs: { type: 'array', items: { type: 'object', properties: {}, required: [], additionalProperties: true } },
        auto_fallback: { type: 'boolean' },
        model_cooldown_minutes: { type: 'integer', minimum: 0, maximum: 43200, description: '0 = off; default 60.' },
        quota_cooldown_minutes: { type: 'integer', minimum: 0, maximum: 43200, description: '0 = follow model_cooldown_minutes (not off); default 10080.' },
        memory_enabled: { type: 'boolean' },
        charter: { type: 'string', maxLength: 20000 },
        system_prompt: { type: 'string' },
        max_concurrent_builds: { type: 'integer' },
        default_clone_root: { type: 'string', maxLength: 1000 },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(input, run) {
      if (input.model !== undefined || input.provider !== undefined || input.reasoning_effort !== undefined || input.engine !== undefined || input.model_configs !== undefined) {
        assertAuthority(run, 'canSwitchModels', '切换模型与思考等级')
      }
      if (input.max_concurrent_builds !== undefined) {
        assertAuthority(run, 'canAdjustConcurrency', '调整并发上限')
      }
      const next = await orchestrator.quickConfigureChief(run, {
        chiefAgentId: input.chief_agent_id,
        engine: input.engine,
        mode: input.mode,
        provider: input.provider,
        model: input.model,
        apiMode: input.api_mode,
        baseUrl: input.base_url,
        customModel: input.custom_model,
        reasoningEffort: input.reasoning_effort,
        modelConfigs: input.model_configs,
        autoFallback: input.auto_fallback,
        modelCooldownMinutes: input.model_cooldown_minutes,
        quotaCooldownMinutes: input.quota_cooldown_minutes,
        memoryEnabled: input.memory_enabled,
        charter: input.charter,
        systemPrompt: input.system_prompt,
        maxConcurrentBuilds: input.max_concurrent_builds,
        defaultCloneRoot: input.default_clone_root,
      })
      const chief = next.agents.find(a => a.id === next.settings.chiefAgentId) || next.agents[0]
      return {
        ok: true,
        content: `已更新总管配置：${chief.name} (${chief.engine}/${chief.model || 'default'} · effort=${chief.reasoningEffort || 'default'} · 备选=${Math.max(0, (chief.modelConfigs?.length || 1) - 1)} · 失败冷却=${chief.modelCooldownMinutes ?? 60}分钟 · 额度冷却=${chief.quotaCooldownMinutes ?? 10080}分钟 · 并发=${next.settings.maxConcurrentBuilds})`,
        data: { chief, settings: next.settings },
      }
    },
  })

  reg({
    name: 'configure_agent',
    description: 'Chief super-admin: create (no agent_id) or update an agent.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', maxLength: 120 },
        name: { type: 'string' },
        role: { type: 'string', enum: ['chief', 'builder', 'reviewer', 'qa', 'custom'] },
        role_label: { type: 'string' },
        avatar: { type: 'string', description: 'Omit = auto portrait.' },
        description: { type: 'string' },
        engine: { type: 'string' },
        mode: { type: 'string', enum: ['global', 'scoped'] },
        provider: { type: 'string', maxLength: 160 },
        model: { type: 'string', maxLength: 240 },
        api_mode: { type: 'string', maxLength: 60 },
        base_url: { type: 'string', maxLength: 500 },
        custom_model: { type: 'boolean' },
        reasoning_effort: { type: 'string', maxLength: 40 },
        model_configs: { type: 'array', items: { type: 'object', properties: {}, required: [], additionalProperties: true } },
        auto_fallback: { type: 'boolean' },
        model_cooldown_minutes: { type: 'integer', minimum: 0, maximum: 43200, description: '0 = off; default 60.' },
        quota_cooldown_minutes: { type: 'integer', minimum: 0, maximum: 43200, description: '0 = follow model_cooldown_minutes (not off); default 10080.' },
        approval_policy: { type: 'string', enum: ['never', 'on-failure', 'on-request', 'untrusted'] },
        sandbox_mode: { type: 'string', enum: ['read-only', 'workspace-write', 'full-access'] },
        memory_enabled: { type: 'boolean' },
        max_turns: { type: 'integer', description: '0 = unlimited, 1-2000; config.yaml agent.max_turns wins.' },
        system_prompt: { type: 'string' },
        read_only: { type: 'boolean' },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(input, run) {
      assertAuthority(run, 'canConfigureAgents', '配置 Agent')
      if (input.model !== undefined || input.provider !== undefined || input.reasoning_effort !== undefined || input.model_configs !== undefined) {
        assertAuthority(run, 'canSwitchModels', '切换模型与思考等级')
      }
      const { agent } = await orchestrator.saveAgent(run, {
        id: input.agent_id || '',
        name: input.name,
        role: input.role,
        roleLabel: input.role_label,
        avatar: input.avatar,
        description: input.description,
        engine: input.engine,
        mode: input.mode,
        provider: input.provider,
        model: input.model,
        apiMode: input.api_mode,
        baseUrl: input.base_url,
        customModel: input.custom_model,
        reasoningEffort: input.reasoning_effort,
        modelConfigs: input.model_configs,
        autoFallback: input.auto_fallback,
        modelCooldownMinutes: input.model_cooldown_minutes,
        quotaCooldownMinutes: input.quota_cooldown_minutes,
        approvalPolicy: input.approval_policy,
        sandboxMode: input.sandbox_mode,
        memoryEnabled: input.memory_enabled,
        maxTurns: input.max_turns,
        systemPrompt: input.system_prompt,
        readOnly: input.read_only,
      })
      return {
        ok: true,
        content: `已保存 Agent「${agent.name}」(${agent.id}, 职责=${agent.roleLabel}): ${agent.engine}/${agent.model || 'default'} · effort=${agent.reasoningEffort || 'default'} · 备选=${Math.max(0, agent.modelConfigs.length - 1)} · autoFallback=${agent.autoFallback} · 失败冷却=${agent.modelCooldownMinutes ?? 60}分钟 · 额度冷却=${agent.quotaCooldownMinutes ?? 10080}分钟`,
        data: { agent },
      }
    },
  })

  reg({
    name: 'delete_agent',
    description: 'Chief super-admin: remove an agent.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { agent_id: { type: 'string' } },
      required: ['agent_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      assertAuthority(run, 'canConfigureAgents', '配置 Agent')
      await orchestrator.removeAgent(run, input.agent_id)
      return { ok: true, content: `已删除 Agent ${input.agent_id}` }
    },
  })

  reg({
    name: 'release_agent_cooldown',
    description: 'Chief super-admin: release an agent\'s failure / quota cooldowns (e.g. after a quota reset); no config_id = all. Ids in list_agents.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', minLength: 1, maxLength: 120, description: 'Agent ID or exact name.' },
        config_id: { type: 'string', minLength: 1, maxLength: 120 },
      },
      required: ['agent'],
      additionalProperties: false,
    },
    async execute(input, run) {
      assertAuthority(run, 'canConfigureAgents', '配置 Agent')
      const wanted = String(input.agent || '').trim()
      const { agents } = orchestrator.listAgentsView(run)
      const hit = agents.find(a => a.id === wanted) || agents.find(a => a.name === wanted)
      if (!hit) return { ok: false, content: `没有找到 Agent「${wanted}」：请用 list_agents 里的 id 或准确名称`, data: { code: 'NOT_FOUND' } }
      const configId = String(input.config_id || '').trim()
      if (configId && !(hit.modelConfigs || []).some(c => c.id === configId)) {
        return { ok: false, content: `Agent「${hit.name}」没有配置 ${configId}：可用的 config_id 见 list_agents`, data: { code: 'NOT_FOUND' } }
      }
      const { agent, released } = orchestrator.releaseAgentCooldowns(run, hit.id, configId)
      const content = released.length
        ? `已解除 Agent「${agent.name}」${released.length} 套配置的冷却：${released.map(r => `${r.label}（config_id=${r.configId}，${r.wasCooling ? `原冷却至 ${formatShanghaiTime(r.untilMs)}` : '已过期的记录'}）`).join('；')}`
        : `Agent「${agent.name}」${configId ? `的配置 ${configId} ` : ''}没有冷却记录，无需解除`
      return {
        ok: true,
        content,
        data: { agentId: agent.id, released: released.map(r => ({ configId: r.configId, label: r.label, category: r.category, untilMs: r.untilMs, wasCooling: r.wasCooling })) },
      }
    },
  })

  reg({
    name: 'configure_project',
    description: 'Chief super-admin: update a project\'s alias, accent, GitHub binding, branch, test gate, agents or autopilot.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        name: { type: 'string', maxLength: 120 },
        display_name: { type: 'string' },
        accent: { type: 'string', enum: ['blue', 'amber', 'emerald', 'violet', 'rose', 'teal'] },
        repo_path: { type: 'string', maxLength: 1000 },
        github_repo: { type: 'string', maxLength: 200, description: 'owner/repo.' },
        default_branch: { type: 'string', maxLength: 120 },
        test_command: { type: 'string', maxLength: 500 },
        owner_agent_id: { type: 'string', maxLength: 120 },
        reviewer_agent_id: { type: 'string', maxLength: 120 },
        auto_dispatch: { type: 'boolean' },
        auto_answer_routine: { type: 'boolean' },
        auto_merge_after_review: { type: 'boolean' },
      },
      required: ['project_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      assertAuthority(run, 'canManageProjects', '管理项目与仓库')
      const autopilot = {}
      if (input.auto_dispatch !== undefined) autopilot.autoDispatch = Boolean(input.auto_dispatch)
      if (input.auto_answer_routine !== undefined) autopilot.autoAnswerRoutine = Boolean(input.auto_answer_routine)
      if (input.auto_merge_after_review !== undefined) autopilot.autoMergeAfterReview = Boolean(input.auto_merge_after_review)
      const { project } = await orchestrator.updateProject(run, {
        id: input.project_id,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.display_name !== undefined ? { displayName: input.display_name } : {}),
        ...(input.accent !== undefined ? { accent: input.accent } : {}),
        ...(input.repo_path !== undefined ? { repoPath: input.repo_path } : {}),
        ...(input.github_repo !== undefined ? { githubRepo: input.github_repo } : {}),
        ...(input.default_branch !== undefined ? { defaultBranch: input.default_branch } : {}),
        ...(input.test_command !== undefined ? { testCommand: input.test_command } : {}),
        ...(input.owner_agent_id !== undefined ? { ownerAgentId: input.owner_agent_id } : {}),
        ...(input.reviewer_agent_id !== undefined ? { reviewerAgentId: input.reviewer_agent_id } : {}),
        ...(Object.keys(autopilot).length ? { autopilot } : {}),
      })
      const label = project.displayName ? `${project.displayName} (${project.name})` : project.name
      return { ok: true, content: `已更新项目 ${label} (${project.id})`, data: { project } }
    },
  })

  reg({
    name: 'import_github_project',
    description: 'Chief super-admin: import a GitHub repo (clone, or link a local checkout) and register it.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        github_repo: { type: 'string', description: 'owner/repo or URL.' },
        mode: { type: 'string', enum: ['link', 'clone'], description: 'link = repo_path; clone = into clone_parent_dir.' },
        repo_path: { type: 'string' },
        clone_parent_dir: { type: 'string' },
        name: { type: 'string' },
        display_name: { type: 'string' },
        default_branch: { type: 'string' },
        test_command: { type: 'string' },
      },
      required: ['github_repo', 'mode'],
      additionalProperties: false,
    },
    async execute(input, run) {
      assertAuthority(run, 'canManageProjects', '管理项目与仓库')
      const { project } = await orchestrator.importGithubProject(run, {
        githubRepo: input.github_repo,
        mode: input.mode,
        repoPath: input.repo_path || '',
        cloneParentDir: input.clone_parent_dir || '',
        name: input.name || '',
        displayName: input.display_name || '',
        defaultBranch: input.default_branch || '',
        testCommand: input.test_command || '',
      })
      const label = project.displayName ? `${project.displayName} (${project.name})` : project.name
      return {
        ok: true,
        content: `已导入并关联 GitHub 项目 ${label} (${project.githubRepo || project.remoteUrl}) -> ${project.repoPath}`,
        data: { project },
      }
    },
  })

  /**
   * #236: who is calling a memory tool, from the session id the host set on the call (run.identity.sessionId) and
   * nothing the caller declares (no caller_topic_id, no scope_id). Same evidence as the session tier of
   * resolveChiefCaller and as questionCaller (#164):
   *   chief     the session is the chief_session_id of a topic of this account and profile
   *   reviewer  the session is the review_session_id of a card of this account and profile (checked BEFORE the
   *             build session: findTodoBySessionId matches build OR review in one query)
   *   worker    the session is the build_session_id of a card of this account and profile; `todo` is that card
   *   unknown   a session id the plugin does not know (or one of another account / profile): no write (fail-closed)
   * #241: the host gives no session id to the calls of a Hermes session (its MCP entry carries no run token), so
   * without one the caller is identified by the memory token it passes (`memory_token`, see memory-token.mjs):
   *   chief     a Chief token of a topic of this account and profile that is not archived (#242: one stable token
   *             per topic, void only after rotate_token, a leak found in a worker prompt, archive or delete)
   *   worker    the build token of a card that is `building` (this round's; the next round replaces it)
   *   reviewer  the review token of a card that is `reviewing`
   *   invalid   a token that is malformed, forged, of another card's id, replaced, or whose card / topic is no
   *             longer live: refused (MEMORY_TOKEN_INVALID)
   *   none      neither session id nor token: unverified. Reads skip chief memories and unreviewed rows; every
   *             manage_memory action is refused (MEMORY_CALLER_UNVERIFIED). Fail-closed.
   * A session id, when present, decides; a token is then not looked at.
   */
  const memoryCaller = (run, input = {}) => {
    const { userId, profile } = run.identity
    const sid = String(run.identity?.sessionId || '')
    if (!sid) {
      const token = String(input?.memory_token || '').trim()
      if (!token) return { kind: 'none' }
      const hit = db.verifyMemoryToken(userId, profile, token)
      if (!hit) return { kind: 'invalid' }
      if (hit.kind === 'chief') {
        const topic = db.getTopic(userId, profile, hit.ownerId)
        return topic && !topic.archived ? { kind: 'chief', topicId: topic.id, via: 'token' } : { kind: 'invalid' }
      }
      const todo = db.getTodo(userId, profile, hit.ownerId)
      if (hit.kind === 'build') return todo && todo.phase === 'building' ? { kind: 'worker', todo, via: 'token' } : { kind: 'invalid' }
      if (hit.kind === 'review') return todo && todo.phase === 'reviewing' ? { kind: 'reviewer', todo, via: 'token' } : { kind: 'invalid' }
      return { kind: 'invalid' }
    }
    const topicHit = db.findTopicBySessionId(sid)
    if (topicHit && topicHit.userId === userId && topicHit.profile === profile) return { kind: 'chief', topicId: topicHit.topicId }
    const todoHit = db.findTodoBySessionId(sid)
    if (todoHit && todoHit.userId === userId && todoHit.profile === profile) {
      if (todoHit.todo.reviewSessionId && todoHit.todo.reviewSessionId === sid) return { kind: 'reviewer', todo: todoHit.todo }
      if (todoHit.todo.buildSessionId && todoHit.todo.buildSessionId === sid) return { kind: 'worker', todo: todoHit.todo }
    }
    return { kind: 'unknown' }
  }
  /** #236: a card-bound session (worker or reviewer) reads only what its prompt can be given (see memoryReadableBy). */
  const cardBound = caller => caller.kind === 'worker' || caller.kind === 'reviewer'
  /**
   * #236: the Agent whose memories a card-bound session is given, as the dispatch resolves it. Worker: the card's
   * agent, else its project's owner agent (startBuild: resolveAgentId(agentId || todo.agentId || ownerAgentId));
   * reviewer: todo.reviewerId (written when the review is dispatched). '' when none: no agent memory is readable.
   */
  const cardAgentId = (run, caller) => {
    const { userId, profile } = run.identity
    const todo = caller.todo
    if (caller.kind === 'reviewer') return String(todo.reviewerId || '')
    const projectOwner = todo.projectId ? db.getProject(userId, profile, todo.projectId)?.ownerAgentId : ''
    return String(db.resolveAgentId(userId, profile, todo.agentId || projectOwner || '') || '')
  }
  /**
   * #236: whether `caller` may read `memory`. Same rule as collectRelevantMemories (orchestrator.mjs), the source of
   * the worker / reviewer prompt: project memories of the card's project (or with no project id), agent memories of
   * the card's agent. Chief memories, other projects and other agents are not readable from a card session. Chief
   * sessions and calls without a session id read everything (unchanged).
   */
  const memoryReadableBy = (run, caller, memory) => {
    // #241: no evidence at all: no chief memory, and only reviewed rows.
    if (caller.kind === 'none') return memory.scope !== 'chief' && memory.status === 'approved'
    if (!cardBound(caller)) return true
    const projectId = String(caller.todo.projectId || '')
    if (memory.scope === 'project') return Boolean(projectId) && (!memory.scopeId || memory.scopeId === projectId)
    if (memory.scope === 'agent') {
      const agentId = cardAgentId(run, caller)
      return Boolean(agentId) && memory.scopeId === agentId
    }
    return false
  }
  const MEMORY_STATUS_TAG = { pending: '[待审]', rejected: '[已驳回]' }
  // #241: the same answer for every token that does not hold, so a probe learns nothing about which part failed.
  const MEMORY_TOKEN_INVALID_TEXT = 'memory_token 无效或已失效（伪造、属于别的卡、已被新一轮替换或已换令牌，或卡 / 话题已不在运行）。总管用会话里最近一次起跑、唤醒或轮换携带包给的 Memory Token（换过令牌则等下一次起跑或唤醒）；执行 / 审查用本轮提示末尾的那一枚。'
  const MEMORY_UNVERIFIED_TEXT = '调用没有身份证据（宿主未带会话 id，也没有传 memory_token）'
  // #243: the reason of manage_memory action=promote, in characters.
  const MAX_PROMOTE_REASON_CHARS = 200

  reg({
    name: 'list_memories',
    description: 'List memories. #236: a worker / reviewer session sees its project\'s and its agent\'s, never rejected; unknown session: MEMORY_CALLER_UNKNOWN. #241: without a host session id memory_token identifies the caller (bad: MEMORY_TOKEN_INVALID); with neither, chief memories and unreviewed rows are left out.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'chief', 'project', 'agent'] },
        scope_id: { type: 'string' },
        category: { type: 'string', enum: ['all', 'preference', 'convention', 'architecture', 'pitfall', 'decision'] },
        status: { type: 'string', enum: ['all', 'approved', 'pending', 'rejected'] },
        query: { type: 'string' },
        memory_token: memoryTokenProperty,
      },
      required: [],
      additionalProperties: false,
    },
    async execute(input, run) {
      const caller = memoryCaller(run, input)
      if (caller.kind === 'unknown') return refusedToolResult('MEMORY_CALLER_UNKNOWN', '无法从会话识别调用者，记忆未列出。')
      if (caller.kind === 'invalid') return refusedToolResult('MEMORY_TOKEN_INVALID', `${MEMORY_TOKEN_INVALID_TEXT}记忆未列出。`)
      // #236: the caller's filters as given, then intersected with what the caller may read.
      let items = db.listMemories(run.identity.userId, run.identity.profile, {
        scope: input?.scope || 'all',
        scopeId: input?.scope_id || '',
        category: input?.category || 'all',
        status: input?.status || 'all',
        query: input?.query || '',
      })
      const before = items.length
      if (cardBound(caller)) items = items.filter(m => m.status !== 'rejected' && memoryReadableBy(run, caller, m))
      else if (caller.kind === 'none') items = items.filter(m => memoryReadableBy(run, caller, m))
      const lines = items.map(m => `${m.id} | ${m.pinned ? '[置顶]' : ''}${MEMORY_STATUS_TAG[m.status] || ''}[${m.scope}/${m.category}] ${m.title}: ${m.content} (${m.enabled ? '启用' : '停用'})`)
      // #241: say that rows were left out, and why (not silently).
      const hidden = caller.kind === 'none' && before > items.length
        ? `（${MEMORY_UNVERIFIED_TEXT}：另有 ${before - items.length} 条全局记忆或未审条目未列出。）`
        : ''
      return { ok: true, content: [lines.join('\n') || '暂无记忆条目。', hidden].filter(Boolean).join('\n'), data: { memories: items } }
    },
  })

  reg({
    name: 'get_memory',
    description: 'Read one enabled, approved memory in full (else MEMORY_NOT_FOUND). #236: a card session reads its project\'s and its agent\'s only (else MEMORY_SCOPE_DENIED); unknown session: MEMORY_CALLER_UNKNOWN. #241: memory_token as in list_memories (bad: MEMORY_TOKEN_INVALID); neither: a chief memory is MEMORY_CALLER_UNVERIFIED.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        memory_id: { type: 'string', maxLength: 120, description: 'From the memory index or list_memories.' },
        memory_token: memoryTokenProperty,
      },
      required: ['memory_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      const memoryId = String(input?.memory_id || '').trim()
      if (!memoryId) return { ok: false, content: '读取记忆需要提供 memory_id', error: 'INVALID_INPUT' }
      const caller = memoryCaller(run, input)
      if (caller.kind === 'unknown') return refusedToolResult('MEMORY_CALLER_UNKNOWN', '无法从会话识别调用者，记忆未读取。')
      if (caller.kind === 'invalid') return refusedToolResult('MEMORY_TOKEN_INVALID', `${MEMORY_TOKEN_INVALID_TEXT}记忆未读取。`)
      const { userId, profile } = run.identity
      const memory = db.getMemory(userId, profile, db.resolveMemoryId(userId, profile, memoryId))
      if (!memory || !memory.enabled || memory.status !== 'approved') {
        return { ok: false, content: `记忆 ${memoryId} 不存在或不可用（停用、待审或已驳回）。`, error: 'MEMORY_NOT_FOUND' }
      }
      if (caller.kind === 'none' && !memoryReadableBy(run, caller, memory)) {
        return refusedToolResult('MEMORY_CALLER_UNVERIFIED', `${MEMORY_UNVERIFIED_TEXT}，不能读取全局记忆 ${memoryId}。总管请传本回合的 memory_token。`)
      }
      if (!memoryReadableBy(run, caller, memory)) {
        return refusedToolResult('MEMORY_SCOPE_DENIED', `#${caller.todo.number} 的会话只能读取本卡所属项目的项目记忆与本卡 Agent 的记忆，${memoryId} 不在此范围。`)
      }
      return {
        ok: true,
        content: `${memory.id} | [${memory.scope}/${memory.category}] ${memory.title}\n${memory.content}`,
        data: { memory },
      }
    },
  })

  reg({
    name: 'manage_memory',
    description: 'Chief super-admin: write / review memories. #236 worker: only pending scope=project rows of its card\'s project (else MEMORY_PROJECT_DENIED / MEMORY_SCOPE_DENIED), own pending rows only; other actions MEMORY_ACTION_DENIED. Reviewer: MEMORY_CALLER_DENIED; unknown session: MEMORY_CALLER_UNKNOWN. #241: no host session id → memory_token required (Chief or build token); bad: MEMORY_TOKEN_INVALID; none: MEMORY_CALLER_UNVERIFIED. #242 rotate_token voids the topic token; the next launch or wake brings a new one. #243 promote copies an approved project memory into a new chief memory; refused: MEMORY_PROMOTE_NOT_PROJECT, MEMORY_PROMOTE_NOT_APPROVED, MEMORY_PROMOTE_REASON_REQUIRED, MEMORY_PROMOTE_REASON_TOO_LONG, MEMORY_ALREADY_PROMOTED.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['upsert', 'delete', 'approve', 'reject', 'rotate_token', 'promote'], description: 'approve / reject / rotate_token / promote: Chief only.' },
        memory_id: { type: 'string', maxLength: 120, description: 'Required for delete / approve / reject / promote.' },
        reason: { type: 'string', maxLength: 200, description: '#243 promote: required, 1-200 chars.' },
        scope: { type: 'string', enum: ['chief', 'project', 'agent'] },
        scope_id: { type: 'string', maxLength: 120 },
        category: { type: 'string', enum: ['preference', 'convention', 'architecture', 'pitfall', 'decision'] },
        title: { type: 'string', maxLength: 160 },
        content: { type: 'string', maxLength: 4000 },
        pinned: { type: 'boolean' },
        enabled: { type: 'boolean' },
        memory_token: memoryTokenProperty,
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(input, run) {
      assertAuthority(run, 'canManageMemories', '读写持久记忆')
      // #236: the identity gate. Only the session id the host set decides; scope_id and the rest are what the
      // caller asks for, not evidence of who it is.
      const caller = memoryCaller(run, input)
      if (caller.kind === 'unknown') return refusedToolResult('MEMORY_CALLER_UNKNOWN', '无法从会话识别调用者（不是本账号的总管、执行或审查会话），记忆未写入。')
      // #241: fail-closed. Without a session id or a valid token nothing is written, approved or deleted.
      if (caller.kind === 'invalid') return refusedToolResult('MEMORY_TOKEN_INVALID', `${MEMORY_TOKEN_INVALID_TEXT}记忆未改动。`)
      if (caller.kind === 'none') return refusedToolResult('MEMORY_CALLER_UNVERIFIED', `${MEMORY_UNVERIFIED_TEXT}，记忆未改动。总管传本话题的 memory_token（会话里最近一次起跑、唤醒或轮换携带包给的那枚），执行会话传本轮提示末尾的 memory_token。`)
      if (caller.kind === 'reviewer') return refusedToolResult('MEMORY_CALLER_DENIED', `审查会话只读，不能写记忆（#${caller.todo.number}）。`)
      const isWorker = caller.kind === 'worker'
      if (input.action === 'rotate_token') {
        // #242: only the Chief rotates; the new token is not in this answer (it comes with the next launch / wake).
        if (isWorker) return refusedToolResult('MEMORY_ACTION_DENIED', '执行会话不能换总管记忆令牌。')
        const { userId, profile } = run.identity
        db.revokeMemoryTokens(userId, profile, caller.topicId, ['chief'])
        const line = '总管记忆令牌已作废换新：旧令牌立即失效，新令牌在下一次总管起跑或唤醒时送达；在那之前，在会话里直接发话的回合不能写记忆。'
        try { db.addTopicMessage(userId, profile, caller.topicId, { kind: 'system', text: line, progressNotice: line }) } catch {}
        return { ok: true, content: line, data: { rotated: true, topicId: caller.topicId, nextDelivery: 'next_chief_launch' } }
      }
      if (input.action === 'promote') {
        // #243: the one gate into the global layer: an explicit Chief action with a reason, on an approved project
        // memory, leaving a record (see docs/CAPABILITY-PROMOTION.md).
        if (isWorker) return refusedToolResult('MEMORY_ACTION_DENIED', '执行会话不能把记忆晋升为全局记忆，晋升由总管 promote。')
        if (!input.memory_id) return { ok: false, content: '晋升记忆需要提供 memory_id', error: 'INVALID_INPUT' }
        const reason = String(input.reason ?? '').trim()
        if (!reason) return refusedToolResult('MEMORY_PROMOTE_REASON_REQUIRED', '晋升为全局记忆必须写 reason（为什么它应成为所有话题的规则），记忆未改动。')
        if ([...reason].length > MAX_PROMOTE_REASON_CHARS) return refusedToolResult('MEMORY_PROMOTE_REASON_TOO_LONG', `reason 最多 ${MAX_PROMOTE_REASON_CHARS} 字，记忆未改动。`)
        const { userId, profile } = run.identity
        const source = db.getMemory(userId, profile, db.resolveMemoryId(userId, profile, input.memory_id))
        if (!source) return { ok: false, content: `记忆 ${input.memory_id} 不存在`, error: 'MEMORY_NOT_FOUND' }
        if (source.scope !== 'project') return refusedToolResult('MEMORY_PROMOTE_NOT_PROJECT', `只有项目记忆能晋升为全局记忆，${source.id} 是 scope=${source.scope}，记忆未改动。`)
        if (source.status !== 'approved') return refusedToolResult('MEMORY_PROMOTE_NOT_APPROVED', `只有已批准的项目记忆能晋升，${source.id} 的状态是 ${source.status}（先 approve），记忆未改动。`)
        const { memory, already } = await orchestrator.promoteMemory(run, { source, reason, topicId: caller.topicId })
        if (already) {
          return refusedToolResult('MEMORY_ALREADY_PROMOTED', `项目记忆 ${source.id} 已晋升过，全局记忆是 ${memory.id}；未再写入。要改内容就 upsert 那条全局记忆。`, { existingId: memory.id })
        }
        return {
          ok: true,
          content: `已把项目记忆「${source.title}」(${source.id}) 晋升为全局记忆 ${memory.id}；原项目记忆保留不变。`,
          data: { memory, promotedFrom: source.id },
        }
      }
      if (input.action === 'approve' || input.action === 'reject') {
        if (isWorker) return refusedToolResult('MEMORY_ACTION_DENIED', '执行会话不能审批记忆，待审条目由总管 approve / reject。')
        if (!input.memory_id) return { ok: false, content: '审批记忆需要提供 memory_id', error: 'INVALID_INPUT' }
        const { userId, profile } = run.identity
        const existing = db.getMemory(userId, profile, db.resolveMemoryId(userId, profile, input.memory_id))
        if (!existing) return { ok: false, content: `记忆 ${input.memory_id} 不存在`, error: 'MEMORY_NOT_FOUND' }
        const status = input.action === 'approve' ? 'approved' : 'rejected'
        const { memory } = await orchestrator.saveMemory(run, { id: existing.id, status })
        return { ok: true, content: `${status === 'approved' ? '已批准' : '已驳回'}记忆「${memory.title}」(${memory.id})`, data: { memory } }
      }
      if (input.action === 'delete') {
        if (isWorker) return refusedToolResult('MEMORY_ACTION_DENIED', '执行会话不能删除记忆。')
        if (!input.memory_id) return { ok: false, content: '删除记忆需要提供 memory_id', error: 'INVALID_INPUT' }
        await orchestrator.removeMemory(run, input.memory_id)
        return { ok: true, content: `已删除记忆 ${input.memory_id}` }
      }
      if (isWorker) {
        const todo = caller.todo
        const projectId = String(todo.projectId || '')
        const scope = input.scope || 'project'
        if (scope !== 'project') return refusedToolResult('MEMORY_SCOPE_DENIED', `执行会话只能写 scope=project 的记忆（#${todo.number} 所属项目），scope=${scope} 被拒。`)
        if (!projectId) return refusedToolResult('MEMORY_PROJECT_DENIED', `#${todo.number} 没有所属项目，不能写项目记忆。`)
        if (input.scope_id && input.scope_id !== projectId) return refusedToolResult('MEMORY_PROJECT_DENIED', `执行会话只能写本卡所属项目 ${projectId} 的记忆，scope_id=${input.scope_id} 被拒。`)
        let existing = null
        if (input.memory_id) {
          const { userId, profile } = run.identity
          existing = db.getMemory(userId, profile, db.resolveMemoryId(userId, profile, input.memory_id))
          if (!existing || existing.sourceTodoId !== todo.id || existing.status !== 'pending' || existing.scope !== 'project' || existing.scopeId !== projectId) {
            return refusedToolResult('MEMORY_ACTION_DENIED', `执行会话只能修改本卡写入且仍待审的记忆，${input.memory_id} 不在此范围。`)
          }
        }
        const { memory } = await orchestrator.saveMemory(run, {
          id: input.memory_id || '',
          scope: 'project',
          scopeId: projectId,
          // An update without category keeps the stored one; a new row defaults to convention.
          category: input.category || existing?.category || 'convention',
          title: input.title,
          content: input.content,
          pinned: false,
          enabled: input.enabled,
          source: 'worker',
          status: 'pending',
          sourceTodoId: todo.id,
        })
        return {
          ok: true,
          content: `已提交待审记忆「${memory.title}」(${memory.id} · project/${memory.category})，总管批准前不会注入任何提示词。`,
          data: { memory },
        }
      }
      const { memory } = await orchestrator.saveMemory(run, {
        id: input.memory_id || '',
        scope: input.scope || 'chief',
        scopeId: input.scope_id || '',
        category: input.category || 'convention',
        title: input.title,
        content: input.content,
        pinned: input.pinned,
        enabled: input.enabled,
        source: 'chief',
      })
      return {
        ok: true,
        content: `已保存记忆「${memory.title}」(${memory.id} · ${memory.scope}/${memory.category})`,
        data: { memory },
      }
    },
  })

  /* ---------- v0.8.0: Schedules Management Tools (4 tools; 36 MCP tools in all since #236) ---------- */

  reg({
    name: 'list_schedules',
    description: 'List schedules with next run and last outcome.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(input, run) {
      const schedules = db.listSchedules(run.identity.userId, run.identity.profile, input?.project_id || '')
      const todos = db.listTodosLight(run.identity.userId, run.identity.profile)
      const todoById = new Map(todos.map(t => [t.id, t]))
      const lines = schedules.map(s => {
        const td = todoById.get(s.todoId)
        const nextTxt = s.nextRunAt ? new Date(s.nextRunAt).toLocaleString('zh-CN', { timeZone: s.timezone || 'Asia/Shanghai' }) : '未启用'
        return `${s.id} | ${s.enabled ? '启用' : '暂停'} | #${td?.number || '?'} ${td?.title || s.todoId} | ${formatScheduleRuleLabel(s)} (${s.timezone}) | 下次=${nextTxt} | 上次=${s.lastStatus || '未运行'}${s.lastMessage ? ` (${s.lastMessage})` : ''}`
      })
      return {
        ok: true,
        content: lines.join('\n') || '当前暂无定时规则。',
        data: { schedules },
      }
    },
  })

  reg({
    name: 'create_schedule',
    description: 'Schedule a todo\'s fresh build at wall-clock time, only when the user asks; then summarize the rule.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string' },
        frequency: { type: 'string', enum: ['hourly', 'daily', 'weekly', 'once'] },
        hour: { type: 'integer', description: '0-23, default 9.' },
        minute: { type: 'integer', description: '0-59, default 0.' },
        weekday: { type: 'integer', description: '0=Sun..6=Sat, default 1.' },
        run_at: { type: 'string', maxLength: 80, description: 'YYYY-MM-DDTHH:mm; required when once.' },
        timezone: { type: 'string', description: 'IANA; default host.' },
        agent_id: { type: 'string', maxLength: 120 },
        note: { type: 'string' },
      },
      required: ['todo_id', 'frequency'],
      additionalProperties: false,
    },
    async execute(input, run) {
      const { schedule } = await orchestrator.saveSchedule(run, {
        todoId: input.todo_id,
        frequency: input.frequency,
        hour: input.hour,
        minute: input.minute,
        weekday: input.weekday,
        runAtIso: input.run_at || '',
        timezone: input.timezone || '',
        agentId: input.agent_id || '',
        note: input.note || '',
        enabled: true,
      }, 'chief')
      const td = db.getTodo(run.identity.userId, run.identity.profile, schedule.todoId)
      const nextStr = schedule.nextRunAt
        ? new Date(schedule.nextRunAt).toLocaleString('zh-CN', { timeZone: schedule.timezone || 'Asia/Shanghai' })
        : '—'
      return {
        ok: true,
        content: `已为任务 #${td?.number || '?'}「${td?.title || schedule.todoId}」创建定时规则 (${schedule.id})：${formatScheduleRuleLabel(schedule)} · 时区 ${schedule.timezone}，下次运行：${nextStr}。`,
        data: { schedule },
      }
    },
  })

  reg({
    name: 'update_schedule',
    description: 'Update a schedule (frequency, time, timezone, agent, enabled).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        schedule_id: { type: 'string' },
        frequency: { type: 'string', enum: ['hourly', 'daily', 'weekly', 'once'] },
        hour: { type: 'integer' },
        minute: { type: 'integer' },
        weekday: { type: 'integer' },
        run_at: { type: 'string', maxLength: 80 },
        timezone: { type: 'string' },
        agent_id: { type: 'string', maxLength: 120 },
        enabled: { type: 'boolean' },
        note: { type: 'string' },
      },
      required: ['schedule_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      const { schedule } = await orchestrator.saveSchedule(run, {
        id: input.schedule_id,
        ...(input.frequency !== undefined ? { frequency: input.frequency } : {}),
        ...(input.hour !== undefined ? { hour: input.hour } : {}),
        ...(input.minute !== undefined ? { minute: input.minute } : {}),
        ...(input.weekday !== undefined ? { weekday: input.weekday } : {}),
        ...(input.run_at !== undefined ? { runAtIso: input.run_at } : {}),
        ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
        ...(input.agent_id !== undefined ? { agentId: input.agent_id } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      }, 'chief')
      return {
        ok: true,
        content: `已更新定时规则 ${schedule.id}：${formatScheduleRuleLabel(schedule)} · ${schedule.enabled ? '启用中' : '已暂停'}`,
        data: { schedule },
      }
    },
  })

  reg({
    name: 'delete_schedule',
    description: 'Delete a schedule.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        schedule_id: { type: 'string' },
      },
      required: ['schedule_id'],
      additionalProperties: false,
    },
    async execute(input, run) {
      await orchestrator.deleteSchedule(run, { id: input.schedule_id })
      return { ok: true, content: `已删除定时规则 ${input.schedule_id}` }
    },
  })

  return disposers
}
