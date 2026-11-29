// Todo #146: Run history UI readability (no tab counts, 2-line desktop / 1-line phone session labels,
// pagination 40 + 40, client-side search), server session list cap (1000 + sessionsTotal/sessionsTruncated),
// and per-topic snapshot message cap (40 newest messages per topic before fitSnapshotBudget).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import * as diffBudget from '../src/server/diff-budget.mjs'
import * as sessionTraceMod from '../src/server/session-trace.mjs'
import { detectCompletionEvents } from '../src/client/notifications.js'
import { loadClient, cleanupClient, mountElement, walk, hasClass, pkgRoot } from './helpers/mini-dom.mjs'

after(() => cleanupClient())

let cachedMod = null
async function getViewMod() {
  if (!cachedMod) cachedMod = await loadClient({ SessionTraceView: 'components/SessionTraceView.jsx' })
  return cachedMod
}

function make456Sessions() {
  // 35 chief + 244 build + 177 review = 456, interleaved timestamps so newest 40 span kinds
  const out = []
  let ts = 1_700_000_000_000
  for (let i = 1; i <= 35; i += 1) {
    out.push({
      sessionId: `chief-${i}`,
      kind: 'chief',
      label: `总管 · 话题 Alpha-${i} 用于验证超长标题在桌面端两行显示效果`,
      topicId: `topic-${i}`,
      projectId: 'proj-1',
      archived: i === 35,
      updatedAt: ts + i * 1000,
      running: i === 35,
    })
  }
  for (let i = 1; i <= 244; i += 1) {
    out.push({
      sessionId: `build-${i}`,
      kind: 'build',
      label: `#${i} 构建 · 任务标题 BuildTask-${i} 看板 UI 收细与边界测试验证`,
      todoId: `todo-${i}`,
      topicId: 'topic-1',
      projectId: 'proj-1',
      updatedAt: ts + 100_000 + i * 1000,
      running: false,
    })
  }
  for (let i = 1; i <= 177; i += 1) {
    out.push({
      sessionId: `review-${i}`,
      kind: 'review',
      label: `#${i} 审查 · 任务标题 ReviewTask-${i} 独立审查报告`,
      todoId: `todo-${i}`,
      topicId: 'topic-1',
      projectId: 'proj-1',
      updatedAt: ts + 50_000 + i * 1000,
      running: false,
    })
  }
  // Sort newest first just like listOwnedTraceSessions
  return out.sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt))
}

const traceOf = s => ({
  sessionId: s.sessionId,
  kind: s.kind,
  label: s.label,
  hostStatus: 'ok',
  running: Boolean(s.running),
  steps: [],
  toolCalls: 0,
  startedAt: 1700000000,
  lastActiveAt: 1700000010,
})

async function mountTrace(sessions, { sessionsTotal = sessions.length, sessionsTruncated = false } = {}) {
  const mod = await getViewMod()
  const calls = []
  const ctx = {
    rpc: {
      async call(name, args) {
        calls.push({ name, args })
        assert.equal(name, 'get-session-trace')
        const sid = args?.sessionId || ''
        if (!sid) {
          return { sessions, sessionsTotal, sessionsTruncated, trace: null }
        }
        const sel = sessions.find(s => s.sessionId === sid)
        return { sessions, trace: sel ? traceOf(sel) : null }
      },
    },
  }
  const mounted = await mountElement(mod, mod.React.createElement(mod.SessionTraceView, { ctx, onBack() {} }))
  const sessionIds = () => walk(mounted.container)
    .filter(el => el.localName === 'button' && /^trace-session-/.test(el.getAttribute('data-testid') || ''))
    .map(el => el.getAttribute('data-testid').slice('trace-session-'.length))
  return { ...mounted, calls, sessionIds }
}

function setupServer() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t146-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir)
  const orch = createOrchestrator({ db, dataDir, config: {}, log: { warn() {}, info() {} } })
  const fakeHost = {
    agents: { async list() { return { agents: [] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } } },
    async request() { return null },
    sessions: {
      async get(id) { return { session: { id, model: 'test-model' }, is_running: false } },
      async messages() { return { messages: [], total: 0 } },
    },
  }
  const run = { identity: { userId: 1, profile: 'default' }, host: fakeHost, messages: { emit() {} } }
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  const cleanup = () => { try { db.close() } catch {}; rmSync(root, { recursive: true, force: true }) }
  return { root, db, orch, run, cleanup }
}

