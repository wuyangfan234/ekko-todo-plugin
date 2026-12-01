// #182: 「这条回复还在同步」常驻 — backoff auto-retry (A), same-turn saved fallback (B), held-reply trace (C).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const pkgRoot = new URL('../', import.meta.url).pathname
const settle = await import(pathToFileURL(join(pkgRoot, 'src/client/stream-settle.js')).href)
const { registerAllRpcs, createHeldReplyTraceStore } = await import(pathToFileURL(join(pkgRoot, 'src/server/rpc-handlers.mjs')).href)
const contract = JSON.parse(readFileSync(join(pkgRoot, 'contracts/plugin.json'), 'utf8'))
const manifest = JSON.parse(readFileSync(join(pkgRoot, 'plugin.json'), 'utf8'))

const T0 = 1_800_000_000_000
const ANSWER = '已核对：#181 的事件驱动落稿已上线，话题行在回合结束约 3 秒后写入。下一步我会把自动重试改成持续退避，并补同轮次兜底判定。'

// Virtual timers: setTimer/clearTimer/now driven by advanceTo(); each fired callback is awaited.
function virtualClock(start) {
  let t = start
  const queue = []
  return {
    now: () => t,
    setTimer(fn, ms) { const h = { at: t + Math.max(0, ms), fn }; queue.push(h); return h },
    clearTimer(h) { const i = queue.indexOf(h); if (i >= 0) queue.splice(i, 1) },
    pending: () => queue.length,
    async advanceTo(target) {
      for (;;) {
        queue.sort((a, b) => a.at - b.at)
        const next = queue[0]
        if (!next || next.at > target) break
        queue.shift()
        t = next.at
        await next.fn()
      }
      t = target
    },
  }
}

const chief = (id, text, hostId, createdAt = T0 + 1000) => ({ id, kind: 'chief', text, createdAt, hostMessageId: String(hostId) })

/**
 * The server saves the reply `savedAfterMs` after the turn ended (so the 6 s sync brings nothing and the 10 s one
 * brings it). `appliedAt(waited)` = whether the page applies that sync's snapshot. Returns what the page shows.
 */
async function scenario(schedule, { savedAfterMs = 9000, appliedAt = () => true } = {}) {
  const clock = virtualClock(T0)
  const held = { topicId: 'tp', text: ANSWER, startedAt: T0 - 20000, endedAt: T0, hostBoundary: 100 }
  let page = [chief('m1', '上一轮的回复', 99, T0 - 60000)]
  const trace = []
  const sync = async () => {
    const waited = clock.now() - T0
    const server = waited >= savedAfterMs ? [...page.filter(m => m.id !== 'm2'), chief('m2', ANSWER, 101)] : page
    const applied = appliedAt(waited)
    if (applied) page = server
    return { applied, next: { topics: [{ id: 'tp', messages: server }] }, error: null }
  }
  const retry = settle.startHeldAutoRetry({
    held, schedule, sync,
    getMessages: () => page,
    trace: (event, data) => trace.push({ event, ...data }),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now,
  })
  const view = () => settle.resolveHeldReply(held, page, clock.now()).status
  await clock.advanceTo(T0 + 8000)
  const at8 = view()
  await clock.advanceTo(T0 + 10500)
  const at10 = view()
  await clock.advanceTo(T0 + 16000)
  const at16 = view()
  await clock.advanceTo(T0 + 90000)
  const at90 = view()
  retry.stop()
  return { at8, at10, at16, at90, attempts: retry.attempts(), trace, retries: trace.filter(e => e.event === 'held.retry').length }
}

test('#182 A: the 6 s sync brings nothing, the 10 s one brings the reply → banner gone after 10 s, ≥3 held.retry', async () => {
  const r = await scenario(settle.heldRetrySchedule(true))
  assert.equal(r.at8, 'pending', 'at 8 s the banner shows 这条回复还在同步')
  assert.equal(r.at10, 'saved', 'the 10 s retry sees the saved reply: banner withdrawn')
  assert.ok(r.retries >= 3, `held.retry recorded ${r.retries} times`)
  assert.equal(r.retries, 3, 'stops at the first saved hit (2.5 s, 6 s, 10 s)')
  const results = r.trace.filter(e => e.event === 'held.retry.result')
  assert.deepEqual(results.map(e => e.savedHit), [false, false, true])
  assert.ok(results.every(e => e.applied === true && e.source === 'auto' && e.streamChars === ANSWER.length))
})

