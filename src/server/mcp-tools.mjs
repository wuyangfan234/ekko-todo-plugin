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
 * Registers 35 MCP tools on the dedicated `ekko-todo` MCP server:
 * - 19 core Todos-grade task orchestration + read-only repo inspection tools (#125: `get_todo_detail`)
 * - 3 topic governance tools (`rename_topic`, `update_topic_brief`, `set_topic_project`)
 * - 8 Chief Super-Admin tools for full Agent (with primary/fallback chains), Charter, GitHub Project, and Memory governance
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
  const CALLER_TOPIC_ID = { type: 'string', maxLength: 120, description: 'Only when a call was refused with CALLER_AMBIGUOUS: the id of the topic you are the Chief of (topic_id of "Current Topic" in your instructions). Leave it out otherwise. It is accepted when that topic is one of the possible callers and its Chief session has this tool open under its own name, or (#201) when the host confirms that this topic\'s Chief session is running right now (same account and profile, topic not archived and running; also through a tool_call wrapper). A value the host does not confirm (not running, no answer, timeout), the id of another account or profile, or of an archived topic is refused with CALLER_AMBIGUOUS; do not resend the same call then. A refusal answers ok: true with data.refused: true, data.code and a content starting with [CODE]. #202: get_todo_detail, get_todo_diff and get_todo_conversation only read; they accept it but ignore it (no host query) and are not refused because the caller is unknown; only an id that is no topic of this account and profile, or an archived one, is refused there.' }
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
    description: 'List all registered Git/GitHub projects, local paths, default branches, test gates, and autopilot policies.',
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
    description: 'Read-only Git repository inspection for Chief: returns current branch, HEAD, working-tree cleanliness, recent 12 commits, unmerged local branches, and AGENTS.md/CLAUDE.md guidelines without running shell commands in the repo.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Registered Project ID.' },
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
    description: 'List dispatchable agents with custom role labels, avatars, primary/fallback model chains, reasoning effort, failover status, sandbox, and memory settings.',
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
    description: 'List todos. Each card has one managing topic (data.todos[].topicId); a Chief may act only on the cards its own topic manages, the project\'s other cards are listed read-only with their managing topic. Called from a Chief topic it lists the cards of that topic\'s project only: a project_id or topic_id of another project, and all_projects, are refused (error TOPIC_PROJECT_MISMATCH) with the topic to use instead. Other callers may filter by project_id, topic_id or phase, or list every project.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Optional project ID filter.' },
        topic_id: { type: 'string', description: 'Optional topic ID filter.' },
        phase: { type: 'string', description: 'Optional phase filter (todo/confirm/building/reviewing/review/failed/done/closed).' },
        all_projects: { type: 'boolean', description: 'Cross-project overview: list cards of every project. Not available to a Chief session (refused); for the user interface and non-Chief sessions only.' },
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
    description: 'Create a backlog todo in a registered project. Does not start building unless run_build is called. In a topic that has no project yet, the first card you create binds the topic to the card\'s project (data.topicBoundProjectId and content say so); the topic then handles that project only.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Target project ID from list_projects.' },
        topic_id: { type: 'string', maxLength: 120, description: 'Optional topic ID to link and watch. When omitted, the topic of the Chief session making this call is used (identified from the caller session, from the Chief session that has just started this tool, or from the Chief run under way). If data.topicResolvedBy in the answer is "unattended", or the answer says that several Chief sessions are running, the caller could not be identified: pass topic_id explicitly. In a topic without a project leave it out or pass that topic\'s own id: the first card binds the topic to project_id.' },
        title: { type: 'string', maxLength: 200, description: 'Actionable todo title (at most 200 characters).' },
        spec: { type: 'string', maxLength: 20000, description: 'Detailed specification with verified facts and constraints (at most 20,000 characters).' },
        kind: { type: 'string', enum: ['feature', 'bug', 'question', 'deploy', 'content'], description: "Task type. Use 'question' for research / investigation / evaluation / decision memos that deliver a written report and need no code change (the worker's final reply is the deliverable; a round without commits is NOT a failure for it). 'content' = written content. When omitted, a research-style title becomes 'question', otherwise 'feature'." },
        with_plan: { type: 'boolean', description: 'If true, worker prepares a plan for confirmation before editing files.' },
        agent_id: { type: 'string', maxLength: 120, description: 'Optional builder agent ID.' },
        acceptance: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 4, maxLength: 300 }, description: '#192: optional acceptance checklist, 1-8 items, each one checkable sentence (4-300 characters; whitespace is collapsed, duplicates dropped). Stored on the card as evidence.acceptance and shown to the builder. In an AUTO topic complete_todo / merge_build by the Chief then need acceptance_results covering every item. Leave it out only when no checkable item can be stated: an AUTO-topic card created without it is marked acceptanceMissing (the call is not refused).' },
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
    description: 'Update title, specification, or kind on an existing todo.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: 'Todo ID.' },
        title: { type: 'string', maxLength: 200, description: 'Updated title (at most 200 characters).' },
        spec: { type: 'string', maxLength: 20000, description: 'Updated specification (at most 20,000 characters).' },
        kind: { type: 'string', enum: ['feature', 'bug', 'question', 'deploy', 'content'], description: "Updated task type ('question' = research / no code change, see create_todo)." },
        acceptance: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 4, maxLength: 300 }, description: '#192: replace the acceptance checklist (1-8 checkable items, see create_todo). It can be added or changed, not removed. Clears acceptanceMissing and voids the previous check (acceptanceResults). Refused for a card that is done, merging or closed. Keep the user\'s own criteria word for word; never make the list easier to pass.' },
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
    description: 'Dispatch an agent to execute a todo inside an isolated Git worktree (supports selecting a saved fallback config_id or starting fresh).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: 'Todo ID to build.' },
        agent_id: { type: 'string', description: 'Optional agent ID override.' },
        config_id: { type: 'string', description: 'Optional model config ID from the agent\'s modelConfigs list.' },
        with_plan: { type: 'boolean', description: 'If true, pause at plan confirmation before coding.' },
        fresh: { type: 'boolean', description: 'If true, discard old worktree and start a fresh build from default branch.' },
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
    description: 'Read a todo\'s worker/reviewer conversation transcript and latest status.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { todo_id: { type: 'string', description: 'Todo ID.' } },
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
    description: 'Read-only detail of one card: identity and gate, the full spec, its managing topic, its timeline (latest 50 events) and the topic messages about this card only (latest 40; ordinary chat of the topic is never returned). Open to every Chief topic of the card\'s project, so call it before taking a card over with watch_todos (take_over: true). Changes nothing.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { todo_id: { type: 'string', description: 'Todo ID.' } },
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
    description: 'Capture fresh shadow-index worktree snapshot and return file stats, unified diff, and test gate evidence.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { todo_id: { type: 'string', description: 'Todo ID.' } },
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
    description: 'Dispatch an independent read-only review agent to audit a todo\'s exact diff and test results.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: 'Todo ID to review.' },
        reviewer_agent_id: { type: 'string', description: 'Optional reviewer agent ID.' },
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
    description: 'Ask a structured multi-choice question (2-4 options, recommendation first). With topic_id: a decision of that topic for the user (board lane 待处理). With todo_id: a question on the card, which goes to the Chief of the card\'s managing topic first (the user sees no answer box until the Chief escalates or 15 minutes pass), or straight to the user under the deploy redline, when the project does not let the Chief answer, or when the card has no managing topic with a Chief. The result says which. Called by that Chief on a card whose question waits for it, it escalates the question to the user unchanged; any other caller is then refused.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: 'Optional Todo ID (for task-level decisions).' },
        topic_id: { type: 'string', description: 'Optional Topic ID (for topic-level decisions when no todo exists yet).' },
        title: { type: 'string', maxLength: 2000, description: 'Clear standalone question (at most 2,000 characters).' },
        why: { type: 'string', maxLength: 2000, description: 'Why this choice matters (at most 2,000 characters).' },
        recommendation: { type: 'string', maxLength: 2000, description: 'Chief concrete recommended decision text, pre-filled directly into the user approval box for one-click confirmation (at most 2,000 characters).' },
        options: {
          type: 'array',
          description: '2-4 concrete options, recommendation first.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', maxLength: 120, description: 'Option key (at most 120 characters).' },
              label: { type: 'string', maxLength: 2000, description: 'Option label (at most 2,000 characters).' },
              recommended: { type: 'boolean', description: 'Whether recommended.' },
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
    description: 'Approve a todo\'s plan at the confirm gate and start full implementation.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: 'Todo ID.' },
        note: { type: 'string', description: 'Optional guidance.' },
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
    description: 'Send a follow-up instruction or clarification to a todo\'s worker session.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: 'Todo ID.' },
        message: { type: 'string', description: 'Follow-up instruction.' },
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
    description: 'Merge a verified todo worktree branch into the project default branch and clean up the worktree.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: 'Todo ID.' },
        commit_message: { type: 'string', description: 'Optional merge commit message.' },
        acceptance_results: {
          type: 'array',
          maxItems: 8,
          description: '#192: your item-by-item check of the card\'s acceptance checklist (see get_todo_detail). Required, covering every item once, when the Chief calls this on a card that has a checklist in an AUTO topic: missing / incomplete → ok: false, error: ACCEPTANCE_INCOMPLETE, nothing written; every item covered but one failed → ok: false, error: ACCEPTANCE_FAILED, the results and one timeline line are written; all pass → the call goes on. A card marked acceptanceMissing that still has no checklist → ACCEPTANCE_MISSING, nothing written: add one with update_todo first. Ignored for cards created before #192 (no checklist, no mark).',
          items: {
            type: 'object',
            properties: {
              item: { type: 'integer', minimum: 1, maximum: 8, description: '1-based number of the checklist item.' },
              result: { type: 'string', enum: ['pass', 'fail'], description: 'pass = verified true; fail = not met.' },
              evidence: { type: 'string', maxLength: 1000, description: 'What it was checked against: file:line, command and its output, report passage (at most 1,000 characters).' },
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
    description: 'Put a todo whose merge failed back at the merge gate, keeping its review verdict, branch and worktree (no rebuild, no second review). 仅当卡片因合并失败而停在 failed 时可用：phase=failed 且 lastError 以「合并失败」开头、任务分支与工作树仍在。构建失败、没有产出的任务不适用，请用 run_build。It does not merge: fix the cause first (resolve the conflict on the task branch, or clean the main checkout), call retry_merge, then merge_build, which runs all of its checks again.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { todo_id: { type: 'string', description: 'Todo ID.' } },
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
    description: 'Subscribe a topic to wake automatically when a todo reaches a gate or settles. A card has exactly one managing topic and is watched from that topic only: from another topic of the project the call is refused (TODO_TOPIC_NOT_MANAGER) and names the managing topic. With take_over: true the management of the card moves to topic_id instead (the previous topic stops receiving its progress and can no longer act on it); use it only when the user, in this topic, explicitly asked for work on that card or for this topic to take it over, never on your own (#123: a topic without a project calls set_topic_project first). The topic must belong to the todo\'s project; a topic of another project (or of none) is refused.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        topic_id: { type: 'string', description: 'Topic ID. For a Chief: its own topic.' },
        todo_id: { type: 'string', description: 'Todo ID.' },
        reason: { type: 'string', description: 'Why watching.' },
        take_over: { type: 'boolean', description: 'Default false. true: make topic_id the managing topic of the card (it must be a topic of the card\'s project; a Chief may only name its own topic). Only when the user, in this topic, explicitly asked for work on that card; never on your own.' },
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
    description: 'Stop an active build/review session and return the todo to a resting state.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: 'Todo ID.' },
        discard: { type: 'boolean', description: 'If true, remove the isolated worktree and branch.' },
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
    description: 'Mark a non-code or already accepted todo as done. Refused (ok: false, error: COMPLETE_REFUSED) for a code card (feature / bug / deploy) at a gate whose branch is not merged into the default branch yet: use merge_build, or cancel it first. Also refused while the card waits for the user\'s answer or plan approval.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: 'Todo ID.' },
        acceptance_results: {
          type: 'array',
          maxItems: 8,
          description: '#192: your item-by-item check of the card\'s acceptance checklist (see get_todo_detail). Required, covering every item once, when the Chief calls this on a card that has a checklist in an AUTO topic: missing / incomplete → ok: false, error: ACCEPTANCE_INCOMPLETE, nothing written; every item covered but one failed → ok: false, error: ACCEPTANCE_FAILED, the results and one timeline line are written; all pass → the call goes on. A card marked acceptanceMissing that still has no checklist → ACCEPTANCE_MISSING, nothing written: add one with update_todo first. Ignored for cards created before #192 (no checklist, no mark).',
          items: {
            type: 'object',
            properties: {
              item: { type: 'integer', minimum: 1, maximum: 8, description: '1-based number of the checklist item.' },
              result: { type: 'string', enum: ['pass', 'fail'], description: 'pass = verified true; fail = not met.' },
              evidence: { type: 'string', maxLength: 1000, description: 'What it was checked against: file:line, command and its output, report passage (at most 1,000 characters).' },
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
    description: 'Rename a Chief topic concisely (never overwrites a user-named topic unless force=true per user request).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        topic_id: { type: 'string', description: 'Topic ID.' },
        title: { type: 'string', maxLength: 160, description: 'Concise topic title (4-14 Chinese chars or 2-5 English words; at most 160 characters).' },
        force: { type: 'boolean', description: 'Set true only when the user explicitly asked to rename.' },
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
    description: 'Update the structured Topic Brief card (goal, progress, next, waiting_on_you, waiting_options, blocked). Any non-empty waiting_on_you automatically surfaces as an actionable approval card in the Kanban "待你处理" column.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        topic_id: { type: 'string', description: 'Topic ID.' },
        goal: { type: 'string', maxLength: 2000, description: 'Concise overall goal of the topic.' },
        progress: { type: 'string', maxLength: 2000, description: 'What is currently running or accomplished.' },
        next: { type: 'string', maxLength: 2000, description: 'Planned next step.' },
        waiting_title: { type: 'string', maxLength: 2000, description: 'Optional short headline for the pending user decision.' },
        waiting_on_you: { type: 'string', maxLength: 2000, description: 'Genuine blockers requiring the user\'s decision/approval (empty string clears it). Automatically appears in Kanban "待你处理".' },
        waiting_recommendation: { type: 'string', maxLength: 2000, description: 'Chief concrete recommended decision text, pre-filled directly into the user approval box so the user can confirm in one click or tweak it.' },
        waiting_options: {
          type: 'array',
          description: 'Optional 2-4 concise decision buttons so the user can approve in one click.',
          items: { type: 'string', maxLength: 2000 },
        },
        blocked: { type: 'string', maxLength: 2000, description: 'Waiting on an agent, external dependency, or another topic.' },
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
    description: 'Bind your own topic to a registered project, or move it to another one, yourself; never send the user to the topic menu for it. Use it when the topic has no project and the user asks for work (also on an existing card), or when the user says the topic belongs to another project. topic_id must be the topic you are the Chief of; project_id must be an id from list_projects. Call it directly by its own name (a call through a tool_call wrapper is refused). Refused with nothing written: CALLER_AMBIGUOUS (the caller cannot be identified), NOT_TOPIC_CHIEF (not your topic), PROJECT_NOT_FOUND, TOPIC_ARCHIVED, TOPIC_HAS_OTHER_CARDS (the topic has a project and holds cards that are not of the target project; content says how to move them first). data: topicId, projectId, previousProjectId, changed (false when the topic already is of that project).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        topic_id: { type: 'string', minLength: 1, maxLength: 120, description: 'Your own topic: topic_id of "Current Topic" in your instructions. The topic of another Chief is refused.' },
        project_id: { type: 'string', maxLength: 120, description: 'ID of a registered project (see list_projects). An unknown or empty id is refused.' },
        reason: { type: 'string', maxLength: 500, description: 'Optional: why this project, in one sentence. Stored in the system message of the topic.' },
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

  reg({
    name: 'get_system_config',
    description: 'Inspect complete Ekko ToDo configuration: Chief settings, Charter, authority flags, Agents with primary/fallback model chains, projects, enabled memories, and live engines.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    async execute(_input, run) {
      const cfg = orchestrator.getSystemConfigView(run)
      const chief = cfg.agents.find(a => a.id === cfg.settings.chiefAgentId) || cfg.agents[0]
      const lines = [
        `Chief: ${chief?.name || 'none'} (${chief?.id || ''}) · engine=${chief?.engine || ''} · model=${chief?.model || 'default'} · effort=${chief?.reasoningEffort || 'default'} · fallbacks=${Math.max(0, (chief?.modelConfigs?.length || 1) - 1)}`,
        `Concurrency: ${cfg.concurrency.active}/${cfg.concurrency.limit}`,
        `Charter: ${cfg.settings.charter ? `${cfg.settings.charter.length} chars` : 'empty'}`,
        `Authority: ${JSON.stringify(cfg.settings.chiefAuthority)}`,
        `Agents (${cfg.agents.length}): ${cfg.agents.map(a => `${a.name}[${a.id}:${a.engine}/${a.model || 'default'}/${a.reasoningEffort || 'default'}+${Math.max(0, (a.modelConfigs?.length || 1) - 1)}fb]`).join(', ')}`,
        `Projects (${cfg.projects.length}): ${cfg.projects.map(p => `${p.name}[${p.id}${p.githubRepo ? `:${p.githubRepo}` : ''}]`).join(', ') || 'none'}`,
        `Memories (${cfg.memories.length}, enabled=${cfg.enabledMemoriesCount})`,
      ]
      return {
        ok: true,
        content: lines.join('\n'),
        data: {
          settings: cfg.settings,
          agents: cfg.agents,
          projects: cfg.projects,
          memories: cfg.memories,
          liveEngines: cfg.liveEngines,
        },
      }
    },
  })

  reg({
    name: 'configure_chief',
    description: 'Chief super-admin: update Chief agent binding, primary/fallback model configs, reasoning effort, Charter, memory injection, concurrency limit, or clone root.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        chief_agent_id: { type: 'string', maxLength: 120, description: 'Optional agent ID to bind as Chief (at most 120 characters).' },
        engine: { type: 'string', description: 'Optional primary engine ID.' },
        mode: { type: 'string', enum: ['global', 'scoped'], description: 'Optional launch mode.' },
        provider: { type: 'string', maxLength: 160, description: 'Optional provider key.' },
        model: { type: 'string', maxLength: 240, description: 'Optional model ID.' },
        api_mode: { type: 'string', maxLength: 60, description: 'Optional wire API mode.' },
        base_url: { type: 'string', maxLength: 500, description: 'Optional custom gateway base URL.' },
        custom_model: { type: 'boolean', description: 'Mark model as custom manual entry.' },
        reasoning_effort: { type: 'string', maxLength: 40, description: 'Reasoning effort level.' },
        model_configs: { type: 'array', description: 'Ordered primary + fallback run configurations (max 8).', items: { type: 'object', properties: {}, required: [], additionalProperties: true } },
        auto_fallback: { type: 'boolean', description: 'Enable automatic failover to next model config on provider fault.' },
        model_cooldown_minutes: { type: 'integer', minimum: 0, maximum: 43200, description: 'Minutes a failed Chief model config is skipped at the next turns and in failover (0-43200, 0 = no cooldown, default 60).' },
        quota_cooldown_minutes: { type: 'integer', minimum: 0, maximum: 43200, description: 'Minutes a Chief model config is frozen after a quota / usage-limit failure (0-43200, 0 = use model_cooldown_minutes, default 10080 = 7 days).' },
        memory_enabled: { type: 'boolean', description: 'Enable/disable persistent memory injection for Chief.' },
        charter: { type: 'string', maxLength: 20000, description: 'Standing team Charter instructions injected into Chief every turn (at most 20,000 characters).' },
        system_prompt: { type: 'string', description: 'Updated Chief system prompt.' },
        max_concurrent_builds: { type: 'integer', description: 'Max concurrent worktree builds (1-8).' },
        default_clone_root: { type: 'string', maxLength: 1000, description: 'Default local directory for GitHub clones (at most 1,000 characters).' },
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
    description: 'Chief super-admin: create or update any agent\'s custom role label (`role_label`), avatar preset (`avatar`), primary & fallback model chain (`model_configs`), automatic failover (`auto_fallback`), reasoning effort, approval policy, sandbox, memory flag, failure cooldown minutes (`model_cooldown_minutes`), quota cooldown minutes (`quota_cooldown_minutes`), and system prompt.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', maxLength: 120, description: 'Existing agent ID to update; omit to create a new agent (at most 120 characters).' },
        name: { type: 'string', description: 'Agent display name.' },
        role: { type: 'string', enum: ['chief', 'builder', 'reviewer', 'qa', 'custom'], description: 'Execution capability role type (use custom for non-coding roles like new media, copywriting, research).' },
        role_label: { type: 'string', description: 'Custom human-facing role title (e.g. 新媒体运营, 文案主笔, 产品策划, 数据分析, 开发执行).' },
        avatar: { type: 'string', description: 'Optional humanized Notion avatar seed (e.g. notion:designer-01); omit to auto-generate a unique portrait.' },
        description: { type: 'string', description: 'Short role summary.' },
        engine: { type: 'string', description: 'Primary engine ID.' },
        mode: { type: 'string', enum: ['global', 'scoped'], description: 'Primary launch mode.' },
        provider: { type: 'string', maxLength: 160, description: 'Optional provider key.' },
        model: { type: 'string', maxLength: 240, description: 'Optional model ID.' },
        api_mode: { type: 'string', maxLength: 60, description: 'Optional wire API mode.' },
        base_url: { type: 'string', maxLength: 500, description: 'Optional custom gateway base URL.' },
        custom_model: { type: 'boolean', description: 'Whether model ID is custom.' },
        reasoning_effort: { type: 'string', maxLength: 40, description: 'Reasoning effort level.' },
        model_configs: { type: 'array', description: 'Ordered array of primary (index 0) and fallback (index 1..7) model configs.', items: { type: 'object', properties: {}, required: [], additionalProperties: true } },
        auto_fallback: { type: 'boolean', description: 'Auto-switch to next fallback config when model/provider fails.' },
        model_cooldown_minutes: { type: 'integer', minimum: 0, maximum: 43200, description: 'Minutes a model config is skipped after it failed: new builds / reviews / Chief turns start on the first config not cooling, failover skips it (0-43200, 0 = no cooldown, default 60).' },
        quota_cooldown_minutes: { type: 'integer', minimum: 0, maximum: 43200, description: 'Minutes a model config is frozen after a quota / usage-limit failure (e.g. a weekly limit): same skip as model_cooldown_minutes, for quota_spent failures only (0-43200, 0 = use model_cooldown_minutes, default 10080 = 7 days).' },
        approval_policy: { type: 'string', enum: ['never', 'on-failure', 'on-request', 'untrusted'], description: 'Approval policy.' },
        sandbox_mode: { type: 'string', enum: ['read-only', 'workspace-write', 'full-access'], description: 'Filesystem sandbox mode.' },
        memory_enabled: { type: 'boolean', description: 'Inject Ekko ToDo memories into this agent.' },
        max_turns: { type: 'integer', description: 'Max agent turns: 0 = unlimited, or explicit 1-2000. Always sent with the run; the current Hermes Web UI ignores it and enforces config.yaml agent.max_turns (shown in the Agent editor).' },
        system_prompt: { type: 'string', description: 'Agent system instructions.' },
        read_only: { type: 'boolean', description: 'Strict read-only flag.' },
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
    description: 'Chief super-admin: remove an agent from configuration.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { agent_id: { type: 'string', description: 'Agent ID to delete.' } },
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
    description: 'Chief super-admin: release the failure / quota cooldown of an agent\'s model configs, e.g. after the user reset a quota. Without `config_id` every config of the agent is released. Config ids and cooling end times are listed by list_agents.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', minLength: 1, maxLength: 120, description: 'Agent ID or exact agent name.' },
        config_id: { type: 'string', minLength: 1, maxLength: 120, description: 'Optional model config id (from list_agents `config_id=`); omit to release every config of the agent.' },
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
    description: 'Chief super-admin: update an existing project\'s display alias (`display_name`), accent color, GitHub binding, default branch, test gate, assigned agents, or autopilot policy.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Project ID.' },
        name: { type: 'string', maxLength: 120, description: 'Repository base name.' },
        display_name: { type: 'string', description: 'Friendly display alias shown in sidebar and Kanban (e.g. Web Portal).' },
        accent: { type: 'string', enum: ['blue', 'amber', 'emerald', 'violet', 'rose', 'teal'], description: 'Project badge accent color.' },
        repo_path: { type: 'string', maxLength: 1000, description: 'Local Git repository path.' },
        github_repo: { type: 'string', maxLength: 200, description: 'GitHub owner/repo.' },
        default_branch: { type: 'string', maxLength: 120, description: 'Base branch.' },
        test_command: { type: 'string', maxLength: 500, description: 'Deterministic pre-gate test command.' },
        owner_agent_id: { type: 'string', maxLength: 120, description: 'Default builder agent ID.' },
        reviewer_agent_id: { type: 'string', maxLength: 120, description: 'Default reviewer agent ID.' },
        auto_dispatch: { type: 'boolean', description: 'Allow auto dispatch.' },
        auto_answer_routine: { type: 'boolean', description: 'Allow answering routine clarifications.' },
        auto_merge_after_review: { type: 'boolean', description: 'Allow auto-merge after review approval.' },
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
    description: 'Chief super-admin: import a GitHub repository (clone into a local directory or link an existing local checkout) and register it in Ekko ToDo with an optional display alias.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        github_repo: { type: 'string', description: 'GitHub repo identifier (`owner/repo` or HTTPS/SSH URL).' },
        mode: { type: 'string', enum: ['link', 'clone'], description: '`link` associates an existing local directory; `clone` clones into clone_parent_dir.' },
        repo_path: { type: 'string', description: 'Existing local Git repository path (for mode=link).' },
        clone_parent_dir: { type: 'string', description: 'Local parent directory to clone into (for mode=clone).' },
        name: { type: 'string', description: 'Optional repository name.' },
        display_name: { type: 'string', description: 'Optional friendly display alias (e.g. Web Portal).' },
        default_branch: { type: 'string', description: 'Optional base branch.' },
        test_command: { type: 'string', description: 'Optional deterministic test command.' },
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

  reg({
    name: 'list_memories',
    description: 'List persistent Ekko ToDo memories filtered by scope (chief/project/agent), category, or search query.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'chief', 'project', 'agent'], description: 'Memory scope filter.' },
        scope_id: { type: 'string', description: 'Optional project_id or agent_id.' },
        category: { type: 'string', enum: ['all', 'preference', 'convention', 'architecture', 'pitfall', 'decision'], description: 'Category filter.' },
        query: { type: 'string', description: 'Optional keyword search.' },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(input, run) {
      const items = db.listMemories(run.identity.userId, run.identity.profile, {
        scope: input?.scope || 'all',
        scopeId: input?.scope_id || '',
        category: input?.category || 'all',
        query: input?.query || '',
      })
      const lines = items.map(m => `${m.id} | ${m.pinned ? '[置顶]' : ''}[${m.scope}/${m.category}] ${m.title}: ${m.content} (${m.enabled ? '启用' : '停用'})`)
      return { ok: true, content: lines.join('\n') || '暂无记忆条目。', data: { memories: items } }
    },
  })

  reg({
    name: 'manage_memory',
    description: 'Chief super-admin: create, update, pin/unpin, enable/disable, or delete a persistent memory entry.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['upsert', 'delete'], description: 'Action to perform.' },
        memory_id: { type: 'string', maxLength: 120, description: 'Memory ID (required for delete; optional for upsert to update existing).' },
        scope: { type: 'string', enum: ['chief', 'project', 'agent'], description: 'Memory scope.' },
        scope_id: { type: 'string', maxLength: 120, description: 'Target project_id or agent_id when scope is project/agent.' },
        category: { type: 'string', enum: ['preference', 'convention', 'architecture', 'pitfall', 'decision'], description: 'Memory category.' },
        title: { type: 'string', maxLength: 160, description: 'Concise memory title (at most 160 characters).' },
        content: { type: 'string', maxLength: 4000, description: 'Durable fact, preference, convention, or pitfall (at most 4,000 characters).' },
        pinned: { type: 'boolean', description: 'Pin memory to top of prompt injection.' },
        enabled: { type: 'boolean', description: 'Whether memory is active.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(input, run) {
      assertAuthority(run, 'canManageMemories', '读写持久记忆')
      if (input.action === 'delete') {
        if (!input.memory_id) return { ok: false, content: '删除记忆需要提供 memory_id', error: 'INVALID_INPUT' }
        await orchestrator.removeMemory(run, input.memory_id)
        return { ok: true, content: `已删除记忆 ${input.memory_id}` }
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

  /* ---------- v0.8.0: Schedules Management Tools (4 tools; 35 MCP tools in all since #214) ---------- */

  reg({
    name: 'list_schedules',
    description: 'List all configured recurring or one-shot task schedules (hourly/daily/weekly/once) with next run time and last outcome.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Optional project ID filter.' },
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
    description: 'Create a recurring or one-shot schedule for a Todo so it automatically starts a fresh build at wall-clock time (hourly/daily/weekly/once). Only create when the user explicitly requests a schedule; immediately summarize the saved rule.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: 'Target Todo ID to run on schedule (create the Todo first if needed).' },
        frequency: { type: 'string', enum: ['hourly', 'daily', 'weekly', 'once'], description: 'Schedule frequency.' },
        hour: { type: 'integer', description: 'Wall-clock hour 0-23 (for daily/weekly). Defaults to 9.' },
        minute: { type: 'integer', description: 'Wall-clock minute 0-59 (for hourly/daily/weekly). Defaults to 0.' },
        weekday: { type: 'integer', description: 'Day of week 0=Sun..6=Sat (for weekly). Defaults to 1 (Mon).' },
        run_at: { type: 'string', maxLength: 80, description: 'ISO or YYYY-MM-DDTHH:mm wall-clock time (required when frequency=once).' },
        timezone: { type: 'string', description: 'IANA timezone (e.g. Asia/Shanghai). Defaults to host local timezone.' },
        agent_id: { type: 'string', maxLength: 120, description: 'Optional Agent ID override; leave empty to follow the Todo assigned agent.' },
        note: { type: 'string', description: 'Optional concise description of why this schedule exists.' },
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
    description: 'Update an existing schedule rule (frequency, time, timezone, agent override, or enable/pause toggle).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        schedule_id: { type: 'string', description: 'Schedule ID to update.' },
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
    description: 'Delete a recurring or one-shot task schedule.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        schedule_id: { type: 'string', description: 'Schedule ID to delete.' },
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
