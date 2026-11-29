// P0-1: the end of a host run (chat.run.completed / failed / stopped) is settled outside the event callback.
//
// The host gives every plugin event callback a hard 120 s budget (AbortSignal.timeout(12e4) around
// `observe`), and the handle (`run.host`) dies with it. Settling a turn inside that callback (copy the
// transcript, run the test gate for up to 180 s, dispatch the review, wake the Chief, start the next queued
// turn) was cut off half way: the topic stayed "running", the reply was never copied, and the next turn that
// the callback had started was cancelled with the handle. The event callback now only records the end
// (fast, synchronous bookkeeping) and this queue hands it to a scheduler action, which gets a fresh handle and
// its own budget on every tick.
//
// Pure data structure: no host calls, no timers. The orchestrator owns the processing.

export const RUN_END_TYPES = new Set(['chat.run.completed', 'chat.run.failed', 'chat.run.stopped'])

export function isRunEndEvent(type) {
  return RUN_END_TYPES.has(String(type || ''))
}

/**
 * @param {{ clock?: () => number, maxJobs?: number, maxAttempts?: number }} [opts]
 */
export function createRunEndQueue({ clock = Date.now, maxJobs = 400, maxAttempts = 4 } = {}) {
  const jobs = [] // FIFO; one entry per run end, in arrival order
  let seq = 0

  function enqueue(job) {
    const entry = { ...job, id: `re-${++seq}`, enqueuedAt: clock(), attempts: 0, waitingFor: '' }
    jobs.push(entry)
    // Bounded: the oldest ends are dropped first. The reconcile loop still settles their cards and topics.
    while (jobs.length > maxJobs) jobs.shift()
    return entry
  }

  /**
   * The jobs that may be processed now, in order. Jobs of one session stay in arrival order: a later end of a
   * session is not handed out while an earlier one of the same session is still queued.
   * `isWaiting(job)` lets the caller hold a job back (for example while its test gate is still running).
   */
  function due(isWaiting = () => false) {
    const blocked = new Set()
    const out = []
    for (const job of jobs) {
      if (blocked.has(job.sessionId)) continue
      if (job.inFlight || isWaiting(job)) {
        blocked.add(job.sessionId)
        continue
      }
      out.push(job)
      blocked.add(job.sessionId)
    }
    return out
  }

  function remove(job) {
    const i = jobs.indexOf(job)
    if (i >= 0) jobs.splice(i, 1)
  }

  /** A processing attempt did not finish (the call's handle ended, the host refused). True = kept for retry. */
  function retry(job) {
    job.attempts += 1
    job.inFlight = false
    if (job.attempts >= maxAttempts) {
      remove(job)
      return false
    }
    return true
  }

  return {
    enqueue,
    due,
    remove,
    retry,
    get size() { return jobs.length },
    list: () => jobs.slice(),
  }
}
