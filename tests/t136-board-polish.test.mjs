/**
 * Todo #136: 看板 UI 收细
 * A. 空态文案（done 逐字、todo boardEmpty 一句动作、doing/confirm 保留）
 * B. 已完成列 7 天窗口（纯函数不读时钟 + 边界 + 回落 + 看板计数一致 + 全部/近 7 天切换）
 * C. 变斜跳入动效（y/scale/rotate 同步过冲 + 首次进场同语言 + 脉冲 <= 0.9s + reduced motion）
 * D. 折叠改为专门小按钮（列头与 rail 不再整条可点、小按钮键盘可达与 aria-label、点击折叠/展开）
 * E. AI 味文案清理覆盖断言
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  window, walk, hasClass, byTestId, FakeElement,
  installPageEnvironment, loadClient, mountElement, cleanupClient,
} from './helpers/mini-dom.mjs'
import { DONE_WINDOW_MS, doneLaneWindow, laneEmptyView } from '../src/client/trust-view.js'
import { CARD_MOTION, CARD_LAND_SPRING, CARD_SPRING, cardLayoutTransition, cardMotionProps } from '../src/client/motion.js'
import { COMMAND_CONFIRM_COPY } from '../src/client/chief-commands.js'
import { dangerCopy } from '../src/client/interaction.js'

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
const css = read('../src/client/styles.css')
const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000

after(() => cleanupClient())

const PANE = { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0 }
function installGeometry() {
  const proto = FakeElement.prototype
  const had = ['getBoundingClientRect', 'querySelector'].map(k => [k, Object.prototype.hasOwnProperty.call(proto, k), proto[k]])
  proto.getBoundingClientRect = function () { return PANE }
  proto.querySelector = function (sel) {
    const m = /^\[data-testid="([^"]+)"\]$/.exec(sel)
    return m ? byTestId(this, m[1]) : null
  }
  return () => { for (const [k, own, v] of had) { if (own) proto[k] = v; else delete proto[k] } }
}

const makeCard = (id, phase, extra = {}) => ({
  id,
  number: Number(id.replace(/\D/g, '')) || 1,
  title: `任务 ${id}`,
  phase,
  gateOwner: 'none',
  projectId: 'p1',
  kind: 'feature',
  createdAt: 1000,
  updatedAt: 1000,
  evidence: {},
  ...extra,
})

// ---- A. Empty lane copy ------------------------------------------------------------------------------------

test('#136 A: empty lane copy matches exact wording for all four lanes', () => {
  assert.equal(laneEmptyView({ laneId: 'done', hasFilters: false, boardEmpty: false }).text, '已完成仅显示最近七天的。')
  assert.equal(laneEmptyView({ laneId: 'done', hasFilters: false, boardEmpty: true }).text, '已完成仅显示最近七天的。')
  assert.equal(laneEmptyView({ laneId: 'todo', hasFilters: false, boardEmpty: true }).text, '看板还是空的，新建任务或在左侧告诉总管目标。')
  assert.doesNotMatch(laneEmptyView({ laneId: 'todo', hasFilters: false, boardEmpty: true }).text, /它会|拆成任务放到这里/)
  assert.equal(laneEmptyView({ laneId: 'todo', hasFilters: false, boardEmpty: false }).text, '没有等待开始的任务。')
  assert.equal(laneEmptyView({ laneId: 'doing', hasFilters: false, boardEmpty: false }).text, '没有正在执行的任务。')
  assert.equal(laneEmptyView({ laneId: 'confirm', hasFilters: false, boardEmpty: false }).text, '没有需要处理的任务。')
  assert.equal(laneEmptyView({ laneId: 'done', hasFilters: true, boardEmpty: false }).text, '没有符合筛选条件的任务。')
})

test('#144: doing and confirm empty lane copy omits mechanism explanation phrases', () => {
  const doingText = laneEmptyView({ laneId: 'doing', hasFilters: false, boardEmpty: false }).text
  const confirmText = laneEmptyView({ laneId: 'confirm', hasFilters: false, boardEmpty: false }).text
  assert.doesNotMatch(doingText, /会出现在这里|需要验收或合并/)
  assert.doesNotMatch(confirmText, /会出现在这里|需要验收或合并/)
})

// ---- B. Done 7-day window (pure function + mounted board) --------------------------------------------------

test('#136 B: doneLaneWindow enforces 7x24h boundary, createdAt fallback, and never reads Date.now()', () => {
  assert.equal(DONE_WINDOW_MS, 7 * DAY_MS)
  assert.doesNotMatch(doneLaneWindow.toString(), /Date\.now/, 'pure function must not call Date.now()')

  const now = 1_760_000_000_000
  const cards = [
    makeCard('in-6d23h', 'done', { updatedAt: now - (7 * DAY_MS - HOUR_MS), createdAt: now - 20 * DAY_MS }),
    makeCard('edge-7d', 'done', { updatedAt: now - 7 * DAY_MS, createdAt: now - 20 * DAY_MS }),
    makeCard('out-7d1h', 'done', { updatedAt: now - (7 * DAY_MS + HOUR_MS), createdAt: now - 20 * DAY_MS }),
    makeCard('fallback-in', 'done', { updatedAt: 0, createdAt: now - 2 * DAY_MS }),
    makeCard('fallback-out', 'done', { updatedAt: undefined, createdAt: now - 8 * DAY_MS }),
  ]

  // Poison Date.now to prove doneLaneWindow never reads the system clock.
  const realNow = Date.now
  Date.now = () => { throw new Error('Date.now must not be called inside doneLaneWindow') }
  try {
    const r1 = doneLaneWindow({ cards, now })
    const r2 = doneLaneWindow({ cards, now })
    assert.deepEqual(r1.shown.map(c => c.id), ['in-6d23h', 'edge-7d', 'fallback-in'])
    assert.deepEqual(r1.hidden.map(c => c.id), ['out-7d1h', 'fallback-out'])
    assert.deepEqual(r2.shown.map(c => c.id), r1.shown.map(c => c.id), 'repeated call with fixed now gives identical output')
    assert.deepEqual(r2.hidden.map(c => c.id), r1.hidden.map(c => c.id))
  } finally {
    Date.now = realNow
  }
})

test('#136 B: KanbanBoard done lane shows 7-day window by default, aligns all counts, and toggles 全部 / 近 7 天', async () => {
  const undoEnv = installPageEnvironment({ width: 1440 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const recent3 = [
    makeCard('d1', 'done', { number: 1, title: '近一天完成', updatedAt: now - 1 * DAY_MS }),
    makeCard('d2', 'done', { number: 2, title: '近三天完成', updatedAt: now - 3 * DAY_MS }),
    makeCard('d3', 'done', { number: 3, title: '刚好七天完成', updatedAt: now - 7 * DAY_MS }),
  ]
  const old2 = [
    makeCard('d4', 'done', { number: 4, title: '八天前完成A', updatedAt: now - 8 * DAY_MS }),
    makeCard('d5', 'done', { number: 5, title: '十天前完成B', updatedAt: now - 10 * DAY_MS }),
  ]
  const el = todos => mod.React.createElement(mod.KanbanBoard, {
    projects: [{ id: 'p1', name: 'demo' }],
    agents: [],
    topics: [],
    todos,
    selectedProjectId: 'all',
    activeTopicId: '',
    selectedTodoId: '',
    onlyHumanAttention: false,
    boardExpanded: false,
    now,
    onOpenTodo() {},
  })
  const view = await mountElement(mod, el([...recent3, ...old2]))
  try {
    const doneLane = view.q('lane-done')
    const renderedInDone = () => walk(doneLane).filter(n => hasClass(n, 'ot-card'))
    assert.equal(renderedInDone().length, 3, 'only 3 in-window done cards rendered by default')
    assert.equal(view.q('lane-count-done').textContent, '3', 'lane head count matches rendered cards')
    assert.match(view.q('board-lane-tab-done').textContent, /3/, 'phone tab count matches rendered cards')

    const toggleBtn = view.q('lane-done-window-toggle')
    assert.ok(toggleBtn, 'window toggle button shown when hidden > 0')
    assert.equal(toggleBtn.textContent, '全部')
    assert.equal(toggleBtn.getAttribute('title'), '还有 2 张更早完成的任务')

    await view.click(toggleBtn)
    assert.equal(renderedInDone().length, 5, 'clicking 全部 shows all 5 done cards')
    assert.equal(view.q('lane-count-done').textContent, '5', 'count updates to 5')
    assert.match(view.q('board-lane-tab-done').textContent, /5/, 'phone tab count updates to 5')
    assert.equal(view.q('lane-done-window-toggle').textContent, '近 7 天')

    await view.click(view.q('lane-done-window-toggle'))
    assert.equal(renderedInDone().length, 3, 'clicking 近 7 天 returns to 7-day window')
    assert.equal(view.q('lane-count-done').textContent, '3')
    assert.equal(view.q('lane-done-window-toggle').textContent, '全部')

    // When hidden === 0, no toggle button is rendered.
    await view.rerender(el(recent3))
    assert.equal(view.q('lane-done-window-toggle'), null, 'no toggle button when hidden === 0')
    assert.equal(view.q('lane-count-done').textContent, '3')
  } finally {
    await view.unmount()
    undoGeo()
    undoEnv()
  }
})

// ---- C. Tilted hop-in landing & entrance motion ------------------------------------------------------------

test('#136 C: landing and entrance share tilted hop-in motion, pulse <= 0.9s, reduced motion stays static', () => {
  assert.ok(CARD_MOTION.landFromPx >= 8 && CARD_MOTION.landFromPx <= 14)
  assert.ok(CARD_MOTION.landFromRotateDeg <= -2 && CARD_MOTION.landFromRotateDeg >= -4)
  assert.ok(CARD_MOTION.landFromScale >= 0.94 && CARD_MOTION.landFromScale < 0.98)
  assert.ok(CARD_MOTION.landPulseMs <= 900 && CARD_MOTION.landedClassMs <= 900)
  assert.ok(CARD_MOTION.enterFromRotateDeg < 0, 'entrance shares tilted direction')

  const land = cardMotionProps({ landing: true })
  assert.deepEqual(land.animate.y, [CARD_MOTION.landFromPx, 0])
  assert.deepEqual(land.animate.scale, [CARD_MOTION.landFromScale, 1])
  assert.deepEqual(land.animate.rotate, [CARD_MOTION.landFromRotateDeg, 0])
  assert.equal(land.transition.y, CARD_LAND_SPRING)
  assert.equal(land.transition.scale, CARD_LAND_SPRING)
  assert.equal(land.transition.rotate, CARD_LAND_SPRING)

  const enter = cardMotionProps({ enterDelayMs: 32 })
  assert.equal(enter.initial.rotate, CARD_MOTION.enterFromRotateDeg)
  assert.equal(enter.transition.rotate.delay, 0.032)

  const reduced = cardMotionProps({ landing: true, enterDelayMs: 32, reduced: true })
  assert.equal(reduced.initial, false)
  assert.deepEqual(reduced.animate, { opacity: 1, y: 0, scale: 1, rotate: 0 })
  assert.equal(reduced.transition.duration, 0)

  assert.match(css, /--ot-dur-card-land:\s*820ms;/)
  assert.match(css, /\.ot-card-slot\s*\{\s*width:\s*100%;\s*flex:\s*none;\s*\}/)
  assert.match(css, /\.ot-card\.is-landed--doing \{ animation: otLandDoing var\(--ot-dur-card-land\)/)
  assert.match(css, /\.ot-card\.is-landed--done \{ animation: otLandDone var\(--ot-dur-card-land\)/)
  assert.doesNotMatch(css, /otLand(?:Doing|Confirm|Done|Neutral)\s+1\.[14]s/, 'old 1.4s / 1.1s pulses are gone')

  assert.equal(cardLayoutTransition(false).layout, CARD_SPRING, 'outer layout slot uses CARD_SPRING')
  assert.equal(cardLayoutTransition(true).duration, 0, 'reduced motion disables outer layout flight')
  const boardSrc = read('../src/client/components/KanbanBoard.jsx')
  // Todo 225: the projection is switched off (liveLayout=false) only while the chat/board divider is dragged.
  assert.match(boardSrc, /<m\.div[\s\S]*?layout=\{liveLayout \? 'position' : false\}[\s\S]*?layoutId=\{liveLayout \? `todo-card-\$\{td\.id\}` : undefined\}[\s\S]*?className="ot-card-slot"/, 'outer slot carries layout projection')
  assert.doesNotMatch(boardSrc, /<m\.button[^>]*layoutId=/, 'inner motion button is decoupled from layout projection so rotate is never mixed to 0')
})

// ---- D. Dedicated fold / unfold icon button ----------------------------------------------------------------

test('#136 D: lane head and collapsed rail are non-interactive; only fold/unfold icon buttons toggle collapse', async () => {
  const undoEnv = installPageEnvironment({ width: 1440 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const view = await mountElement(mod, mod.React.createElement(mod.KanbanBoard, {
    projects: [{ id: 'p1', name: 'demo' }],
    agents: [],
    topics: [],
    todos: [makeCard('t1', 'building', { updatedAt: now - 1000 })],
    selectedProjectId: 'all',
    activeTopicId: '',
    selectedTodoId: '',
    onlyHumanAttention: false,
    boardExpanded: false,
    now,
    onOpenTodo() {},
  }))
  try {
    const laneDoing = view.q('lane-doing')
    const head = walk(laneDoing).find(n => hasClass(n, 'ot-lane-head'))
    assert.ok(head, 'lane head exists')
    assert.notEqual(head.localName, 'button', 'lane head is no longer a button')

    const foldBtn = view.q('lane-fold-doing')
    assert.ok(foldBtn, 'fold button exists')
    assert.equal(foldBtn.localName, 'button')
    assert.equal(foldBtn.getAttribute('type'), 'button')
    assert.equal(foldBtn.getAttribute('aria-label'), '折叠「执行中」列')

    // Clicking lane head does NOT collapse the lane.
    await view.click(head)
    assert.ok(!hasClass(view.q('lane-doing'), 'ot-lane--collapsed'), 'clicking lane head keeps lane open')

    // Clicking the dedicated fold icon button collapses the lane into rail.
    await view.click(foldBtn)
    const rail = view.q('lane-doing')
    assert.ok(hasClass(rail, 'ot-lane--collapsed'), 'fold button collapses lane into rail')
    assert.notEqual(rail.localName, 'button', 'rail container itself is not a button')

    const unfoldBtn = view.q('lane-unfold-doing')
    assert.ok(unfoldBtn, 'unfold button exists in rail')
    assert.equal(unfoldBtn.localName, 'button')
    assert.equal(unfoldBtn.getAttribute('aria-label'), '展开「执行中」列')

    // Clicking the rail container / count does NOT unfold.
    await view.click(rail)
    assert.ok(hasClass(view.q('lane-doing'), 'ot-lane--collapsed'), 'clicking rail does not unfold')

    // Clicking the dedicated unfold button restores expanded lane.
    await view.click(unfoldBtn)
    assert.ok(!hasClass(view.q('lane-doing'), 'ot-lane--collapsed'), 'unfold button expands lane')
    assert.ok(view.q('lane-fold-doing'), 'fold button is back')

    // CSS: collapsed rail has no cursor: pointer.
    const collapsedRule = css.match(/\.ot-lane--collapsed\s*\{[^}]*\}/g) || []
    for (const r of collapsedRule) assert.doesNotMatch(r, /cursor:\s*pointer/, 'rail container has no cursor: pointer')
  } finally {
    await view.unmount()
    undoGeo()
    undoEnv()
  }
})

// ---- E. AI-flavored copy cleanup assertions ----------------------------------------------------------------

test('#136 E: cleaned client copy has no 一键 / 为你 / 点击X / 任务卡片 regression', async () => {
  // Pure copy modules
  assert.equal(COMMAND_CONFIRM_COPY.compress.body[2], '只压缩大总管会话，不影响正在执行的任务（开发 / 审查会话）。')
  assert.equal(COMMAND_CONFIRM_COPY.clear.body[1], '插件的聊天记录和任务保留不动。')
  assert.equal(dangerCopy('topic', { title: '测试话题' }).body[1], '话题里的任务保留在看板上。')

  // Minimal rendering assertions for edited UI components
  const undoEnv = installPageEnvironment({ width: 1440 })
  try {
    const mod = await loadClient({
      HomeQuotaStrip: 'components/HomeQuotaStrip.jsx',
      QuotaHub: 'components/QuotaHub.jsx',
      AvatarPicker: 'components/AvatarKit.jsx',
    })
    const strip = await mountElement(mod, mod.React.createElement(mod.HomeQuotaStrip, {
      providers: [
        { id: 'kimi', providerType: 'kimi', name: 'Kimi', enabled: true, lastSnapshot: null },
        { id: 'codex', providerType: 'codex', name: 'Codex', enabled: true, lastSnapshot: { status: 'unconfigured' } },
      ],
      onOpenQuotaHub() {},
    }))
    const titles = walk(strip.container).map(n => n.getAttribute?.('title') || '').filter(Boolean)
    assert.ok(titles.some(t => t.includes('Kimi · 查看详情')), 'HomeQuotaStrip idle tooltip')
    assert.ok(titles.some(t => t.includes('Codex · 去配置')), 'HomeQuotaStrip unconfigured tooltip')
    assert.ok(titles.every(t => !/点击查看|点击配置/.test(t)))
    await strip.unmount()

    const hub = await mountElement(mod, mod.React.createElement(mod.QuotaHub, {
      providers: [],
      onSaveProvider() {},
      onDeleteProvider() {},
      onRefreshAll() {},
      onRefreshOne() {},
    }))
    assert.match(hub.container.textContent, /打开「管理订阅源」按需开启。/)
    assert.doesNotMatch(hub.container.textContent, /点击「管理订阅源」/)
    await hub.unmount()

    const avatar = await mountElement(mod, mod.React.createElement(mod.AvatarPicker, {
      mode: 'agent',
      value: 'preset:chief-compass',
      onChange() {},
    }))
    assert.equal(avatar.q('btn-open-avatar-gallery').getAttribute('title'), '更换头像')
    await avatar.unmount()
  } finally {
    undoEnv()
  }

  // Remaining edited source files do not regress to old phrases
  const checks = [
    ['../src/client/components/KanbanBoard.jsx', /title="打开批复确认窗口"/, /点击打开批复|点击查看详情|点击折叠|点击展开/],
    ['../src/client/components/KanbanBoard.jsx', /title="打开详情，或拖入左侧输入框引用"/, /点击查看详情/],
    ['../src/client/components/ChatPane.jsx', /批复选择「\$\{opt\.label\}」并通知大总管/, /一键批复/],
    ['../src/client/components/ChatPane.jsx', /上传文件或拖入任务。/, /拖入任务卡片/],
    ['../src/client/components/CommandPalette.jsx', /label: '新建总管话题'/, /新建总管话题（模型自动命名）|打开用量与配额（订阅余量 \/ API 余额）|新建任务卡片/],
    ['../src/client/components/CommandPalette.jsx', /label: '打开用量与配额'/, /订阅余量 \/ API 余额/],
    ['../src/client/components/CommandPalette.jsx', /label: '新建任务'/, /新建任务卡片/],
    ['../src/client/components/OnboardingWizard.jsx', /待建团队（\{activeScenario\.title\}）/, /即将为你组建|✓ 已选/],
    ['../src/client/components/QuickChiefPopover.jsx', /<span>总管最高权限<\/span>/, /点击调整|点击即时启停/],
    ['../src/client/components/QuotaHub.jsx', /等待检测，请刷新或配置密钥/, /点击刷新/],
    ['../src/client/components/SchedulesView.jsx', /该项目下还没有任务。/, /任务卡片/],
    ['../src/client/components/Sidebar.jsx', /新建话题、任务、项目或 Agent/, /点击进入项目文件与任务视图|统一新建入口：话题、任务、项目或专属 Agent/],
  ]
  for (const [rel, mustMatch, mustNot] of checks) {
    const src = read(rel)
    assert.match(src, mustMatch, `${rel} matches cleaned copy`)
    assert.doesNotMatch(src, mustNot, `${rel} has no regressed copy`)
  }
})

// ---- F. Board filter chips stay readable at narrow widths (no 0-width collapse or text truncation) ---------

test('#136 F: board filter chips wrap on a dedicated full-width header row and never clip text', async () => {
  const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.match(cssCode, /\.ot-board-head\.has-filter-chips\s*\{[^}]*flex-wrap:\s*wrap/, 'board header wraps when filter chips appear')
  assert.match(cssCode, /\.ot-board-head\.has-filter-chips\s*\{[^}]*height:\s*auto/, 'board header grows when filter chips appear')
  assert.match(cssCode, /\.ot-board-search\s*\{[^}]*min-width:\s*96px/, 'desktop board search preserves readable min-width')
  const chipsRule = /\.ot-board-chips-scroll\s*\{([^}]*)\}/.exec(cssCode)
  assert.ok(chipsRule, 'chips container CSS rule exists')
  assert.match(chipsRule[1], /flex-wrap:\s*wrap/, 'chips wrap onto multiple lines')
  assert.match(chipsRule[1], /flex:\s*1\s+0\s+100%/, 'chips take a full-width row below title and controls')
  assert.match(chipsRule[1], /width:\s*100%/, 'chips row never collapses to 0 width')
  assert.doesNotMatch(chipsRule[1], /scrollbar-width:\s*none|overflow-x:\s*auto|overflow:\s*hidden/, 'no hidden horizontal scroll trap')

  const chipRule = /\.ot-board-filter-chip\s*\{([^}]*)\}/.exec(cssCode)
  assert.ok(chipRule, 'filter chip CSS rule exists')
  assert.match(chipRule[1], /white-space:\s*normal/, 'chip text can wrap instead of clipping')
  assert.match(chipRule[1], /max-width:\s*100%/, 'chip stays inside container width')
  assert.doesNotMatch(chipRule[1], /overflow:\s*hidden|text-overflow:\s*ellipsis|white-space:\s*nowrap/, 'chip text is never truncated by CSS')

  // Mount at narrow 260px width with 2 active filters (project + onlyHumanAttention)
  const undoEnv = installPageEnvironment({ width: 260 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const el = ({ selectedProjectId, onlyHumanAttention }) => mod.React.createElement(mod.KanbanBoard, {
    projects: [{ id: 'p1', name: 'ekko-todo', displayName: 'Ekko ToDo 平台', githubRepo: 'wuyangfan234/ekko-todo' }],
    agents: [{ id: 'a1', name: '绿洲主程' }],
    topics: [{ id: 'tp1', title: '看板收细专项话题' }],
    todos: [makeCard('t1', 'review', { gateOwner: 'human', updatedAt: now - HOUR_MS })],
    selectedProjectId,
    activeTopicId: 'tp1',
    selectedTodoId: '',
    onlyHumanAttention,
    boardExpanded: false,
    now,
    onOpenTodo() {},
  })
  const view = await mountElement(mod, el({ selectedProjectId: 'all', onlyHumanAttention: false }))
  try {
    const header = walk(view.container).find(n => n.tagName === 'HEADER' && hasClass(n, 'ot-board-head'))
    assert.ok(header, 'board header exists')
    assert.ok(!hasClass(header, 'has-filter-chips'), 'without filters, board header keeps exact 52px .ot-col-bar height')
    assert.equal(view.q('board-filter-chips'), null, 'no chips row rendered when zero filters active')

    await view.rerender(el({ selectedProjectId: 'p1', onlyHumanAttention: true }))
    assert.ok(hasClass(header, 'has-filter-chips'), 'with active filters, board header enables multi-row chip band')
    const chipsWrap = view.q('board-filter-chips')
    assert.ok(chipsWrap, 'chips container renders when filters are active')
    assert.equal(chipsWrap.parentNode?.tagName, 'HEADER', 'chips row sits directly under board header, outside .ot-board-head-left')
    const chips = walk(chipsWrap).filter(n => hasClass(n, 'ot-board-filter-chip'))
    assert.equal(chips.length, 2, 'renders both active filter chips')
    assert.match(chips[0].textContent, /Ekko ToDo 平台/)
    assert.match(chips[1].textContent, /等我拍板/)
  } finally {
    await view.unmount()
    undoGeo()
    undoEnv()
  }
})

// ---- G. Mobile 375px done-lane body toggle, search/filter lifts 7d window, rail count hover title -----------

test('#136 G1: phone 375px renders lane-done-window-toggle-body and toggles 3 <-> 5 done cards', async () => {
  const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.match(cssCode, /\.ot-lane-window-body-wrap\s*\{[^}]*display:\s*flex/, 'body toggle shown on all widths (#145)')
  assert.doesNotMatch(cssCode, /\.ot-lane-window-body-wrap\s*\{[^}]*display:\s*none/, 'body toggle no longer hidden on desktop (#145)')

  const undoEnv = installPageEnvironment({ width: 375 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const recent3 = [1, 2, 3].map(i => makeCard(`r${i}`, 'done', { updatedAt: now - i * DAY_MS }))
  const old2 = [8, 9].map(i => makeCard(`o${i}`, 'done', { updatedAt: now - i * DAY_MS }))
  const view = await mountElement(mod, mod.React.createElement(mod.KanbanBoard, {
    projects: [{ id: 'p1', name: 'demo' }],
    agents: [],
    topics: [],
    todos: [...recent3, ...old2],
    selectedProjectId: 'all',
    activeTopicId: '',
    selectedTodoId: '',
    onlyHumanAttention: false,
    boardExpanded: false,
    now,
    onOpenTodo() {},
  }))
  try {
    const doneLane = view.q('lane-done')
    const renderedInDone = () => walk(doneLane).filter(n => hasClass(n, 'ot-card'))
    assert.equal(renderedInDone().length, 3, '3 in-window done cards rendered initially on phone')

    const bodyToggle = view.q('lane-done-window-toggle-body')
    assert.ok(bodyToggle, 'lane-done-window-toggle-body exists on phone')
    assert.equal(bodyToggle.textContent, '全部')
    assert.equal(bodyToggle.getAttribute('title'), '还有 2 张更早完成的任务')

    await view.click(bodyToggle)
    assert.equal(renderedInDone().length, 5, 'clicking body toggle expands done lane to all 5 cards')
    assert.equal(view.q('lane-done-window-toggle-body').textContent, '近 7 天')

    await view.click(view.q('lane-done-window-toggle-body'))
    assert.equal(renderedInDone().length, 3, 'clicking body toggle again restores 7-day window (3 cards)')
    assert.equal(view.q('lane-done-window-toggle-body').textContent, '全部')
  } finally {
    await view.unmount()
    undoGeo()
    undoEnv()
  }
})

test('#136 G2: project scope keeps 7-day done window active, search lifts it; collapsed rail count carries hover title', async () => {
  const undoEnv = installPageEnvironment({ width: 1440 })
  const undoGeo = installGeometry()
  const mod = await loadClient({ KanbanBoard: 'components/KanbanBoard.jsx' })
  const now = 1_760_000_000_000
  const todos = [
    makeCard('t1', 'building', { updatedAt: now - HOUR_MS }),
    makeCard('t2', 'review', { gateOwner: 'human', updatedAt: now - HOUR_MS }),
    makeCard('t3', 'review', { gateOwner: 'chief', updatedAt: now - HOUR_MS }),
    makeCard('d-in-1', 'done', { title: '近一天完成', updatedAt: now - 1 * DAY_MS }),
    makeCard('d-in-2', 'done', { title: '近三天完成', updatedAt: now - 3 * DAY_MS }),
    makeCard('d-in-3', 'done', { title: '近六天完成', updatedAt: now - 6 * DAY_MS }),
    makeCard('d-old-1', 'done', { title: '八天前历史关键任务', updatedAt: now - 8 * DAY_MS }),
    makeCard('d-old-2', 'done', { title: '九天前旧任务', updatedAt: now - 9 * DAY_MS }),
  ]
  const view = await mountElement(mod, mod.React.createElement(mod.KanbanBoard, {
    projects: [{ id: 'p1', name: 'demo' }],
    agents: [],
    topics: [],
    todos,
    selectedProjectId: 'p1',
    activeTopicId: '',
    selectedTodoId: '',
    onlyHumanAttention: false,
    boardExpanded: false,
    now,
    onOpenTodo() {},
  }))
  try {
    const doneLane = () => view.q('lane-done')
    const countDone = () => walk(doneLane()).filter(n => hasClass(n, 'ot-card')).length

    // Project scope (selectedProjectId='p1') MUST keep the 7-day window active: 3 cards shown, 2 hidden
    assert.equal(countDone(), 3, 'project-scoped board enforces 7-day window (3 of 5 shown)')
    assert.equal(view.q('lane-count-done').textContent, '3')
    const toggleBtn = view.q('lane-done-window-toggle')
    assert.ok(toggleBtn, '全部 button renders under project scope when older done cards exist')
    assert.equal(toggleBtn.textContent, '全部')
    assert.equal(toggleBtn.getAttribute('title'), '还有 2 张更早完成的任务')

    // Toggle open -> 5 cards; toggle back -> 3 cards
    await view.click(toggleBtn)
    assert.equal(countDone(), 5, 'clicking 全部 under project scope shows all 5 done cards')
    assert.equal(view.q('lane-done-window-toggle').textContent, '近 7 天')
    await view.click(view.q('lane-done-window-toggle'))
    assert.equal(countDone(), 3, 'clicking 近 7 天 returns to 3 cards')

    // Searching by keyword lifts the 7-day window so matching 8-day-old done card is found
    const searchInput = walk(view.q('board-search')).find(n => n.localName === 'input')
    assert.ok(searchInput, 'board search input exists')
    await view.input(searchInput, '历史关键')
    assert.equal(countDone(), 1, 'search lifts 7-day window and reveals matching 8-day-old done card')
    assert.ok(view.q('card-d-old-1'), 'matched 8-day-old card is rendered')
    assert.equal(view.q('lane-done-window-toggle'), null, 'no redundant 7-day toggle while search bypasses window')

    // Clearing search restores the 7-day window under project scope
    await view.input(searchInput, '')
    assert.equal(countDone(), 3, 'clearing search restores 7-day window under project scope')
    assert.equal(view.q('lane-done-window-toggle')?.textContent, '全部')

    // Collapse confirm & doing lanes and verify rail count hover titles and aria-labels
    await view.click(view.q('lane-fold-confirm'))
    assert.equal(view.q('lane-count-confirm').getAttribute('title'), '待处理 2 项，其中 1 项等你')
    assert.equal(view.q('lane-count-confirm').getAttribute('aria-label'), '待处理 2 项，其中 1 项等你')
    await view.click(view.q('lane-fold-doing'))
    assert.equal(view.q('lane-count-doing').getAttribute('title'), '执行中 1 项')
    assert.equal(view.q('lane-count-doing').getAttribute('aria-label'), '执行中 1 项')
  } finally {
    await view.unmount()
    undoGeo()
    undoEnv()
  }
})