function mediaBlocks(css) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const out = []
  let i = 0
  while (true) {
    const at = stripped.indexOf('@media', i)
    if (at < 0) break
    const q = stripped.slice(at, stripped.indexOf('{', at)).trim()
    let j = stripped.indexOf('{', at) + 1
    let depth = 1
    while (depth > 0 && j < stripped.length) {
      if (stripped[j] === '{') depth += 1
      else if (stripped[j] === '}') depth -= 1
      j += 1
    }
    out.push([q, stripped.slice(stripped.indexOf('{', at) + 1, j - 1)])
    i = j
  }
  return out
}

function lastDecl(cssText, selector, prop) {
  let val = null
  for (const m of cssText.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!m[1].split(',').map(s => s.trim()).includes(selector)) continue
    for (const d of m[2].split(';')) {
      const k = d.indexOf(':')
      if (k > 0 && d.slice(0, k).trim() === prop) val = d.slice(k + 1).trim()
    }
  }
  return val
}

/* ---------- A: Kind tabs omit numeric counts; labels stay exact ---------- */

test('A1) four kind tabs render exact 2-char Chinese labels with no numbers; top pill keeps total count', async () => {
  const sessions = make456Sessions()
  const v = await mountTrace(sessions)
  try {
    const expected = { all: '全部', chief: '总管', build: '构建', review: '审查' }
    for (const [k, label] of Object.entries(expected)) {
      const tab = v.q(`trace-kind-tab-${k}`)
      assert.ok(tab, `tab ${k} rendered`)
      assert.equal(tab.textContent, label, `tab ${k} textContent must be exact "${label}", got "${tab.textContent}"`)
      assert.ok(!/\d/.test(tab.textContent), `tab ${k} must not contain digits`)
    }
    const pill = walk(v.container).find(el => hasClass(el, 'ot-hub-count-pill'))
    assert.ok(pill, 'top count pill preserved')
    assert.equal(pill.textContent, '456 个会话')
  } finally { await v.unmount() }
})

test('A2) zero-count kind tab is still disabled and contains no digit; CSS removes tab count and preserves label ellipsis', async () => {
  const sessions = make456Sessions().filter(s => s.kind !== 'chief')
  const v = await mountTrace(sessions)
  try {
    const chiefTab = v.q('trace-kind-tab-chief')
    assert.ok(chiefTab)
    assert.equal(chiefTab.hasAttribute('disabled'), true, 'zero-count tab stays disabled')
    assert.equal(chiefTab.textContent, '总管', 'zero-count tab shows only label without 0')
  } finally { await v.unmount() }

  const rawCss = readFileSync(join(pkgRoot, 'src/client/styles.css'), 'utf8')
  const stripped = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.ok(!stripped.includes('.ek-trace-kind-tab-count'), '.ek-trace-kind-tab-count rule removed')
  assert.equal(lastDecl(stripped, '.ek-trace-kind-tab-label', 'text-overflow'), 'ellipsis', 'tab label ellipsis preserved')
  assert.equal(lastDecl(stripped, '.ek-trace-kind-tab-label', 'overflow'), 'hidden', 'tab label overflow preserved')
})

/* ---------- B: Session labels 2-line on desktop, 1-line on phone, #137 preserved ---------- */

test('B) session label uses 2-line clamp on desktop and 1-line ellipsis on phone (<=780px); #137 archived badge kept', async () => {
  const rawCss = readFileSync(join(pkgRoot, 'src/client/styles.css'), 'utf8')
  const stripped = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')
  const blocks = mediaBlocks(rawCss)
  let desktop = stripped
  for (const [, body] of blocks) desktop = desktop.replace(body, '')
  const phone = blocks.filter(([q]) => q === '@media (max-width: 780px)').map(([, b]) => b).join('\n')

  assert.equal(lastDecl(desktop, '.ek-trace-session-label', 'display'), '-webkit-box')
  assert.equal(lastDecl(desktop, '.ek-trace-session-label', '-webkit-line-clamp'), '2')
  assert.equal(lastDecl(phone, '.ek-trace-session-label', 'white-space'), 'nowrap')
  assert.equal(lastDecl(phone, '.ek-trace-session-label', 'text-overflow'), 'ellipsis')

  const sessions = make456Sessions()
  const archivedChief = sessions.find(s => s.archived)
  // Put archivedChief newest so it is in the initial 40
  archivedChief.updatedAt = Date.now() + 999_999
  const sorted = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)
  const v = await mountTrace(sorted)
  try {
    const btn = v.q(`trace-session-${archivedChief.sessionId}`)
    assert.ok(btn, 'archived session rendered')
    assert.equal(btn.getAttribute('title'), archivedChief.label, 'title attribute kept as tooltip fallback')
    const badge = walk(btn).find(el => hasClass(el, 'ek-trace-archived-badge'))
    assert.ok(badge, '#137 archived badge preserved')
    assert.equal(badge.textContent, '已归档')
  } finally { await v.unmount() }
})

