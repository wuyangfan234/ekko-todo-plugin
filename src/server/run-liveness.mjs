// P0-2 / P0-3: when the reconcile loop asks the host about a session, and when a running flag may be ended
// without the host's word.
//
// Every probe opens a live socket; the host answers it by serializing the whole session (hundreds of
// messages). The loop used to probe every recent topic and every active card on every 6 s tick: ~100 sockets a
// minute, which slowed the host enough that probes timed out, answered "unknown", and a running flag that
// "unknown" never clears kept the page on "大总管正在响应…". Now:
//   - a session that delivered a host event within EVENT_FRESH_MS is alive by evidence: no probe;
//   - an idle topic (not running, nothing queued, not launching) that was probed idle less than
//     IDLE_RECHECK_MS ago and has not changed since is not probed again;
//   - a running flag whose session has been "unknown" to every probe and silent for RUN_FLAG_STALE_MS is ended
//     (P0-3), so the page never shows a reply as running forever.
//
// Pure functions: no host calls, no clock of their own.

export const EVENT_FRESH_MS = 20000
export const IDLE_RECHECK_MS = 60000
export const RUN_FLAG_STALE_MS = 180000

/**
 * Should the reconcile loop probe this Chief topic's session on this tick?
 * @returns {'probe' | 'skip-fresh' | 'skip-idle'}
 */
export function topicProbeDecision({
  isRunning = false,
  hasQueue = false,
  launching = false,
  topicUpdatedAt = 0,
  lastEventAt = 0,
  idleProbe = null, // { at, topicUpdatedAt } of the last probe that found the session idle
  now,
  freshMs = EVENT_FRESH_MS,
  idleRecheckMs = IDLE_RECHECK_MS,
}) {
  if (isRunning && lastEventAt > 0 && now - lastEventAt < freshMs) return 'skip-fresh'
  if (!isRunning && !hasQueue && !launching && idleProbe
    && now - Number(idleProbe.at || 0) < idleRecheckMs
    && Number(idleProbe.topicUpdatedAt || 0) === Number(topicUpdatedAt || 0)
    && !(lastEventAt > Number(idleProbe.at || 0))) {
    return 'skip-idle'
  }
  return 'probe'
}

/** Should the reconcile loop probe this card's build / review session on this tick? */
export function todoProbeDecision({ lastEventAt = 0, now, freshMs = EVENT_FRESH_MS }) {
  return lastEventAt > 0 && now - lastEventAt < freshMs ? 'skip-fresh' : 'probe'
}

/**
 * P0-3: a running flag ends without the host's word only when the host could not tell about the session in
 * every probe for the whole window AND the session delivered no event for the whole window. A session the
 * host reports as working is never ended here.
 */
export function shouldEndStaleRunFlag({
  isRunning = false,
  launching = false,
  unknownSince = 0,
  lastEventAt = 0,
  now,
  staleMs = RUN_FLAG_STALE_MS,
}) {
  if (!isRunning || launching || !unknownSince) return false
  if (now - unknownSince < staleMs) return false
  if (lastEventAt > 0 && now - lastEventAt < staleMs) return false
  return true
}
