// C6A (#154): Pure pagination state helpers for archived todos and topic messages.
// Kept free of JSX so node --test can exercise cursor, dedupe, and prepend invariants directly.

export function isTerminalTodo(td) {
  return Boolean(td && (td.phase === 'done' || td.phase === 'closed'))
}

/**
 * Merge snapshot todos (fresh active + newest 50 terminal) with older terminal cards loaded via
 * `list-archived-todos`. Snapshot copies always win on id collision; older cards append in order
 * without reordering existing entries.
 */
export function mergeArchivedTodos(snapshotTodos, loadedArchivedTodos) {
  const base = Array.isArray(snapshotTodos) ? snapshotTodos : []
  const extra = Array.isArray(loadedArchivedTodos) ? loadedArchivedTodos : []
  if (!extra.length) return base
  const seen = new Set(base.map(td => td?.id).filter(Boolean))
  const appended = []
  for (const td of extra) {
    if (!td?.id || seen.has(td.id)) continue
    seen.add(td.id)
    appended.push(td)
  }
  return appended.length ? [...base, ...appended] : base
}

/**
 * Resolve the next Keyset cursor `{ updatedAt, id }` for `list-archived-todos`.
 */
export function resolveArchivedNextCursor(snapshot, archivedState) {
  if (archivedState?.paged) {
    return archivedState.hasMore ? (archivedState.nextCursor || null) : null
  }
  if (snapshot?.archivedTodosNextCursor) {
    return snapshot.archivedTodosNextCursor
  }
  const todos = Array.isArray(snapshot?.todos) ? snapshot.todos : []
  const terminals = todos.filter(isTerminalTodo)
  const total = Number(snapshot?.archivedTodosTotal || 0)
  if (!terminals.length || total <= terminals.length) return null
  let oldest = terminals[0]
  for (let i = 1; i < terminals.length; i += 1) {
    const cur = terminals[i]
    const curTs = Number(cur.updatedAt || 0)
    const oldTs = Number(oldest.updatedAt || 0)
    if (curTs < oldTs || (curTs === oldTs && String(cur.id) < String(oldest.id))) {
      oldest = cur
    }
  }
  return { updatedAt: Number(oldest.updatedAt || 0), id: String(oldest.id) }
}

/**
 * Prepend a strictly older page of topic messages (in ascending seq order) strictly in front of
 * already-loaded newer messages, preserving #139 sequence ordering with zero overlap.
 */
export function prependOlderTopicMessages(existingMessages, olderPageItems) {
  const existing = Array.isArray(existingMessages) ? existingMessages : []
  const older = Array.isArray(olderPageItems) ? olderPageItems : []
  if (!older.length) return existing
  if (!existing.length) return [...older]
  const seen = new Set(existing.map(m => m?.id).filter(Boolean))
  const freshOlder = []
  for (const m of older) {
    if (!m) continue
    if (m.id && seen.has(m.id)) continue
    if (m.id) seen.add(m.id)
    freshOlder.push(m)
  }
  return freshOlder.length ? [...freshOlder, ...existing] : existing
}

/**
 * Reconcile locally cached paginated topic messages with the latest snapshot's tail messages:
 * - If snapshot carries messages: update existing matching ids in place (e.g. sendError / todoId),
 *   and append newly arrived tail messages at the end without dropping older loaded history.
 * - If snapshot carries `messages: []` (inactive topic): retain locally loaded messages so polls
 *   never wipe an open topic view.
 */
export function mergeTopicMessagesWithSnapshot(cachedMessages, snapshotMessages) {
  const cached = Array.isArray(cachedMessages) ? cachedMessages : []
  const snap = Array.isArray(snapshotMessages) ? snapshotMessages : []
  if (!cached.length) return snap
  if (!snap.length) return cached

  const snapById = new Map()
  for (const m of snap) {
    if (m?.id) snapById.set(m.id, m)
  }
  const seen = new Set()
  const out = []
  for (const m of cached) {
    if (!m) continue
    const updated = m.id && snapById.has(m.id) ? snapById.get(m.id) : m
    if (updated.id) seen.add(updated.id)
    out.push(updated)
  }
  for (const m of snap) {
    if (!m) continue
    if (m.id && seen.has(m.id)) continue
    if (m.id) seen.add(m.id)
    out.push(m)
  }
  return out
}