/* ---------- C: Pagination (40 + 40) and client-side search ---------- */

test('C1) initial list renders newest 40 sessions with 已显示 40 / 456 and 再显示 40 个 button; clicking adds 40', async () => {
  const sessions = make456Sessions()
  const v = await mountTrace(sessions)
  try {
    assert.equal(v.sessionIds().length, 40, 'default renders 40 sessions')
    const moreBtn = v.q('trace-show-more')
    assert.ok(moreBtn, 'trace-show-more button rendered')
    assert.equal(moreBtn.textContent, '再显示 40 个')
    const listText = walk(v.container).find(el => hasClass(el, 'ek-trace-list'))?.textContent || ''
    assert.ok(listText.includes('已显示 40 / 456'), `expected "已显示 40 / 456" in list, got tail: ${listText.slice(-80)}`)

    await v.click(moreBtn)
    assert.equal(v.sessionIds().length, 80, 'clicking show-more adds 40 sessions')
    const listText2 = walk(v.container).find(el => hasClass(el, 'ek-trace-list'))?.textContent || ''
    assert.ok(listText2.includes('已显示 80 / 456'), 'footer updates to 已显示 80 / 456')
  } finally { await v.unmount() }
})

test('C2) search filters case-insensitively by #number, title, or topic without 40-item cap; clearing restores 40 limit; empty shows 没有匹配的会话。', async () => {
  const sessions = make456Sessions()
  const v = await mountTrace(sessions)
  try {
    const searchInput = v.q('trace-session-search')
    assert.ok(searchInput, 'trace-session-search rendered')
    assert.equal(searchInput.getAttribute('placeholder'), '搜索编号、标题或话题')

    // Search #145 -> matches build-145 and review-145 (even though #145 is older than newest 40)
    await v.input(searchInput, '#145')
    assert.deepEqual(v.sessionIds().sort(), ['build-145', 'review-145'])
    assert.equal(v.q('trace-show-more'), null, 'no pagination button during search')

    // Case-insensitive search matching >40 items -> bypasses 40-item cap!
    await v.input(searchInput, 'reviewtask-')
    assert.equal(v.sessionIds().length, 177, 'all 177 matching review sessions shown without 40 cap')

    // Topic name search (case-insensitive)
    await v.input(searchInput, 'alpha-12')
    assert.deepEqual(v.sessionIds(), ['chief-12'])

    // No match -> exact empty sentence
    await v.input(searchInput, 'zz-not-existing-keyword-999')
    assert.equal(v.sessionIds().length, 0)
    const listText = walk(v.container).find(el => hasClass(el, 'ek-trace-list'))?.textContent || ''
    assert.ok(listText.includes('没有匹配的会话。'), `expected 没有匹配的会话。, got: ${listText}`)

    // Clear search -> back to 40-item limit
    await v.input(searchInput, '')
    assert.equal(v.sessionIds().length, 40, 'clearing search restores 40-item cap')
    assert.ok(v.q('trace-show-more'), 'show-more returns after clearing search')
  } finally { await v.unmount() }
})

test('C3) control: small list (<=40 sessions) renders all items without trace-show-more button', async () => {
  const small = make456Sessions().slice(0, 6)
  const v = await mountTrace(small)
  try {
    assert.equal(v.sessionIds().length, 6)
    assert.equal(v.q('trace-show-more'), null)
  } finally { await v.unmount() }
})

/* ---------- D: Server 1000-session cap + sessionsTotal / sessionsTruncated + UI banner ---------- */