test('#182 A rollback: legacy table [2500, 6000] leaves the banner up (the A case is red on it)', async () => {
  const r = await scenario(settle.heldRetrySchedule(false))
  assert.deepEqual([...settle.heldRetrySchedule(false)], [2500, 6000])
  assert.equal(r.retries, 2)
  assert.equal(r.at10, 'pending', 'legacy: nothing asks again after 6 s')
  assert.equal(r.at90, 'unmatched')
})

test('#182 A: a snapshot that was not applied counts as unresolved; the next slot runs', async () => {
  const r = await scenario(settle.heldRetrySchedule(true), { appliedAt: waited => waited !== 10000 })
  assert.equal(r.at10, 'pending', 'the 10 s snapshot had the reply but was dropped')
  assert.equal(r.at16, 'saved', 'the 15 s retry applies it')
  const results = r.trace.filter(e => e.event === 'held.retry.result')
  assert.deepEqual(results.map(e => [e.applied, e.savedHit]), [[true, false], [true, false], [false, false], [true, true]])
})

test('#182 A: never saved → retries the whole table (10 attempts) and ends unmatched at 90 s', async () => {
  const r = await scenario(settle.heldRetrySchedule(true), { savedAfterMs: Infinity })
  assert.equal(r.retries, 10)
  assert.equal(r.at90, 'unmatched')
  const table = settle.HELD_REPLY_RETRY_SCHEDULE_MS
  assert.deepEqual([...table], [2500, 6000, 10000, 15000, 22000, 30000, 40000, 55000, 70000, 85000])
  assert.ok(table[table.length - 1] < settle.HELD_REPLY_MAX_WAIT_MS)
  assert.deepEqual(r.trace.filter(e => e.event === 'held.retry').map(e => e.waitedMs), [...table])
})

test('#182 A: slots already passed are skipped (page reload at 20 s), stop() cancels the pending timer', async () => {
  const clock = virtualClock(T0 + 20000)
  let calls = 0
  const retry = settle.startHeldAutoRetry({
    held: { topicId: 'tp', text: ANSWER, startedAt: T0 - 1, endedAt: T0 },
    sync: async () => { calls += 1; return { applied: true, next: null } },
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now,
  })
  await clock.advanceTo(T0 + 22000)
  assert.equal(calls, 1, 'first attempt is the 22 s slot')
  retry.stop()
  assert.equal(clock.pending(), 0)
  await clock.advanceTo(T0 + 90000)
  assert.equal(calls, 1)
})

test('#182 A: plugin.json declares heldReplyRetrySchedule (boolean, default true)', () => {
  const prop = manifest.configSchema.properties.heldReplyRetrySchedule
  assert.equal(prop.type, 'boolean')
  assert.equal(prop.default, true)
  assert.match(prop.description, /false = rollback/)
})

// ---- B -------------------------------------------------------------------------------------------------

const LONG = Array.from({ length: 40 }, (_, i) => `第${i + 1}段：这是一段较长的总管回复正文，用来模拟宿主落稿时被截断的情况。`).join('\n')

test('#182 B ①: saved differs from the stream by a space / one character (similarity ≥ 0.9) → saved', () => {
  const held = { topicId: 'tp', text: ANSWER, startedAt: T0 - 20000, endedAt: T0, hostBoundary: 100 }
  const spaced = ANSWER.replace('已核对：', '已核对： ')
  assert.equal(settle.sameTurnSavedMatch(ANSWER, spaced), 'similar')
  const oneChar = ANSWER.replace('持续退避', '持续避让')
  assert.equal(settle.sameTurnSavedMatch(ANSWER, oneChar), 'similar')
  for (const saved of [spaced, oneChar]) {
    const view = settle.resolveHeldReply(held, [chief('m2', saved, 101)], T0 + 95000)
    assert.equal(view.status, 'saved', 'no banner and no text-mismatch at 90 s')
  }
})

