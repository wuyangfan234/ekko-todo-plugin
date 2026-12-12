import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { LayoutGroup, m, useReducedMotion } from 'motion/react'
import {
  Funnel,
  ArrowsOutSimple,
  ArrowsInSimple,
  Plus,
  Tray,
  CircleDashed,
  CheckCircle,
  Clock,
  ChatText,
  ChatCircle,
  X,
  GithubLogo,
  ArrowsLeftRight,
  CircleNotch,
  WarningCircle,
  BellRinging,
  ArrowRight,
  ArrowLeft,
  UserCircle,
  Robot,
  CaretRight,
  CaretLeft,
  Check,
  MagnifyingGlass,
} from '@phosphor-icons/react'
import { AgentAvatar, ProjectAvatar } from './AvatarKit.jsx'
import { stallHint } from '../stall-view.js'
import { HomeQuotaStrip } from './HomeQuotaStrip.jsx'
import {
  formatRelativeTime,
  formatSidebarAge,
  formatLiveClock,
  getTodoCardStateMeta,
  getProjectLabel,
  KIND_LABEL,
  sortLaneCards,
} from '../utils.js'
import { workbenchCopy } from '../workbench-copy.js'
import {
  desktopLaneWidth, resolveLaneModes, boardHeadNarrow, pickInitialLane, laneIndexFromScroll,
  BOARD_GAP, LANE_MIN_WIDTH, LANE_RAIL_WIDTH, PHONE_MAX_WIDTH,
} from '../layout.js'
import { matchesQuery, normalizeSearchQuery, todoSearchFields } from '../../shared/search-text.mjs'
import { groupItems, useWorkspaceSearch } from '../workspace-search.jsx'
import { LANE_LABEL, autoWatchSummary, confirmLaneCounts, doneLaneWindow, laneEmptyHint, laneEmptyView } from '../trust-view.js'
import { CARD_MOTION, cardMotionProps, completionBurstCandidates, diffBoardTransitions, pickBurstOrigin, planCelebration, planLaneEntrance } from '../motion.js'
import { useCardMotion } from '../use-card-motion.js'
import { ConfettiLayer } from './ConfettiBurst.jsx'

const COLUMNS = [
  { id: 'todo', label: LANE_LABEL.todo, dot: 'todo', emptyIcon: Tray },
  { id: 'doing', label: LANE_LABEL.doing, dot: 'doing', emptyIcon: CircleDashed },
  // 待处理: cards waiting for the user and cards the Chief is following up share this lane, so its name does not
  // say 「你」. The head counts every card in the lane and names how many of them wait for the user.
  { id: 'confirm', label: LANE_LABEL.confirm, dot: 'confirm', emptyIcon: Clock },
  { id: 'done', label: LANE_LABEL.done, dot: 'done', emptyIcon: CheckCircle },
]

/** Empty lane: one sentence about what to do next, plus a button when there is something to click. */
export function LaneEmpty({ laneId, hasFilters, boardEmpty, Icon = Tray, onCreate, onClearFilters }) {
  const view = laneEmptyView({ laneId, hasFilters, boardEmpty })
  const onAction = view.action === 'clear' ? onClearFilters : view.action === 'create' ? onCreate : null
  const hint = laneEmptyHint({ laneId, hasFilters })
  return (
    <div className="ot-lane-empty" data-testid={`lane-empty-${laneId}`}>
      <span className="ot-lane-empty-icon">
        <Icon size={16} weight="regular" />
      </span>
      <span className="ot-lane-empty-text">{view.text}</span>
      {onAction && (
        <button type="button" className="ot-btn ot-btn--sm" onClick={onAction} data-testid={`lane-empty-action-${laneId}`}>
          {view.action === 'create' && <Plus size={12} />}
          <span>{view.actionLabel}</span>
        </button>
      )}
      {hint && (
        <span className="ot-lane-empty-hint" data-testid={`lane-empty-hint-${laneId}`}>
          <kbd className="ot-kbd">{hint.keys}</kbd>
          <span>{hint.label}</span>
        </span>
      )}
    </div>
  )
}
const LANE_IDS = COLUMNS.map(c => c.id)

// Hover / press of the decision card: the same numbers as a task card (motion.js).
const DECISION_MOTION = cardMotionProps()

/**
 * Point (relative to the board pane) a completion burst starts from, always in the done lane (Todo #174): the
 * card where it is laid out inside the done lane, else the done lane, else the done tab of the phone strip.
 * The card is only looked up inside the done lane. Its place is read from its offsets up to the first offset
 * parent outside its card slot: the slot carries the layout animation's transform, so its bounding box (and the
 * card's) still sits in the old lane while the card flies over.
 */
function burstOrigin(pane, anchorId) {
  if (typeof pane?.getBoundingClientRect !== 'function') return null
  const centerOf = el => {
    const r = el?.getBoundingClientRect?.()
    return r && r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 28) } : null
  }
  const lane = pane.querySelector?.('[data-testid="lane-done"]')
  const laneRect = lane?.getBoundingClientRect?.() || null
  const card = anchorId ? lane?.querySelector?.('[data-testid="card-' + anchorId + '"]') : null
  let cardPoint = null
  if (card) {
    const slot = card.closest?.('.ot-card-slot') || card
    let x = card.offsetLeft
    let y = card.offsetTop
    let host = card.offsetParent
    while (host && host !== lane && slot.contains?.(host)) {
      x += host.offsetLeft
      y += host.offsetTop
      host = host.offsetParent
    }
    if (typeof host?.getBoundingClientRect === 'function') {
      const hr = host.getBoundingClientRect()
      cardPoint = {
        x: hr.left + (host.clientLeft || 0) - (host.scrollLeft || 0) + x + card.offsetWidth / 2,
        y: hr.top + (host.clientTop || 0) - (host.scrollTop || 0) + y + card.offsetHeight / 2,
      }
    }
  }
  const candidates = completionBurstCandidates({
    card: cardPoint,
    lane: laneRect,
    tab: centerOf(pane.querySelector?.('[data-testid="board-lane-tab-done"]')),
  })
  return pickBurstOrigin(candidates, pane.getBoundingClientRect())
}

const DEFAULT_FILTERS = Object.freeze({
  creator: 'all',
  waitOwner: 'all', // 'all' | 'human' | 'chief' | 'none'
  stage: 'all',     // 'all' | 'todo' | 'confirm' | 'building' | 'reviewing' | 'review' | 'failed' | 'done'
  agentId: 'all',
  topicId: 'all',
  kind: 'all',
  artifact: 'all',  // 'all' | 'has_plan' | 'has_diff' | 'has_error' | 'test_passed'
  tag: 'all',
  search: '',
})

const CREATOR_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'human', label: '我创建的' },
  { value: 'chief', label: '大总管拆解' },
]

const WAIT_OWNER_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'human', label: '等我拍板' },
  { value: 'chief', label: '大总管跟进中' },
  { value: 'none', label: '无需确认' },
]

const STAGE_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'todo', label: LANE_LABEL.todo },
  { value: 'queued', label: '排队中' },
  { value: 'confirm', label: '方案待确认' },
  { value: 'building', label: '编码构建中' },
  { value: 'reviewing', label: '独立审查中' },
  { value: 'merging', label: '合并分支中' },
  { value: 'review', label: '待验收合并' },
  { value: 'failed', label: '执行失败' },
  { value: 'done', label: '已完成' },
]

const KIND_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'feature', label: '功能' },
  { value: 'bug', label: '缺陷' },
  { value: 'content', label: '内容 / 运营' },
  { value: 'question', label: '调研 / 方案' },
  { value: 'deploy', label: '部署' },
]

const ARTIFACT_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'has_plan', label: '含实施方案' },
  { value: 'has_diff', label: '含代码变更 Diff' },
  { value: 'test_passed', label: '已通过自动验收' },
  { value: 'has_error', label: '含运行异常' },
]

export function mapPhaseToColumn(todo) {
  if (todo.phase === 'done' || todo.phase === 'closed') return 'done'
  if (todo.phase === 'todo' || todo.phase === 'queued') return 'todo'
  if (todo.phase === 'failed' || todo.gateOwner === 'human' || todo.phase === 'confirm' || todo.phase === 'review') return 'confirm'
  return 'doing'
}