test('D1) getSessionTrace caps sessions at 1000 when >1000 exist and reports sessionsTotal & sessionsTruncated', async () => {
  assert.equal(sessionTraceMod.TRACE_MAX_SESSIONS, 1000)
  const ctx = setupServer()
  try {
    // Insert 1200 chief topics directly with strictly increasing updated_at
    const now = 1_700_000_000_000
    const raw = new DatabaseSync(join(ctx.root, 'data', 'ekko-todo.sqlite'))
    const stmt = raw.prepare('UPDATE topics SET updated_at = ? WHERE id = ?')
    for (let i = 1; i <= 1200; i += 1) {
      const tp = ctx.db.createTopic(1, 'default', { title: `Topic ${i}` })
      ctx.db.updateTopic(1, 'default', tp.id, { chiefSessionId: `sess-c-${i}` })
      stmt.run(now + i * 1000, tp.id)
    }
    raw.close()
    const res = await ctx.orch.getSessionTrace(ctx.run, {})
    assert.equal(res.sessions.length, 1000, 'sessions capped to newest 1000')
    assert.equal(res.sessionsTotal, 1200, 'sessionsTotal reports real count 1200')
    assert.equal(res.sessionsTruncated, true, 'sessionsTruncated is true')
    assert.equal(res.sessions[0].sessionId, 'sess-c-1200', 'newest session first')
    assert.equal(res.sessions[999].sessionId, 'sess-c-201', 'oldest of newest 1000 is #201')
    assert.equal(res.trace, null)

    // With sessionId: existing contract unchanged (no sessionsTotal / sessionsTruncated attached),
    // and an older session (#1) beyond the 1000 cap is still owned and readable.
    const detail = await ctx.orch.getSessionTrace(ctx.run, { sessionId: 'sess-c-1' })
    assert.equal(detail.sessionsTotal, undefined, 'sessionsTotal omitted when sessionId given')
    assert.equal(detail.sessionsTruncated, undefined, 'sessionsTruncated omitted when sessionId given')
    assert.equal(detail.trace.sessionId, 'sess-c-1')
  } finally { ctx.cleanup() }
})

test('D2) control: getSessionTrace with <=1000 sessions returns all with sessionsTruncated=false', async () => {
  const ctx = setupServer()
  try {
    for (let i = 1; i <= 5; i += 1) {
      const tp = ctx.db.createTopic(1, 'default', { title: `T${i}` })
      ctx.db.updateTopic(1, 'default', tp.id, { chiefSessionId: `sess-small-${i}` })
    }
    const res = await ctx.orch.getSessionTrace(ctx.run, {})
    assert.equal(res.sessions.length, 5)
    assert.equal(res.sessionsTotal, 5)
    assert.equal(res.sessionsTruncated, false)
  } finally { ctx.cleanup() }
})

test('D3) UI shows 只显示最近 1000 个会话。 below search box when sessionsTruncated=true, hidden when false', async () => {
  const sessions = make456Sessions()
  const vTrunc = await mountTrace(sessions, { sessionsTotal: 1200, sessionsTruncated: true })
  try {
    const note = vTrunc.q('trace-sessions-truncated')
    assert.ok(note, 'truncation notice rendered when sessionsTruncated=true')
    assert.equal(note.textContent, '只显示最近 1000 个会话。')
  } finally { await vTrunc.unmount() }

  const vNormal = await mountTrace(sessions, { sessionsTotal: 456, sessionsTruncated: false })
  try {
    assert.equal(vNormal.q('trace-sessions-truncated'), null, 'truncation notice hidden when sessionsTruncated=false')
  } finally { await vNormal.unmount() }
})

/* ---------- E: Per-topic snapshot cap (C6A: active topics keep newest 20, inactive omit messages; DB untouched) ---------- */

