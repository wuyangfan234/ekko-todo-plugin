import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Info } from '@phosphor-icons/react'

/**
 * Todo 217: the small ⓘ button that holds the long explanation of a setting, so the field itself keeps one
 * short help line. `content` is a string or `{ title, lines: string[] }`.
 * Opens on mouse hover (pointer type mouse only, so a tap does not open-then-close), on click / Enter / Space
 * (pinned until closed), closes on Esc, on a click outside, or when the mouse leaves an unpinned tip.
 * The tip is portalled to <body> with fixed coordinates clamped to the viewport: no ancestor overflow or
 * transform can clip it and it never adds horizontal scroll on a phone.
 */
export function UInfoTip({ content, label = '详情', testId }) {
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [pos, setPos] = useState(null)
  const btnRef = useRef(null)
  const tipRef = useRef(null)
  const tipId = `ot-info-tip-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`

  const close = useCallback(() => { setOpen(false); setPinned(false) }, [])

  const place = useCallback(() => {
    const btn = btnRef.current
    if (!btn || typeof window === 'undefined') return
    const r = btn.getBoundingClientRect()
    const vw = window.innerWidth || document.documentElement.clientWidth || 0
    const vh = window.innerHeight || document.documentElement.clientHeight || 0
    const width = Math.max(160, Math.min(300, vw - 16))
    const left = Math.max(8, Math.min(r.left + r.width / 2 - width / 2, vw - width - 8))
    const tipH = tipRef.current?.offsetHeight || 0
    const below = r.bottom + 6
    const top = tipH && below + tipH > vh - 8 && r.top - 6 - tipH >= 8 ? r.top - 6 - tipH : below
    setPos({ left, top, width })
  }, [])

  useLayoutEffect(() => { if (open) place() }, [open, place])

  useEffect(() => {
    if (!open) return undefined
    // Window capture runs before any document listener (a Radix dialog's Esc): Esc closes the tip, not the dialog.
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); btnRef.current?.focus?.() } }
    const onDown = e => {
      if (btnRef.current?.contains(e.target) || tipRef.current?.contains(e.target)) return
      close()
    }
    const onMove = () => place()
    window.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', onDown, true)
    window.addEventListener('resize', onMove)
    window.addEventListener('scroll', onMove, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      document.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('resize', onMove)
      window.removeEventListener('scroll', onMove, true)
    }
  }, [open, close, place])

  const body = typeof content === 'string' ? { title: '', lines: [content] } : (content || { title: '', lines: [] })
  const lines = (body.lines || []).filter(Boolean)
  if (!lines.length && !body.title) return null

  // Inside a <label>, a click on the button or the tip must not reach the labelled input.
  const swallow = e => { e.preventDefault(); e.stopPropagation() }

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`ot-info-tip ${open ? 'is-open' : ''}`}
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? tipId : undefined}
        data-testid={testId}
        onClick={e => {
          swallow(e)
          if (open && pinned) close()
          else { setOpen(true); setPinned(true) }
        }}
        onPointerEnter={e => { if (e.pointerType === 'mouse' && !open) setOpen(true) }}
        onPointerLeave={e => { if (e.pointerType === 'mouse' && !pinned) setOpen(false) }}
      >
        <Info size={13} weight="bold" aria-hidden="true" />
      </button>
      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={tipRef}
          id={tipId}
          role="tooltip"
          className="ot-info-tip-pop"
          data-testid={testId ? `${testId}-pop` : undefined}
          style={pos ? { left: pos.left, top: pos.top, width: pos.width } : { left: 8, top: -9999, width: 280 }}
          onClick={swallow}
          onPointerLeave={e => { if (e.pointerType === 'mouse' && !pinned) setOpen(false) }}
        >
          {body.title ? <div className="ot-info-tip-title">{body.title}</div> : null}
          {lines.length === 1 && !body.title
            ? <div className="ot-info-tip-line">{lines[0]}</div>
            : (
              <ul className="ot-info-tip-lines">
                {lines.map((line, i) => <li key={i} className="ot-info-tip-line">{line}</li>)}
              </ul>
            )}
        </div>,
        document.body,
      )}
    </>
  )
}

/** One short help line (ellipsis on overflow, full text on hover) followed by optional chips and an ⓘ. */
export function FieldHint({ text, chip, chipTestId, tip, tipTestId, testId }) {
  return (
    <span className="ot-field-hint-row" data-testid={testId}>
      {text ? <span className="ot-field-hint" title={text}>{text}</span> : null}
      {chip ? <span className="ot-pill-soft ot-field-chip" data-testid={chipTestId}>{chip}</span> : null}
      {tip ? <UInfoTip content={tip} testId={tipTestId} /> : null}
    </span>
  )
}