/**
 * Compute effective rendered messages, remaining older count, cursor, and whether an inactive topic
 * needs a single initial 20-message tail fetch on open.
 */
export function resolveTopicMessagesView(topic, cacheEntry) {
  if (!topic) {
    return {
      messages: [],
      totalCount: 0,
      remainingCount: 0,
      hasMore: false,
      nextCursor: null,
      needsInitialTailFetch: false,
    }
  }
  const snapMessages = Array.isArray(topic.messages) ? topic.messages : []
  const messages = cacheEntry?.items?.length
    ? mergeTopicMessagesWithSnapshot(cacheEntry.items, snapMessages)
    : snapMessages
  const snapTotal = Math.max(
    Number(topic.messageCount || 0),
    snapMessages.length + Number(topic.messagesOmitted || 0),
  )
  const totalCount = Math.max(snapTotal, messages.length)
  const remainingCount = Math.max(0, totalCount - messages.length)
  const hasMore = cacheEntry && typeof cacheEntry.hasMore === 'boolean'
    ? cacheEntry.hasMore
    : remainingCount > 0
  let nextCursor = null
  if (hasMore) {
    if (cacheEntry?.nextCursor && Number.isInteger(cacheEntry.nextCursor.seq) && cacheEntry.nextCursor.seq > 0) {
      nextCursor = cacheEntry.nextCursor
    } else if (messages.length > 0 && Number.isInteger(messages[0]?.seq) && messages[0].seq > 0) {
      nextCursor = { seq: messages[0].seq }
    }
  }
  const needsInitialTailFetch = Boolean(
    topic.id
    && snapMessages.length === 0
    && Number(topic.messagesOmitted || 0) > 0
    && !cacheEntry?.initialFetched,
  )
  return {
    messages,
    totalCount,
    remainingCount,
    hasMore,
    nextCursor,
    needsInitialTailFetch,
  }
}

// ── #154 rework: the snapshot's topic messages are written back into the per-topic history cache ──

const seqOf = m => (Number.isInteger(m?.seq) && m.seq > 0 ? m.seq : 0)

/** Highest stored `seq` among messages (0 when none carry one). */
export function maxMessageSeq(messages) {
  let max = 0
  for (const m of Array.isArray(messages) ? messages : []) {
    const s = seqOf(m)
    if (s > max) max = s
  }
  return max
}

function sortBySeqWhenComplete(list) {
  if (!list.length || !list.every(m => seqOf(m) > 0)) return list
  for (let i = 1; i < list.length; i += 1) {
    if (seqOf(list[i - 1]) > seqOf(list[i])) {
      return list.map((m, idx) => [m, idx]).sort((a, b) => (seqOf(a[0]) - seqOf(b[0])) || (a[1] - b[1])).map(p => p[0])
    }
  }
  return list
}

function snapAlreadyCached(cachedItems, snap) {
  const byId = new Map()
  for (const m of cachedItems) if (m?.id) byId.set(m.id, m)
  for (const m of snap) {
    const c = m?.id ? byId.get(m.id) : null
    if (!c) return false
    if (c !== m && JSON.stringify(c) !== JSON.stringify(m)) return false
  }
  return true
}

/**
 * Fold one full snapshot (`notModified !== true`) into the topic history cache. Returns the same object
 * when nothing changed. Per topic:
 * - snapshot messages are merged into `items` (deduped by id, ordered by `seq` for #139), and `maxSeq`
 *   (the cache watermark) is raised, so replies seen while the topic was active survive it going idle;
 *   when the snapshot tail starts after a gap (`min seq > maxSeq + 1`) the stale cache is replaced;
 * - an empty snapshot keeps the cache; if the topic just went from carrying messages to `messages: []`,
 *   or `messageCount` is above the watermark, `initialFetched` is reset so the page re-fetches the newest
 *   20 messages on its own (`lastRefetchCount` stops repeated re-fetches for the same count);
 * - entries of topics no longer in the snapshot are dropped.
 */
