import React, { useEffect, useMemo, useRef, useState } from 'react'
import * as Tabs from '@radix-ui/react-tabs'
import { recentMemoryIds } from '../memory-notice.js'
import { MEMORY_STATUS_BADGE, MEMORY_STATUS_FILTERS, filterMemoriesByStatus, memoryReviewOutcome, memoryStatusCounts, memoryStatusNote, memoryStatusOf } from '../memory-review.js'
import * as Switch from '@radix-ui/react-switch'
import * as Slider from '@radix-ui/react-slider'
import * as Collapsible from '@radix-ui/react-collapsible'
import {
  LockSimple,
  Plus,
  Trash,
  FolderOpen,
  Sliders,
  GithubLogo,
  PushPin,
  BookmarkSimple,
  ShieldCheck,
  MagnifyingGlass,
  PencilSimple,
  CaretDown,
  CaretRight,
  CaretUp,
  DownloadSimple,
  Sparkle,
  Scroll,
  ArrowsLeftRight,
  Minus,
  Compass,
  Check,
  CircleNotch,
  Bell,
  WarningCircle,
  SpeakerHigh,
  Keyboard,
  ArrowsClockwise,
} from '@phosphor-icons/react'
import {
  getBrowserNotificationPermission,
  requestBrowserNotificationPermission,
  playNotificationChime,
} from '../notifications.js'
import { ReasoningSlider } from './ReasoningSlider.jsx'
import { AgentManager } from './AgentManager.jsx'
import { AgentAvatar, ProjectAvatar, AvatarPicker } from './AvatarKit.jsx'
import { GithubAuthCard } from './GithubAuthCard.jsx'
import { effectiveStallThresholds } from '../stall-view.js'
import { EFFORT_CAP_OPTIONS, SETTING_EFFECT, chiefEffortView, effortLabel, validateStallDraft } from '../trust-view.js'
import { dangerCopy, loadErrorText } from '../interaction.js'
import { useConfirm } from './ConfirmDialog.jsx'
import { LoadError } from './LoadError.jsx'
import { FieldHint } from './UInfoTip.jsx'
import {
  ENGINE_LABEL,
  MEMORY_SCOPE_LABEL,
  MEMORY_CATEGORY_LABEL,
  formatModelShort,
  getProjectLabel,
  getProjectMonogram,
  getAgentRoleLabel,
  isImeComposingEvent,
} from '../utils.js'
import { matchesQuery, normalizeSearchQuery } from '../../shared/search-text.mjs'
import { retentionView } from '../retention-view.js'

// Todo 217: one short help line per setting; the full explanation sits in the ⓘ next to it.
const CHIEF_STRICT_HINT = '总管只派工验收；越界改动仅提醒，不中止本轮'
const CHIEF_STRICT_TIP = {
  title: '总管不直接改代码',
  lines: [
    '职责：理解需求、写任务书、派工与验收。',
    '读项目资料不限次数。',
    '自行改文件、跑命令或开子代理时，对话里出现提醒，本轮不中止。',
  ],
}
const STALL_HINT = '无事件先提示，超阈值自动退回（保留工作树）'
const STALL_TIP = '构建或审查长时间没有任何事件时先提示；超过退回阈值自动退回，保留工作树与分支。'

const COMPAT_STATUS_LABEL = {
  available: '可用',
  degraded: '降级',
  unavailable: '不可用',
}

export function chiefEngineCompatLine(engine) {
  const id = String(engine || 'hermes').trim() || 'hermes'
  if (id === 'ekko-agent') return 'Ekko Agent 支持事前钩子与斜杠命令'
  if (id === 'hermes') return 'Hermes 引擎不触发事前钩子，改事后提醒'
  return '外部引擎不支持事前钩子与斜杠命令'
}

/** #141: Read-only Studio host & engine capabilities self-check card. */
// #158: the latest aborted calls/runs (time / topic / stage / cause), from get-host-capabilities.recentAborts.
const ABORT_STAGE_LABEL = { launch: '启动', probe: '探活', stream: '运行中', settle: '结算', rpc: '页面调用' }
const ABORT_CAUSE_LABEL = { 'client-abort': '调用方断开', 'host-timeout': '宿主超时', 'host-cancel': '宿主取消', 'plugin-stop': '插件主动停止' }