test('E) getSnapshot caps active topics to newest 20 messages and omits inactive topic messages before fitSnapshotBudget, leaving DB untouched', async () => {
  assert.equal(diffBudget.MAX_TOPIC_MESSAGES_IN_VIEW, 40)
  const ctx = setupServer()
  try {
    const big = ctx.db.createTopic(1, 'default', { title: '大话题' })
    ctx.db.updateTopic(1, 'default', big.id, { isRunning: true })
    const small = ctx.db.createTopic(1, 'default', { title: '小话题' })
    ctx.db.updateTopic(1, 'default', small.id, { isRunning: true })
    const idle = ctx.db.createTopic(1, 'default', { title: '非活跃话题' })
    const baseTs = Date.now() - 1_000_000
    for (let i = 1; i <= 200; i += 1) {
      ctx.db.addTopicMessage(1, 'default', big.id, {
        kind: i % 2 ? 'human' : 'chief',
        text: `big-msg-${i}`,
        createdAt: baseTs + i * 10,
      })
    }
    for (let i = 1; i <= 5; i += 1) {
      ctx.db.addTopicMessage(1, 'default', small.id, {
        kind: i % 2 ? 'human' : 'chief',
        text: `small-msg-${i}`,
        createdAt: baseTs + i * 10,
      })
    }
    for (let i = 1; i <= 30; i += 1) {
      ctx.db.addTopicMessage(1, 'default', idle.id, {
        kind: i % 2 ? 'human' : 'chief',
        text: `idle-msg-${i}`,
        createdAt: baseTs + i * 10,
      })
    }

    const snap = await ctx.orch.getSnapshot(ctx.run)
    assert.equal(snap.snapshotTrimmed, undefined, 'total snapshot is well under 1.5 MB budget; per-topic cap applied first')
    const snapBig = snap.topics.find(t => t.id === big.id)
    const snapSmall = snap.topics.find(t => t.id === small.id)
    const snapIdle = snap.topics.find(t => t.id === idle.id)
    assert.ok(snapBig && snapSmall && snapIdle)
    assert.equal(snapBig.messages.length, 20, '200-msg active topic capped to 20 newest (C6A)')
    assert.equal(snapBig.messagesOmitted, 180, '200-msg active topic reports messagesOmitted=180')
    assert.equal(snapBig.messages[0].text, 'big-msg-181', 'oldest kept is #181')
    assert.equal(snapBig.messages[19].text, 'big-msg-200', 'newest kept is #200')

    assert.equal(snapSmall.messages.length, 5, '5-msg active topic keeps all 5')
    assert.equal(snapSmall.messagesOmitted, 0, '5-msg active topic reports messagesOmitted=0')

    assert.equal(snapIdle.messages.length, 0, 'inactive topic omits messages in C6A shell snapshot')
    assert.equal(snapIdle.messagesOmitted, 30, 'inactive topic reports full messagesOmitted=30')
    assert.ok(snapBig.messages.length + snapSmall.messages.length + snapIdle.messages.length < 235, 'total snapshot messages reduced before budget')

    // DB untouched
    assert.equal(ctx.db.getTopic(1, 'default', big.id).messages.length, 200, 'DB still stores all 200 messages')
    assert.equal(ctx.db.getTopic(1, 'default', small.id).messages.length, 5, 'DB still stores all 5 messages')
    assert.equal(ctx.db.getTopic(1, 'default', idle.id).messages.length, 30, 'DB still stores all 30 idle messages')
  } finally { ctx.cleanup() }
})

/* ---------- F: Notification fires after 40-msg cap when last message id changes with kind=chief ---------- */

function makeWindowMsgs(startIdx, count, lastKind = 'chief') {
  return Array.from({ length: count }, (_, idx) => {
    const n = startIdx + idx
    const isLast = idx === count - 1
    return {
      id: `msg-${n}`,
      kind: isLast ? lastKind : (n % 2 ? 'human' : 'chief'),
      text: `message body ${n}`,
    }
  })
}

test('F1) detectCompletionEvents fires 大总管已完成回复 when capped 40-msg topic gets a new chief reply (omitted 10->11)', () => {
  const prevState = {
    todos: [],
    topics: [{
      id: 'tp-cap',
      title: '长对话话题',
      isRunning: true,
      lastError: '',
      brief: { waitingOnYou: '' },
      messages: makeWindowMsgs(11, 40, 'human'),
      messagesOmitted: 10,
    }],
  }
  const nextState = {
    todos: [],
    topics: [{
      id: 'tp-cap',
      title: '长对话话题',
      isRunning: false,
      lastError: '',
      brief: { waitingOnYou: '' },
      messages: makeWindowMsgs(12, 40, 'chief'),
      messagesOmitted: 11,
    }],
  }
  assert.equal(prevState.topics[0].messages.length, 40)
  assert.equal(nextState.topics[0].messages.length, 40)
  const evs = detectCompletionEvents(prevState, nextState)
  assert.equal(evs.length, 1, 'chief completion event must fire even when capped length stays 40')
  assert.equal(evs[0].id, 'chief-done:tp-cap:msg-51')
  assert.equal(evs[0].tone, 'success')
  assert.equal(evs[0].title, '大总管已完成回复 · 长对话话题')
  assert.equal(evs[0].topicId, 'tp-cap')
})

