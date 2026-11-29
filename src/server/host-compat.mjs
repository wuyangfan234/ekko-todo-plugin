// #141: Studio host compatibility helpers, response-shape normalization,
// startup capability self-check, and read-only host capability report.

import { existsSync } from 'node:fs'
import { hermesStateDbPath } from './session-usage.mjs'

const SESSION_METHOD_LABEL = Object.freeze({
  create: '创建会话',
  run: '启动运行',
  get: '读取会话详情',
  messages: '读取会话消息',
  stop: '停止运行',
  setModel: '切换会话模型',
  setWorkspace: '绑定工作区',
  connect: '订阅实时流',
  archive: '归档会话',
})

/** Check whether a nested host capability method exists as a function. */
export function hasHostMethod(host, pathParts) {
  let cur = host
  for (const part of pathParts || []) {
    if (cur == null || (typeof cur !== 'object' && typeof cur !== 'function')) return false
    cur = cur[part]
  }
  return typeof cur === 'function'
}

/**
 * Safely invoke `host.sessions[method](...args)` without throwing synchronous TypeError
 * when a host omits the method.
 * - `required: true` throws a clear Chinese Error with `code: 'HOST_CAPABILITY_MISSING'`.
 * - `required: false` returns `{ supported: false, ok: false, value: fallback, error: null }`.
 */
export async function invokeHostSession(host, method, args = [], { required = false, fallback = null } = {}) {
  const fn = host?.sessions?.[method]
  if (typeof fn !== 'function') {
    const label = SESSION_METHOD_LABEL[method] || method
    if (required) {
      const err = new Error(`当前宿主不提供 sessions.${method}，无法${label}`)
      err.code = 'HOST_CAPABILITY_MISSING'
      err.capability = `sessions.${method}`
      throw err
    }
    return { supported: false, ok: false, value: fallback, error: null }
  }
  try {
    const value = await Promise.resolve().then(() => fn.apply(host.sessions, args))
    return { supported: true, ok: true, value, error: null }
  } catch (error) {
    if (required) throw error
    return { supported: true, ok: false, value: fallback, error }
  }
}

/** Convenience helper for optional `host.sessions[method]` calls; returns `fallback` when missing or rejected. */
export async function safeHostSessionCall(host, method, args = [], fallback = null) {
  const res = await invokeHostSession(host, method, args, { required: false, fallback })
  return res.ok ? res.value : fallback
}

/**
 * Extract an array from a host API response regardless of whether the host returned a bare array
 * or wrapped it in one of `keys` (e.g. `{ messages: [] }`, `{ data: [] }`, `{ agents: [] }`).
 */
export function extractHostList(res, keys = ['data']) {
  if (Array.isArray(res)) return res
  if (!res || typeof res !== 'object') return []
  for (const key of keys) {
    if (Array.isArray(res[key])) return res[key]
  }
  return []
}

/**
 * Startup self-check called once from `apply(ctx)`.
 * Checks required and optional host capabilities, logs one concise summary line (no spam),
 * and returns a static snapshot reused by the read-only capability report RPC.
 */