export function RecentAbortsCard({ aborts, topics = [] }) {
  const list = Array.isArray(aborts) ? aborts : []
  const titleOf = id => (topics.find(t => t.id === id)?.title) || id || '—'
  const timeOf = at => {
    const d = new Date(Number(at) || 0)
    const p = n => String(n).padStart(2, '0')
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  }
  return (
    <div className="ot-setting-card" data-testid="recent-aborts-card">
      <div style={{ fontSize: 'var(--ot-fs-sm)', fontWeight: 600 }}>最近的中断记录</div>
      <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)', marginBottom: 6 }}>
        本次插件运行以来被中止的调用或总管回合（重载后清空）
      </div>
      {list.length === 0 ? (
        <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }} data-testid="recent-aborts-empty">暂无中断记录</div>
      ) : (
        <div style={{ display: 'grid', gap: 4 }}>
          {list.map((a, i) => (
            <div
              key={`${a.at}-${i}`}
              data-testid="recent-abort-row"
              style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto auto', gap: 8, alignItems: 'baseline', fontSize: 'var(--ot-fs-xs)' }}
              title={[a.sessionId && `会话 ${a.sessionId}`, a.runId && `运行 ${a.runId}`, a.rpc && `调用 ${a.rpc}`, a.detail].filter(Boolean).join('\n')}
            >
              <span style={{ color: 'var(--ot-muted)', fontVariantNumeric: 'tabular-nums' }}>{timeOf(a.at)}</span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{titleOf(a.topicId)}</span>
              <span>{ABORT_STAGE_LABEL[a.stage] || a.stage}</span>
              <span style={{ color: a.cause === 'plugin-stop' ? 'var(--ot-warn-fg, var(--ot-text))' : 'var(--ot-text)' }}>{ABORT_CAUSE_LABEL[a.cause] || a.cause}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function HostCapabilitiesCard({ report, loading = false, error = '', onRefresh }) {
  return (
    <div className="ot-setting-card ot-compat-card" data-testid="host-capabilities-card">
      <div className="ot-compat-head">
        <div className="ot-compat-head-left">
          <ShieldCheck size={17} weight="duotone" style={{ color: 'var(--ot-auto-fg)', marginTop: 1, flexShrink: 0 }} />
          <div>
            <div style={{ fontSize: 'var(--ot-fs-sm)', fontWeight: 600 }}>与宿主的能力自检</div>
            <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>
              只读检测当前宿主与引擎能力
            </div>
          </div>
        </div>
        <div className="ot-compat-head-right">
          {report?.summary && (
            <div className="ot-compat-summary" data-testid="host-caps-summary">
              <span className="ot-compat-count is-available">可用 {report.summary.available}</span>
              {report.summary.degraded > 0 && (
                <span className="ot-compat-count is-degraded">降级 {report.summary.degraded}</span>
              )}
              {report.summary.unavailable > 0 && (
                <span className="ot-compat-count is-unavailable">不可用 {report.summary.unavailable}</span>
              )}
            </div>
          )}
          <button
            type="button"
            className="ot-btn ot-btn--sm"
            disabled={loading}
            onClick={onRefresh}
            data-testid="btn-refresh-host-capabilities"
          >
            <ArrowsClockwise size={12} className={loading ? 'ot-spin' : ''} />
            <span>{loading ? '检测中' : '重新检测'}</span>
          </button>
        </div>
      </div>

      <LoadError
        message={error}
        onRetry={onRefresh}
        testId="host-caps-error"
      />

      {report ? (
        <>
          <div className="ot-compat-meta" data-testid="host-caps-meta">
            <span className="ot-compat-meta-item">
              <span>插件</span>
              <strong>{report.pluginVersion ? `v${report.pluginVersion}` : '开发版'}</strong>
            </span>
            <span className="ot-compat-meta-item">
              <span>Profile</span>
              <strong>{report.profile || 'default'}</strong>
            </span>
            <span className="ot-compat-meta-item">
              <span>总管引擎</span>
              <strong>{ENGINE_LABEL[report.chiefEngine] || report.chiefEngine || 'hermes'}</strong>
            </span>
          </div>

          {Array.isArray(report.engineNotes) && report.engineNotes.length > 0 && (
            <div className="ot-compat-section">
              <div className="ot-compat-section-label">
                当前总管引擎差异（{ENGINE_LABEL[report.chiefEngine] || report.chiefEngine || 'hermes'}）
              </div>
              <div className="ot-compat-engine-strip" data-testid="host-caps-engine-notes">
                {report.engineNotes.map(n => (
                  <div key={n.id} className="ot-compat-engine-cell" data-testid={`host-engine-note-${n.id}`}>
                    <div className="ot-compat-row-main">
                      <span className="ot-compat-name">{n.label}</span>
                      <span className="ot-compat-note">{n.note}</span>
                    </div>
                    <span className={`ot-compat-badge is-${n.status}`}>
                      {COMPAT_STATUS_LABEL[n.status] || n.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="ot-compat-section">
            <div className="ot-compat-section-label">
              宿主能力明细（共 {(report.items || []).length} 项）
            </div>
            <div className="ot-compat-list" data-testid="host-caps-list">
              {(report.items || []).map(item => (
                <div
                  key={item.id}
                  className="ot-compat-row"
                  data-testid={`host-cap-row-${item.id}`}
                  data-status={item.status}
                >
                  <div className="ot-compat-row-main">
                    <span className="ot-compat-name">{item.name}</span>
                    <span className="ot-compat-note">{item.note}</span>
                  </div>
                  <span className={`ot-compat-badge is-${item.status}`}>
                    {COMPAT_STATUS_LABEL[item.status] || item.status}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </>
      ) : !error && (
        <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }} data-testid="host-caps-loading">
          {loading ? '正在读取宿主能力…' : '暂无检测结果'}
        </div>
      )}
    </div>
  )
}

/** C3 (#157): read-only 「数据保留清理」 card: policy in force and the last run (rows per table, lock, size). */
export function RetentionCard({ status, error = '' }) {
  const v = retentionView(status)
  return (
    <div className="ot-setting-card" data-testid="retention-card">
      <div style={{ fontSize: 'var(--ot-fs-sm)', fontWeight: 600 }}>数据保留清理</div>
      <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)', overflowWrap: 'anywhere' }} data-testid="retention-policy">{v.policy}</div>
      {error ? (
        <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-dot-fail)' }} data-testid="retention-load-error">{error}</div>
      ) : (
        <>
          <div style={{ fontSize: 'var(--ot-fs-sm)', marginTop: 6 }} data-testid="retention-last">{v.lastLine}</div>
          {v.counts.length > 0 && (
            <div className="ot-meta-strip" data-testid="retention-counts">
              {v.counts.map(c => (
                <div className="ot-meta-cell" key={c.id} data-testid={`retention-count-${c.id}`}>
                  <small>{c.label}</small>
                  <strong>{c.value.split(' / ').map((part, i) => (
                    <React.Fragment key={i}>{i ? ' ' : ''}<span style={{ whiteSpace: 'nowrap' }}>{i ? `/ ${part}` : part}</span></React.Fragment>
                  ))}</strong>
                </div>
              ))}
            </div>
          )}
          {v.detail && <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)', overflowWrap: 'anywhere' }} data-testid="retention-detail">{v.detail}</div>}
          {v.error && <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-dot-fail)', overflowWrap: 'anywhere' }} data-testid="retention-error">{v.error}</div>}
        </>
      )}
    </div>
  )
}

const BLANK_MEMORY = {
  id: '',
  scope: 'chief',
  scopeId: '',
  category: 'convention',
  title: '',
  content: '',
  pinned: false,
  enabled: true,
}

/** One line under a setting: how it is saved and when the saved value applies. */
export function EffectNote({ id, children }) {
  return (
    <div className="ot-effect-note" data-testid={id ? `effect-note-${id}` : undefined}>
      {children || SETTING_EFFECT[id]}
    </div>
  )
}

/** The same pair for every field that needs an explicit save: 「未保存」 mark, 保存, 重置. */
export function DraftActions({ id, dirty, invalid = false, onSave, onReset }) {
  return (
    <span className="ot-draft-actions" data-testid={`draft-actions-${id}`}>
      {dirty && <span className="ot-unsaved-pill" data-testid={`unsaved-${id}`}>未保存</span>}
      <button type="button" className="ot-btn ot-btn--sm" disabled={!dirty} onClick={onReset} data-testid={`btn-reset-${id}`}>
        重置
      </button>
      <button type="button" className="ot-btn ot-btn--sm ot-btn--primary" disabled={!dirty || invalid} onClick={onSave} data-testid={`btn-save-${id}`}>
        保存
      </button>
    </span>
  )
}

export function SettingsContent({
  ctx,
  state,
  busy,
  initialTab = 'projects',
  onAddProject,
  onUpdateProject,
  onDeleteProject,
  onSaveAgent,
  onDeleteAgent,
  onClearAgentCooldowns,
  onSaveSettings,
  onQuickConfigureChief,
  onSaveMemory,
  onDeleteMemory,
  onReviewMemory,
  onFetchModelCatalog,
  onFetchHostMemory,
  onFetchHostCapabilities,
  onRefreshGithubAuth,
  onStartGithubDevice,
  onSaveGithubToken,
  onLogoutGithub,
  onOpenOnboarding,
  onAskChiefCreateAgent,
  onOpenAgents,
  onSyncSessionIsolation,
  onTestNotification,
  onOpenShortcuts,
  recentMemoryUpdates = {},
  onClearMemoryBadge,
}) {
  const [tab, setTab] = useState(initialTab)
  // #215: memories changed outside this page in the last 10 minutes. The badge clears when it is clicked, or
  // once the tab that shows it (总管与章程) has been seen and is left / the panel is closed.
  const recentIds = recentMemoryIds(recentMemoryUpdates)
  const recentIdSet = new Set(recentIds)
  const memBadgeSeenRef = useRef(false)
  const clearBadgeRef = useRef(onClearMemoryBadge)
  clearBadgeRef.current = onClearMemoryBadge
  useEffect(() => {
    if (tab === 'chief' && recentIds.length > 0) memBadgeSeenRef.current = true
    else if (tab !== 'chief' && memBadgeSeenRef.current) {
      memBadgeSeenRef.current = false
      clearBadgeRef.current?.()
    }
  }, [tab, recentIds.length])
  useEffect(() => () => { if (memBadgeSeenRef.current) clearBadgeRef.current?.() }, [])
  const [chiefCatalog, setChiefCatalog] = useState(null)
  const [charterDraft, setCharterDraft] = useState(state.settings?.charter || '')
  const [concurrencyDraft, setConcurrencyDraft] = useState(Number(state.settings?.maxConcurrentBuilds) || 2)
  const [cloneRootDraft, setCloneRootDraft] = useState(state.settings?.defaultCloneRoot || '')
  const [isoModeDraft, setIsoModeDraft] = useState(state.settings?.sessionIsolationMode || 'category')
  const [isoCatDraft, setIsoCatDraft] = useState(state.settings?.sessionCategoryName || 'Ekko ToDo')
  // 0.9.70 (#85): stall watchdog thresholds, edited in minutes, stored in ms.
  const stallWarnMin = Math.round((Number(state.settings?.buildStallWarnMs) || 600000) / 60000)
  const stallHealMin = Math.round((Number(state.settings?.buildStallHealMs) || 1800000) / 60000)
  const [stallWarnDraft, setStallWarnDraft] = useState(String(stallWarnMin))
  const [stallHealDraft, setStallHealDraft] = useState(String(stallHealMin))
  useEffect(() => { setStallWarnDraft(String(stallWarnMin)) }, [stallWarnMin])
  useEffect(() => { setStallHealDraft(String(stallHealMin)) }, [stallHealMin])
  // 0.9.70 (#91): cooldown between two automatic returns, and the thresholds the server actually applies.
  const stallCooldownMin = Math.round((Number(state.settings?.buildStallCooldownMs) || 300000) / 60000)
  const [stallCooldownDraft, setStallCooldownDraft] = useState(String(stallCooldownMin))
  useEffect(() => { setStallCooldownDraft(String(stallCooldownMin)) }, [stallCooldownMin])
  const stallEffective = effectiveStallThresholds(state.settings)
  const stallDirty = Number(stallWarnDraft) !== stallWarnMin || Number(stallHealDraft) !== stallHealMin
    || Number(stallCooldownDraft) !== stallCooldownMin
  const stallCheck = validateStallDraft({ warn: stallWarnDraft, heal: stallHealDraft, cooldown: stallCooldownDraft })
  const saveStall = () => {
    // Checked again at the moment of saving: a contradictory set is never sent.
    const check = validateStallDraft({ warn: stallWarnDraft, heal: stallHealDraft, cooldown: stallCooldownDraft })
    if (!check.ok) return
    void onSaveSettings(check.patch)
  }
  const resetStall = () => {
    setStallWarnDraft(String(stallWarnMin))
    setStallHealDraft(String(stallHealMin))
    setStallCooldownDraft(String(stallCooldownMin))
  }
  const savedCloneRoot = state.settings?.defaultCloneRoot || ''
  const savedIsoCat = state.settings?.sessionCategoryName || 'Ekko ToDo'
  const savedCharter = state.settings?.charter || ''
  const [syncingIso, setSyncingIso] = useState(false)
  const [editingProjId, setEditingProjId] = useState('')
  const [projDraft, setProjDraft] = useState(null)
  const [confirmDeleteProjId, setConfirmDeleteProjId] = useState('')
  const [askConfirm, confirmNode] = useConfirm()
  // #100: a failed model-catalog load is shown with a retry, not as an empty model list.
  const [chiefCatalogError, setChiefCatalogError] = useState('')
  const [chiefCatalogTry, setChiefCatalogTry] = useState(0)
  const [hostMemory, setHostMemory] = useState(null)
  const [hostMemOpen, setHostMemOpen] = useState(false)
  const [loadingHostMem, setLoadingHostMem] = useState(false)
  const [hostCaps, setHostCaps] = useState(null)
  const [hostCapsLoading, setHostCapsLoading] = useState(false)
  const [hostCapsError, setHostCapsError] = useState('')
  const [hostCapsTry, setHostCapsTry] = useState(0)
  const [retention, setRetention] = useState(null)
  const [retentionError, setRetentionError] = useState('')
  const [memScopeFilter, setMemScopeFilter] = useState('all')
  // #240: status filter of the memory library and the per-row review call / result (judged on the returned snapshot).
  const [memStatusFilter, setMemStatusFilter] = useState('all')
  const [memReviewing, setMemReviewing] = useState({})
  const [memReviewNotes, setMemReviewNotes] = useState({})
  const [memSearch, setMemSearch] = useState('')
  const [editingMemory, setEditingMemory] = useState(null)

  useEffect(() => { setTab(initialTab) }, [initialTab])
  useEffect(() => { setCharterDraft(state.settings?.charter || '') }, [state.settings?.charter])
  useEffect(() => { setConcurrencyDraft(Number(state.settings?.maxConcurrentBuilds) || 2) }, [state.settings?.maxConcurrentBuilds])
  useEffect(() => { setCloneRootDraft(state.settings?.defaultCloneRoot || '') }, [state.settings?.defaultCloneRoot])
  useEffect(() => { setIsoModeDraft(state.settings?.sessionIsolationMode || 'category') }, [state.settings?.sessionIsolationMode])
  useEffect(() => { setIsoCatDraft(state.settings?.sessionCategoryName || 'Ekko ToDo') }, [state.settings?.sessionCategoryName])

  const commitConcurrency = nextVal => {
    const clamped = Math.max(1, Math.min(8, Math.round(Number(nextVal) || 2)))
    setConcurrencyDraft(clamped)
    if (clamped !== Number(state.settings?.maxConcurrentBuilds)) {
      onSaveSettings({ maxConcurrentBuilds: clamped })
    }
  }

  const startEditProject = p => {
    if (editingProjId === p.id) {
      setEditingProjId('')
      setProjDraft(null)
      return
    }
    setEditingProjId(p.id)
    setProjDraft({
      id: p.id,
      name: p.name || '',
      displayName: p.displayName || '',
      avatar: p.avatar || '',
      accent: p.accent || 'blue',
      defaultBranch: p.defaultBranch || 'main',
      testCommand: p.testCommand || '',
      description: p.description || '',
    })
  }

  const saveProjectProfile = async () => {
    if (!projDraft) return
    await onUpdateProject(projDraft.id, {
      displayName: projDraft.displayName.trim(),
      avatar: projDraft.avatar,
      accent: projDraft.accent,
      defaultBranch: projDraft.defaultBranch.trim() || 'main',
      testCommand: projDraft.testCommand.trim(),
      description: projDraft.description.trim(),
    })
    setEditingProjId('')
    setProjDraft(null)
  }

  const rt = state.runtime || {}
  const liveEngines = useMemo(() => {
    const base = [
      { id: 'hermes', name: 'Hermes Agent', installed: true, version: '宿主原生' },
      ...(rt.liveEngines || []),
    ]
    const seen = new Set()
    return base
      .filter(e => { if (seen.has(e.id)) return false; seen.add(e.id); return true })
      .sort((a, b) => Number(b.installed) - Number(a.installed))
  }, [rt.liveEngines])

  const installedEngineOptions = liveEngines.filter(e => e.installed)

  const chiefAgent = useMemo(() => {
    const list = state.agents || []
    return list.find(a => a.id === state.settings?.chiefAgentId)
      || list.find(a => a.role === 'chief')
      || list[0]
      || null
  }, [state.agents, state.settings?.chiefAgentId])
  const chiefEffort = chiefEffortView(state.settings, chiefAgent?.reasoningEffort || '')
  const focusEffortCap = () => {
    const el = typeof document !== 'undefined' ? document.querySelector('[data-testid="select-chief-effort-cap"]') : null
    el?.scrollIntoView?.({ block: 'center' })
    el?.focus?.()
  }

  useEffect(() => {
    if (tab !== 'chief' || !chiefAgent?.engine) return
    let active = true
    setChiefCatalogError('')
    Promise.resolve()
      .then(() => onFetchModelCatalog?.(chiefAgent.engine, chiefCatalogTry > 0))
      .then(res => { if (active) setChiefCatalog(res || null) })
      .catch(err => { if (active) setChiefCatalogError(loadErrorText(err, '读取模型列表失败')) })
    return () => { active = false }
  }, [tab, chiefAgent?.engine, onFetchModelCatalog, chiefCatalogTry])

  const chiefCatalogModel = useMemo(() => {
    if (!chiefAgent || !chiefCatalog?.models?.length) return null
    return chiefCatalog.models.find(
      m => m.id === chiefAgent.model && (!chiefAgent.provider || !m.provider || m.provider === chiefAgent.provider),
    ) || chiefCatalog.models.find(m => m.isDefault) || null
  }, [chiefAgent, chiefCatalog])

  const pickCloneRoot = async () => {
    try {
      const picked = await ctx.ui?.selectWorkspace?.({ current: state.settings?.defaultCloneRoot || '' })
      if (picked?.workspace) onSaveSettings({ defaultCloneRoot: picked.workspace })
    } catch (err) {
      ctx.ui?.notify?.(err?.message || '目录选择器不可用', 'error')
    }
  }

  useEffect(() => {
    if (tab !== 'runtime') return
    const fetcher = onFetchHostCapabilities || (ctx?.rpc?.call ? () => ctx.rpc.call('get-host-capabilities') : null)
    if (!fetcher) return
    let active = true
    setHostCapsLoading(true)
    setHostCapsError('')
    Promise.resolve()
      .then(() => fetcher())
      .then(res => { if (active) setHostCaps(res || null) })
      .catch(err => { if (active) setHostCapsError(loadErrorText(err, '读取宿主能力失败')) })
      .finally(() => { if (active) setHostCapsLoading(false) })
    return () => { active = false }
  }, [tab, onFetchHostCapabilities, ctx, hostCapsTry])

  // C3 (#157): read-only retention status, loaded with the runtime tab.
  useEffect(() => {
    if (tab !== 'runtime' || !ctx?.rpc?.call) return
    let active = true
    setRetentionError('')
    Promise.resolve()
      .then(() => ctx.rpc.call('get-retention-status'))
      .then(res => { if (active) setRetention(res || null) })
      .catch(err => { if (active) setRetentionError(loadErrorText(err, '读取清理状态失败')) })
    return () => { active = false }
  }, [tab, ctx])

  const loadHostMemoryNow = async () => {
    setLoadingHostMem(true)
    try {
      const res = await onFetchHostMemory?.()
      setHostMemory(res || { available: false, memory: '', user: '', soul: '', entryCount: 0 })
    } finally {
      setLoadingHostMem(false)
    }
  }

  const filteredMemories = useMemo(() => {
    // Todo #98: same matching rule as search-workspace (literal substring, ASCII case-insensitive, Chinese
    // never split, multi-term AND).
    const q = normalizeSearchQuery(memSearch)
    return (state.memories || []).filter(mem => {
      if (memScopeFilter !== 'all' && mem.scope !== memScopeFilter) return false
      if (q && !matchesQuery([mem.title, mem.content], q)) return false
      return true
    })
  }, [state.memories, memScopeFilter, memSearch])
  const memStatusCounts = memoryStatusCounts(filteredMemories)
  const shownMemories = filterMemoriesByStatus(filteredMemories, memStatusFilter)

  const reviewMemory = async (mem, status) => {
    if (!onReviewMemory || memReviewing[mem.id]) return
    setMemReviewing(prev => ({ ...prev, [mem.id]: status }))
    setMemReviewNotes(prev => { const next = { ...prev }; delete next[mem.id]; return next })
    let outcome
    try {
      const next = await onReviewMemory(mem.id, status)
      outcome = memoryReviewOutcome(next, mem.id, status, mem.title)
    } catch (err) {
      outcome = { ok: false, text: `「${mem.title}」没有写入：${String(err?.message || err).slice(0, 200)}` }
    } finally {
      setMemReviewing(prev => { const next = { ...prev }; delete next[mem.id]; return next })
    }
    setMemReviewNotes(prev => ({ ...prev, [mem.id]: outcome }))
  }

  const auth = state.settings?.chiefAuthority || {}
  const workers = (state.agents || []).filter(a => a.role !== 'chief')
  const chiefFallbackCount = Math.max(0, (chiefAgent?.modelConfigs?.length || 1) - 1)

  return (
    <Tabs.Root value={tab} onValueChange={setTab} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <Tabs.List className="ot-tabs-list">
        <Tabs.Trigger value="projects" className="ot-tabs-trigger" data-testid="settings-tab-projects">项目仓库</Tabs.Trigger>
        {!onOpenAgents && <Tabs.Trigger value="agents" className="ot-tabs-trigger" data-testid="settings-tab-agents">Agent 管理</Tabs.Trigger>}
        <Tabs.Trigger value="chief" className="ot-tabs-trigger" data-testid="settings-tab-chief">总管与章程</Tabs.Trigger>
        <Tabs.Trigger value="runtime" className="ot-tabs-trigger" data-testid="settings-tab-runtime">运行环境</Tabs.Trigger>
      </Tabs.List>

      {/* ===== TAB 1: PROJECTS & GITHUB ===== */}
      <Tabs.Content value="projects" className="ot-dialog-body">
        <GithubAuthCard
          compact
          status={rt.githubCli}
          onRefreshStatus={onRefreshGithubAuth}
          onStartDeviceLogin={onStartGithubDevice}
          onSaveToken={onSaveGithubToken}
          onLogout={onLogoutGithub}
        />

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 'var(--ot-fs-sm)', color: 'var(--ot-text-2)' }}>
            共 {state.projects.length} 个项目
          </span>
          <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end', maxWidth: '100%' }}>
            <button
              type="button"
              className="ot-btn ot-btn--primary"
              onClick={() => onAddProject('github')}
              data-testid="btn-settings-import-github"
            >
              <GithubLogo size={14} weight="bold" />
              <span>从 GitHub 导入</span>
            </button>
            <button
              type="button"
              className="ot-btn"
              onClick={() => onAddProject('local')}
              data-testid="btn-settings-add-project"
            >
              <Plus size={13} />
              <span>添加本地项目</span>
            </button>
          </div>
        </div>

        {state.projects.length === 0 ? (
          <div className="ot-setting-card" style={{ alignItems: 'center', textAlign: 'center', padding: '26px 18px' }}>
            <FolderOpen size={22} style={{ color: 'var(--ot-muted)' }} />
            <div style={{ fontSize: 'var(--ot-fs-sm)', fontWeight: 500 }}>尚未关联项目</div>
            <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-text-2)', maxWidth: 380 }}>
              可导入 GitHub 或关联本地仓库；非开发任务可直接使用。
            </div>
          </div>
        ) : (
          state.projects.map(p => {
            const label = getProjectLabel(p)
            const isEditing = editingProjId === p.id && projDraft
            const confirmDel = confirmDeleteProjId === p.id
            return (
              <div key={p.id} className="ot-setting-card" data-testid={`settings-project-${p.id}`}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0, flexWrap: 'wrap' }}>
                    <ProjectAvatar project={p} size={26} />
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 'var(--ot-fs-sm)' }}>{label}</strong>
                        {p.displayName && p.displayName !== p.name && (
                          <span className="ot-pill-mono" title="原始仓库名称">{p.name}</span>
                        )}
                        {p.githubRepo && (
                          <span className="ot-gh-badge">
                            <GithubLogo size={11} />
                            <span>{p.githubRepo}</span>
                            {p.isPrivate && <LockSimple size={10} />}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ fontFamily: 'var(--ot-mono)', fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>{p.defaultBranch}</span>
                    <button
                      type="button"
                      className={`ot-btn ot-btn--sm ${isEditing ? 'ot-btn--primary' : ''}`}
                      style={{ height: 26, padding: '0 8px', fontSize: 'var(--ot-fs-xs)' }}
                      onClick={() => startEditProject(p)}
                      data-testid={`btn-edit-project-${p.id}`}
                    >
                      {isEditing ? <CaretUp size={12} /> : <PencilSimple size={12} />}
                      <span>{isEditing ? '收起' : '编辑别称/头像'}</span>
                    </button>
                    {confirmDel ? (
                      <div style={{ display: 'inline-flex', gap: 4 }}>
                        <button
                          type="button"
                          className="ot-btn ot-btn--sm ot-btn--danger"
                          style={{ height: 26, padding: '0 8px', fontSize: 'var(--ot-fs-xs)' }}
                          onClick={() => { setConfirmDeleteProjId(''); onDeleteProject(p.id) }}
                          title="同时删除该项目的任务和定时，并停止正在运行的构建；仓库里的分支不动"
                        >
                          确认移除（含任务与定时）
                        </button>
                        <button
                          type="button"
                          className="ot-btn ot-btn--sm"
                          style={{ height: 26, padding: '0 7px', fontSize: 'var(--ot-fs-xs)' }}
                          onClick={() => setConfirmDeleteProjId('')}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="ot-icon-btn"
                        title="移除项目（不删除磁盘文件）"
                        onClick={() => setConfirmDeleteProjId(p.id)}
                      >
                        <Trash size={14} />
                      </button>
                    )}
                  </div>
                </div>

                {isEditing && (
                  <div className="ot-agent-editor" data-testid={`project-editor-${p.id}`}>
                    <AvatarPicker
                      mode="project"
                      compact
                      value={projDraft.avatar}
                      accent={projDraft.accent}
                      monogram={getProjectMonogram({ displayName: projDraft.displayName, name: projDraft.name })}
                      onChange={val => setProjDraft({ ...projDraft, avatar: val })}
                      onAccentChange={acc => setProjDraft({ ...projDraft, accent: acc })}
                    />
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 140px', gap: 8 }}>
                      <label className="ot-field-label">
                        <span>显示别称（如：星海官网，留空显示原仓库名）</span>
                        <input
                          className="ot-input ot-input--sm"
                          value={projDraft.displayName}
                          onChange={e => setProjDraft({ ...projDraft, displayName: e.target.value })}
                          placeholder={`例如：${p.name} 的中文别称`}
                          data-testid={`input-project-alias-${p.id}`}
                        />
                      </label>
                      <label className="ot-field-label">
                        <span>默认分支</span>
                        <input
                          className="ot-input ot-input--sm"
                          value={projDraft.defaultBranch}
                          onChange={e => setProjDraft({ ...projDraft, defaultBranch: e.target.value })}
                        />
                      </label>
                    </div>
                    <label className="ot-field-label">
                      <span>验收命令（可选，构建后运行）</span>
                      <input
                        className="ot-input ot-input--sm"
                        value={projDraft.testCommand}
                        onChange={e => setProjDraft({ ...projDraft, testCommand: e.target.value })}
                        placeholder="例如：npm test"
                      />
                    </label>
                    <label className="ot-field-label">
                      <span>项目简介（可选）</span>
                      <input
                        className="ot-input ot-input--sm"
                        value={projDraft.description}
                        onChange={e => setProjDraft({ ...projDraft, description: e.target.value })}
                        placeholder="一句话说明项目定位"
                      />
                    </label>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                      <button type="button" className="ot-btn ot-btn--sm" onClick={() => { setEditingProjId(''); setProjDraft(null) }}>取消</button>
                      <button
                        type="button"
                        className="ot-btn ot-btn--sm ot-btn--primary"
                        disabled={busy}
                        onClick={saveProjectProfile}
                        data-testid={`btn-save-project-${p.id}`}
                      >
                        <Check size={12} />
                        <span>保存项目信息</span>
                      </button>
                    </div>
                  </div>
                )}

                <div style={{ fontFamily: 'var(--ot-mono)', fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-text-2)', wordBreak: 'break-all' }}>
                  本地目录：{p.repoPath}
                </div>
                {p.testCommand && !isEditing && (
                  <div style={{ fontFamily: 'var(--ot-mono)', fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>
                    自动验收：{p.testCommand}
                  </div>
                )}

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, paddingTop: 4 }}>
                  <label className="ot-field-label">
                    <span>默认执行 Agent</span>
                    <select
                      className="ot-input ot-input--sm"
                      disabled={busy}
                      value={p.ownerAgentId || ''}
                      onChange={e => onUpdateProject(p.id, { ownerAgentId: e.target.value })}
                    >
                      {workers.map(a => (
                        <option key={a.id} value={a.id}>{a.name} · {getAgentRoleLabel(a)} ({ENGINE_LABEL[a.engine] || a.engine})</option>
                      ))}
                    </select>
                  </label>
                  <label className="ot-field-label">
                    <span>默认审查 Agent</span>
                    <select
                      className="ot-input ot-input--sm"
                      disabled={busy}
                      value={p.reviewerAgentId || ''}
                      onChange={e => onUpdateProject(p.id, { reviewerAgentId: e.target.value })}
                    >
                      <option value="">自动跨引擎挑选</option>
                      {workers.map(a => (
                        <option key={a.id} value={a.id}>{a.name} · {getAgentRoleLabel(a)} ({ENGINE_LABEL[a.engine] || a.engine})</option>
                      ))}
                    </select>
                  </label>
                </div>

                {[
                  ['autoDispatch', '允许总管自动派工'],
                  ['autoAnswerRoutine', '允许总管代答待确认问题'],
                  ['autoMergeAfterReview', '审查与验收通过后允许总管合并'],
                ].map(([field, txt]) => (
                  <div key={field} className="ot-setting-row">
                    <span>{txt}</span>
                    <Switch.Root
                      className="ot-switch"
                      disabled={busy}
                      checked={Boolean(p.autopilot[field])}
                      onCheckedChange={checked => onUpdateProject(p.id, { autopilot: { ...p.autopilot, [field]: checked } })}
                    >
                      <Switch.Thumb className="ot-switch-thumb" />
                    </Switch.Root>
                  </div>
                ))}

                <div className="ot-setting-row" style={{ color: 'var(--ot-text-2)' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <LockSimple size={13} />
                    <span>部署任务永久人工确认</span>
                  </span>
                  <span style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>已锁定</span>
                </div>
              </div>
            )
          })
        )}
      </Tabs.Content>

      {/* ===== TAB 2: MASTER-DETAIL ENGINEERING AGENT MANAGER ===== */}
      <Tabs.Content value="agents" className="ot-dialog-body" style={{ paddingTop: 12 }}>
        {onOpenAgents ? (
          <div className="ot-setting-card ot-agents-moved" data-testid="settings-agents-moved">
            <strong>Agent 配置已移到独立页面</strong>
            <span>空间更大，列表和编辑区并排显示。左侧栏「Agent」也能进入。</span>
            <button type="button" className="ot-btn ot-btn--indigo" onClick={() => onOpenAgents()} data-testid="btn-settings-open-agents">
              打开 Agent 配置
            </button>
          </div>
        ) : (
        <AgentManager
          ctx={ctx}
          state={state}
          liveEngines={liveEngines}
          installedEngineOptions={installedEngineOptions}
          busy={busy}
          onSaveAgent={onSaveAgent}
          onDeleteAgent={onDeleteAgent}
          onClearCooldowns={onClearAgentCooldowns}
          onFetchModelCatalog={onFetchModelCatalog}
          onAskChiefCreateAgent={onAskChiefCreateAgent}
        />
        )}
      </Tabs.Content>

      {/* ===== TAB 3: CHIEF, CHARTER, AUTHORITY & MEMORY ===== */}
      <Tabs.Content value="chief" className="ot-dialog-body">
        {chiefAgent && (
          <div className="ot-setting-card">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                <AgentAvatar agent={chiefAgent} size={22} />
                <strong style={{ fontSize: 'var(--ot-fs-sm)' }}>大总管核心模型与思考等级</strong>
                <span className={chiefFallbackCount > 0 ? 'ot-fb-count' : 'ot-pill-soft'} data-testid="chief-fallback-badge">
                  <ArrowsLeftRight size={10} />
                  <span>{chiefFallbackCount > 0 ? `已配 ${chiefFallbackCount} 套备选` : '未配备选'}</span>
                </span>
              </div>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <select
                  className="ot-input ot-input--sm"
                  style={{ width: 180 }}
                  value={chiefAgent.id}
                  onChange={e => onQuickConfigureChief({ chiefAgentId: e.target.value })}
                >
                  {state.agents.map(a => (
                    <option key={a.id} value={a.id}>{a.name} ({ENGINE_LABEL[a.engine] || a.engine})</option>
                  ))}
                </select>
                <button type="button" className="ot-btn ot-btn--sm" onClick={() => setTab('agents')}>
                  配主备链
                </button>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8, alignItems: 'end' }}>
              <label className="ot-field-label">
                <span>总管首选模型</span>
                <select
                  className="ot-input ot-input--sm"
                  value={chiefAgent.model ? `${chiefAgent.provider || ''}::${chiefAgent.model}` : ''}
                  onChange={e => {
                    const val = e.target.value
                    if (!val) { onQuickConfigureChief({ provider: '', model: '', customModel: false }); return }
                    const sep = val.indexOf('::')
                    onQuickConfigureChief({
                      provider: sep >= 0 ? val.slice(0, sep) : '',
                      model: sep >= 0 ? val.slice(sep + 2) : val,
                      customModel: false,
                    })
                  }}
                >
                  <option value="">
                    使用引擎默认{chiefCatalog?.defaultModel ? `（${formatModelShort(chiefCatalog.defaultModel)}）` : ''}
                  </option>
                  {(chiefCatalog?.models || []).slice(0, 100).map(m => (
                    <option key={`${m.provider || ''}::${m.id}`} value={`${m.provider || ''}::${m.id}`}>
                      {m.providerLabel && m.providerLabel !== chiefAgent.engine ? `[${m.providerLabel}] ` : ''}{m.name || m.id}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="ot-btn ot-btn--sm"
                data-testid="btn-chief-native-model"
                onClick={async () => {
                  if (typeof ctx.ui?.selectModel !== 'function') {
                    ctx.ui?.notify?.('模型选择器不可用', 'error')
                    return
                  }
                  const picked = await Promise.resolve()
                    .then(() => ctx.ui.selectModel({
                      current: chiefAgent.model ? { provider: chiefAgent.provider || '', model: chiefAgent.model } : undefined,
                    }))
                    .catch(err => { ctx.ui?.notify?.(loadErrorText(err, '打开模型选择器失败'), 'error'); return null })
                  if (picked) {
                    onQuickConfigureChief({
                      provider: picked.provider || '',
                      model: picked.model || '',
                      apiMode: picked.apiMode || '',
                      customModel: false,
                      mode: 'scoped',
                    })
                  }
                }}
              >
                <Sliders size={12} />
                <span>原生选型</span>
              </button>
            </div>
            <LoadError
              message={chiefCatalogError}
              onRetry={() => setChiefCatalogTry(n => n + 1)}
              className="ot-field-label"
              testId="chief-catalog-error"
            />

            <ReasoningSlider
              compact
              value={chiefAgent.reasoningEffort || ''}
              supportedEfforts={chiefCatalogModel?.reasoningEfforts || []}
              testId="settings-chief-effort-slider"
              onChange={nextEffort => onQuickConfigureChief({ reasoningEffort: nextEffort })}
            />
            <div className={`ot-effort-effective ${chiefEffort.limited ? 'is-limited' : ''}`} data-testid="chief-effort-effective">
              <strong>已选：{effortLabel(chiefEffort.requested)} · {chiefEffort.text}</strong>
              {chiefEffort.limited && (
                <span>
                  {chiefEffort.reason}
                  <button type="button" className="ot-link-btn" onClick={focusEffortCap} data-testid="link-chief-effort-cap">
                    去改思考上限
                  </button>
                </span>
              )}
            </div>
            <div className="ot-chief-compat-note" data-testid="chief-engine-compat-note">
              <ShieldCheck size={13} weight="duotone" style={{ color: 'var(--ot-auto-fg)', flexShrink: 0 }} />
              <span>{chiefEngineCompatLine(chiefAgent.engine)}</span>
            </div>
            <EffectNote id="chiefModel" />
          </div>
        )}

        {/* Chief Strict Orchestration Boundary */}
        <div className="ot-setting-card" data-testid="chief-strict-orchestration-card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                <LockSimple size={15} weight="duotone" style={{ color: 'var(--ot-dot-confirm)' }} />
                <strong style={{ fontSize: 'var(--ot-fs-sm)' }}>总管不直接改代码</strong>
              </div>
              <FieldHint text={CHIEF_STRICT_HINT} tip={CHIEF_STRICT_TIP} tipTestId="tip-chief-strict" testId="chief-strict-hint" />
            </div>
            <Switch.Root
              className="ot-switch"
              checked={state.settings?.chiefStrictOrchestration !== false}
              onCheckedChange={checked => onSaveSettings({ chiefStrictOrchestration: checked })}
              data-testid="switch-chief-strict-orchestration"
            >
              <Switch.Thumb className="ot-switch-thumb" />
            </Switch.Root>
          </div>
          {state.settings?.chiefStrictOrchestration !== false && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 8 }} data-testid="chief-guard-limits">
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-text-2)' }}>
                思考上限
                <select
                  className="ot-input ot-input--sm"
                  style={{ width: 'auto' }}
                  value={state.settings?.chiefEffortCap ?? 'medium'}
                  onChange={e => onSaveSettings({ chiefEffortCap: e.target.value })}
                  data-testid="select-chief-effort-cap"
                >
                  {EFFORT_CAP_OPTIONS.map(([value, label]) => <option key={value || 'none'} value={value}>{label}</option>)}
                </select>
              </label>
              <span style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-text-2)', alignSelf: 'center' }} data-testid="chief-effort-cap-effective">
                总管已选「{effortLabel(chiefEffort.requested)}」，{chiefEffort.text}
              </span>
            </div>
          )}
          <EffectNote id="chiefStrict" />
        </div>

        {/* Standing Charter */}
        <div className="ot-setting-card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <Scroll size={15} weight="duotone" />
              <strong style={{ fontSize: 'var(--ot-fs-sm)' }}>总管章程</strong>
            </div>
            <DraftActions
              id="charter"
              dirty={charterDraft !== savedCharter}
              onSave={() => onQuickConfigureChief({ charter: charterDraft })}
              onReset={() => setCharterDraft(savedCharter)}
            />
          </div>
          <textarea
            className="ot-input ot-textarea-v"
            rows={3}
            placeholder="填写团队规则、分工偏好或发布纪律（可选）"
            value={charterDraft}
            onChange={e => setCharterDraft(e.target.value)}
            data-testid="input-chief-charter"
          />
          <EffectNote id="charter" />
        </div>

        {/* Chief Super-Admin Authority Matrix */}
        <div className="ot-setting-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <ShieldCheck size={15} weight="duotone" />
            <strong style={{ fontSize: 'var(--ot-fs-sm)' }}>总管权限</strong>
          </div>
          <div className="ot-auth-matrix-grid">
            {[
              ['canConfigureAgents', '管理 Agent', '增删改成员配置'],
              ['canSwitchModels', '切换模型与思考等级', '按需调整模型档位'],
              ['canManageMemories', '读写持久记忆', '记录规范与偏好'],
              ['canManageProjects', '管理项目与策略', '导入仓库与设置'],
              ['canAdjustConcurrency', '调整并发上限', '1–8 槽并发控制'],
              ['injectHostMemory', '参考宿主记忆', '只读同步偏好'],
            ].map(([key, title, desc]) => (
              <div key={key} className="ot-auth-matrix-cell">
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 'var(--ot-fs-xs)', fontWeight: 500 }}>{title}</div>
                  <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>{desc}</div>
                </div>
                <Switch.Root
                  className="ot-switch"
                  checked={auth[key] !== false}
                  onCheckedChange={checked => onQuickConfigureChief({ chiefAuthority: { [key]: checked } })}
                >
                  <Switch.Thumb className="ot-switch-thumb" />
                </Switch.Root>
              </div>
            ))}
          </div>
          <EffectNote id="chiefAuthority" />
        </div>

        {/* Structured Persistent Memory Store */}
        <div className="ot-setting-card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <BookmarkSimple size={15} weight="duotone" />
              <strong style={{ fontSize: 'var(--ot-fs-sm)' }}>持久记忆库（{(state.memories || []).length} 条）</strong>
              {recentIds.length > 0 && (
                <button
                  type="button"
                  className="ot-mem-updated-badge"
                  title="最近 10 分钟有记忆被总管或其他窗口新增 / 修改，点击清除提示"
                  onClick={() => { memBadgeSeenRef.current = false; onClearMemoryBadge?.() }}
                  data-testid="memory-updated-badge"
                >
                  记忆已更新
                </button>
              )}
            </div>
            <button
              type="button"
              className="ot-btn ot-btn--primary ot-btn--sm"
              data-testid="btn-add-memory"
              onClick={() => setEditingMemory({ ...BLANK_MEMORY })}
            >
              <Plus size={12} />
              <span>新增记忆</span>
            </button>
          </div>

          <div className="ot-mem-filter-row" data-testid="memory-status-filter">
            <div className="ot-seg" role="group" aria-label="按审核状态筛选">
              {MEMORY_STATUS_FILTERS.map(([st, lbl]) => (
                <button
                  key={st}
                  type="button"
                  className={`ot-seg-btn ${memStatusFilter === st ? 'is-active' : ''}`}
                  aria-pressed={memStatusFilter === st}
                  data-testid={`memory-status-filter-${st}`}
                  onClick={() => setMemStatusFilter(st)}
                >
                  {lbl} {memStatusCounts[st]}
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <div className="ot-seg">
              {[
                ['all', '全部'],
                ['chief', '总管全局'],
                ['project', '项目专属'],
                ['agent', 'Agent 专属'],
              ].map(([sc, lbl]) => (
                <button
                  key={sc}
                  type="button"
                  className={`ot-seg-btn ${memScopeFilter === sc ? 'is-active' : ''}`}
                  onClick={() => setMemScopeFilter(sc)}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <div style={{ position: 'relative', flex: 1, minWidth: 160 }}>
              <MagnifyingGlass size={13} style={{ position: 'absolute', left: 9, top: 8, color: 'var(--ot-muted)' }} />
              <input
                className="ot-input ot-input--sm"
                style={{ paddingLeft: 28 }}
                placeholder="搜索记忆标题或正文（支持中文片段、多词）..."
                value={memSearch}
                onChange={e => setMemSearch(e.target.value)}
                data-testid="input-memory-search"
              />
            </div>
          </div>

          {editingMemory && (
            <div className="ot-agent-editor" data-testid="memory-editor-form">
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                <label className="ot-field-label">
                  <span>作用域</span>
                  <select
                    className="ot-input ot-input--sm"
                    value={editingMemory.scope}
                    onChange={e => setEditingMemory({ ...editingMemory, scope: e.target.value, scopeId: '' })}
                  >
                    {Object.entries(MEMORY_SCOPE_LABEL).map(([k, lbl]) => <option key={k} value={k}>{lbl}</option>)}
                  </select>
                </label>
                <label className="ot-field-label">
                  <span>分类</span>
                  <select
                    className="ot-input ot-input--sm"
                    value={editingMemory.category}
                    onChange={e => setEditingMemory({ ...editingMemory, category: e.target.value })}
                  >
                    {Object.entries(MEMORY_CATEGORY_LABEL).map(([k, lbl]) => <option key={k} value={k}>{lbl}</option>)}
                  </select>
                </label>
                {editingMemory.scope === 'project' ? (
                  <label className="ot-field-label">
                    <span>归属项目</span>
                    <select
                      className="ot-input ot-input--sm"
                      value={editingMemory.scopeId}
                      onChange={e => setEditingMemory({ ...editingMemory, scopeId: e.target.value })}
                    >
                      <option value="">所有项目</option>
                      {state.projects.map(p => <option key={p.id} value={p.id}>{getProjectLabel(p)}</option>)}
                    </select>
                  </label>
                ) : editingMemory.scope === 'agent' ? (
                  <label className="ot-field-label">
                    <span>归属 Agent</span>
                    <select
                      className="ot-input ot-input--sm"
                      value={editingMemory.scopeId}
                      onChange={e => setEditingMemory({ ...editingMemory, scopeId: e.target.value })}
                    >
                      <option value="">请选择 Agent</option>
                      {state.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  </label>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'flex-end', paddingBottom: 4 }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--ot-fs-xs)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={Boolean(editingMemory.pinned)}
                        onChange={e => setEditingMemory({ ...editingMemory, pinned: e.target.checked })}
                      />
                      <span>置顶优先注入</span>
                    </label>
                  </div>
                )}
              </div>

              <input
                className="ot-input"
                placeholder="记忆标题"
                value={editingMemory.title}
                onChange={e => setEditingMemory({ ...editingMemory, title: e.target.value })}
                data-testid="input-memory-title"
              />
              <textarea
                className="ot-input"
                rows={3}
                placeholder="需要长期记住的规则或偏好..."
                value={editingMemory.content}
                onChange={e => setEditingMemory({ ...editingMemory, content: e.target.value })}
                data-testid="input-memory-content"
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                <button type="button" className="ot-btn ot-btn--sm" onClick={() => setEditingMemory(null)}>取消</button>
                <button
                  type="button"
                  className="ot-btn ot-btn--sm ot-btn--primary"
                  disabled={!editingMemory.title.trim() || !editingMemory.content.trim() || busy}
                  data-testid="btn-save-memory"
                  onClick={() => { onSaveMemory(editingMemory); setEditingMemory(null) }}
                >
                  保存记忆
                </button>
              </div>
            </div>
          )}

          {Object.entries(memReviewNotes).filter(([id]) => !shownMemories.some(m => m.id === id)).map(([id, note]) => (
            <div key={id} className={`ot-mem-review-msg ${note.ok ? 'is-ok' : 'is-error'}`} role={note.ok ? 'status' : 'alert'} data-testid={`memory-review-msg-${id}`}>
              {note.text}
            </div>
          ))}
          {shownMemories.length === 0 ? (
            <div style={{ padding: '12px 0', textAlign: 'center', fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }} data-testid="memory-list-empty">
              {memStatusFilter === 'pending' ? '没有待审记忆' : memStatusFilter === 'rejected' ? '没有已驳回的记忆' : '暂无记忆'}
            </div>
          ) : (
            shownMemories.map(mem => (
              <div key={mem.id} className={`ot-mem-item ${mem.enabled ? '' : 'is-disabled'} is-${memoryStatusOf(mem)}`} data-testid={`memory-row-${mem.id}`} data-status={memoryStatusOf(mem)}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    {mem.pinned && <PushPin size={12} weight="fill" style={{ color: 'var(--ot-dot-confirm)' }} />}
                    <strong style={{ fontSize: 'var(--ot-fs-sm)' }}>{mem.title}</strong>
                    <span className="ot-pill-soft">{MEMORY_SCOPE_LABEL[mem.scope] || mem.scope}</span>
                    <span className="ot-pill-soft">{MEMORY_CATEGORY_LABEL[mem.category] || mem.category}</span>
                    {mem.source === 'chief' && <span className="ot-pill-mono">总管沉淀</span>}
                    {recentIdSet.has(mem.id) && <span className="ot-mem-updated-tag" data-testid={`memory-updated-${mem.id}`}>刚更新</span>}
                    {MEMORY_STATUS_BADGE[memoryStatusOf(mem)] && (
                      <span className={`ot-mem-status ot-mem-status--${memoryStatusOf(mem)}`} data-testid={`memory-status-${mem.id}`}>{MEMORY_STATUS_BADGE[memoryStatusOf(mem)]}</span>
                    )}
                  </div>
                  <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-text-2)', marginTop: 3, whiteSpace: 'pre-wrap' }}>
                    {mem.content}
                  </div>
                  {memoryStatusOf(mem) !== 'approved' && (
                    <div className="ot-mem-status-note" data-testid={`memory-status-note-${mem.id}`}>{memoryStatusNote(mem, state.todos)}</div>
                  )}
                  {memoryStatusOf(mem) === 'pending' && onReviewMemory && (
                    <div className="ot-mem-review">
                      <button
                        type="button"
                        className="ot-btn ot-btn--primary ot-btn--sm"
                        disabled={Boolean(memReviewing[mem.id])}
                        data-testid={`btn-approve-memory-${mem.id}`}
                        onClick={() => reviewMemory(mem, 'approved')}
                      >
                        {memReviewing[mem.id] === 'approved' ? '批准中…' : '批准'}
                      </button>
                      <button
                        type="button"
                        className="ot-btn ot-btn--sm"
                        disabled={Boolean(memReviewing[mem.id])}
                        data-testid={`btn-reject-memory-${mem.id}`}
                        onClick={() => reviewMemory(mem, 'rejected')}
                      >
                        {memReviewing[mem.id] === 'rejected' ? '驳回中…' : '驳回'}
                      </button>
                    </div>
                  )}
                  {memReviewNotes[mem.id] && (
                    <div className={`ot-mem-review-msg ${memReviewNotes[mem.id].ok ? 'is-ok' : 'is-error'}`} role={memReviewNotes[mem.id].ok ? 'status' : 'alert'} data-testid={`memory-review-msg-${mem.id}`}>
                      {memReviewNotes[mem.id].text}
                    </div>
                  )}
                </div>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                  <button
                    type="button"
                    className={`ot-icon-btn ${mem.pinned ? 'is-active' : ''}`}
                    title={mem.pinned ? '取消置顶' : '置顶优先注入'}
                    onClick={() => onSaveMemory({ ...mem, pinned: !mem.pinned })}
                  >
                    <PushPin size={12} weight={mem.pinned ? 'fill' : 'regular'} />
                  </button>
                  <Switch.Root
                    className="ot-switch"
                    checked={mem.enabled}
                    onCheckedChange={checked => onSaveMemory({ ...mem, enabled: checked })}
                  >
                    <Switch.Thumb className="ot-switch-thumb" />
                  </Switch.Root>
                  <button
                    type="button"
                    className="ot-icon-btn"
                    title="编辑记忆"
                    onClick={() => setEditingMemory({ ...mem })}
                  >
                    <PencilSimple size={12} />
                  </button>
                  <button
                    type="button"
                    className="ot-icon-btn"
                    title="删除记忆"
                    data-testid={`btn-delete-memory-${mem.id}`}
                    onClick={() => askConfirm(dangerCopy('memory', mem), () => onDeleteMemory(mem.id))}
                  >
                    <Trash size={12} />
                  </button>
                </div>
              </div>
            ))
          )}

          <Collapsible.Root
            open={hostMemOpen}
            onOpenChange={v => { setHostMemOpen(v); if (v && !hostMemory) void loadHostMemoryNow() }}
            style={{ borderTop: '1px solid var(--ot-border-soft)', paddingTop: 10 }}
          >
            <Collapsible.Trigger asChild>
              <button type="button" className="ot-thinking-trigger" style={{ padding: '4px 2px' }}>
                <span className="ot-thinking-left">
                  <DownloadSimple size={13} />
                  <span>宿主 Hermes 记忆桥接参考（只读）</span>
                  {hostMemory?.available && <span className="ot-thinking-meta">共 {hostMemory.entryCount} 条</span>}
                </span>
                {hostMemOpen ? <CaretDown size={12} /> : <CaretRight size={12} />}
              </button>
            </Collapsible.Trigger>
            <Collapsible.Content style={{ paddingTop: 8 }}>
              {loadingHostMem ? (
                <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>正在读取宿主记忆摘要...</div>
              ) : !hostMemory?.available ? (
                <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>仅使用本插件记忆库</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <pre className="ot-pre" style={{ maxHeight: 160, overflowY: 'auto', fontSize: 'var(--ot-fs-xs)' }}>
                    {hostMemory.memory ? hostMemory.memory.slice(0, 1600) : '（宿主记忆为空）'}
                  </pre>
                  {hostMemory.memory && (
                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="ot-btn ot-btn--sm"
                        onClick={() => onSaveMemory({
                          scope: 'chief',
                          scopeId: '',
                          category: 'preference',
                          title: '宿主核心记忆摘录',
                          content: hostMemory.memory.slice(0, 1200),
                          pinned: false,
                          enabled: true,
                          source: 'host-import',
                        })}
                      >
                        <DownloadSimple size={12} />
                        <span>摘录导入到总管记忆库</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </Collapsible.Content>
          </Collapsible.Root>
        </div>
      </Tabs.Content>

      {/* ===== TAB 4: RUNTIME & CONCURRENCY ===== */}
      <Tabs.Content value="runtime" className="ot-dialog-body">
        <div className="ot-setting-card" data-testid="concurrency-card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div>
              <div style={{ fontSize: 'var(--ot-fs-sm)', fontWeight: 600 }}>最大并发任务数</div>
              <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>
                同时运行的工作树数量上限
              </div>
              <EffectNote id="concurrency" />
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                className="ot-icon-btn"
                style={{ border: '1px solid var(--ot-border)' }}
                disabled={concurrencyDraft <= 1}
                onClick={() => commitConcurrency(concurrencyDraft - 1)}
                aria-label="减少并发槽位"
                data-testid="btn-concurrency-dec"
              >
                <Minus size={12} />
              </button>
              <span className="ot-effort-pill ot-effort-pill--balanced" data-testid="concurrency-value-badge">
                {concurrencyDraft} 槽并行
              </span>
              <button
                type="button"
                className="ot-icon-btn"
                style={{ border: '1px solid var(--ot-border)' }}
                disabled={concurrencyDraft >= 8}
                onClick={() => commitConcurrency(concurrencyDraft + 1)}
                aria-label="增加并发槽位"
                data-testid="btn-concurrency-inc"
              >
                <Plus size={12} />
              </button>
            </div>
          </div>
          <div style={{ padding: '10px 0 2px' }}>
            <div style={{ padding: '0 calc(100% / 16)' }}>
              <Slider.Root
                className="ot-slider-root"
                min={1}
                max={8}
                step={1}
                value={[concurrencyDraft]}
                onValueChange={vals => {
                  const n = vals?.[0]
                  if (n) setConcurrencyDraft(n)
                }}
                onValueCommit={vals => {
                  const n = vals?.[0]
                  if (n) commitConcurrency(n)
                }}
                aria-label="最大并发构建槽位"
                data-testid="slider-max-concurrency"
              >
                <Slider.Track className="ot-slider-track">
                  <Slider.Range className="ot-slider-range" />
                </Slider.Track>
                <Slider.Thumb className="ot-slider-thumb" />
              </Slider.Root>
            </div>
            <div className="ot-concurrency-ticks">
              {[1, 2, 3, 4, 5, 6, 7, 8].map(n => (
                <button
                  key={n}
                  type="button"
                  className={`ot-concurrency-tick ${concurrencyDraft === n ? 'is-active' : ''}`}
                  onClick={() => commitConcurrency(n)}
                  data-testid={`btn-concurrency-${n}`}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>

          <div className="ot-setting-row" style={{ alignItems: 'flex-end', flexWrap: 'wrap', paddingTop: 12 }}>
            <label className="ot-field-label" style={{ flex: 1, minWidth: 220 }}>
              <span style={{ fontSize: 'var(--ot-fs-sm)', fontWeight: 600, color: 'var(--ot-text)' }}>默认 GitHub 克隆根目录</span>
              <input
                className="ot-input ot-input--sm"
                placeholder="例如：/path/to/projects"
                value={cloneRootDraft}
                onChange={e => setCloneRootDraft(e.target.value)}
                data-testid="input-clone-root"
                onKeyDown={e => {
                  if (isImeComposingEvent(e)) return
                  if (e.key === 'Enter') {
                    onSaveSettings({ defaultCloneRoot: cloneRootDraft.trim() })
                  }
                }}
              />
            </label>
            <button type="button" className="ot-btn ot-btn--sm" onClick={pickCloneRoot}>
              <FolderOpen size={13} />
              <span>选择目录</span>
            </button>
            <DraftActions
              id="clone-root"
              dirty={cloneRootDraft.trim() !== savedCloneRoot}
              onSave={() => onSaveSettings({ defaultCloneRoot: cloneRootDraft.trim() })}
              onReset={() => setCloneRootDraft(savedCloneRoot)}
            />
          </div>
          <EffectNote id="cloneRoot" />
        </div>

        <div className="ot-setting-card" data-testid="session-isolation-card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div>
              <div style={{ fontSize: 'var(--ot-fs-sm)', fontWeight: 600 }}>会话归类</div>
              <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>
                切换即生效，历史会话后台整理
              </div>
            </div>
            {onSyncSessionIsolation && (
              <button
                type="button"
                className="ot-btn ot-btn--sm"
                disabled={syncingIso || Boolean(rt.isolationSync?.running)}
                onClick={async () => {
                  setSyncingIso(true)
                  try { await onSyncSessionIsolation() } finally { setSyncingIso(false) }
                }}
                data-testid="btn-sync-session-isolation"
              >
                {syncingIso || rt.isolationSync?.running ? (
                  <CircleNotch size={12} className="ot-spin" />
                ) : (
                  <Check size={12} />
                )}
                <span>
                  {rt.isolationSync?.running
                    ? `整理中 (${rt.isolationSync.done}/${rt.isolationSync.total})`
                    : '整理历史会话'}
                </span>
              </button>
            )}
          </div>

          <div className="ot-iso-mode-grid">
            {[
              {
                id: 'category',
                title: '归入独立分类',
                desc: '放入单独分类，不与日常对话混杂',
              },
              {
                id: 'hidden',
                title: '主列表隐藏',
                desc: '仅插件内可见，不占主会话列表',
              },
              {
                id: 'default',
                title: '默认列表',
                desc: '显示在 Web-UI 默认列表中',
              },
            ].map(opt => {
              const active = isoModeDraft === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`ot-iso-mode-card ${active ? 'is-active' : ''}`}
                  onClick={() => {
                    if (isoModeDraft === opt.id) return
                    setIsoModeDraft(opt.id)
                    void onSaveSettings({
                      sessionIsolationMode: opt.id,
                      sessionCategoryName: isoCatDraft.trim() || 'Ekko ToDo',
                    })
                  }}
                  data-testid={`btn-iso-mode-${opt.id}`}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <strong style={{ fontSize: 'var(--ot-fs-sm)' }}>{opt.title}</strong>
                    {active && <span className="ot-pill-soft">当前</span>}
                  </div>
                  <span style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-text-2)' }}>{opt.desc}</span>
                </button>
              )
            })}
          </div>

          {rt.isolationSync?.running ? (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-auto-fg)' }} data-testid="iso-bg-status">
              <CircleNotch size={12} className="ot-spin" />
              <span>整理中（{rt.isolationSync.done}/{rt.isolationSync.total}）…</span>
            </div>
          ) : rt.isolationSync?.lastFinishedAt > 0 && rt.isolationSync?.total > 0 ? (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-done-fg)' }} data-testid="iso-bg-status">
              <Check size={12} weight="bold" />
              <span>
                已整理 {rt.isolationSync.done}/{rt.isolationSync.total} 个会话
              </span>
            </div>
          ) : null}

          {isoModeDraft !== 'default' && (
            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
              <label className="ot-field-label" style={{ flex: 1, minWidth: 200 }}>
                <span>分类名称</span>
                <input
                  className="ot-input ot-input--sm"
                  value={isoCatDraft}
                  onChange={e => setIsoCatDraft(e.target.value)}
                  placeholder="Ekko ToDo"
                  data-testid="input-session-category-name"
                />
              </label>
              <DraftActions
                id="session-category"
                dirty={(isoCatDraft.trim() || 'Ekko ToDo') !== savedIsoCat}
                onSave={() => void onSaveSettings({ sessionCategoryName: isoCatDraft.trim() || 'Ekko ToDo' })}
                onReset={() => setIsoCatDraft(savedIsoCat)}
              />
            </div>
          )}
          <EffectNote id="sessionMode" />
          {isoModeDraft !== 'default' && <EffectNote id="sessionCategory" />}
        </div>

        {/* Notification Popup, Sound & Browser Desktop Alerts */}
        <div className="ot-setting-card" data-testid="notifications-settings-card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Bell size={16} weight="duotone" style={{ color: 'var(--ot-auto-fg)' }} />
              <div>
                <div style={{ fontSize: 'var(--ot-fs-sm)', fontWeight: 600 }}>完成通知</div>
                <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>
                  完成、待处理或失败时提醒
                </div>
                <EffectNote id="notify" />
              </div>
            </div>
            <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="ot-btn ot-btn--sm"
                onClick={() => {
                  playNotificationChime('success')
                  onTestNotification?.()
                }}
                data-testid="btn-test-notification"
              >
                <SpeakerHigh size={12} />
                <span>测试提醒</span>
              </button>
              {onOpenShortcuts && (
                <button
                  type="button"
                  className="ot-btn ot-btn--sm"
                  onClick={onOpenShortcuts}
                >
                  <Keyboard size={12} />
                  <span>快捷键 (⌘/)</span>
                </button>
              )}
            </div>
          </div>

          <div className="ot-auth-matrix-grid">
            <div className="ot-auth-matrix-cell">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 'var(--ot-fs-xs)', fontWeight: 500 }}>应用内弹窗</div>
                <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>右下角提示卡片</div>
              </div>
              <Switch.Root
                className="ot-switch"
                checked={state.settings?.notifyPopup !== false}
                onCheckedChange={checked => onSaveSettings({ notifyPopup: checked })}
                data-testid="switch-notify-popup"
              >
                <Switch.Thumb className="ot-switch-thumb" />
              </Switch.Root>
            </div>
            <div className="ot-auth-matrix-cell">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 'var(--ot-fs-xs)', fontWeight: 500 }}>提示音</div>
                <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>按状态播放提示音</div>
              </div>
              <Switch.Root
                className="ot-switch"
                checked={state.settings?.notifySound !== false}
                onCheckedChange={checked => onSaveSettings({ notifySound: checked })}
                data-testid="switch-notify-sound"
              >
                <Switch.Thumb className="ot-switch-thumb" />
              </Switch.Root>
            </div>
            <div className="ot-auth-matrix-cell">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 'var(--ot-fs-xs)', fontWeight: 500 }}>系统桌面通知</div>
                <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>
                  {getBrowserNotificationPermission() === 'granted' ? '已授权' : getBrowserNotificationPermission() === 'denied' ? '已拒绝' : '未授权'}
                </div>
              </div>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {getBrowserNotificationPermission() === 'default' && (
                  <button
                    type="button"
                    className="ot-btn ot-btn--sm"
                    onClick={() => void requestBrowserNotificationPermission().then(() => onSaveSettings({ notifyBrowser: true }))}
                  >
                    授权
                  </button>
                )}
                <Switch.Root
                  className="ot-switch"
                  checked={state.settings?.notifyBrowser !== false}
                  onCheckedChange={checked => {
                    if (checked && getBrowserNotificationPermission() === 'default') {
                      void requestBrowserNotificationPermission()
                    }
                    onSaveSettings({ notifyBrowser: checked })
                  }}
                  data-testid="switch-notify-browser"
                >
                  <Switch.Thumb className="ot-switch-thumb" />
                </Switch.Root>
              </div>
            </div>
          </div>
        </div>

        {/* 0.9.70 (#85): stall watchdog of building / reviewing cards */}
        <div className="ot-setting-card" data-testid="stall-watchdog-settings-card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <WarningCircle size={16} weight="duotone" style={{ color: 'var(--ot-auto-fg)' }} />
              <div>
                <div style={{ fontSize: 'var(--ot-fs-sm)', fontWeight: 600 }}>卡住自愈</div>
                <FieldHint text={STALL_HINT} tip={STALL_TIP} tipTestId="tip-stall-watchdog" testId="stall-watchdog-hint" />
              </div>
            </div>
            <Switch.Root
              className="ot-switch"
              checked={state.settings?.buildStallWatchdog !== false}
              onCheckedChange={checked => onSaveSettings({ buildStallWatchdog: checked })}
              data-testid="switch-build-stall-watchdog"
            >
              <Switch.Thumb className="ot-switch-thumb" />
            </Switch.Root>
          </div>
          {state.settings?.buildStallWatchdog !== false && (
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap' }}>
              <label className="ot-field-label" style={{ flex: 1, minWidth: 140 }}>
                <span>提示阈值（分钟）</span>
                <input
                  className="ot-input ot-input--sm"
                  type="number"
                  min={1}
                  max={240}
                  value={stallWarnDraft}
                  onChange={e => setStallWarnDraft(e.target.value)}
                  aria-invalid={stallDirty && Boolean(stallCheck.errors.warn)}
                  data-testid="input-build-stall-warn-min"
                />
                {stallDirty && stallCheck.errors.warn && (
                  <span className="ot-field-error" role="alert" data-testid="error-build-stall-warn">{stallCheck.errors.warn}</span>
                )}
              </label>
              <label className="ot-field-label" style={{ flex: 1, minWidth: 140 }}>
                <span>自动退回阈值（分钟）</span>
                <input
                  className="ot-input ot-input--sm"
                  type="number"
                  min={5}
                  max={720}
                  value={stallHealDraft}
                  onChange={e => setStallHealDraft(e.target.value)}
                  aria-invalid={stallDirty && Boolean(stallCheck.errors.heal)}
                  data-testid="input-build-stall-heal-min"
                />
                {stallDirty && stallCheck.errors.heal && (
                  <span className="ot-field-error" role="alert" data-testid="error-build-stall-heal">{stallCheck.errors.heal}</span>
                )}
              </label>
              <label className="ot-field-label" style={{ flex: 1, minWidth: 140 }}>
                <span>两次自动退回最少间隔（分钟）</span>
                <input
                  className="ot-input ot-input--sm"
                  type="number"
                  min={1}
                  max={60}
                  value={stallCooldownDraft}
                  onChange={e => setStallCooldownDraft(e.target.value)}
                  aria-invalid={stallDirty && Boolean(stallCheck.errors.cooldown)}
                  data-testid="input-build-stall-cooldown-min"
                />
                {stallDirty && stallCheck.errors.cooldown && (
                  <span className="ot-field-error" role="alert" data-testid="error-build-stall-cooldown">{stallCheck.errors.cooldown}</span>
                )}
              </label>
              <div style={{ flexBasis: '100%', display: 'flex', justifyContent: 'flex-end' }}>
                <DraftActions id="build-stall" dirty={stallDirty} invalid={!stallCheck.ok} onSave={saveStall} onReset={resetStall} />
              </div>
            </div>
          )}
          {state.settings?.buildStallWatchdog !== false && (
            <div
              style={{ fontSize: 'var(--ot-fs-xs)', color: stallEffective.raised ? 'var(--ot-meter-warn)' : 'var(--ot-muted)' }}
              data-testid="build-stall-effective"
            >
              {stallEffective.text}
            </div>
          )}
          <EffectNote id="stallSwitch" />
          {state.settings?.buildStallWatchdog !== false && <EffectNote id="stall" />}
        </div>

        {onOpenOnboarding && (
          <div className="ot-setting-card">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                <Compass size={18} weight="duotone" style={{ color: 'var(--ot-auto-fg)' }} />
                <div>
                  <div style={{ fontSize: 'var(--ot-fs-sm)', fontWeight: 600 }}>初始化向导</div>
                  <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)' }}>
                    重新选择引擎、团队模板或连接 GitHub
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="ot-btn ot-btn--sm"
                onClick={onOpenOnboarding}
                data-testid="btn-relaunch-onboarding"
              >
                <Sparkle size={12} weight="duotone" />
                <span>重新引导</span>
              </button>
            </div>
          </div>
        )}

        <HostCapabilitiesCard
          report={hostCaps}
          loading={hostCapsLoading}
          error={hostCapsError}
          onRefresh={() => setHostCapsTry(n => n + 1)}
        />

        <RecentAbortsCard aborts={hostCaps?.recentAborts} topics={state?.topics || []} />
        <RetentionCard status={retention} error={retentionError} />

        <div className="ot-meta-strip">
          <div className="ot-meta-cell">
            <small>Node 运行时</small>
            <strong>{rt.nodeVersion || 'v22+'}</strong>
          </div>
          <div className="ot-meta-cell">
            <small>SQLite 引擎</small>
            <strong>{rt.sqliteBuiltin ? '内置 WAL' : '不可用'}</strong>
          </div>
          <div className="ot-meta-cell">
            <small>MCP 总管工具</small>
            <strong>{rt.mcpServer || 'ekko-todo'} ({rt.mcpToolCount ?? 0})</strong>
          </div>
          <div className="ot-meta-cell">
            <small>GitHub 连接</small>
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <span className={`ot-dot ${rt.githubCli?.authenticated ? 'ot-dot--done' : 'ot-dot--todo'}`} />
              <span>{rt.githubCli?.authenticated ? `@${rt.githubCli.username}` : '未登录'}</span>
            </strong>
          </div>
        </div>
      </Tabs.Content>
      {confirmNode}
    </Tabs.Root>
  )
}
