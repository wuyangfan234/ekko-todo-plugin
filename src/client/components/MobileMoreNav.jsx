import React, { useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {
  Gauge,
  Clock,
  ListMagnifyingGlass,
  Books,
  Robot,
  GearSix,
  Keyboard,
  DotsThreeCircle,
  X,
} from '@phosphor-icons/react'
import { MOBILE_NAV_ITEMS, mobileNavActiveKey, mobileNavSplit } from '../mobile-nav.mjs'

// #221: the drawer's bottom tab bar (phone and narrow desktop). The desktop sidebar foot does not use this.

const ICONS = { hub: Gauge, schedules: Clock, trace: ListMagnifyingGlass, library: Books, agents: Robot, settings: GearSix, shortcuts: Keyboard }

/**
 * Tab bar: four primary destinations plus 「更多」, one row of five cells. 「更多」 opens a bottom sheet with
 * every destination (7). `onOpen` maps item key → callback; a missing callback hides that destination.
 */
export function MobileTabBar({ activeView = 'workbench', onOpen = {} }) {
  const [open, setOpen] = useState(false)
  const pickedRef = useRef(false)
  const moreRef = useRef(null)
  const available = Object.fromEntries(Object.keys(ICONS).map(key => [key, typeof onOpen[key] === 'function']))
  const { primary } = mobileNavSplit(available)
  // The sheet lists every available destination once, in MOBILE_NAV_ITEMS order (快捷键 last).
  const sheetItems = MOBILE_NAV_ITEMS.filter(item => available[item.key])
  const activeKey = mobileNavActiveKey(activeView)
  const moreActive = activeKey === 'more'

  const pick = item => {
    pickedRef.current = true
    setOpen(false)
    onOpen[item.key]()
  }

  return (
    <div className="ot-left-foot ot-left-foot--tabs ot-mobile-tabs" data-testid="mobile-tab-bar">
      {primary.map(item => {
        const Icon = ICONS[item.key]
        const active = activeKey === item.key
        return (
          <button
            key={item.key}
            type="button"
            className={`ot-nav-item ${active ? 'is-active' : ''}`}
            onClick={() => onOpen[item.key]()}
            aria-label={item.label}
            aria-current={active ? 'page' : undefined}
            data-testid={item.testid}
          >
            <span className="ot-nav-item-main">
              <Icon size={15} weight={active ? 'duotone' : 'regular'} />
              <span className="ot-nav-item-label" data-short={item.short}>{item.short}</span>
            </span>
          </button>
        )
      })}
      <button
        ref={moreRef}
        type="button"
        className={`ot-nav-item ${moreActive ? 'is-active' : ''}`}
        onClick={() => { pickedRef.current = false; setOpen(true) }}
        aria-label="更多入口"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-current={moreActive ? 'page' : undefined}
        data-testid="btn-open-more-nav"
      >
        <span className="ot-nav-item-main">
          <DotsThreeCircle size={15} weight={moreActive ? 'duotone' : 'regular'} />
          <span className="ot-nav-item-label" data-short="更多">更多</span>
        </span>
      </button>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="ot-more-nav-overlay" data-testid="more-nav-overlay" />
          <Dialog.Content
            className="ot-more-nav-sheet"
            aria-modal="true"
            aria-describedby={undefined}
            data-testid="more-nav-sheet"
            /* Closed by Esc / overlay / 关闭: focus returns to 「更多」. Closed by picking a row: the destination
               (often another dialog, or the drawer closing) owns focus, so it is not pulled back. */
            onCloseAutoFocus={e => { e.preventDefault(); if (!pickedRef.current) moreRef.current?.focus?.() }}
          >
            <div className="ot-more-nav-head">
              <Dialog.Title className="ot-more-nav-title">更多入口</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="ot-icon-btn" aria-label="关闭" data-testid="more-nav-close"><X size={16} /></button>
              </Dialog.Close>
            </div>
            <div className="ot-more-nav-list">
              {sheetItems.map(item => {
                const Icon = ICONS[item.key]
                const active = Boolean(item.view) && item.view === activeView
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`ot-more-nav-row ${active ? 'is-active' : ''}`}
                    onClick={() => pick(item)}
                    aria-current={active ? 'page' : undefined}
                    data-testid={`more-nav-${item.key}`}
                  >
                    <Icon size={18} weight={active ? 'duotone' : 'regular'} className="ot-more-nav-icon" />
                    <span className="ot-more-nav-text">
                      <span className="ot-more-nav-label">{item.label}</span>
                      {item.hint && <span className="ot-more-nav-hint">{item.hint}</span>}
                    </span>
                  </button>
                )
              })}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  )
}
