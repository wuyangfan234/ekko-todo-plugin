import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Books, CaretLeft, CircleNotch, Copy, ListBullets, MagnifyingGlass, SquaresFour, Trash, X } from '@phosphor-icons/react'
import { LocalAwareHtml, renderChatMarkdown } from './LocalFilePreview.jsx'
import { useConfirm } from './ConfirmDialog.jsx'
import { copyText, copyWithNotice, dangerCopy } from '../interaction.js'
import { getProjectLabel } from '../utils.js'
import { formatShanghaiTime } from '../../shared/shanghai-time.mjs'
import { rewriteDocImages } from '../../shared/doc-image-path.mjs'
import { groupDocFigures } from '../../shared/doc-gallery.mjs'
import {
  CODE_COPIED_MS,
  LIBRARY_EMPTY_TEXT,
  LIBRARY_KIND_FILTERS,
  LIBRARY_KIND_LABEL,
  LIBRARY_SEARCH_DEBOUNCE_MS,
  formatDocChars,
  groupDocuments,
  headingIds,
  libraryQueryInput,
  mergeDocumentPage,
  wantsToc,
} from '../library-view.js'

/**
 * #215 B: one document's body. Markdown goes through renderChatMarkdown (marked + DOMPurify, tables wrapped for
 * horizontal scroll); nothing unsanitized is written as HTML. After the sanitized HTML is in the DOM, h1–h3 get
 * anchor ids (for the table of contents) and every <pre> gets a small 复制 button built with createElement. The
 * headings found are reported through onHeadings.
 */
function DocBody({ text, baseDir = '', onHeadings }) {
  const hostRef = useRef(null)
  // Relative / file:// image paths become data-local-src against the document's directory here, once, so the inline
  // image and the preview lightbox (both read data-local-path) use the same resolved path. #219: adjacent pictures
  // are then grouped into a grid of figures with captions (the <img> tags are moved verbatim, hydration unchanged).
  const html = useMemo(() => groupDocFigures(rewriteDocImages(renderChatMarkdown(text || '（空文档）'), baseDir).html).html, [text, baseDir])
  const reportRef = useRef(onHeadings)
  reportRef.current = onHeadings
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return undefined
    const heads = [...host.querySelectorAll('h1, h2, h3')]
    const ids = headingIds(heads.map(h => h.textContent))
    heads.forEach((h, i) => { h.id = ids[i] })
    reportRef.current?.(heads.map((h, i) => ({ id: ids[i], level: Number(h.tagName.slice(1)), text: (h.textContent || '').trim() })))
    const timers = []
    const cleanups = []
    for (const pre of host.querySelectorAll('pre')) {
      if (pre.parentElement?.classList.contains('ot-doc-code')) continue
      const wrap = document.createElement('div')
      wrap.className = 'ot-doc-code'
      pre.parentNode.insertBefore(wrap, pre)
      wrap.appendChild(pre)
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ot-doc-code-copy'
      btn.textContent = '复制'
      btn.setAttribute('aria-label', '复制代码')
      btn.dataset.testid = 'library-code-copy'
      const onClick = async () => {
        const ok = await copyText(pre.querySelector('code')?.textContent ?? pre.textContent ?? '')
        btn.textContent = ok ? '已复制' : '复制失败'
        timers.push(setTimeout(() => { btn.textContent = '复制' }, CODE_COPIED_MS))
      }
      btn.addEventListener('click', onClick)
      cleanups.push(() => btn.removeEventListener('click', onClick))
      wrap.appendChild(btn)
    }
    return () => { timers.forEach(clearTimeout); cleanups.forEach(fn => fn()) }
  }, [html])
  return (
    <div ref={hostRef}>
      <LocalAwareHtml className="ot-md ot-doc-md" html={html} thumbnails={false} data-testid="library-reader-body" />
    </div>
  )
}

/**
 * #215: 档案. Plans and text deliverables of the agents, newest first, grouped by Shanghai calendar day. Only
 * metadata pages are held (50 per page, loaded while scrolling); the text of one document is fetched when it is
 * opened and dropped when it is closed. Desktop: list + reading pane side by side; phone: the pane is a
 * full-screen sheet.
 */