function ProgressRing({ done, total }) {
  const pct = total > 0 ? done / total : 0
  const r = 6.5
  const circ = 2 * Math.PI * r
  const offset = circ * (1 - pct)
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style={{ flex: 'none' }}>
      <circle cx="8" cy="8" r={r} fill="none" stroke="var(--ot-ring-track)" strokeWidth="2" />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="var(--ot-dot-done)"
        strokeWidth="2"
        strokeDasharray={circ}
        strokeDashoffset={offset}
        strokeLinecap="round"
        transform="rotate(-90 8 8)"
        style={{ transition: 'stroke-dashoffset 280ms cubic-bezier(0.22, 1, 0.36, 1)' }}
      />
    </svg>
  )
}

/**
 * Actionable Topic Decision card surfaced directly at the top of the 待处理 lane
 * whenever Chief's Topic Brief carries an unhandled `waitingOnYou` decision.
 */
const TopicDecisionCard = memo(function TopicDecisionCard({ topic, proj, isCurrentTopic, onOpenDecision }) {
  const headline = topic.brief?.waitingTitle || topic.brief?.waitingOnYou || ''
  return (
    <m.button
      initial={{ opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: 'easeOut' }}
      whileHover={DECISION_MOTION.whileHover}
      whileTap={DECISION_MOTION.whileTap}
      type="button"
      className={`ot-card ot-decision-card ${isCurrentTopic ? 'is-current-topic' : ''}`}
      onClick={() => onOpenDecision?.(topic.id)}
      title="打开批复确认窗口"
      data-testid={`waiting-topic-card-${topic.id}`}
    >
      <div className="ot-decision-card-top">
        <span className="ot-decision-badge">
          <span className="ot-amber-beacon" />
          <span>待你批复</span>
        </span>
        <span className="ot-decision-topic-name" title={topic.title}>
          {topic.title}
        </span>
      </div>

      <div className="ot-decision-card-body">{headline}</div>

      <div className="ot-card-row3">
        <span className="ot-decision-cta">
          <BellRinging size={11} weight="fill" style={{ flex: 'none' }} />
          <span>去批复</span>
          <ArrowRight size={10.5} weight="bold" style={{ flex: 'none' }} />
        </span>
        <span className="ot-decision-meta-right">
          <span className="ot-card-time">{formatRelativeTime(topic.brief?.updatedAt || topic.updatedAt)}</span>
          {proj && <ProjectAvatar project={proj} size={18} title={getProjectLabel(proj)} />}
        </span>
      </div>
    </m.button>
  )
})

export const KanbanCard = memo(function KanbanCard({
  td,
  proj,
  assignedAgent,
  topic,
  isCurrentTopic,
  onOpenTopic,
  locale,
  colId,
  isSelected,
  justMovedCol,
  // Todo #99: entrance delay in ms decided by the lane (-1 = mount at rest), and the reduced-motion completion highlight.
  enterDelayMs = -1,
  doneFlash = false,
  liveTick,
  // Todo 225: false while the chat/board divider is being dragged; the slot then has no layout animation at all.
  liveLayout = true,
  onOpenTodo,
}) {
  const cardMotion = useCardMotion({ enterDelayMs, justMovedCol, doneFlash })
  const stateMeta = getTodoCardStateMeta(td)
  const isFailed = td.phase === 'failed'
  const isRunning = stateMeta.running
  const isDone = td.phase === 'done'
  const copy = workbenchCopy(locale)
  const canOpenTopic = topic && !topic.archived && onOpenTopic
  const topicLabel = canOpenTopic ? `${copy.open} · ${topic.title || topic.id}` : ''
  const tagKey = td.kind || 'feature'
  const tagLabel = KIND_LABEL[td.kind] || td.kind || '功能'
  const chatCount = td.buildChat?.length || 0
  const switched = (td.fallbackHistory?.length || 0) > 0
  const liveClock = isRunning ? formatLiveClock(td.liveActivity?.startedAt || td.updatedAt) : ''
  const stall = isRunning ? stallHint(td) : null
  const liveDetailText = td.liveActivity?.activeTool
    ? `执行 ${td.liveActivity.activeTool}${td.liveActivity.toolCount > 0 ? ` · #${td.liveActivity.toolCount}` : ''}`
    : td.liveActivity?.toolCount > 0
      ? `已调 ${td.liveActivity.toolCount} 次工具`
      : td.phase === 'merging'
        ? copy.merging
        : td.phase === 'reviewing'
          ? copy.reviewing
          : copy.running
  void liveTick

  const cardClasses = [
    'ot-card',
    `ot-card--${stateMeta.tone}`,
    isSelected ? 'is-selected' : '',
    canOpenTopic ? 'has-topic' : '',
    isRunning ? 'is-running' : '',
    isFailed ? 'is-failed' : '',
    isDone ? 'is-done' : '',
    cardMotion.motionClass,
  ].filter(Boolean).join(' ')

  return (
    <m.div
      layout={liveLayout ? 'position' : false}
      layoutId={liveLayout ? `todo-card-${td.id}` : undefined}
      transition={cardMotion.layoutTransition}
      className="ot-card-slot"
    >
      <m.div className="ot-card-motion" {...cardMotion.motionProps} tabIndex={-1} onAnimationComplete={cardMotion.onAnimationComplete}>
        <button
          type="button"
          draggable
          onDragStart={e => {
            e.dataTransfer?.setData('application/x-ekko-todo-card', JSON.stringify({ id: td.id, number: td.number, title: td.title }))
            if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy'
            cardMotion.onDragStart(e)
          }}
          onDragEnd={cardMotion.onDragEnd}
          className={cardClasses}
          onClick={() => onOpenTodo(td.id)}
          title="打开详情，或拖入左侧输入框引用"
          data-testid={`card-${td.id}`}
          data-phase={td.phase}
          data-col={colId}
        >
          {isRunning && (
            <span
              className={`ot-card-shimmer ${td.phase === 'reviewing' ? 'is-reviewing' : td.phase === 'merging' ? 'is-merging' : ''}`}
              aria-hidden="true"
            />
          )}

          <div className="ot-card-row1">
            <span className="ot-card-title">{td.title}</span>
            <span className="ot-card-num">#{td.number}</span>
          </div>

          {isRunning && (
            <div className={`ot-card-run-strip ot-card-run-strip--${stateMeta.tone}`} data-testid={`card-run-strip-${td.id}`}>
              <div className="ot-card-run-top" title={liveDetailText}>
                <span className="ot-card-run-label">
                  <CircleNotch size={11} weight="bold" className="ot-spin" style={{ flex: 'none' }} />
                  <span className="ot-card-run-text">{liveDetailText}</span>
                </span>
                {liveClock && <span className="ot-live-clock">{liveClock}</span>}
              </div>
              {stall && (
                <div className="ot-card-stall" role="status" title={stall.title} data-testid={`card-stall-${td.id}`}>
                  <WarningCircle size={11} weight="fill" style={{ flex: 'none' }} />
                  <span>{stall.text}</span>
                </div>
              )}
              <div className="ot-run-progress-track" aria-hidden="true">
                <span className="ot-run-progress-fill" />
              </div>
            </div>
          )}

          <div className="ot-card-row2">
            <span className="ot-card-badges">
              <span className={`ot-tag ot-tag--${tagKey}`}>{tagLabel}</span>
              <span className={`ot-state-pill ot-state-pill--${stateMeta.tone}`} data-testid={`card-status-${td.id}`}>
                {isRunning ? (
                  <span className="ot-pulse-dot" style={{ width: 5, height: 5 }} />
                ) : isFailed ? (
                  <WarningCircle size={10.5} weight="fill" />
                ) : isDone ? (
                  <CheckCircle size={10.5} weight="fill" />
                ) : stateMeta.tone === 'human' ? (
                  <UserCircle size={10.5} weight="fill" />
                ) : stateMeta.tone === 'chief' ? (
                  <Robot size={10.5} weight="fill" />
                ) : stateMeta.tone === 'ready' ? (
                  <CheckCircle size={10.5} weight="bold" />
                ) : null}
                <span>{stateMeta.statusText}</span>
              </span>
            </span>
          </div>

          <div className="ot-card-row3">
            <span className="ot-card-meta-left">
              {!isRunning && (
                <span className="ot-card-time">{formatSidebarAge(td.updatedAt)}</span>
              )}
              {assignedAgent && (
                <span className="ot-card-agent" title={`负责 Agent：${assignedAgent.name}`}>
                  <AgentAvatar agent={assignedAgent} size={14} />
                  <span>{assignedAgent.name}</span>
                </span>
              )}
              {switched && <ArrowsLeftRight size={11} style={{ color: 'var(--ot-dot-confirm)', flex: 'none' }} title="已自动切换备选模型" />}
              {chatCount > 0 && !isRunning && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flex: 'none' }}>
                  <ChatText size={11} weight="regular" />
                  <span>{chatCount}</span>
                </span>
              )}
            </span>
            <ProjectAvatar project={proj} size={18} title={getProjectLabel(proj)} />
          </div>
        </button>
        {canOpenTopic && (
          <button type="button" className="ot-card-topic" aria-label={topicLabel} title={topicLabel}
            aria-current={isCurrentTopic ? 'true' : undefined}
            onClick={() => onOpenTopic(topic.id)} data-testid={`card-topic-${td.id}`}>
            <ChatCircle size={13} weight={isCurrentTopic ? 'fill' : 'regular'} />
            <span>{topic.title || topic.id}</span>
            <ArrowRight size={12} />
          </button>
        )}
      </m.div>
    </m.div>
  )
})