// Text without whitespace or Markdown marks, so raw and normalized lengths are equal.
const prose = n => Array.from({ length: Math.ceil(n / 20) + 1 }, (_, i) => `第${String(i).padStart(4, '0')}句总管回复正文用来模拟截断情况。`).join('').slice(0, n)

for (const [streamChars, savedChars, why] of [[25000, 20000, '20000-char host clamp'], [6000, 4000, 'covers ≥50% of the stream']]) {
  test(`#182 B ②: saved = first ${savedChars} of a ${streamChars}-char stream (${why}) → prefix, saved`, () => {
    const stream = prose(streamChars)
    const saved = stream.slice(0, savedChars)
    assert.equal(settle.sameTurnSavedMatch(stream, saved), 'prefix')
    const held = { topicId: 'tp', text: stream, startedAt: T0 - 20000, endedAt: T0, hostBoundary: 100 }
    assert.equal(settle.resolveHeldReply(held, [chief('m2', saved, 101)], T0 + 95000).status, 'saved')
  })
}

test('#182 B ② a shorter prefix (200 chars) is not a saved copy', () => {
  const held = { topicId: 'tp', text: LONG, startedAt: T0 - 20000, endedAt: T0, hostBoundary: 100 }
  const short = LONG.slice(0, 200)
  assert.equal(settle.sameTurnSavedMatch(LONG, short), '')
  const view = settle.resolveHeldReply(held, [chief('m2', short, 101)], T0 + 95000)
  assert.equal(view.status, 'unmatched')
  assert.equal(view.diagnosis, 'text-mismatch')
})

test('#182 B ② counter-case: saved interim note (465) + unsaved 4000-char answer → pending, answer stays visible', () => {
  const interim = prose(465)
  const answer = '最终答复' + prose(3996)
  const stream = `${interim}\n\n${answer}`
  assert.equal(settle.normalizeForMatch(interim).length, 465)
  assert.equal(settle.sameTurnSavedMatch(stream, interim), '', 'a prefix covering ~10% is no truncation evidence')
  const held = { topicId: 'tp', text: stream, startedAt: T0 - 20000, endedAt: T0, hostBoundary: 100 }
  const view = settle.resolveHeldReply(held, [chief('m2', interim, 101)], T0 + 9000)
  assert.equal(view.status, 'pending')
  assert.ok(view.text.length > 0, 'the unsaved answer is still on screen')
  assert.equal(view.text, answer)
  assert.ok(settle.holdFinalReply({ topicId: 'tp', streamText: stream, startedAt: T0 - 1, hostBoundary: 100, messages: [chief('m2', interim, 101)] }))
})

test('#182 B ③ (counter-case): no new Chief message this turn → still missing-on-server', () => {
  const held = { topicId: 'tp', text: ANSWER, startedAt: T0 - 20000, endedAt: T0, hostBoundary: 100 }
  // An identical Chief text from an earlier turn (host id ≤ boundary) must not count.
  const messages = [chief('old', ANSWER, 100, T0 - 60000), { id: 'u', kind: 'human', text: ANSWER, createdAt: T0 - 19000, hostMessageId: '101' }]
  const view = settle.resolveHeldReply(held, messages, T0 + 95000)
  assert.equal(view.status, 'unmatched')
  assert.equal(view.diagnosis, 'missing-on-server')
  assert.equal(settle.resolveHeldReply(held, [], T0 + 9000).status, 'pending')
})

test('#182 B: an unrelated Chief message of the same turn does not count; head-tail rule needs both edges', () => {
  const held = { topicId: 'tp', text: LONG, startedAt: T0 - 20000, endedAt: T0, hostBoundary: 100 }
  assert.equal(settle.resolveHeldReply(held, [chief('m2', '好的，我先去看一下代码。', 101)], T0 + 95000).diagnosis, 'text-mismatch')
  const norm = settle.normalizeForMatch(LONG)
  const middleEdited = LONG.slice(0, 300) + '（中间改写过的一大段内容，与流式不同）'.repeat(42) + LONG.slice(-300)
  assert.ok(settle.normalizeForMatch(middleEdited).length >= norm.length * 0.9)
  assert.equal(settle.sameTurnSavedMatch(LONG, middleEdited), 'head-tail')
  const tailEdited = middleEdited.slice(0, -10) + '完全不同的结尾文字。'
  assert.equal(settle.sameTurnSavedMatch(LONG, tailEdited), '')
})

