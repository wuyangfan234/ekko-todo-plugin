import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  CaretLeft,
  CaretDown,
  CaretRight,
  ArrowsClockwise,
  ListMagnifyingGlass,
  ChatCircleText,
  Wrench,
  Brain,
  User,
  BellRinging,
  WarningCircle,
  CheckCircle,
  CircleNotch,
  Copy,
  Check,
} from '@phosphor-icons/react'
import { formatModelShort } from '../utils.js'
import { copyText } from '../interaction.js'

const KIND_LABEL = { chief: '总管', build: '构建', review: '审查' }
const KIND_ORDER = ['chief', 'build', 'review']
const KIND_TABS = [['all', '全部'], ...KIND_ORDER.map(k => [k, KIND_LABEL[k]])]
const TRACE_PAGE_SIZE = 40
const FILTERS = [
  ['all', '全部'],
  ['assistant', '回复'],
  ['tool', '工具调用'],
  ['reasoning', '推理'],
  ['error', '仅异常'],
]

function fmtClock(sec) {
  if (!sec) return '--:--:--'
  return new Date(sec * 1000).toLocaleTimeString('zh-CN', { hour12: false })
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分 ${s % 60} 秒`
  return `${Math.floor(m / 60)} 时 ${m % 60} 分`
}

function fmtTokens(n) {
  const v = Number(n || 0)
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`
  return String(v)
}

function CopyBtn({ text }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      className="ot-icon-btn ek-trace-copy"
      title={done === 'failed' ? '复制失败，请手动选择文本复制' : '复制'}
      onClick={async e => {
        e.stopPropagation()
        setDone((await copyText(text)) ? true : 'failed')
        setTimeout(() => setDone(false), 1200)
      }}
    >
      {done === 'failed' ? <WarningCircle size={13} /> : done ? <Check size={13} /> : <Copy size={13} />}
    </button>
  )
}

function ClipNote({ clip }) {
  if (!clip?.truncated) return null
  return <div className="ek-trace-clip">内容较长，仅显示前 {clip.text.length} / {clip.length} 字</div>
}

function ToolStep({ step, defaultOpen }) {
  const [open, setOpen] = useState(defaultOpen)
  const firstArgLine = useMemo(() => {
    const t = step.args?.text || ''
    try {
      const obj = JSON.parse(t)
      const key = ['command', 'path', 'query', 'todo_id', 'url', 'code', 'pattern'].find(k => obj?.[k])
      if (key) return String(obj[key]).split('\n')[0].slice(0, 140)
    } catch {}
    return t.replace(/\s+/g, ' ').slice(0, 140)
  }, [step.args])
  const status = step.pending ? 'pending' : step.failed ? 'error' : 'ok'
  return (
    <div className={`ek-trace-tool is-${status}`}>
      <button type="button" className="ek-trace-tool-head" onClick={() => setOpen(o => !o)} aria-expanded={open}>
        {open ? <CaretDown size={12} /> : <CaretRight size={12} />}
        <Wrench size={13} className="ek-trace-tool-ico" />
        <code className="ek-trace-tool-name">{step.name}</code>
        <span className="ek-trace-tool-arg">{firstArgLine}</span>
        <span className="ek-trace-tool-meta">
          {step.pending ? (
            <><CircleNotch size={12} className="ot-spin" /> 执行中</>
          ) : step.failed ? (
            <><WarningCircle size={12} /> 异常</>
          ) : (
            <><CheckCircle size={12} /> {step.durationSec != null ? fmtDuration(step.durationSec) : '完成'}</>
          )}
        </span>
      </button>
      {open && (
        <div className="ek-trace-tool-body">
          <div className="ek-trace-io">
            <div className="ek-trace-io-head"><span>参数</span><CopyBtn text={step.args?.text || ''} /></div>
            <pre className="ek-trace-pre">{step.args?.text || '（无参数）'}</pre>
            <ClipNote clip={step.args} />
          </div>
          <div className="ek-trace-io">
            <div className="ek-trace-io-head"><span>结果</span>{step.result?.text ? <CopyBtn text={step.result.text} /> : null}</div>
            <pre className="ek-trace-pre">{step.pending ? '等待返回…' : (step.result?.text || '（无输出）')}</pre>
            <ClipNote clip={step.result} />
          </div>
        </div>
      )}
    </div>
  )
}

