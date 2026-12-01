// Immersive mode: hide the Studio page title bar ("Plugins / Ekko ToDo" + "Manage plugin") above the plugin iframe.
//
// Studio has no layout API for this. The plugin frame is a same-origin document without a sandbox
// (docs/STUDIO_CTX.md), so the frame can reach the host document through `window.parent`. That host DOM is not a
// compatibility promise, so everything here is fail-safe:
// - nothing is written unless the expected title bar is found, and the result is checked after writing;
// - one <style id> plus one class on the host <html> is all that is ever written, and restoreImmersive() removes both;
// - every rule is scoped to `html.ekko-todo-immersive` and to a page that still holds `.plugin-workspace`.
//
// Host layouts seen on Studio (measured on the live page, not promised by Studio):
// - narrow / phone: `<main class="plugin-workspace">` starts with `<header class="page-header workspace-header">`;
// - desktop navigation-rail shell: that header is teleported into `.studio-page-header` (absolute, 40px), and
//   `.app-box` reserves the row with `padding-top`. Hiding the header there only pays off if the padding goes too,
//   which is done only when nothing else is visible in that row (window title bar, shell sidebar toggle).
//   The emptied row still sits on top of the reclaimed space (absolute, z-index 1001), so it is made click-through.

export const IMMERSIVE_CLASS = 'ekko-todo-immersive'
/** Extra class set when the desktop shell row reserved for the title bar can be given back to the plugin. */
export const IMMERSIVE_RECLAIM_CLASS = 'ekko-todo-immersive--reclaim'
export const IMMERSIVE_STYLE_ID = 'ekko-todo-immersive-style'
/** localStorage key for the user's choice: '1' on, '0' off. Missing means on (default). Client-only, no RPC. */
export const IMMERSIVE_STORAGE_KEY = 'ekko-todo:immersive'

export const SEL_WORKSPACE = '.plugin-workspace'
export const SEL_INLINE_HEADER = '.plugin-workspace > .page-header'
export const SEL_SHELL_HEADER = '.studio-page-header > .workspace-header'
export const SEL_HOST_NAV = '.hamburger-btn'

export const IMMERSIVE_CSS = [
  `html.${IMMERSIVE_CLASS} ${SEL_INLINE_HEADER} { display: none !important; }`,
  `html.${IMMERSIVE_CLASS} ${SEL_SHELL_HEADER} { display: none !important; }`,
  `html.${IMMERSIVE_CLASS}.${IMMERSIVE_RECLAIM_CLASS} .app-shell--navigation-rail .app-box:has(${SEL_WORKSPACE}) { padding-top: 0 !important; }`,
  // The emptied shell row is absolute (z-index 1001) over the reclaimed space: let clicks and drags reach the plugin.
  // It stays in layout, so its other children can still be measured and the row is handed back if one shows up.
  `html.${IMMERSIVE_CLASS}.${IMMERSIVE_RECLAIM_CLASS} .app-shell--navigation-rail .studio-page-header:has(> .workspace-header) { pointer-events: none !important; -webkit-app-region: no-drag !important; }`,
].join('\n')

/** Read the saved choice. Missing, unknown or unreadable storage gives true (immersive by default). */
export function readImmersivePref(storage) {
  try {
    return storage?.getItem?.(IMMERSIVE_STORAGE_KEY) !== '0'
  } catch {
    return true
  }
}

/** Save the choice; a throwing storage (private mode, quota) is ignored. */
export function writeImmersivePref(storage, on) {
  try {
    storage?.setItem?.(IMMERSIVE_STORAGE_KEY, on ? '1' : '0')
  } catch {
    // ignore
  }
}