test('#182 B: holdFinalReply does not hold a reply whose same-turn saved copy matches by the fallback', () => {
  const stream = prose(25000)
  const clamped = stream.slice(0, 20000)
  assert.equal(settle.holdFinalReply({ topicId: 'tp', streamText: stream, startedAt: T0 - 1, hostBoundary: 100, messages: [chief('m2', clamped, 101)] }), null)
  assert.ok(settle.holdFinalReply({ topicId: 'tp', streamText: stream, startedAt: T0 - 1, hostBoundary: 100, messages: [] }))
})

// ---- C -------------------------------------------------------------------------------------------------

test('#182 C: client ring buffer is always on, keeps 50 entries and only whitelisted fields', () => {
  const sink = []
  const trace = settle.createHeldReplyTrace(sink)
  for (let i = 0; i < 60; i += 1) trace.record('held.retry', { topicId: 'tp', streamChars: 10, waitedMs: i, attempt: i + 1, source: 'auto', text: 'SECRET', reason: 'x' })
  assert.equal(trace.record('send.drawn', { topicId: 'tp' }), null)
  const snap = trace.snapshot()
  assert.equal(snap.length, 50)
  assert.equal(snap[0].waitedMs, 10)
  assert.deepEqual(Object.keys(snap[0]).sort(), ['at', 'attempt', 'event', 'source', 'streamChars', 'topicId', 'waitedMs'])
  snap[0].waitedMs = -1
  assert.equal(trace.snapshot()[0].waitedMs, 10, 'snapshot is a copy')
})

function rpcHarness(config = {}) {
  const rpcs = new Map()
  const ctx = { config, extensions: { rpc: { register(name, fn) { rpcs.set(name, fn); return () => rpcs.delete(name) } } } }
  registerAllRpcs(ctx, contract, {}, createHeldReplyTraceStore())
  return rpcs
}
const runA = { identity: { userId: 1, profile: 'default' } }
const runB = { identity: { userId: 2, profile: 'default' } }

test('#182 C: get-held-reply-trace returns the newest 50 entries of the caller only, plus the switch', async () => {
  const rpcs = rpcHarness()
  for (let i = 0; i < 55; i += 1) {
    const entry = settle.heldTraceEntry(i % 2 ? 'held.retry.result' : 'held.retry', { topicId: 'tp', streamChars: 5, waitedMs: i, applied: true, savedHit: false, attempt: i, source: 'auto' }, T0 + i)
    const out = await rpcs.get('record-held-reply-trace')({ entry }, runA)
    assert.equal(out.size, Math.min(50, i + 1))
  }
  const out = await rpcs.get('get-held-reply-trace')(null, runA)
  assert.equal(out.entries.length, 50)
  assert.equal(out.entries[0].waitedMs, 5)
  assert.equal(out.retryScheduleEnabled, true)
  assert.deepEqual((await rpcs.get('get-held-reply-trace')(null, runB)).entries, [], 'other identity sees nothing')
  assert.equal((await rpcHarness({ heldReplyRetrySchedule: false }).get('get-held-reply-trace')(null, runA)).retryScheduleEnabled, false)
})

test('#182 C: the trace RPCs reject anything outside the contract (no text, no extra fields)', async () => {
  const rpcs = rpcHarness()
  const entry = settle.heldTraceEntry('turn.end', { topicId: 'tp', streamChars: 3, savedHit: true }, T0)
  await assert.rejects(rpcs.get('record-held-reply-trace')({ entry: { ...entry, text: 'reply body' } }, runA), /unknown property text/)
  await assert.rejects(rpcs.get('record-held-reply-trace')({ entry: { ...entry, event: 'send.drawn' } }, runA), /not in enum/)
  await assert.rejects(rpcs.get('get-held-reply-trace')({ topicId: 'tp' }, runA), /expected null/)
  assert.ok(contract.rpc['get-held-reply-trace'] && contract.rpc['record-held-reply-trace'])
})