export function runHostStartupCheck(ctx, {
  hookRegistered = false,
  hookError = '',
  mcpToolCount = 0,
  deferRunEnd = false,
} = {}) {
  const pluginVersion = String(ctx?.plugin?.version || '')

  const caps = [
    { key: 'sessions.create', ok: hasHostMethod(ctx?.host, ['sessions', 'create']) },
    { key: 'sessions.run', ok: hasHostMethod(ctx?.host, ['sessions', 'run']) },
    { key: 'sessions.messages', ok: hasHostMethod(ctx?.host, ['sessions', 'messages']) },
    { key: 'sessions.get', ok: hasHostMethod(ctx?.host, ['sessions', 'get']) },
    { key: 'sessions.stop', ok: hasHostMethod(ctx?.host, ['sessions', 'stop']) },
    { key: 'sessions.setModel', ok: hasHostMethod(ctx?.host, ['sessions', 'setModel']) },
    { key: 'sessions.setWorkspace', ok: hasHostMethod(ctx?.host, ['sessions', 'setWorkspace']) },
    { key: 'sessions.connect', ok: hasHostMethod(ctx?.host, ['sessions', 'connect']) },
    { key: 'host.request', ok: hasHostMethod(ctx?.host, ['request']) },
    { key: 'events.on', ok: typeof ctx?.events?.on === 'function' },
    { key: 'scheduler.every', ok: typeof ctx?.scheduler?.every === 'function' },
    { key: 'extensions.actions', ok: typeof ctx?.extensions?.actions?.register === 'function' },
    { key: 'extensions.tools', ok: typeof ctx?.extensions?.tools?.register === 'function' },
    { key: 'extensions.hooks', ok: typeof ctx?.extensions?.hooks?.register === 'function' },
  ]
  const requiredKeys = new Set(['sessions.create', 'sessions.run'])
  const missingRequired = caps
    .filter(c => requiredKeys.has(c.key) && !c.ok)
    .map(c => c.key)
  const missingOptional = caps
    .filter(c => !requiredKeys.has(c.key) && !c.ok)
    .map(c => c.key)

  const snapshot = {
    checkedAt: Date.now(),
    pluginVersion,
    eventsOn: typeof ctx?.events?.on === 'function',
    schedulerEvery: typeof ctx?.scheduler?.every === 'function',
    actionsRegister: typeof ctx?.extensions?.actions?.register === 'function',
    toolsRegister: typeof ctx?.extensions?.tools?.register === 'function',
    hooksRegister: typeof ctx?.extensions?.hooks?.register === 'function',
    hookRegistered: Boolean(hookRegistered),
    hookError: String(hookError || '').slice(0, 160),
    mcpToolCount: Math.max(0, Number(mcpToolCount) || 0),
    deferRunEnd: Boolean(deferRunEnd),
    missingRequired,
    missingOptional,
  }

  try {
    if (missingRequired.length > 0 || missingOptional.length > 0) {
      const parts = []
      if (missingRequired.length) parts.push(`缺失必需能力: ${missingRequired.join(', ')}`)
      if (missingOptional.length) parts.push(`降级能力: ${missingOptional.join(', ')}`)
      ctx?.log?.warn?.(`[host-compat] 启动自检：${parts.join('；')}`, {
        pluginVersion,
        missingRequired,
        missingOptional,
      })
    } else {
      ctx?.log?.info?.(`[host-compat] 启动自检通过 (v${pluginVersion || '?'}, tools=${snapshot.mcpToolCount})`)
    }
  } catch {
    // Logging failure must never break plugin activation
  }

  return snapshot
}

function makeItem(id, name, category, status, note) {
  return { id, name, category, status, note }
}

/**
 * Build the read-only host capability self-check payload for SettingsPanel.
 * Pure read-only: performs no DB writes, no mutations, and no network writes.
 * Every `note` is concise Chinese (<= 25 chars), plain and factual.
 */