/** `chrome=1` anywhere in the query or hash query keeps the title bar (troubleshooting escape hatch). */
export function chromeForced(...hrefs) {
  return hrefs.some(h => /[?&#]chrome=1(?:[&#]|$)/.test(String(h || '')))
}

/** Host document reachable from this frame, or null (top-level window, cross-origin parent, detached frame). */
export function hostDocument(win) {
  try {
    const parent = win?.parent
    if (!parent || parent === win) return null
    const doc = parent.document
    return doc && doc.documentElement ? doc : null
  } catch {
    return null
  }
}

function isShown(el) {
  try { return Boolean(el && el.getClientRects().length > 0) } catch { return false }
}

/** The host title bar of the plugin page, or null. `slot` says which host layout it sits in. */
export function findHostHeader(doc) {
  try {
    if (!doc?.querySelector(SEL_WORKSPACE)) return null
    const inline = doc.querySelector(SEL_INLINE_HEADER)
    if (inline) return { header: inline, slot: 'workspace' }
    const shell = doc.querySelector(SEL_SHELL_HEADER)
    if (shell) return { header: shell, slot: 'shell' }
  } catch {}
  return null
}

/** Desktop shell row can be given back only when nothing but the title bar is visible in it. */
function canReclaimRow(found) {
  if (found.slot !== 'shell') return false
  const row = found.header.parentElement
  if (!row) return false
  for (const child of Array.from(row.children || [])) {
    if (child !== found.header && isShown(child)) return false
  }
  return true
}

/**
 * Hide the host title bar. Returns true only when it was found and is hidden afterwards.
 * Returns false without touching the host DOM when the frame cannot reach the host or the title bar is not there;
 * if the written rule does not take effect, it is removed again and false is returned.
 */
export function applyImmersive(win) {
  const doc = hostDocument(win)
  if (!doc) return false
  const found = findHostHeader(doc)
  if (!found) return false
  try {
    const root = doc.documentElement
    let style = doc.getElementById(IMMERSIVE_STYLE_ID)
    if (!style) {
      style = doc.createElement('style')
      style.id = IMMERSIVE_STYLE_ID
      style.textContent = IMMERSIVE_CSS
      ;(doc.head || root).appendChild(style)
    }
    if (!root.classList.contains(IMMERSIVE_CLASS)) root.classList.add(IMMERSIVE_CLASS)
    const reclaim = canReclaimRow(found)
    if (root.classList.contains(IMMERSIVE_RECLAIM_CLASS) !== reclaim) root.classList.toggle(IMMERSIVE_RECLAIM_CLASS, reclaim)
    if (isShown(found.header)) {
      restoreImmersive(win)
      return false
    }
    return true
  } catch {
    restoreImmersive(win)
    return false
  }
}

/** Remove everything applyImmersive wrote. Safe to call any number of times. */
export function restoreImmersive(win) {
  restoreImmersiveDocument(hostDocument(win))
}

export function restoreImmersiveDocument(doc) {
  if (!doc) return
  try {
    doc.documentElement?.classList?.remove(IMMERSIVE_CLASS, IMMERSIVE_RECLAIM_CLASS)
    const style = doc.getElementById(IMMERSIVE_STYLE_ID)
    if (style) style.remove()
  } catch {}
}

/** Studio's own phone navigation button (fixed over the page), as a rect, when it is visible. */
export function hostNavRect(doc) {
  try {
    const btn = doc?.querySelector(SEL_HOST_NAV)
    if (!btn || !isShown(btn)) return null
    const r = btn.getBoundingClientRect()
    return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) }
  } catch {
    return null
  }
}

/**
 * Keep immersive mode in step with the host page.
 * status: 'off' (user turned it off), 'forced' (`chrome=1`), 'on' (title bar hidden), 'missing' (title bar not
 * found or not hidden; nothing written). A low-frequency observer on the host <html> re-checks after host DOM
 * changes (debounced), so a re-rendered page is handled and a page without the plugin workspace is restored.
 *
 * @param {Window} win plugin frame window
 * @param {{ onStatus?: (s: { status: string, hostNav: null | {left:number,top:number,right:number,bottom:number} }) => void, debounceMs?: number }} [opts]
 */
export function createImmersiveController(win, { onStatus, debounceMs = 250 } = {}) {
  let enabled = false
  let disposed = false
  let observer = null
  let timer = null
  let last = ''
  const doc = hostDocument(win)
  let frameEl = null
  try { frameEl = win?.frameElement || null } catch {}

  const forced = () => {
    let a = ''
    let b = ''
    try { a = win.location.href } catch {}
    try { b = doc?.defaultView?.location?.href || '' } catch {}
    return chromeForced(a, b)
  }

  const emit = (status) => {
    const hostNav = status === 'on' ? hostNavRect(doc) : null
    const key = status + JSON.stringify(hostNav)
    if (key === last) return
    last = key
    try { onStatus?.({ status, hostNav }) } catch {}
  }

  const stopObserver = () => {
    try { observer?.disconnect() } catch {}
    observer = null
    if (timer) { try { win.clearTimeout(timer) } catch {} ; timer = null }
  }

  const sync = () => {
    timer = null
    if (disposed) return
    // The frame was removed from the host page (route change): clean up from here, then stop.
    if (frameEl && frameEl.isConnected === false) { dispose(); return }
    if (!enabled) { restoreImmersiveDocument(doc); emit('off'); return }
    if (forced()) { restoreImmersiveDocument(doc); emit('forced'); return }
    if (applyImmersive(win)) emit('on')
    else { restoreImmersiveDocument(doc); emit('missing') }
  }

  const schedule = () => {
    if (disposed || timer) return
    try { timer = win.setTimeout(sync, debounceMs) } catch { sync() }
  }

  const startObserver = () => {
    if (observer || !doc) return
    try {
      const MO = doc.defaultView?.MutationObserver || win.MutationObserver
      if (!MO) return
      observer = new MO(schedule)
      observer.observe(doc.documentElement, { childList: true, subtree: true })
    } catch { observer = null }
  }

  const onPageHide = () => dispose()

  function dispose() {
    if (disposed) return
    disposed = true
    stopObserver()
    restoreImmersiveDocument(doc)
    try { win.removeEventListener?.('pagehide', onPageHide) } catch {}
  }

  try { win.addEventListener?.('pagehide', onPageHide) } catch {}

  return {
    setEnabled(on) {
      if (disposed) return
      enabled = Boolean(on)
      if (enabled) startObserver()
      else stopObserver()
      sync()
    },
    /** Re-check now (used by tests and after a manual toggle). */
    sync,
    dispose,
    get disposed() { return disposed },
  }
}