/**
 * Todos-authentic 9-dimension drill-down Filter Popover
 * matching the minimalist warm-paper multi-row layout from the reference screenshot.
 */
function TodosFilterPopover({
  open,
  onOpenChange,
  filters,
  selectedProjectId,
  projects,
  agents,
  topics,
  allTags,
  activeCount,
  searchStatus,
  onSearchComposingChange,
  onUpdateFilter,
  onSelectProject,
  onResetAll,
}) {
  const [drill, setDrill] = useState(null) // null | dimension key

  useEffect(() => {
    if (!open) setDrill(null)
  }, [open])

  const projectLabel = selectedProjectId === 'all'
    ? '全部'
    : (getProjectLabel(projects.find(p => p.id === selectedProjectId)) || '已选')
  const agentLabel = filters.agentId === 'all'
    ? '全部'
    : (agents.find(a => a.id === filters.agentId)?.name || '已选')
  const topicLabel = filters.topicId === 'all'
    ? '全部'
    : (topics.find(t => t.id === filters.topicId)?.title || '已选')

  const findLabel = (list, val) => list.find(i => i.value === val)?.label || '全部'

  const dimensions = [
    { key: 'creator', label: '创建者', valueText: findLabel(CREATOR_OPTIONS, filters.creator), active: filters.creator !== 'all' },
    { key: 'waitOwner', label: '等谁确认', valueText: findLabel(WAIT_OWNER_OPTIONS, filters.waitOwner), active: filters.waitOwner !== 'all' },
    { key: 'stage', label: '阶段', valueText: findLabel(STAGE_OPTIONS, filters.stage), active: filters.stage !== 'all' },
    { key: 'project', label: '项目', valueText: projectLabel, active: selectedProjectId !== 'all' },
    { key: 'agent', label: 'Agent', valueText: agentLabel, active: filters.agentId !== 'all' },
    { key: 'topic', label: '话题', valueText: topicLabel, active: filters.topicId !== 'all' },
    { key: 'kind', label: '类型', valueText: findLabel(KIND_OPTIONS, filters.kind), active: filters.kind !== 'all' },
    { key: 'artifact', label: '方案与变更', valueText: findLabel(ARTIFACT_OPTIONS, filters.artifact), active: filters.artifact !== 'all' },
    {
      key: 'tag',
      label: '标签与关键词',
      valueText: filters.search.trim()
        ? `“${filters.search.trim().slice(0, 8)}”`
        : (filters.tag !== 'all' ? `#${filters.tag}` : '全部'),
      active: Boolean(filters.search.trim()) || filters.tag !== 'all',
    },
  ]

  const renderDrillContent = () => {
    const dim = dimensions.find(d => d.key === drill)
    if (!dim) return null

    const renderOptionList = (items, currentVal, onPick) => (
      <div className="ot-filter-sublist">
        {items.map(item => {
          const picked = currentVal === item.value
          return (
            <button
              key={item.value}
              type="button"
              className={`ot-filter-subitem ${picked ? 'is-active' : ''}`}
              onClick={() => { onPick(item.value); setDrill(null) }}
              data-testid={`filter-opt-${drill}-${item.value}`}
            >
              <span className="ot-filter-subitem-left">
                {item.avatar}
                <span>{item.label}</span>
              </span>
              {picked && <Check size={13} weight="bold" style={{ flex: 'none' }} />}
            </button>
          )
        })}
      </div>
    )

    let body = null
    if (drill === 'creator') {
      body = renderOptionList(CREATOR_OPTIONS, filters.creator, v => onUpdateFilter('creator', v))
    } else if (drill === 'waitOwner') {
      body = renderOptionList(WAIT_OWNER_OPTIONS, filters.waitOwner, v => onUpdateFilter('waitOwner', v))
    } else if (drill === 'stage') {
      body = renderOptionList(STAGE_OPTIONS, filters.stage, v => onUpdateFilter('stage', v))
    } else if (drill === 'project') {
      body = renderOptionList(
        [
          { value: 'all', label: '全部项目' },
          ...projects.map(p => ({
            value: p.id,
            label: getProjectLabel(p),
            avatar: <ProjectAvatar project={p} size={16} />,
          })),
        ],
        selectedProjectId,
        v => onSelectProject?.(v),
      )
    } else if (drill === 'agent') {
      body = renderOptionList(
        [
          { value: 'all', label: '全部 Agent' },
          ...agents.map(a => ({
            value: a.id,
            label: a.name,
            avatar: <AgentAvatar agent={a} size={16} />,
          })),
        ],
        filters.agentId,
        v => onUpdateFilter('agentId', v),
      )
    } else if (drill === 'topic') {
      body = renderOptionList(
        [
          { value: 'all', label: '全部话题' },
          ...topics.filter(t => !t.archived).slice(0, 30).map(t => ({
            value: t.id,
            label: t.title,
          })),
        ],
        filters.topicId,
        v => onUpdateFilter('topicId', v),
      )
    } else if (drill === 'kind') {
      body = renderOptionList(KIND_OPTIONS, filters.kind, v => onUpdateFilter('kind', v))
    } else if (drill === 'artifact') {
      body = renderOptionList(ARTIFACT_OPTIONS, filters.artifact, v => onUpdateFilter('artifact', v))
    } else if (drill === 'tag') {
      body = (
        <div style={{ padding: '4px 8px 8px', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ position: 'relative' }}>
            <MagnifyingGlass size={13} style={{ position: 'absolute', left: 9, top: 8, color: 'var(--ot-muted)' }} />
            <input
              className="ot-input ot-input--sm"
              style={{ paddingLeft: 28 }}
              placeholder="搜标题、#编号、分支、标签、Agent…"
              value={filters.search}
              onChange={e => onUpdateFilter('search', e.target.value)}
              onCompositionStart={() => onSearchComposingChange?.(true)}
              onCompositionEnd={e => { onSearchComposingChange?.(false); onUpdateFilter('search', e.currentTarget.value) }}
              autoFocus
              data-testid="input-board-search"
            />
          </div>
          {searchStatus && (
            <div className="ot-board-search-status" role="status" data-testid="board-search-status" data-status={searchStatus.status}>
              {searchStatus.status === 'loading' && <span>正在搜索任务书、时间线与对话…（已先显示 {searchStatus.shown} 张）</span>}
              {searchStatus.status === 'error' && (
                <>
                  <span>服务端搜索失败，仅按已加载卡片筛选：{searchStatus.error}</span>
                  <button type="button" className="ot-link-btn" onClick={searchStatus.retry}>重试</button>
                </>
              )}
              {(searchStatus.status === 'ready' || searchStatus.status === 'local' || searchStatus.status === 'idle') && (
                <span>
                  {searchStatus.shown > 0 ? `看板显示 ${searchStatus.shown} 张命中` : '没有命中的任务卡片。'}
                  {searchStatus.unloaded > 0 ? `；另有 ${searchStatus.unloaded} 张命中卡未加载到看板，可用 ⌘P 搜索打开` : ''}
                </span>
              )}
            </div>
          )}
          {allTags.length > 0 ? (
            renderOptionList(
              [{ value: 'all', label: '全部标签' }, ...allTags.map(t => ({ value: t, label: `#${t}` }))],
              filters.tag,
              v => onUpdateFilter('tag', v),
            )
          ) : (
            <div style={{ fontSize: 'var(--ot-fs-xs)', color: 'var(--ot-muted)', padding: '2px 4px' }}>
              输入关键词筛选卡片。
            </div>
          )}
        </div>
      )
    }

    return (
      <div className="ot-filter-drill">
        <button type="button" className="ot-filter-drill-head" onClick={() => setDrill(null)}>
          <CaretLeft size={13} />
          <span>{dim.label}</span>
        </button>
        {body}
      </div>
    )
  }

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={`ot-icon-btn ot-filter-trigger ${(activeCount > 0 || open) ? 'is-active' : ''}`}
          title="多维度筛选看板"
          aria-label="筛选看板"
          data-testid="btn-board-filter"
        >
          <Funnel size={15} weight={activeCount > 0 ? 'fill' : 'regular'} />
          {activeCount > 0 && <span className="ot-filter-count-badge">{activeCount}</span>}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="ot-todos-filter-popover"
          align="end"
          sideOffset={10}
          data-testid="todos-filter-popover"
        >
          {drill ? (
            renderDrillContent()
          ) : (
            <div className="ot-filter-dim-list">
              {dimensions.map(dim => (
                <button
                  key={dim.key}
                  type="button"
                  className="ot-filter-dim-row"
                  onClick={() => setDrill(dim.key)}
                  data-testid={`filter-dim-${dim.key}`}
                >
                  <span className="ot-filter-dim-name">{dim.label}</span>
                  <span className={`ot-filter-dim-val ${dim.active ? 'is-active' : ''}`}>
                    <span>{dim.valueText}</span>
                    <CaretRight size={12} weight="regular" />
                  </span>
                </button>
              ))}
              {activeCount > 0 && (
                <div className="ot-filter-reset-bar">
                  <button
                    type="button"
                    className="ot-filter-reset-btn"
                    onClick={() => { onResetAll(); onOpenChange(false) }}
                    data-testid="btn-filter-reset-all"
                  >
                    重置全部筛选 ({activeCount})
                  </button>
                </div>
              )}
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

export const KanbanBoard = memo(function KanbanBoard({
  projects,
  agents = [],
  topics = [],
  todos,
  quotaProviders = [],
  quotaRefreshing = false,
  selectedProjectId,
  activeTopicId,
  locale,
  onOpenTopic,
  selectedTodoId,
  onlyHumanAttention,
  boardExpanded,
  onToggleOnlyHuman,
  onSelectProject,
  onClearProjectFilter,
  onToggleExpand,
  onOpenTodo,
  onOpenTopicDecision,
  onOpenCreateTask,
  onOpenQuotaHub,
  onRefreshQuotas,
  // Todo #73: cards the board snapshot left out because even their stubs did not fit (state.todosOmitted).
  todosOmitted = 0,
  // C6A (#154): real total of terminal (done/closed) todos in storage and on-demand pagination callback.
  archivedTodosTotal = 0,
  archivedHasMore = false,
  loadingMoreArchived = false,
  onLoadMoreArchived,
  // Todo #98: search-workspace (input => Promise). Without it the board filters loaded cards only.
  onSearch,
  // Optional clock override (ms) for deterministic 7-day done window rendering in tests.
  now: nowProp,
  // Todo 225: true while the chat/board divider is dragged. The measured width is then frozen (lane folds and head
  // pills keep their state) and cards drop their layout animation; the latest width is applied once on release.
  measurePaused = false,
}) {
  const copy = workbenchCopy(locale)
  const [collapsedCols, setCollapsedCols] = useState({})
  const [showAllDone, setShowAllDone] = useState(false)
  const [searchComposing, setSearchComposing] = useState(false)
  const [recentMoves, setRecentMoves] = useState({})
  const [liveTick, setLiveTick] = useState(0)
  const [filterOpen, setFilterOpen] = useState(false)
  const [filters, setFilters] = useState(DEFAULT_FILTERS)
  const prevStateMapRef = useRef(new Map())
  const moveTimersRef = useRef(new Map())
  // Todo #99: completion confetti (bursts live in the pane's particle layer), its de-duplication keys, the
  // reduced-motion highlight, and what each lane has already shown (entrance stagger).
  const [bursts, setBursts] = useState([])
  const [doneFlashes, setDoneFlashes] = useState({})
  const celebratedKeysRef = useRef(new Set())
  const flashTimersRef = useRef(new Map())
  const burstCountRef = useRef(0)
  burstCountRef.current = bursts.length
  const reducedMotion = Boolean(useReducedMotion())
  const reducedMotionRef = useRef(reducedMotion)
  reducedMotionRef.current = reducedMotion
  const paneRef = useRef(null)
  const seenCardsRef = useRef(new Set())
  const staggeredLanesRef = useRef(new Set())
  const shownLanesRef = useRef([])
  const gridRef = useRef(null)
  const laneScrollRafRef = useRef(0)
  const prevLaneModesRef = useRef(null)
  const headNarrowRef = useRef(false)
  // Measured width of the lane area (0 = not laid out yet, e.g. the board pane is hidden on a phone).
  const [boardWidth, setBoardWidth] = useState(0)
  const measurePausedRef = useRef(measurePaused)
  measurePausedRef.current = measurePaused
  // Cards stay without layout animation until two frames after the release, so the one post-drag re-layout jumps
  // straight to its final place instead of tweening.
  const [layoutHold, setLayoutHold] = useState(false)
  const liveLayout = !measurePaused && !layoutHold
  const [isPhone, setIsPhone] = useState(() => (typeof window !== 'undefined' ? window.innerWidth <= PHONE_MAX_WIDTH : false))
  // Phone: the lane currently on screen (one lane per page).
  const [phoneLane, setPhoneLane] = useState('')

  useEffect(() => {
    const mq = window.matchMedia?.(`(max-width: ${PHONE_MAX_WIDTH}px)`)
    if (!mq) return
    const sync = () => setIsPhone(mq.matches)
    sync()
    mq.addEventListener?.('change', sync)
    return () => mq.removeEventListener?.('change', sync)
  }, [])

  useEffect(() => {
    const el = gridRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    // While a divider drag runs the width is not committed: no re-render per frame, no structural decision.
    const measure = () => { if (!measurePausedRef.current) setBoardWidth(Math.round(el.clientWidth)) }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => () => {
    if (laneScrollRafRef.current) cancelAnimationFrame(laneScrollRafRef.current)
  }, [])

  // Divider released: take the final width once (before paint), then give cards their layout animation back.
  useLayoutEffect(() => {
    if (measurePaused) { setLayoutHold(true); return undefined }
    const el = gridRef.current
    if (el) setBoardWidth(Math.round(el.clientWidth))
    let raf2 = 0
    const raf1 = requestAnimationFrame(() => { raf2 = requestAnimationFrame(() => setLayoutHold(false)) })
    return () => { cancelAnimationFrame(raf1); if (raf2) cancelAnimationFrame(raf2) }
  }, [measurePaused])

  // Keep external `onlyHumanAttention` prop synchronized with `waitOwner`
  useEffect(() => {
    setFilters(prev => {
      if (onlyHumanAttention && prev.waitOwner !== 'human') return { ...prev, waitOwner: 'human' }
      if (!onlyHumanAttention && prev.waitOwner === 'human') return { ...prev, waitOwner: 'all' }
      return prev
    })
  }, [onlyHumanAttention])

  const updateFilter = (key, value) => {
    setFilters(prev => ({ ...prev, [key]: value }))
    if (key === 'waitOwner') {
      onToggleOnlyHuman?.(value === 'human')
    }
  }

  const resetAllFilters = () => {
    setFilters(DEFAULT_FILTERS)
    onToggleOnlyHuman?.(false)
    onClearProjectFilter?.()
  }

  const activeProject = projects.find(p => p.id === selectedProjectId)

  const allTags = useMemo(() => {
    const set = new Set()
    for (const td of todos) {
      for (const tg of td.tags || []) {
        if (tg) set.add(tg)
      }
    }
    return [...set]
  }, [todos])

  // Todo #98: the search box uses the same rule and fields as search-workspace. A loaded card matches at
  // once (title / #number / spec / branch / tags / Agent / project / topic / timeline); the server answer
  // (debounced 300 ms, stale answers dropped) adds cards whose bodies the snapshot left out (stubs: no spec
  // or timeline) and worker-chat hits, and tells how many hits are not loaded on the board at all.
  const searchQuery = normalizeSearchQuery(filters.search)
  const boardSearch = useWorkspaceSearch(onSearch, {
    query: searchQuery,
    scope: 'todos',
    projectId: selectedProjectId !== 'all' ? selectedProjectId : '',
    limit: 100,
    enabled: Boolean(onSearch && searchQuery),
    paused: searchComposing,
  })
  const serverHits = useMemo(() => {
    if (boardSearch.status !== 'ready' || boardSearch.query !== searchQuery) return null
    return groupItems(boardSearch.result, 'todos')
  }, [boardSearch.status, boardSearch.query, boardSearch.result, searchQuery])
  const serverHitIds = useMemo(() => (serverHits ? new Set(serverHits.map(h => h.id)) : null), [serverHits])
  const topicsById = useMemo(() => new Map(topics.map(tp => [tp.id, tp])), [topics])
  const searchCtx = useMemo(() => ({
    agentName: id => agents.find(a => a.id === id)?.name || '',
    project: id => projects.find(p => p.id === id),
    topicTitle: id => topicsById.get(id)?.title || '',
  }), [agents, projects, topicsById])

  const filtered = useMemo(() => {
    const q = searchQuery
    return todos.filter(td => {
      if (selectedProjectId !== 'all' && td.projectId !== selectedProjectId) return false
      if (filters.creator !== 'all' && (td.createdBy || 'chief') !== filters.creator) return false
      if (filters.waitOwner === 'human' && td.gateOwner !== 'human') return false
      if (filters.waitOwner === 'chief' && td.gateOwner !== 'chief') return false
      if (filters.waitOwner === 'none' && td.gateOwner !== 'none') return false
      if (filters.stage !== 'all' && td.phase !== filters.stage) return false
      if (filters.agentId !== 'all' && td.agentId !== filters.agentId && td.reviewerId !== filters.agentId) return false
      if (filters.topicId !== 'all' && td.topicId !== filters.topicId) return false
      if (filters.kind !== 'all' && td.kind !== filters.kind) return false
      // A stubbed card (todos[].stubbed) carries hasPlan / diffCount instead of its plan and diff list.
      if (filters.artifact === 'has_plan' && !td.plan && !td.hasPlan) return false
      if (filters.artifact === 'has_diff' && !(td.diffs?.length > 0) && !(td.diffCount > 0)) return false
      if (filters.artifact === 'test_passed' && td.evidence?.testRc !== 0) return false
      if (filters.artifact === 'has_error' && !td.lastError && td.phase !== 'failed') return false
      if (filters.tag !== 'all' && !(td.tags || []).includes(filters.tag)) return false
      if (q && !serverHitIds?.has(td.id)) {
        const p = searchCtx.project(td.projectId)
        const fields = todoSearchFields(td, {
          agentName: searchCtx.agentName(td.agentId),
          reviewerName: searchCtx.agentName(td.reviewerId),
          projectLabel: p ? `${p.name || ''} ${p.displayName || ''}` : '',
          topicTitle: searchCtx.topicTitle(td.topicId),
        })
        if (!matchesQuery(fields, q)) return false
      }
      return true
    })
  }, [todos, selectedProjectId, filters, searchQuery, serverHitIds, searchCtx])

  // Search hits the board does not show because the snapshot did not load those cards (todosOmitted).
  const unloadedSearchHits = useMemo(() => {
    if (!serverHits) return 0
    const loaded = new Set(todos.map(td => td.id))
    return serverHits.filter(h => !loaded.has(h.id)).length
  }, [serverHits, todos])

  // Actionable Topic-level decisions (`waitingOnYou`) surfaced directly in the 待处理 lane
  const waitingTopics = useMemo(() => {
    if (filters.waitOwner === 'chief' || filters.waitOwner === 'none') return []
    if (filters.stage !== 'all' && filters.stage !== 'confirm') return []
    const q = normalizeSearchQuery(filters.search)
    return (topics || [])
      .filter(tp => !tp.archived && String(tp.brief?.waitingOnYou || '').trim())
      .filter(tp => selectedProjectId === 'all' || !tp.projectId || tp.projectId === selectedProjectId)
      .filter(tp => filters.topicId === 'all' || tp.id === filters.topicId)
      .filter(tp => !q || matchesQuery([tp.title, tp.brief?.waitingTitle || '', tp.brief?.waitingOnYou || '', tp.brief?.goal || ''], q))
      .sort((a, b) => {
        if (a.id === activeTopicId) return -1
        if (b.id === activeTopicId) return 1
        return Number(b.brief?.updatedAt || b.updatedAt || 0) - Number(a.brief?.updatedAt || a.updatedAt || 0)
      })
  }, [topics, selectedProjectId, activeTopicId, filters])

  const activeFilterChips = useMemo(() => {
    const chips = []
    if (activeProject) {
      chips.push({ key: 'project', label: getProjectLabel(activeProject), hasGh: Boolean(activeProject.githubRepo), onClear: () => onClearProjectFilter?.() })
    }
    if (filters.waitOwner !== 'all') {
      chips.push({ key: 'waitOwner', label: WAIT_OWNER_OPTIONS.find(o => o.value === filters.waitOwner)?.label || filters.waitOwner, onClear: () => updateFilter('waitOwner', 'all') })
    }
    if (filters.creator !== 'all') {
      chips.push({ key: 'creator', label: CREATOR_OPTIONS.find(o => o.value === filters.creator)?.label, onClear: () => updateFilter('creator', 'all') })
    }
    if (filters.stage !== 'all') {
      chips.push({ key: 'stage', label: STAGE_OPTIONS.find(o => o.value === filters.stage)?.label, onClear: () => updateFilter('stage', 'all') })
    }
    if (filters.agentId !== 'all') {
      const ag = agents.find(a => a.id === filters.agentId)
      chips.push({ key: 'agent', label: `Agent: ${ag?.name || '已选'}`, onClear: () => updateFilter('agentId', 'all') })
    }
    if (filters.topicId !== 'all') {
      const tp = topics.find(t => t.id === filters.topicId)
      chips.push({ key: 'topic', label: `话题: ${tp?.title?.slice(0, 12) || '已选'}`, onClear: () => updateFilter('topicId', 'all') })
    }
    if (filters.kind !== 'all') {
      chips.push({ key: 'kind', label: KIND_OPTIONS.find(o => o.value === filters.kind)?.label, onClear: () => updateFilter('kind', 'all') })
    }
    if (filters.artifact !== 'all') {
      chips.push({ key: 'artifact', label: ARTIFACT_OPTIONS.find(o => o.value === filters.artifact)?.label, onClear: () => updateFilter('artifact', 'all') })
    }
    if (filters.tag !== 'all') {
      chips.push({ key: 'tag', label: `#${filters.tag}`, onClear: () => updateFilter('tag', 'all') })
    }
    if (filters.search.trim()) {
      chips.push({ key: 'search', label: `搜: ${filters.search.trim()}`, onClear: () => updateFilter('search', '') })
    }
    return chips
  }, [activeProject, filters, agents, topics])

  const hasAnyRunning = useMemo(
    () => filtered.some(td => td.phase === 'building' || td.phase === 'reviewing' || td.phase === 'merging'),
    [filtered],
  )

  useEffect(() => {
    if (!hasAnyRunning) return
    const timer = setInterval(() => setLiveTick(t => t + 1), 1000)
    return () => clearInterval(timer)
  }, [hasAnyRunning])

  const removeBurst = useCallback(id => setBursts(cur => cur.filter(b => b.id !== id)), [])

  useEffect(() => {
    // A card with no previous entry (first load, newly loaded) and an unchanged snapshot give nothing here.
    const { next: nextMap, moved: changed, completed } = diffBoardTransitions(prevStateMapRef.current, todos, mapPhaseToColumn)
    prevStateMapRef.current = nextMap

    if (completed.length > 0) {
      const plan = planCelebration({
        completed,
        seenKeys: celebratedKeysRef.current,
        reduced: reducedMotionRef.current,
        activeCount: burstCountRef.current,
      })
      const placed = []
      for (const b of plan.bursts) {
        const at = burstOrigin(paneRef.current, b.anchorId)
        if (at) placed.push({ id: b.id, seed: b.seed, x: at.x, y: at.y })
      }
      if (placed.length > 0) setBursts(cur => [...cur.filter(b => !placed.some(p => p.id === b.id)), ...placed])
      if (plan.flashIds.length > 0) {
        setDoneFlashes(cur => {
          const copy = { ...cur }
          for (const id of plan.flashIds) copy[id] = true
          return copy
        })
        for (const id of plan.flashIds) {
          const existing = flashTimersRef.current.get(id)
          if (existing) clearTimeout(existing)
          flashTimersRef.current.set(id, setTimeout(() => {
            flashTimersRef.current.delete(id)
            setDoneFlashes(cur => {
              if (!(id in cur)) return cur
              const copy = { ...cur }
              delete copy[id]
              return copy
            })
          }, CARD_MOTION.doneFlashMs))
        }
      }
    }

    if (changed.length > 0) {
      setRecentMoves(cur => {
        const next = { ...cur }
        for (const c of changed) next[c.id] = c.col
        return next
      })
      for (const c of changed) {
        const existing = moveTimersRef.current.get(c.id)
        if (existing) clearTimeout(existing)
        const handle = setTimeout(() => {
          moveTimersRef.current.delete(c.id)
          setRecentMoves(cur => {
            if (!(c.id in cur)) return cur
            const copy = { ...cur }
            delete copy[c.id]
            return copy
          })
        }, CARD_MOTION.landedClassMs)
        moveTimersRef.current.set(c.id, handle)
      }
    }
  }, [todos])

  useEffect(() => () => {
    for (const h of moveTimersRef.current.values()) clearTimeout(h)
    moveTimersRef.current.clear()
    for (const h of flashTimersRef.current.values()) clearTimeout(h)
    flashTimersRef.current.clear()
  }, [])

  // After every commit: the cards the open lanes showed have had their entrance, and a lane that showed any
  // card has had its stagger. Ids of cards that left the board are dropped so the set cannot grow without bound.
  useEffect(() => {
    const seen = seenCardsRef.current
    for (const lane of shownLanesRef.current) {
      if (lane.ids.length > 0) staggeredLanesRef.current.add(lane.id)
      for (const id of lane.ids) seen.add(id)
    }
    if (seen.size > todos.length + 200) {
      const live = new Set(todos.map(td => td.id))
      for (const id of seen) if (!live.has(id)) seen.delete(id)
    }
  })

  const clockNow = Number.isFinite(nowProp) ? nowProp : Date.now()
  const hasActiveFilters = activeFilterChips.length > 0
  const bypassDoneWindow = Boolean(filters.search.trim())
  const loadedTerminalTotal = useMemo(
    () => (Array.isArray(todos) ? todos.filter(td => td.phase === 'done' || td.phase === 'closed').length : 0),
    [todos],
  )
  const remainingArchivedCount = Math.max(0, Number(archivedTodosTotal || 0) - loadedTerminalTotal)
  const canLoadMoreArchived = Boolean(onLoadMoreArchived) && !bypassDoneWindow && (remainingArchivedCount > 0 || Boolean(archivedHasMore))
  const handleLoadMoreArchived = async () => {
    if (!onLoadMoreArchived || loadingMoreArchived) return
    const added = await onLoadMoreArchived()
    if (Array.isArray(added) && added.length > 0 && !showAllDone && !bypassDoneWindow) {
      const win = doneLaneWindow({ cards: added, now: clockNow })
      if (win.hidden.length > 0) setShowAllDone(true)
    }
  }
  const lanes = COLUMNS.map(col => {
    let cards = sortLaneCards(filtered.filter(td => mapPhaseToColumn(td) === col.id), col.id)
    let hiddenDoneCount = 0
    if (col.id === 'done' && !bypassDoneWindow) {
      const win = doneLaneWindow({ cards, now: clockNow })
      hiddenDoneCount = win.hidden.length
      if (!showAllDone) cards = win.shown
    }
    const laneWaitingTopics = col.id === 'confirm' ? waitingTopics : []
    let humanCount = cards.length
    if (col.id === 'confirm') {
      // Stable sort keeps the creation order inside each group.
      cards = [...cards].sort((a, b) => Number(b.gateOwner === 'human') - Number(a.gateOwner === 'human'))
      humanCount = confirmLaneCounts(cards, laneWaitingTopics).human
    }
    const totalInLane = cards.length + laneWaitingTopics.length
    return {
      col,
      cards,
      hiddenDoneCount,
      laneWaitingTopics,
      humanCount,
      totalInLane,
      // The number next to a lane name is always the number of cards rendered in that lane.
      shownCount: totalInLane,
      hasRunningInLane: col.id === 'doing' && cards.length > 0,
    }
  })
  const doneCount = lanes.find(l => l.col.id === 'done')?.totalInLane || 0
  const renderedCardCount = lanes.reduce((sum, l) => sum + l.cards.length, 0)
  const totalRingCount = lanes.reduce((sum, l) => sum + l.totalInLane, 0)
  const searchStatus = !searchQuery ? null : {
    status: onSearch ? boardSearch.status : 'local',
    shown: renderedCardCount,
    total: serverHits ? Math.max(boardSearch.result?.groups?.[0]?.total || 0, renderedCardCount) : renderedCardCount,
    unloaded: unloadedSearchHits,
    error: boardSearch.error,
    retry: boardSearch.retry,
  }
  const laneCounts = Object.fromEntries(lanes.map(l => [l.col.id, l.totalInLane]))
  const attentionCounts = { ...laneCounts, confirm: lanes.find(l => l.col.id === 'confirm')?.humanCount || 0 }
  // AUTO line of the board head (trust-view.autoWatchSummary): whether anything waits for the user right now.
  const activeBoardTopic = activeTopicId ? topics.find(t => t.id === activeTopicId) : null
  const autoWatch = autoWatchSummary({
    autopilot: activeBoardTopic ? Boolean(activeBoardTopic.autopilot) : null,
    human: attentionCounts.confirm,
    chief: Math.max(0, (laneCounts.confirm || 0) - attentionCounts.confirm),
    running: laneCounts.doing || 0,
  })

  // Empty lanes fold into a rail when four open lanes do not fit, so lanes holding cards stay on screen.
  // A lane the user folded or reopened keeps that state; a phone shows one full-width lane per page.
  // The previous result feeds the fold hysteresis (Todo 225), and so does the head's narrow form below.
  const laneModes = resolveLaneModes({ laneIds: LANE_IDS, counts: laneCounts, userCollapsed: collapsedCols, boardWidth, phone: isPhone, prevModes: prevLaneModesRef.current })
  prevLaneModesRef.current = laneModes
  const headNarrow = boardHeadNarrow(headNarrowRef.current, boardWidth)
  headNarrowRef.current = headNarrow

  // Read by the effect above once this render is committed.
  shownLanesRef.current = lanes
    .filter(l => laneModes[l.col.id] !== 'rail')
    .map(l => ({ id: l.col.id, ids: l.cards.map(td => td.id) }))

  const toggleCol = id => {
    setCollapsedCols(prev => ({ ...prev, [id]: laneModes[id] !== 'rail' }))
  }

  const laneWidth = desktopLaneWidth(boardWidth, laneModes)
  const openTrack = laneWidth === LANE_MIN_WIDTH ? 'minmax(216px, 1fr)' : `minmax(${laneWidth}px, 1fr)`
  const gridTemplate = COLUMNS.map(c => laneModes[c.id] === 'rail' ? `${LANE_RAIL_WIDTH}px` : openTrack).join(' ')

  // Horizontal overflow depends on the pane, including any folded lanes, not the window.
  const [edges, setEdges] = useState({ prev: false, next: false })
  const measureEdges = useCallback(() => {
    const el = gridRef.current
    if (!el || measurePausedRef.current) return
    const offset = Math.abs(el.scrollLeft)
    const prev = offset > 1
    const next = el.clientWidth > 0 && offset < el.scrollWidth - el.clientWidth - 1
    setEdges(old => old.prev === prev && old.next === next ? old : { prev, next })
  }, [])
  useLayoutEffect(() => {
    if (!isPhone) measureEdges()
  }, [measureEdges, isPhone, boardWidth, gridTemplate, measurePaused])

  const scrollLanes = direction => {
    const el = gridRef.current
    if (!el) return
    const sign = getComputedStyle(el).direction === 'rtl' ? -1 : 1
    el.scrollBy({ left: sign * direction * (laneWidth + BOARD_GAP), behavior: reducedMotion ? 'instant' : 'smooth' })
  }
  const jumpToAttention = () => {
    if (laneModes.confirm === 'rail') toggleCol('confirm')
    // A folded rail becomes a different element after the state update.
    if (laneScrollRafRef.current) cancelAnimationFrame(laneScrollRafRef.current)
    laneScrollRafRef.current = requestAnimationFrame(() => {
      laneScrollRafRef.current = 0
      gridRef.current?.querySelector?.('[data-testid="lane-confirm"]')?.scrollIntoView?.({
        behavior: reducedMotion ? 'instant' : 'smooth', inline: 'nearest', block: 'nearest',
      })
    })
  }

  // Phone: land on the lane that matters (or the one last shown) whenever the board becomes visible.
  // A hidden pane loses its scroll offset, so the position is restored from state before paint.
  useLayoutEffect(() => {
    const el = gridRef.current
    if (!isPhone || boardWidth <= 0 || !el) return
    const id = phoneLane || pickInitialLane({ laneIds: LANE_IDS, counts: attentionCounts })
    if (id !== phoneLane) setPhoneLane(id)
    el.scrollTo({ left: Math.max(0, LANE_IDS.indexOf(id)) * el.clientWidth, behavior: 'instant' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPhone, boardWidth])

  const goToLane = id => {
    const el = gridRef.current
    setPhoneLane(id)
    if (el) el.scrollTo({ left: Math.max(0, LANE_IDS.indexOf(id)) * el.clientWidth, behavior: 'smooth' })
  }

  const handleLaneScroll = () => {
    if (!isPhone) return measureEdges()
    if (laneScrollRafRef.current) return
    laneScrollRafRef.current = requestAnimationFrame(() => {
      laneScrollRafRef.current = 0
      const el = gridRef.current
      if (!el || el.clientWidth <= 0) return
      const id = LANE_IDS[laneIndexFromScroll(el.scrollLeft, el.clientWidth, LANE_IDS.length)]
      setPhoneLane(prev => (prev === id ? prev : id))
    })
  }

  return (
    <section ref={paneRef} className={`ot-board-pane ${boardExpanded ? 'is-expanded' : ''}`} data-testid="todos-board">
      <header className={`ot-col-bar ot-board-head ${hasActiveFilters ? 'has-filter-chips' : ''}`}>
        <div className="ot-board-head-left">
          {boardExpanded && (
            <button
              type="button"
              className="ot-btn ot-btn--sm ot-desktop-only"
              onClick={onToggleExpand}
              title="返回对话与看板同屏 (⌘⇧↵)"
              data-testid="btn-board-back-to-chat"
            >
              <ArrowLeft size={12} />
              <span>返回对话</span>
            </button>
          )}
          <ProgressRing done={doneCount} total={totalRingCount} />
          <span className="ot-board-title">看板</span>
          {!isPhone && attentionCounts.confirm > 0 && headNarrow && (
            <button
              type="button"
              className="ot-board-jump-btn"
              onClick={jumpToAttention}
              title="滚动到「待处理」列"
              data-testid="btn-board-jump-confirm"
            >
              <span>待处理 {attentionCounts.confirm}</span>
              <CaretRight size={11} weight="bold" />
            </button>
          )}
          {/* AUTO line: calm when nothing waits for the user. The amber jump pill above already says "待处理 N" on a
              narrow board, so the attention form only shows where that pill does not. */}
          {!isPhone && autoWatch && !(autoWatch.mode === 'attention' && headNarrow) && (
            autoWatch.mode === 'attention' ? (
              <button
                type="button"
                className="ot-auto-watch is-attention"
                onClick={jumpToAttention}
                title={autoWatch.title}
                data-testid="board-auto-watch"
                data-mode={autoWatch.mode}
              >
                <span className="ot-auto-watch-dot" aria-hidden="true" />
                <span className="ot-auto-watch-label">{autoWatch.label}</span>
              </button>
            ) : (
              <span
                className={`ot-auto-watch is-${autoWatch.mode}`}
                title={autoWatch.title}
                role="status"
                data-testid="board-auto-watch"
                data-mode={autoWatch.mode}
              >
                <span className="ot-auto-watch-dot" aria-hidden="true" />
                <span className="ot-auto-watch-label">{autoWatch.label}</span>
                {autoWatch.detail && <span className="ot-auto-watch-detail">{autoWatch.detail}</span>}
              </span>
            )
          )}
        </div>

        <div className="ot-board-head-actions">
          {!isPhone && (edges.prev || edges.next) && (
            <div className="ot-board-pager">
              <button type="button" className="ot-icon-btn" disabled={!edges.prev}
                aria-label={copy.prev} title={copy.prev}
                data-testid="board-prev" onClick={() => scrollLanes(-1)}>
                <CaretLeft size={14} />
              </button>
              <button type="button" className="ot-icon-btn" disabled={!edges.next}
                aria-label={copy.next} title={copy.next}
                data-testid="board-next" onClick={() => scrollLanes(1)}>
                <CaretRight size={14} />
              </button>
            </div>
          )}
          {/* Always in the board head. It drives the same `filters.search` (search-workspace fields since #98). */}
          <label className="ot-board-search" data-testid="board-search">
            <MagnifyingGlass size={13} />
            <input
              className="ot-input ot-input--sm"
              type="search"
              placeholder="搜索任务、#编号…"
              aria-label="搜索看板任务"
              value={filters.search}
              onChange={e => updateFilter('search', e.target.value)}
              onCompositionStart={() => setSearchComposing(true)}
              onCompositionEnd={e => { setSearchComposing(false); updateFilter('search', e.currentTarget.value) }}
              data-testid="input-board-search-head"
            />
            {filters.search && (
              <button type="button" className="ot-board-search-clear" onClick={() => updateFilter('search', '')} aria-label="清空搜索">
                <X size={11} />
              </button>
            )}
          </label>

          <TodosFilterPopover
            open={filterOpen}
            onOpenChange={setFilterOpen}
            filters={filters}
            selectedProjectId={selectedProjectId}
            projects={projects}
            agents={agents}
            topics={topics}
            allTags={allTags}
            activeCount={activeFilterChips.length}
            searchStatus={searchStatus}
            onSearchComposingChange={setSearchComposing}
            onUpdateFilter={updateFilter}
            onSelectProject={onSelectProject}
            onResetAll={resetAllFilters}
          />

          <button
            type="button"
            className="ot-icon-btn ot-board-create"
            onClick={onOpenCreateTask}
            title="新建任务"
            aria-label="新建任务"
            data-testid="btn-board-new"
          >
            <Plus size={15} weight="regular" />
          </button>

          <button
            type="button"
            className={`ot-icon-btn ot-desktop-only ${boardExpanded ? 'is-active' : ''}`}
            onClick={onToggleExpand}
            title={boardExpanded ? '恢复同屏 (⌘⇧↵)' : '全屏看板 (⌘⇧↵)'}
            aria-label={boardExpanded ? '恢复同屏' : '全屏看板'}
            data-testid="btn-board-expand"
          >
            {boardExpanded ? <ArrowsInSimple size={15} weight="regular" /> : <ArrowsOutSimple size={15} weight="regular" />}
          </button>
        </div>

        {activeFilterChips.length > 0 && (
          <div className="ot-board-chips-scroll" data-testid="board-filter-chips">
            {activeFilterChips.map(ch => (
              <button key={ch.key} type="button" className="ot-board-filter-chip" onClick={ch.onClear} title={`清除筛选：${ch.label}`}>
                {ch.hasGh && <GithubLogo size={11} />}
                <span>{ch.label}</span>
                <X size={10.5} />
              </button>
            ))}
          </div>
        )}
      </header>

      <HomeQuotaStrip
        providers={quotaProviders}
        refreshing={quotaRefreshing}
        onOpenQuotaHub={onOpenQuotaHub}
        onRefreshAll={onRefreshQuotas}
        className="ot-home-quota-strip--desktop"
        testId="desktop-home-quota-strip"
      />

      {/* Phone only (hidden by CSS above 780px): one lane per screen, switched here or by swiping. */}
      <div className="ot-lane-tabs" role="tablist" aria-label="看板列" data-testid="board-lane-tabs">
        {lanes.map(({ col, humanCount, shownCount, hasRunningInLane }) => (
          <button
            key={col.id}
            type="button"
            role="tab"
            aria-selected={phoneLane === col.id}
            className={`ot-lane-tab ${phoneLane === col.id ? 'is-active' : ''} ${col.id === 'confirm' && humanCount > 0 ? 'is-attention' : ''}`}
            onClick={() => goToLane(col.id)}
            data-testid={`board-lane-tab-${col.id}`}
          >
            <span className={`ot-dot ot-dot--${col.dot} ${hasRunningInLane ? 'is-pulsing' : ''}`} />
            <span className="ot-lane-tab-label">{col.label}</span>
            <span className="ot-lane-tab-count">{shownCount}</span>
          </button>
        ))}
      </div>

      <LayoutGroup id="ekko-kanban-board">
        <div
          ref={gridRef}
          className="ot-board-grid"
          style={{ gridTemplateColumns: gridTemplate }}
          onScroll={handleLaneScroll}
          data-testid="kanban-scroll-container"
        >
          {lanes.map(({ col, cards, hiddenDoneCount, laneWaitingTopics, humanCount, totalInLane, hasRunningInLane }) => {
            const isCollapsed = laneModes[col.id] === 'rail'
            const EmptyIcon = col.emptyIcon
            const entrance = isCollapsed ? null : planLaneEntrance({
              ids: cards.map(td => td.id),
              seen: seenCardsRef.current,
              laneStaggered: staggeredLanesRef.current.has(col.id),
            })

            if (isCollapsed) {
              const railCountTitle = col.id === 'confirm' && humanCount > 0
                ? `${col.label} ${totalInLane} 项，其中 ${humanCount} 项等你`
                : `${col.label} ${totalInLane} 项`
              return (
                <div
                  key={col.id}
                  className="ot-lane ot-lane--collapsed"
                  data-attention={col.id === 'confirm' && humanCount > 0 ? 'true' : undefined}
                  data-testid={`lane-${col.id}`}
                >
                  <button
                    type="button"
                    className="ot-lane-fold-btn"
                    onClick={() => toggleCol(col.id)}
                    aria-label={`展开「${col.label}」列`}
                    title={`展开「${col.label}」列`}
                    data-testid={`lane-unfold-${col.id}`}
                  >
                    <CaretRight size={12} weight="bold" />
                  </button>
                  <span className={`ot-dot ot-dot--${col.dot} ${hasRunningInLane ? 'is-pulsing' : ''}`} />
                  <span className="ot-lane-rail-title" aria-hidden="true">{col.label}</span>
                  <span className="ot-lane-count ot-lane-rail-count" data-testid={`lane-count-${col.id}`} title={railCountTitle} aria-label={railCountTitle}>{totalInLane}</span>
                </div>
              )
            }

            return (
              <div
                key={col.id}
                className={`ot-lane ${col.id === 'confirm' && humanCount > 0 ? 'ot-lane--attention' : ''} ${hasRunningInLane ? 'ot-lane--active' : ''}`}
                data-testid={`lane-${col.id}`}
              >
                <div className="ot-lane-head">
                  <span className="ot-lane-title">
                    <span className={`ot-dot ot-dot--${col.dot} ${hasRunningInLane ? 'is-pulsing' : ''}`} />
                    <span>{col.label}</span>
                    <span
                      className={`ot-lane-count ${col.id === 'confirm' && humanCount > 0 ? 'is-amber-count' : ''}`}
                      data-testid={`lane-count-${col.id}`}
                    >
                      {totalInLane}
                    </span>
                    {col.id === 'confirm' && totalInLane > 0 && (
                      <span
                        className="ot-lane-plus"
                        title={`这一列共 ${totalInLane} 个：${humanCount} 个等你处理，${totalInLane - humanCount} 个由大总管跟进`}
                        data-testid="lane-confirm-breakdown"
                      >
                        {humanCount > 0 ? `等你 ${humanCount}` : '总管跟进中'}
                      </span>
                    )}
                  </span>
                  <span className="ot-lane-head-actions">
                    {col.id === 'done' && hiddenDoneCount > 0 && (
                      <button
                        type="button"
                        className="ot-lane-window-btn"
                        onClick={() => setShowAllDone(v => !v)}
                        title={`还有 ${hiddenDoneCount} 张更早完成的任务`}
                        aria-pressed={showAllDone}
                        data-testid="lane-done-window-toggle"
                      >
                        {showAllDone ? '近 7 天' : '全部'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="ot-lane-fold-btn"
                      onClick={() => toggleCol(col.id)}
                      aria-label={`折叠「${col.label}」列`}
                      title={`折叠「${col.label}」列`}
                      data-testid={`lane-fold-${col.id}`}
                    >
                      <CaretLeft size={12} weight="bold" />
                    </button>
                  </span>
                </div>

                <div className="ot-lane-body">
                  {totalInLane === 0 ? (
                    <LaneEmpty
                      laneId={col.id}
                      hasFilters={activeFilterChips.length > 0}
                      boardEmpty={todos.length === 0}
                      Icon={EmptyIcon}
                      onCreate={onOpenCreateTask}
                      onClearFilters={resetAllFilters}
                    />
                  ) : (
                    <>
                      {laneWaitingTopics.map(tp => {
                        const proj = projects.find(p => p.id === tp.projectId) || projects[0] || null
                        return (
                          <TopicDecisionCard
                            key={`wait-${tp.id}`}
                            topic={tp}
                            proj={proj}
                            isCurrentTopic={tp.id === activeTopicId}
                            onOpenDecision={onOpenTopicDecision}
                          />
                        )
                      })}
                      {cards.map(td => {
                        const proj = projects.find(p => p.id === td.projectId)
                        const assigned = agents.find(a => a.id === (td.phase === 'reviewing' ? td.reviewerId : td.agentId)) || null
                        return (
                          <KanbanCard
                            key={td.id}
                            td={td}
                            proj={proj}
                            assignedAgent={assigned}
                            topic={topicsById.get(td.topicId)}
                            isCurrentTopic={Boolean(td.topicId && td.topicId === activeTopicId)}
                            onOpenTopic={onOpenTopic}
                            locale={locale}
                            colId={col.id}
                            isSelected={selectedTodoId === td.id}
                            justMovedCol={recentMoves[td.id] || ''}
                            enterDelayMs={entrance?.[td.id] ?? -1}
                            doneFlash={Boolean(doneFlashes[td.id])}
                            liveTick={liveTick}
                            liveLayout={liveLayout}
                            onOpenTodo={onOpenTodo}
                          />
                        )
                      })}
                    </>
                  )}
                  {col.id === 'done' && (totalInLane > 0 || hiddenDoneCount > 0 || canLoadMoreArchived) && (
                    <div className="ot-lane-window-body-wrap">
                      {(totalInLane > 0 || hiddenDoneCount > 0) && (
                        <div className={`ot-lane-window-row${!(totalInLane > 0 && hiddenDoneCount > 0) ? ' ot-lane-window-row--centered' : ''}`}>
                          {totalInLane > 0 && (
                            <span className="ot-lane-window-note">
                              {bypassDoneWindow
                                ? '搜索时不受七天限制。'
                                : showAllDone && hiddenDoneCount > 0
                                  ? '已显示全部完成的任务。'
                                  : '已完成仅显示最近七天的。'}
                            </span>
                          )}
                          {hiddenDoneCount > 0 && (
                            <button
                              type="button"
                              className="ot-lane-window-btn ot-lane-window-btn--body"
                              onClick={() => setShowAllDone(v => !v)}
                              title={`还有 ${hiddenDoneCount} 张更早完成的任务`}
                              aria-pressed={showAllDone}
                              data-testid="lane-done-window-toggle-body"
                            >
                              {showAllDone ? '近 7 天' : '全部'}
                            </button>
                          )}
                        </div>
                      )}
                      {canLoadMoreArchived && (
                        <div className="ot-lane-window-row ot-lane-window-row--archived" data-testid="lane-done-archived-row">
                          <span className="ot-lane-archived-note" data-testid="lane-done-archived-note">
                            {remainingArchivedCount > 0 ? `还有 ${remainingArchivedCount} 张更早完成的任务` : '还有更早完成的任务'}
                          </span>
                          <button
                            type="button"
                            className="ot-lane-window-btn ot-lane-window-btn--body ot-lane-load-more-btn"
                            disabled={loadingMoreArchived}
                            onClick={handleLoadMoreArchived}
                            data-testid="lane-done-load-more"
                          >
                            {loadingMoreArchived ? '加载中…' : '加载更多'}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                  {col.id === 'done' && todosOmitted > 0 && (
                    <div
                      className="ot-lane-empty"
                      role="note"
                      data-testid="lane-todos-omitted"
                      data-unloaded-hits={unloadedSearchHits}
                      title="卡片较多，较早记录未随本次载入，原数据仍保留。"
                    >
                      <span>还有 {todosOmitted} 张卡未加载（超出快照预算）{searchQuery && unloadedSearchHits > 0 ? `，其中 ${unloadedSearchHits} 张命中“${searchQuery}”，可用 ⌘P 搜索打开` : ''}</span>
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </LayoutGroup>
      <ConfettiLayer bursts={bursts} onDone={removeBurst} />
    </section>
  )
})