test('F2) detectCompletionEvents does NOT fire when last message id changes but kind !== chief', () => {
  for (const kind of ['human', 'system']) {
    const prevState = {
      todos: [],
      topics: [{
        id: 'tp-cap',
        title: '长对话话题',
        isRunning: true,
        lastError: '',
        brief: { waitingOnYou: '' },
        messages: makeWindowMsgs(11, 40, 'chief'),
        messagesOmitted: 10,
      }],
    }
    const nextState = {
      todos: [],
      topics: [{
        id: 'tp-cap',
        title: '长对话话题',
        isRunning: false,
        lastError: '',
        brief: { waitingOnYou: '' },
        messages: makeWindowMsgs(12, 40, kind),
        messagesOmitted: 11,
      }],
    }
    const evs = detectCompletionEvents(prevState, nextState)
    assert.deepEqual(evs, [], `must not notify when new last message has kind=${kind}`)
  }
})

/* ---------- G: Search by topic title hits chief + build + review via server topicTitle ---------- */

test('G) listOwnedTraceSessions attaches topicTitle and UI search by topic name hits chief, build and review sessions', async () => {
  const ctx = setupServer()
  try {
    const proj = ctx.db.createProject(1, 'default', { name: 'ekko-todo', path: '/tmp/ekko-todo' })
    const tpA = ctx.db.createTopic(1, 'default', { title: '量子导航专项', projectId: proj.id })
    ctx.db.updateTopic(1, 'default', tpA.id, { chiefSessionId: 'sess-chief-a' })
    const tdA = ctx.db.createTodo(1, 'default', {
      projectId: proj.id,
      topicId: tpA.id,
      title: '修复路由超时',
      spec: 'spec',
    })
    ctx.db.updateTodo(1, 'default', tdA.id, {
      buildSessionId: 'sess-build-a',
      reviewSessionId: 'sess-review-a',
    })

    const tpB = ctx.db.createTopic(1, 'default', { title: '无关话题 Beta', projectId: proj.id })
    ctx.db.updateTopic(1, 'default', tpB.id, { chiefSessionId: 'sess-chief-b' })
    const tdB = ctx.db.createTodo(1, 'default', {
      projectId: proj.id,
      topicId: tpB.id,
      title: '另一个任务',
      spec: 'spec',
    })
    ctx.db.updateTodo(1, 'default', tdB.id, { buildSessionId: 'sess-build-b' })

    const res = await ctx.orch.getSessionTrace(ctx.run, {})
    const byId = Object.fromEntries(res.sessions.map(s => [s.sessionId, s]))
    assert.equal(byId['sess-chief-a'].topicTitle, '量子导航专项', 'chief session carries topicTitle')
    assert.equal(byId['sess-build-a'].topicTitle, '量子导航专项', 'build session carries topicTitle from td.topicId')
    assert.equal(byId['sess-review-a'].topicTitle, '量子导航专项', 'review session carries topicTitle from td.topicId')
    assert.equal(byId['sess-build-b'].topicTitle, '无关话题 Beta', 'other build session carries its own topicTitle')

    // End-to-end UI search using the exact server response
    const v = await mountTrace(res.sessions, { sessionsTotal: res.sessionsTotal, sessionsTruncated: res.sessionsTruncated })
    try {
      const search = v.q('trace-session-search')
      await v.input(search, '量子导航')
      assert.deepEqual(
        v.sessionIds().sort(),
        ['sess-build-a', 'sess-chief-a', 'sess-review-a'],
        'searching topic title hits chief, build and review sessions of that topic',
      )
    } finally { await v.unmount() }

    // Ensure SessionTraceView.jsx has no dead search field reads (s.title / s.number)
    const viewSrc = readFileSync(join(pkgRoot, 'src/client/components/SessionTraceView.jsx'), 'utf8')
    assert.doesNotMatch(viewSrc, /\bs\.title\b/, 'no dead s.title read in SessionTraceView.jsx')
    assert.doesNotMatch(viewSrc, /\bs\.number\b/, 'no dead s.number read in SessionTraceView.jsx')
  } finally { ctx.cleanup() }
})