export function LibraryView({ ctx, projects = [], onBack, onOpenTodo }) {
  const notify = useCallback((msg, kind) => ctx?.ui?.notify?.(msg, kind), [ctx])
  const [queryInput, setQueryInput] = useState('')
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('all')
  const [projectId, setProjectId] = useState('')
  const [page, setPage] = useState({ items: [], total: 0, nextBefore: 0, nextBeforeId: '' })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [openId, setOpenId] = useState('')
  const [reader, setReader] = useState({ status: 'idle', document: null, card: null, error: '' })
  const [askConfirm, confirmNode, confirmOpen] = useConfirm()
  const [headings, setHeadings] = useState([])
  const [tocOpen, setTocOpen] = useState(false)
  const readerBodyRef = useRef(null)
  const seqRef = useRef(0)
  const loadingRef = useRef(false)
  const scrollRef = useRef(null)
  const projectById = useMemo(() => new Map(projects.map(p => [p.id, p])), [projects])

  useEffect(() => {
    const t = setTimeout(() => setQuery(queryInput.trim()), LIBRARY_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [queryInput])

  const fetchPage = useCallback(async (reset, cursor) => {
    const seq = reset ? ++seqRef.current : seqRef.current
    loadingRef.current = true
    setLoading(true)
    if (reset) setError('')
    try {
      const out = await ctx.rpc.call('list-documents', libraryQueryInput({ query, kind, projectId, ...(cursor || {}) }))
      if (seq !== seqRef.current) return
      setPage(prev => ({
        items: reset ? (out?.items || []) : mergeDocumentPage(prev.items, out),
        total: Number(out?.total) || 0,
        nextBefore: Number(out?.nextBefore) || 0,
        nextBeforeId: out?.nextBeforeId || '',
      }))
    } catch (err) {
      if (seq === seqRef.current) setError(err?.message || String(err) || '档案加载失败')
    } finally {
      if (seq === seqRef.current) {
        loadingRef.current = false
        setLoading(false)
      }
    }
  }, [ctx, query, kind, projectId])

  // A filter change starts again from the newest page.
  useEffect(() => {
    setPage({ items: [], total: 0, nextBefore: 0, nextBeforeId: '' })
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    void fetchPage(true)
  }, [fetchPage])

  const loadMore = useCallback(() => {
    if (loadingRef.current || !page.nextBefore) return
    void fetchPage(false, { before: page.nextBefore, beforeId: page.nextBeforeId })
  }, [fetchPage, page.nextBefore, page.nextBeforeId])

  const onScroll = e => {
    const el = e.currentTarget
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 160) loadMore()
  }
  // A first page that does not fill the column would never scroll: keep loading until it does.
  useEffect(() => {
    const el = scrollRef.current
    if (!el || loading || !page.nextBefore) return
    if (el.scrollHeight <= el.clientHeight + 4) loadMore()
  }, [page, loading, loadMore])

  useEffect(() => {
    if (!openId) { setReader({ status: 'idle', document: null, card: null, error: '' }); return undefined }
    let alive = true
    setReader({ status: 'loading', document: null, card: null, error: '' })
    Promise.resolve()
      .then(() => ctx.rpc.call('get-document', { id: openId }))
      .then(out => { if (alive) setReader({ status: 'ready', document: out?.document || null, card: out?.card || { exists: false }, error: '' }) })
      .catch(err => { if (alive) setReader({ status: 'error', document: null, card: null, error: err?.message || String(err) }) })
    return () => { alive = false }
  }, [ctx, openId])

  const groups = useMemo(() => groupDocuments(page.items), [page.items])
  const doc = reader.document
  const showToc = Boolean(doc && wantsToc(doc.text) && headings.length > 0)

  // A newly opened document starts at its top, with its own headings.
  useLayoutEffect(() => {
    // Headings are not cleared here: DocBody (a child, whose layout effect runs first) reports them.
    setTocOpen(false)
    if (readerBodyRef.current) readerBodyRef.current.scrollTop = 0
  }, [openId, doc?.id])

  // Esc closes the reader (the TOC sheet first). Captured on window so the board's own Esc (leave the view) does
  // not run as well; ignored while a dialog (delete confirm, task drawer) is open, which handles its own Esc.
  useEffect(() => {
    if (!openId) return undefined
    const onKey = e => {
      if (e.key !== 'Escape' || confirmOpen || document.querySelector('[role="dialog"]')) return
      e.preventDefault()
      e.stopPropagation()
      if (tocOpen) setTocOpen(false)
      else setOpenId('')
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [openId, tocOpen, confirmOpen])

  const jumpTo = id => {
    const body = readerBodyRef.current
    const el = body?.querySelector(`[id="${CSS.escape(id)}"]`)
    if (!body || !el) return
    body.scrollTop += el.getBoundingClientRect().top - body.getBoundingClientRect().top - 8
    setTocOpen(false)
  }
  const filtered = Boolean(query || kind !== 'all' || projectId)

  const removeDoc = item => askConfirm(dangerCopy('document', item), async () => {
    const out = await ctx.rpc.call('delete-document', { id: item.id })
    setPage(prev => ({
      ...prev,
      items: prev.items.filter(i => i.id !== item.id),
      total: out?.deleted ? Math.max(0, prev.total - 1) : prev.total,
    }))
    if (openId === item.id) setOpenId('')
    notify(out?.deleted ? '文档已删除' : '文档已不存在', out?.deleted ? 'success' : 'info')
    return true
  })

  const metaOf = item => [
    item.agentName,
    item.projectId ? (projectById.get(item.projectId) ? getProjectLabel(projectById.get(item.projectId)) : '已移除的项目') : '',
    formatDocChars(item.chars),
    formatShanghaiTime(item.updatedAt),
  ].filter(Boolean)

  return (
    <section className={`ot-sch-view ot-lib-view${openId ? ' is-reading' : ''}`} data-testid="library-view">
      <header className="ot-proj-topbar">
        <div className="ot-proj-topbar-left">
          <button type="button" className="ot-icon-btn" onClick={onBack} title="返回工作台 (⌘[)" aria-label="返回工作台" data-testid="btn-library-back">
            <CaretLeft size={16} weight="bold" />
          </button>
          <Books size={16} weight="duotone" style={{ color: 'var(--ot-text-2)' }} />
          <strong className="ot-proj-topbar-name">档案</strong>
          <span className="ot-hub-count-pill" data-testid="library-count">{page.total} 篇</span>
        </div>
      </header>

      <div className="ot-lib-filters">
        <label className="ot-lib-search">
          <MagnifyingGlass size={13} className="ot-lib-search-ico" />
          <input
            className="ot-input"
            type="search"
            value={queryInput}
            onChange={e => setQueryInput(e.target.value)}
            placeholder="搜索标题或正文"
            aria-label="搜索档案"
            data-testid="library-search"
          />
        </label>
        <div className="ot-seg" role="radiogroup" aria-label="类型">
          {LIBRARY_KIND_FILTERS.map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={kind === k}
              className={`ot-seg-btn ${kind === k ? 'is-active' : ''}`}
              onClick={() => setKind(k)}
              data-testid={`library-kind-${k}`}
            >
              {label}
            </button>
          ))}
        </div>
        <select className="ot-input ot-lib-project" value={projectId} onChange={e => setProjectId(e.target.value)} aria-label="项目" data-testid="library-project">
          <option value="">全部项目</option>
          {projects.map(p => <option key={p.id} value={p.id}>{getProjectLabel(p)}</option>)}
        </select>
      </div>

      <div className="ot-lib-body">
        <div className="ot-lib-list" ref={scrollRef} onScroll={onScroll} data-testid="library-list">
          {error && (
            <div className="ot-lib-note is-error" role="alert" data-testid="library-error">
              <span>档案加载失败：{error}</span>
              <button type="button" className="ot-btn ot-btn--sm" onClick={() => void fetchPage(true)}>重试</button>
            </div>
          )}
          {!error && !loading && page.items.length === 0 && (
            <div className="ot-lib-empty" data-testid="library-empty">
              <Books size={22} />
              <p>{filtered ? '没有符合条件的文档' : LIBRARY_EMPTY_TEXT}</p>
            </div>
          )}
          {groups.map(g => (
            <div key={g.id} className="ot-lib-group" data-testid={`library-group-${g.id}`}>
              <div className="ot-lib-group-title">{g.label}</div>
              {g.items.map(item => (
                <button
                  key={item.id}
                  type="button"
                  className={`ot-lib-row${openId === item.id ? ' is-active' : ''}`}
                  onClick={() => setOpenId(item.id)}
                  data-testid={`library-row-${item.id}`}
                >
                  <span className={`ot-lib-kind is-${item.kind}`}>{LIBRARY_KIND_LABEL[item.kind] || item.kind}</span>
                  <span className="ot-lib-row-main">
                    <span className="ot-lib-row-title">{item.title}</span>
                    <span className="ot-lib-row-meta">
                      {metaOf(item).map((m, i) => <span key={i}>{m}</span>)}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          ))}
          {loading && (
            <div className="ot-lib-note" data-testid="library-loading">
              <CircleNotch size={13} className="ot-spin" /> 加载中…
            </div>
          )}
          {!loading && !error && page.nextBefore > 0 && (
            <button type="button" className="ot-btn ot-btn--sm ot-lib-more" onClick={loadMore} data-testid="library-load-more">加载更多</button>
          )}
        </div>

        {openId && (
          <article className="ot-lib-reader" data-testid="library-reader" aria-label="文档阅读">
            <header className="ot-lib-reader-head">
              <button type="button" className="ot-icon-btn ot-lib-reader-back" onClick={() => setOpenId('')} aria-label="返回档案列表" data-testid="btn-library-reader-back">
                <CaretLeft size={16} weight="bold" />
              </button>
              <div className="ot-lib-reader-title">
                <strong data-testid="library-reader-title">{doc?.title || '…'}</strong>
                {doc && (
                  <span className="ot-lib-row-meta">
                    <span className={`ot-lib-kind is-${doc.kind}`}>{LIBRARY_KIND_LABEL[doc.kind]}</span>
                    {metaOf(doc).map((m, i) => <span key={i}>{m}</span>)}
                    {doc.truncated && <span>仅保存前 20 万字</span>}
                    {doc.kind === 'draft' && <span className="ot-lib-draft-note">这一轮没有交付，留存的是 Agent 写下的文字</span>}
                  </span>
                )}
              </div>
              <button type="button" className="ot-icon-btn ot-lib-reader-close" onClick={() => setOpenId('')} aria-label="关闭阅读" data-testid="btn-library-reader-close">
                <X size={15} />
              </button>
            </header>
            {doc && (
              <div className="ot-lib-reader-actions">
                <button type="button" className="ot-btn ot-btn--sm" onClick={() => void copyWithNotice(doc.text, notify, { success: '已复制全文' })} data-testid="btn-library-copy">
                  <Copy size={13} /><span>复制全文</span>
                </button>
                {showToc && (
                  <button type="button" className="ot-btn ot-btn--sm ot-lib-toc-btn" onClick={() => setTocOpen(v => !v)} aria-expanded={tocOpen} data-testid="btn-library-toc">
                    <ListBullets size={13} /><span>目录</span>
                  </button>
                )}
                {reader.card?.exists && (
                  <button type="button" className="ot-btn ot-btn--sm" onClick={() => onOpenTodo?.(doc.todoId)} data-testid="btn-library-open-card">
                    <SquaresFour size={13} /><span>查看任务卡</span>
                  </button>
                )}
                <button type="button" className="ot-btn ot-btn--sm ot-btn--danger" onClick={() => removeDoc(doc)} data-testid="btn-library-delete">
                  <Trash size={13} /><span>删除</span>
                </button>
              </div>
            )}
            <div className={`ot-lib-reader-body${showToc ? ' has-toc' : ''}`} ref={readerBodyRef}>
              {reader.status === 'loading' && <div className="ot-lib-note"><CircleNotch size={13} className="ot-spin" /> 正在打开…</div>}
              {reader.status === 'error' && <div className="ot-lib-note is-error" role="alert">打开失败：{reader.error}</div>}
              {doc && <div className="ot-lib-doc"><DocBody key={doc.id} text={doc.text} baseDir={doc.baseDir || ''} onHeadings={setHeadings} /></div>}
              {showToc && (
                <nav className={`ot-lib-toc${tocOpen ? ' is-open' : ''}`} aria-label="目录" data-testid="library-toc">
                  <div className="ot-lib-toc-head">
                    <span>目录</span>
                    <button type="button" className="ot-icon-btn ot-lib-toc-close" onClick={() => setTocOpen(false)} aria-label="关闭目录"><X size={13} /></button>
                  </div>
                  {headings.map(h => (
                    <button key={h.id} type="button" className={`ot-lib-toc-item is-h${h.level}`} onClick={() => jumpTo(h.id)} title={h.text}>{h.text}</button>
                  ))}
                </nav>
              )}
            </div>
          </article>
        )}
      </div>
      {confirmNode}
    </section>
  )
}