function TextStep({ step }) {
  const [open, setOpen] = useState(step.kind !== 'reasoning' && step.kind !== 'wake')
  const Icon = step.kind === 'assistant' ? ChatCircleText : step.kind === 'reasoning' ? Brain : step.kind === 'wake' ? BellRinging : User
  const label = { assistant: '模型回复', reasoning: '推理过程', user: '输入指令', wake: '系统唤醒', system: '系统消息' }[step.kind] || step.kind
  const text = step.text?.text || ''
  const preview = text.replace(/\s+/g, ' ').slice(0, 160)
  return (
    <div className={`ek-trace-text is-${step.kind}`}>
      <button type="button" className="ek-trace-text-head" onClick={() => setOpen(o => !o)} aria-expanded={open}>
        {open ? <CaretDown size={12} /> : <CaretRight size={12} />}
        <Icon size={13} />
        <strong>{label}</strong>
        {!open && <span className="ek-trace-preview">{preview}</span>}
        {step.tokens > 0 && <span className="ek-trace-chip">{fmtTokens(step.tokens)} tok</span>}
        <CopyBtn text={text} />
      </button>
      {open && (
        <>
          <div className="ek-trace-body">{text}</div>
          <ClipNote clip={step.text} />
        </>
      )}
    </div>
  )
}

