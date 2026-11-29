// C2 (#153): Conditional polling cadence and visibility-gated lifecycle controller.
// Kept free of JSX so node --test and mounted React/Playwright tests can exercise it directly.

// Keep 3s cadence while a build/review/merge or Chief turn is actively running so users see live progress.
export const ACTIVE_POLL_INTERVAL_MS = 3000

// Drop idle polling from 12s to 45s (middle of the 30–60s target): when nothing is running the board
// does not change on its own, and visible tabs are still woken immediately by server `board.updated` events.
export const IDLE_POLL_INTERVAL_MS = 45000

// Debounce / cooldown window when tabs flicker between hidden and visible rapidly so we never burst RPCs.
export const VISIBILITY_RESUME_DEBOUNCE_MS = 500

export function pollIntervalMs(hasActiveRuntime) {
  return hasActiveRuntime ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS
}

export function isDocumentVisible(doc = typeof document !== 'undefined' ? document : null) {
  return !doc || doc.visibilityState !== 'hidden'
}

/**
 * Manages the board's periodic get-state timer and document `visibilitychange` transitions:
 * - While `visibilityState === 'hidden'`: the interval timer is cleared and 0 RPCs are dispatched.
 * - On return to `visible`: triggers a debounced immediate conditional refresh (`onResume`), then resumes
 *   the active (3s) or idle (45s) polling cadence.
 * - Switching between active and idle while visible immediately re-arms the interval at the new cadence.
 */
export function createVisibilityPoller({
  doc = typeof document !== 'undefined' ? document : null,
  onPoll,
  onResume,
  hasActiveRuntime = false,
  debounceMs = VISIBILITY_RESUME_DEBOUNCE_MS,
  setIntervalFn = (...args) => setInterval(...args),
  clearIntervalFn = id => clearInterval(id),
  setTimeoutFn = (...args) => setTimeout(...args),
  clearTimeoutFn = id => clearTimeout(id),
  nowFn = () => Date.now(),
} = {}) {
  let active = Boolean(hasActiveRuntime)
  let timer = null
  let resumeTimer = null
  let disposed = false
  let wasHidden = !isDocumentVisible(doc)
  let dirtyWhileHidden = false
  let lastResumeAt = nowFn()

  const clearPollTimer = () => {
    if (timer !== null) {
      clearIntervalFn(timer)
      timer = null
    }
  }

  const clearResumeTimer = () => {
    if (resumeTimer !== null) {
      clearTimeoutFn(resumeTimer)
      resumeTimer = null
    }
  }

  const startPollTimer = () => {
    clearPollTimer()
    if (disposed || !isDocumentVisible(doc)) return
    const ms = pollIntervalMs(active)
    timer = setIntervalFn(() => {
      if (disposed || !isDocumentVisible(doc)) {
        clearPollTimer()
        return
      }
      onPoll?.()
    }, ms)
  }

  const triggerResume = () => {
    if (disposed || !isDocumentVisible(doc)) return
    const dirty = dirtyWhileHidden
    dirtyWhileHidden = false
    lastResumeAt = nowFn()
    ;(onResume || onPoll)?.({ dirty })
    startPollTimer()
  }

  const onVisibilityChange = () => {
    if (disposed) return
    if (!isDocumentVisible(doc)) {
      wasHidden = true
      clearPollTimer()
      clearResumeTimer()
      return
    }
    if (!wasHidden && timer !== null) return
    wasHidden = false
    const elapsed = nowFn() - lastResumeAt
    if (elapsed >= debounceMs) {
      clearResumeTimer()
      triggerResume()
    } else {
      clearResumeTimer()
      resumeTimer = setTimeoutFn(() => {
        resumeTimer = null
        triggerResume()
      }, Math.max(1, debounceMs - elapsed))
    }
  }

  const start = () => {
    if (disposed) return
    doc?.addEventListener?.('visibilitychange', onVisibilityChange)
    if (isDocumentVisible(doc)) {
      wasHidden = false
      startPollTimer()
    } else {
      wasHidden = true
      clearPollTimer()
    }
  }

  const setActive = nextActive => {
    const flag = Boolean(nextActive)
    if (flag === active && (timer !== null || !isDocumentVisible(doc))) return
    active = flag
    if (disposed) return
    if (isDocumentVisible(doc)) startPollTimer()
    else clearPollTimer()
  }

  const markDirtyWhileHidden = () => {
    dirtyWhileHidden = true
  }

  const dispose = () => {
    disposed = true
    clearPollTimer()
    clearResumeTimer()
    doc?.removeEventListener?.('visibilitychange', onVisibilityChange)
  }

  return {
    start,
    setActive,
    markDirtyWhileHidden,
    dispose,
    isTimerRunning: () => timer !== null,
    getIntervalMs: () => pollIntervalMs(active),
  }
}