export function buildHostCapabilitiesReport(run, {
  startupCheck = null,
  chiefEngine = 'hermes',
  liveEngines = [],
  pluginVersion = '',
  mcpToolCount = undefined,
  sqliteBuiltin = true,
  githubCli = null,
} = {}) {
  const host = run?.host || null
  const profile = String(run?.identity?.profile || '')
  const engine = String(chiefEngine || 'hermes').trim() || 'hermes'
  const sc = startupCheck || {}

  const ver = String(pluginVersion || sc.pluginVersion || '')

  const hasCreate = hasHostMethod(host, ['sessions', 'create'])
  const hasRun = hasHostMethod(host, ['sessions', 'run'])
  const hasGet = hasHostMethod(host, ['sessions', 'get'])
  const hasMessages = hasHostMethod(host, ['sessions', 'messages'])
  const hasStop = hasHostMethod(host, ['sessions', 'stop'])
  const hasSetModel = hasHostMethod(host, ['sessions', 'setModel'])
  const hasSetWorkspace = hasHostMethod(host, ['sessions', 'setWorkspace'])
  const hasConnect = hasHostMethod(host, ['sessions', 'connect'])
  const hasArchive = hasHostMethod(host, ['sessions', 'archive'])
  const hasRequest = hasHostMethod(host, ['request'])
  const hasModelsList = hasHostMethod(host, ['models', 'list'])
  const hasModelsRespond = hasHostMethod(host, ['models', 'respond'])
  const hasAgentsList = hasHostMethod(host, ['agents', 'list'])
  const hasAgentsModels = hasHostMethod(host, ['agents', 'models'])

  const hasEvents = sc.eventsOn !== undefined ? Boolean(sc.eventsOn) : true
  const hasScheduler = sc.schedulerEvery !== undefined ? Boolean(sc.schedulerEvery) && Boolean(sc.actionsRegister) : true
  const hookRegistered = Boolean(sc.hookRegistered)
  const rawTools = mcpToolCount !== undefined ? mcpToolCount : sc.mcpToolCount
  const toolsCount = Math.max(0, Number(rawTools) || 0)
  const isEkkoAgent = engine === 'ekko-agent'
  const isHermes = engine === 'hermes'

  const items = []

  // 1. 会话创建与运行
  if (hasCreate && hasRun) {
    items.push(makeItem('sessions_lifecycle', '会话创建与运行', 'core', 'available', '可正常创建并启动会话'))
  } else {
    items.push(makeItem('sessions_lifecycle', '会话创建与运行', 'core', 'unavailable', '宿主缺少会话创建或运行接口'))
  }

  // 2. 会话记录读取
  if (hasGet && hasMessages) {
    items.push(makeItem('sessions_read', '会话记录读取', 'core', 'available', '详情与分页消息接口齐备'))
  } else if (hasGet || hasMessages) {
    items.push(makeItem('sessions_read', '会话记录读取', 'core', 'degraded', hasMessages ? '缺少详情接口，仅读消息' : '缺少分页消息，退回详情'))
  } else {
    items.push(makeItem('sessions_read', '会话记录读取', 'core', 'unavailable', '宿主不提供会话记录读取'))
  }

  // 3. 会话控制与配置
  if (hasStop && hasSetModel && hasSetWorkspace) {
    items.push(makeItem('sessions_control', '停止与模型工作区配置', 'core', 'available', '支持停止、切模型与绑工作区'))
  } else if (hasStop || hasSetModel || hasSetWorkspace) {
    const missing = []
    if (!hasStop) missing.push('停止')
    if (!hasSetModel) missing.push('切模型')
    if (!hasSetWorkspace) missing.push('工作区')
    items.push(makeItem('sessions_control', '停止与模型工作区配置', 'core', 'degraded', `缺少${missing.join('、')}接口`))
  } else {
    items.push(makeItem('sessions_control', '停止与模型工作区配置', 'core', 'unavailable', '宿主不提供会话控制接口'))
  }

  // 4. 实时流与斜杠命令
  if (hasConnect) {
    if (isHermes || isEkkoAgent) {
      items.push(makeItem('sessions_stream', '实时流与斜杠命令', 'host', 'available', '支持实时流'))
    } else {
      items.push(makeItem('sessions_stream', '实时流与斜杠命令', 'engine', 'degraded', '支持实时流，斜杠命令不可用'))
    }
  } else {
    items.push(makeItem('sessions_stream', '实时流与斜杠命令', 'host', 'degraded', '无实时流，退回轮询同步'))
  }

  // 5. 事前钩子（tool.before）
  if (hookRegistered && isEkkoAgent) {
    items.push(makeItem('hooks_tool_before', '事前钩子拦截', 'engine', 'available', 'Ekko Agent 下可事前拦截越界'))
  } else if (hookRegistered && !isEkkoAgent) {
    items.push(makeItem('hooks_tool_before', '事前钩子拦截', 'engine', 'degraded', '当前引擎不触发钩子，事后提醒'))
  } else {
    items.push(makeItem('hooks_tool_before', '事前钩子拦截', 'engine', 'degraded', '宿主未开放钩子，仅事后提醒'))
  }

  // 6. 宿主通用接口（host.request）
  if (hasRequest) {
    items.push(makeItem('host_request', '宿主通用接口', 'host', 'available', '上下文、配置与记忆可读'))
  } else {
    items.push(makeItem('host_request', '宿主通用接口', 'host', 'degraded', '缺通用接口，部分设置用默认值'))
  }

  // 7. 会话分类隔离
  if (hasRequest && hasArchive) {
    items.push(makeItem('session_isolation', '会话分类隔离', 'host', 'available', '支持独立分类与主列表隐藏'))
  } else if (hasRequest || hasArchive) {
    items.push(makeItem('session_isolation', '会话分类隔离', 'host', 'degraded', hasRequest ? '支持分类，隐藏归档不可用' : '支持隐藏，独立分类不可用'))
  } else {
    items.push(makeItem('session_isolation', '会话分类隔离', 'host', 'unavailable', '宿主不支持分类与归档接口'))
  }

  // 8. 模型与引擎目录
  if (hasModelsList && hasAgentsList && hasAgentsModels) {
    items.push(makeItem('model_catalog', '模型与引擎目录', 'host', 'available', hasModelsRespond ? '目录与自动起名接口齐备' : '目录可用，标题改本地截取'))
  } else if (hasRequest || hasModelsList || hasAgentsList || hasAgentsModels) {
    items.push(makeItem('model_catalog', '模型与引擎目录', 'host', 'degraded', '部分目录接口缺失，按可用项读'))
  } else {
    items.push(makeItem('model_catalog', '模型与引擎目录', 'host', 'unavailable', '宿主未提供模型与引擎目录'))
  }

  // 9. 事件总线与后台调度
  if (hasEvents && hasScheduler) {
    items.push(makeItem('events_scheduler', '事件总线与后台调度', 'core', 'available', '事件收口与定时巡检均已启用'))
  } else if (hasEvents || hasScheduler) {
    items.push(makeItem('events_scheduler', '事件总线与后台调度', 'core', 'degraded', hasEvents ? '无后台调度，仅靠事件收口' : '无实时事件，仅靠轮询巡检'))
  } else {
    items.push(makeItem('events_scheduler', '事件总线与后台调度', 'core', 'unavailable', '缺少事件与调度，无法自动收口'))
  }

  // 10. MCP 工具桥
  if (toolsCount > 0) {
    items.push(makeItem('mcp_bridge', 'MCP 工具桥', 'core', 'available', `已向宿主注册 ${toolsCount} 个工具`))
  } else if (sc.toolsRegister === false) {
    items.push(makeItem('mcp_bridge', 'MCP 工具桥', 'core', 'unavailable', '宿主未开放工具注册通道'))
  } else {
    items.push(makeItem('mcp_bridge', 'MCP 工具桥', 'core', 'degraded', '未检测到已注册工具'))
  }

  // 11. Profile 隔离
  if (profile) {
    items.push(makeItem('profile_scope', 'Profile 数据隔离', 'core', 'available', `已绑定 Profile：${profile.slice(0, 14)}`))
  } else {
    items.push(makeItem('profile_scope', 'Profile 数据隔离', 'core', 'degraded', '未拿到 Profile，按默认隔离'))
  }

  // 12. Token 账本
  const stateDbExists = existsSync(hermesStateDbPath(profile || 'default'))
  if (isHermes && stateDbExists) {
    items.push(makeItem('token_ledger', 'Token 账本统计', 'engine', 'available', '可读 Hermes 本地会话账本'))
  } else if (isHermes) {
    items.push(makeItem('token_ledger', 'Token 账本统计', 'engine', 'degraded', '未找到状态库，仅计插件记录'))
  } else {
    items.push(makeItem('token_ledger', 'Token 账本统计', 'engine', 'degraded', '非 Hermes 引擎仅计插件记录'))
  }

  // 13. 本地存储与搜索
  if (sqliteBuiltin) {
    items.push(makeItem('local_storage', '本地数据库与搜索', 'local', 'available', '内置 SQLite WAL 正常'))
  } else {
    items.push(makeItem('local_storage', '本地数据库与搜索', 'local', 'unavailable', '内置 SQLite 不可用'))
  }

  // 14. Git / GitHub 集成
  if (githubCli?.authenticated) {
    items.push(makeItem('git_github', 'GitHub 集成', 'local', 'available', `已连接 @${String(githubCli.username || '').slice(0, 16)}`))
  } else if (githubCli?.ghAvailable) {
    items.push(makeItem('git_github', 'GitHub 集成', 'local', 'degraded', '已装 gh，尚未登录账号'))
  } else {
    items.push(makeItem('git_github', 'GitHub 集成', 'local', 'degraded', '未装 gh，可用令牌或本地仓库'))
  }

  const engineNotes = [
    {
      id: 'engine_hook',
      label: '事前钩子拦截',
      status: isEkkoAgent && hookRegistered ? 'available' : 'degraded',
      note: isEkkoAgent && hookRegistered
        ? '当前引擎支持事前拦截越界'
        : isHermes
          ? 'Hermes 不触发钩子，改事后提醒'
          : '外部引擎不触发钩子，改事后提醒',
    },
    {
      id: 'engine_slash',
      label: '对话斜杠命令',
      status: hasConnect && (isHermes || isEkkoAgent) ? 'available' : 'degraded',
      note: !hasConnect
        ? '无实时流，斜杠命令不可用'
        : (isHermes || isEkkoAgent)
          ? '按会话通道支持斜杠命令'
          : '外部引擎会话不解析斜杠命令',
    },
    {
      id: 'engine_usage',
      label: '会话用量汇总',
      status: isHermes && stateDbExists ? 'available' : 'degraded',
      note: isHermes && stateDbExists
        ? '自动汇总 Hermes 会话 Token'
        : '仅统计插件自身记录的用量',
    },
  ]

  const summary = {
    available: items.filter(i => i.status === 'available').length,
    degraded: items.filter(i => i.status === 'degraded').length,
    unavailable: items.filter(i => i.status === 'unavailable').length,
    total: items.length,
  }

  const installedEngineCount = Array.isArray(liveEngines)
    ? liveEngines.filter(e => e && e.installed).length
    : 0

  return {
    checkedAt: Date.now(),
    pluginVersion: ver,
    profile: profile || 'default',
    chiefEngine: engine,
    installedEngineCount,
    summary,
    engineNotes,
    items,
  }
}