export function reconcileTopicHistoryCache(prevCache, snapshot) {
  const prev = prevCache && typeof prevCache === 'object' ? prevCache : {}
  const topics = Array.isArray(snapshot?.topics) ? snapshot.topics : null
  if (!topics) return prev
  const out = {}
  let changed = false
  const present = new Set()
  for (const tp of topics) {
    const tid = tp?.id
    if (!tid) continue
    present.add(tid)
    const entry = prev[tid] || null
    const snap = Array.isArray(tp.messages) ? tp.messages : []
    const count = Number(tp.messageCount || 0)
    if (snap.length) {
      let items
      let keepBoundary = Boolean(entry)
      if (!entry?.items?.length) {
        items = snap
      } else if (snapAlreadyCached(entry.items, snap) && entry.snapActive === true && entry.initialFetched === true) {
        out[tid] = entry
        continue
      } else {
        const snapMin = seqOf(snap[0])
        const cachedMax = Number(entry.maxSeq || maxMessageSeq(entry.items))
        if (snapMin > 0 && cachedMax > 0 && snapMin > cachedMax + 1) {
          items = snap
          keepBoundary = false
        } else {
          items = sortBySeqWhenComplete(mergeTopicMessagesWithSnapshot(entry.items, snap))
        }
      }
      const next = {
        items,
        initialFetched: true,
        maxSeq: maxMessageSeq(items),
        snapActive: true,
      }
      if (keepBoundary && typeof entry.hasMore === 'boolean') next.hasMore = entry.hasMore
      if (keepBoundary && entry.nextCursor) next.nextCursor = entry.nextCursor
      if (entry?.lastRefetchCount) next.lastRefetchCount = entry.lastRefetchCount
      const same = entry
        && entry.items === items
        && entry.snapActive === true
        && entry.initialFetched === true
        && entry.maxSeq === next.maxSeq
      out[tid] = same ? entry : next
      if (!same) changed = true
      continue
    }
    if (!entry) continue
    const watermark = Number(entry.maxSeq || maxMessageSeq(entry.items))
    const behind = count > watermark && count !== Number(entry.lastRefetchCount || 0)
    const wentIdle = entry.snapActive === true
    if (behind || wentIdle) {
      out[tid] = {
        ...entry,
        initialFetched: false,
        snapActive: false,
        maxSeq: watermark,
        ...(behind ? { lastRefetchCount: count } : {}),
      }
      changed = true
    } else {
      out[tid] = entry
    }
  }
  for (const tid of Object.keys(prev)) {
    if (!present.has(tid)) changed = true
  }
  return changed ? out : prev
}

/**
 * Merge a freshly fetched newest page (`list-topic-messages` without cursor, ascending seq) into a cache
 * entry without losing older history the user already loaded. A page that starts after a gap replaces the
 * stale entry; otherwise the older boundary (`nextCursor` / `hasMore`) of the entry is kept.
 */
export function mergeFetchedTopicTail(entry, page) {
  const fetched = Array.isArray(page?.items) ? page.items : []
  const pageCursor = page?.hasMore && page?.nextCursor ? page.nextCursor : null
  const prevItems = Array.isArray(entry?.items) ? entry.items : []
  const fresh = items => ({
    items,
    nextCursor: pageCursor,
    hasMore: Boolean(page?.hasMore),
    initialFetched: true,
    maxSeq: maxMessageSeq(items),
    snapActive: false,
    ...(entry?.lastRefetchCount ? { lastRefetchCount: entry.lastRefetchCount } : {}),
  })
  if (!prevItems.length) return fresh(fetched)
  if (!fetched.length) return { ...entry, initialFetched: true, snapActive: false }
  const prevMax = Number(entry.maxSeq || maxMessageSeq(prevItems))
  const fetchedMin = seqOf(fetched[0])
  if (fetchedMin > 0 && prevMax > 0 && fetchedMin > prevMax + 1) return fresh(fetched)
  const items = sortBySeqWhenComplete(mergeTopicMessagesWithSnapshot(prevItems, fetched))
  const out = { ...entry, items, initialFetched: true, maxSeq: maxMessageSeq(items), snapActive: false }
  if (typeof entry.hasMore !== 'boolean' && !entry.nextCursor) {
    out.hasMore = Boolean(page?.hasMore) || seqOf(items[0]) > 1
    if (out.hasMore && seqOf(items[0]) > 0) out.nextCursor = { seq: seqOf(items[0]) }
  }
  return out
}

/** Messages of one topic as the page shows them: cached history merged with the snapshot tail. */
export function mergedTopicMessages(topic, cacheEntry) {
  const snap = Array.isArray(topic?.messages) ? topic.messages : []
  return cacheEntry?.items?.length ? mergeTopicMessagesWithSnapshot(cacheEntry.items, snap) : snap
}