export function SessionTraceView({ ctx, initialSessionId = '', onBack, onOpenTopic = null }) {
  const [sessions, setSessions] = useState([])
  const [sessionsTruncated, setSessionsTruncated] = useState(false)
  const [selectedId, setSelectedId] = useState(initialSessionId)
  const [trace, setTrace] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('all')
  // Left list only: which session kind to show. Never touches selectedId.
  const [listKind, setListKind] = useState('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [visibleCount, setVisibleCount] = useState(TRACE_PAGE_SIZE)
  // Phones only (CSS hides the toggle above 780px): the session list folds away once a session is open,
  // so the timeline gets the screen instead of sitting under the list and the stats.
  const [listOpen, setListOpen] = useState(false)
  const bodyRef = useRef(null)
  const stickBottomRef = useRef(true)

  useEffect(() => { if (initialSessionId) setSelectedId(initialSessionId) }, [initialSessionId])

  const load = useCallback(async (sid, { silent = false } = {}) => {
    if (!silent) setLoading(true)
    try {
      const res = await ctx.rpc.call('get-session-trace', sid ? { sessionId: sid } : {})
      setSessions(res?.sessions || [])
      if (res && typeof res.sessionsTruncated === 'boolean') {
        setSessionsTruncated(res.sessionsTruncated)
      }
      setTrace(res?.trace || null)
      setError('')
      if (!sid && res?.sessions?.length) setSelectedId(cur => cur || res.sessions[0].sessionId)
    } catch (err) {
      setError(err?.message || String(err))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [ctx])

  useEffect(() => { void load(selectedId) }, [selectedId, load])

  // Live refresh while the selected session is running
  useEffect(() => {
    if (!trace?.running) return
    const timer = setInterval(() => { void load(selectedId, { silent: true }) }, 4000)
    return () => clearInterval(timer)
  }, [trace?.running, selectedId, load])

  useEffect(() => {
    const el = bodyRef.current
    if (el && stickBottomRef.current) el.scrollTop = el.scrollHeight
  }, [trace?.steps?.length])

  const steps = useMemo(() => {
    const all = trace?.steps || []
    if (filter === 'all') return all
    if (filter === 'error') return all.filter(s => s.kind === 'tool' && s.failed)
    if (filter === 'assistant') return all.filter(s => s.kind === 'assistant' || s.kind === 'user' || s.kind === 'wake')
    return all.filter(s => s.kind === filter)
  }, [trace, filter])

  const sortedSessions = useMemo(() => (
    [...sessions].sort((a, b) => Number(b?.updatedAt || 0) - Number(a?.updatedAt || 0))
  ), [sessions])

  const kindCounts = useMemo(() => {
    const c = { all: 0, chief: 0, build: 0, review: 0 }
    for (const s of sortedSessions) {
      if (s?.kind in c) c[s.kind] += 1
      c.all += 1
    }
    return c
  }, [sortedSessions])
  // A kind that empties out after a refresh falls back to 全部 so the list is never stuck on a disabled tab.
  const shownKind = kindCounts[listKind] ? listKind : 'all'
  const shownKinds = shownKind === 'all' ? KIND_ORDER : [shownKind]

  const normalizedSearch = searchQuery.trim().toLowerCase()
  const filteredSessions = useMemo(() => {
    const byKind = shownKind === 'all' ? sortedSessions : sortedSessions.filter(s => s.kind === shownKind)
    if (!normalizedSearch) return byKind
    return byKind.filter(s => {
      const hay = [s.label, s.topicTitle].filter(Boolean).join(' ').toLowerCase()
      return hay.includes(normalizedSearch)
    })
  }, [sortedSessions, shownKind, normalizedSearch])

  const visibleSessions = useMemo(() => (
    normalizedSearch ? filteredSessions : filteredSessions.slice(0, visibleCount)
  ), [filteredSessions, normalizedSearch, visibleCount])

  const grouped = useMemo(() => {
    const g = { chief: [], build: [], review: [] }
    for (const s of visibleSessions) (g[s.kind] || (g[s.kind] = [])).push(s)
    return g
  }, [visibleSessions])

  const lastIdx = steps.length - 1
  const elapsed = trace ? Math.max(0, (trace.lastActiveAt || 0) - (trace.startedAt || 0)) : 0

  return (
    <section className="ot-hub-view ek-trace-view" data-testid="session-trace-view">
      <header className="ot-proj-topbar">
        <div className="ot-proj-topbar-left">
          <button type="button" className="ot-icon-btn" onClick={onBack} title="返回工作台 (⌘[)" data-testid="btn-trace-back">
            <CaretLeft size={16} weight="bold" />
          </button>
          <ListMagnifyingGlass size={16} weight="duotone" style={{ color: 'var(--ek-brand)' }} />
          <strong className="ot-proj-topbar-name">运行记录</strong>
          <span className="ot-hub-count-pill">{sessions.length} 个会话</span>
        </div>
        <div className="ot-proj-topbar-right" style={{ gap: 6 }}>
          <button type="button" className="ot-btn ot-btn--sm" onClick={() => load(selectedId)} disabled={loading} data-testid="btn-trace-refresh">
            <ArrowsClockwise size={13} className={loading ? 'ot-spin' : ''} />
            <span>刷新</span>
          </button>
        </div>
      </header>

      <div className="ek-trace-grid">
        <aside className={`ek-trace-side ${listOpen || !selectedId ? 'is-open' : ''}`} aria-label="会话列表">
          <button
            type="button"
            className="ek-trace-side-toggle"
            aria-expanded={listOpen || !selectedId}
            onClick={() => setListOpen(v => !v)}
            data-testid="trace-side-toggle"
          >
            <span className="ek-trace-side-toggle-label">{trace?.label || sessions.find(x => x.sessionId === selectedId)?.label || '选择会话'}</span>
            <span className="ek-trace-side-toggle-hint">{listOpen || !selectedId ? '收起' : '切换会话'}</span>
            <CaretDown size={14} className="ek-trace-side-toggle-caret" />
          </button>
          <div className="ot-seg ek-trace-kind-tabs" role="tablist" aria-label="会话分类" data-testid="trace-kind-tabs">
            {KIND_TABS.map(([kind, label]) => (
              <button
                key={kind}
                type="button"
                role="tab"
                aria-selected={shownKind === kind}
                disabled={!kindCounts[kind]}
                className={`ot-seg-btn ek-trace-kind-tab ${shownKind === kind ? 'is-active' : ''}`}
                onClick={() => { setListKind(kind); setVisibleCount(TRACE_PAGE_SIZE) }}
                data-testid={`trace-kind-tab-${kind}`}
              >
                <span className="ek-trace-kind-tab-label">{label}</span>
              </button>
            ))}
          </div>
          <div className="ek-trace-search-wrap">
            <input
              type="search"
              className="ot-input ot-input--sm ek-trace-search"
              placeholder="搜索编号、标题或话题"
              aria-label="搜索编号、标题或话题"
              value={searchQuery}
              onChange={e => {
                const val = e.target.value
                setSearchQuery(val)
                if (!val.trim()) setVisibleCount(TRACE_PAGE_SIZE)
              }}
              data-testid="trace-session-search"
            />
          </div>
          {sessionsTruncated && (
            <div className="ek-trace-truncated-note" data-testid="trace-sessions-truncated">
              只显示最近 1000 个会话。
            </div>
          )}
          <div className="ek-trace-list">
            {shownKinds.map(kind => (
              grouped[kind]?.length ? (
                <div key={kind} className="ek-trace-group">
                  {shownKind === 'all' && <div className="ek-trace-group-head">{KIND_LABEL[kind]}</div>}
                  {grouped[kind].map(s => (
                    <button
                      key={s.sessionId}
                      type="button"
                      className={`ek-trace-session ${selectedId === s.sessionId ? 'is-active' : ''}`}
                      onClick={() => { stickBottomRef.current = true; setSelectedId(s.sessionId); setListOpen(false) }}
                      title={s.label}
                      data-testid={`trace-session-${s.sessionId}`}
                    >
                      <span className={`ek-trace-dot ${s.running ? 'is-running' : ''}`} />
                      <span className="ek-trace-session-label">{s.label}</span>
                      {s.archived ? <span className="ek-trace-archived-badge">已归档</span> : null}
                    </button>
                  ))}
                </div>
              ) : null
            ))}
            {!normalizedSearch && filteredSessions.length > visibleSessions.length && (
              <div className="ek-trace-list-foot" data-testid="trace-list-foot">
                <span className="ek-trace-list-count">已显示 {visibleSessions.length} / {filteredSessions.length}</span>
                <button
                  type="button"
                  className="ot-btn ot-btn--sm ek-trace-show-more"
                  onClick={() => setVisibleCount(c => c + TRACE_PAGE_SIZE)}
                  data-testid="trace-show-more"
                >
                  再显示 {TRACE_PAGE_SIZE} 个
                </button>
              </div>
            )}
            {!sessions.length && !loading && <div className="ek-trace-empty-side">暂无会话记录</div>}
            {sessions.length > 0 && !filteredSessions.length && !loading && (
              <div className="ek-trace-empty-side" data-testid="trace-search-empty">没有匹配的会话。</div>
            )}
          </div>
        </aside>

        <div className="ek-trace-main">
          {error && <div className="ek-trace-error"><WarningCircle size={14} /> {error}</div>}
          {!trace ? (
            <div className="ek-trace-placeholder">{loading ? '加载中…' : '选择左侧会话查看调用明细'}</div>
          ) : (
            <>
              <div className="ek-trace-head">
                <div className="ek-trace-head-top">
                  <span className={`ek-trace-kind is-${trace.kind}`}>{KIND_LABEL[trace.kind] || trace.kind}</span>
                  <strong className="ek-trace-title">{trace.label}</strong>
                  <span className={`ek-trace-state ${trace.running ? 'is-running' : ''}`}>
                    {trace.running ? <><CircleNotch size={12} className="ot-spin" /> 运行中</> : (trace.endReason === 'complete' || !trace.endReason ? '已结束' : trace.endReason)}
                  </span>
                </div>
                <div className="ek-trace-stats">
                  <div><small>模型</small><strong title={trace.model}>{formatModelShort(trace.model) || '—'}</strong></div>
                  <div><small>提供方</small><strong>{trace.provider || '—'}</strong></div>
                  <div><small>耗时</small><strong>{fmtDuration(elapsed)}</strong></div>
                  <div><small>工具调用</small><strong>{trace.toolCalls}{trace.toolErrors ? <span className="ek-trace-err-count"> · {trace.toolErrors} 异常</span> : null}</strong></div>
                  <div><small>输入 / 输出 Token</small><strong>{trace.inputTokens ? fmtTokens(trace.inputTokens) : '—'} / {trace.outputTokens ? fmtTokens(trace.outputTokens) : '—'}</strong></div>
                  <div><small>开始</small><strong>{fmtClock(trace.startedAt)}</strong></div>
                </div>
                <div className="ot-seg ek-trace-filter" role="tablist">
                  {FILTERS.map(([val, lbl]) => (
                    <button
                      key={val}
                      type="button"
                      role="tab"
                      aria-selected={filter === val}
                      className={`ot-seg-btn ${filter === val ? 'is-active' : ''}`}
                      onClick={() => setFilter(val)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>

              <div
                className="ek-trace-timeline"
                ref={bodyRef}
                onScroll={e => {
                  const el = e.currentTarget
                  stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
                }}
                data-testid="trace-timeline"
              >
                {trace.omittedOversizedCount > 0 && (
                  <div className="ek-trace-omitted-note" data-testid="trace-omitted-note">
                    已跳过 {trace.omittedOversizedCount} 条超长消息
                  </div>
                )}
                {steps.length === 0 ? (() => {
                  const hostStatus = trace.hostStatus || 'ok'
                  const jumpSessionId = trace.latestSessionId
                    || sessions.find(s => s.sessionId !== trace.sessionId && trace.topicId && s.topicId === trace.topicId)?.sessionId
                    || sessions.find(s => s.sessionId !== trace.sessionId && s.kind === trace.kind)?.sessionId
                    || sessions.find(s => s.sessionId !== trace.sessionId)?.sessionId
                    || ''
                  if (hostStatus === 'not_found') {
                    return (
                      <div className="ek-trace-placeholder ek-trace-empty-box" data-testid="trace-empty-not-found">
                        <span>宿主中找不到该会话</span>
                        {(jumpSessionId || (trace.topicId && onOpenTopic)) && (
                          <div className="ek-trace-empty-actions">
                            {jumpSessionId ? (
                              <button
                                type="button"
                                className="ot-btn ot-btn--sm ek-trace-empty-action"
                                data-testid="trace-jump-latest"
                                onClick={() => { stickBottomRef.current = true; setFilter('all'); setSelectedId(jumpSessionId) }}
                              >
                                查看最近会话
                              </button>
                            ) : null}
                            {trace.topicId && onOpenTopic ? (
                              <button
                                type="button"
                                className="ot-btn ot-btn--sm ek-trace-empty-action"
                                data-testid="trace-open-topic"
                                onClick={() => onOpenTopic(trace.topicId)}
                              >
                                前往所属话题
                              </button>
                            ) : null}
                          </div>
                        )}
                      </div>
                    )
                  }
                  if (hostStatus === 'unsupported') {
                    return (
                      <div className="ek-trace-placeholder ek-trace-empty-box" data-testid="trace-empty-unsupported">
                        <span>当前宿主不提供会话记录读取</span>
                      </div>
                    )
                  }
                  if (hostStatus === 'error' && !(trace.steps || []).length) {
                    return (
                      <div className="ek-trace-placeholder ek-trace-empty-box" data-testid="trace-empty-error">
                        <span>读取会话记录失败</span>
                        <div className="ek-trace-empty-actions">
                          <button
                            type="button"
                            className="ot-btn ot-btn--sm ek-trace-empty-action"
                            data-testid="trace-retry"
                            onClick={() => void load(selectedId)}
                          >
                            重试
                          </button>
                        </div>
                      </div>
                    )
                  }
                  if (filter !== 'all') {
                    return <div className="ek-trace-placeholder" data-testid="trace-empty-filtered">当前筛选下没有记录</div>
                  }
                  return <div className="ek-trace-placeholder" data-testid="trace-empty-no-records">该会话暂无记录</div>
                })() : steps.map((st, i) => (
                  <div key={i} className="ek-trace-row">
                    <div className="ek-trace-rail">
                      <span className="ek-trace-time">{fmtClock(st.at)}</span>
                      {st.gapSec >= 30 && <span className="ek-trace-gap">+{fmtDuration(st.gapSec)}</span>}
                    </div>
                    <div className="ek-trace-card">
                      {st.kind === 'tool'
                        ? <ToolStep step={st} defaultOpen={Boolean(st.pending || st.failed || (trace.running && i === lastIdx))} />
                        : <TextStep step={st} />}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  )
}
