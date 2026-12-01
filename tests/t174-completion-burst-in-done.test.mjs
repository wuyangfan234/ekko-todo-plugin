/**
 * Todo #174: the completion burst starts inside the done lane, never in the lane the card came from.
 *
 * Cause: burstOrigin read the card's place from its offsetParent's bounding box. While the card flies to the done
 * lane its `.ot-card-slot` carries the layout animation's transform and is that offsetParent, so the box (and the
 * burst) still sat in the old lane. Now the card is only looked up inside the done lane, its offsets are summed up
 * to the first offset parent outside its slot, and a card point outside the done lane's rect is dropped in favour of
 * the done lane centre, then the phone's done tab (completionBurstCandidates).
 *
 * Real rendering (Playwright, headless Chromium, the built dist/client.mjs behind the #99 fake-ctx harness), same
 * script on both builds: main 3 / 8, this tree 8 / 8.
 *   desktop 1720: td-4 doing -> done. main: origin (1057,200) inside lane-doing (929..1182), lane-done is 1455..1708.
 *     now: origin (1582,200), inside lane-done and inside the card's settled rect (1464..1699 x 146..254).
 *   three at once: main's single burst sat in lane-todo (795,201); now both in lane-done (1582,432) / (1582,133).
 *   phone 390 looking at the doing lane: main (198,270) on the doing lane; now (335,179) = done tab centre (336,179).
 *   phone 390 looking at the done lane: burst on the card inside the done lane on both builds.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { completionBurstCandidates, pickBurstOrigin, planCelebration } from '../src/client/motion.js'

const board = readFileSync(new URL('../src/client/components/KanbanBoard.jsx', import.meta.url), 'utf8')
const pane = { left: 0, top: 0, right: 1700, bottom: 900 }
const lane = { left: 1455, top: 105, right: 1708, bottom: 888 }
const tab = { x: 336, y: 179 }

test('#174 single completion: the burst starts on the card inside the done lane', () => {
  const plan = planCelebration({ completed: [{ id: 'td-4', key: 'td-4:done:1' }], seenKeys: new Set() })
  assert.equal(plan.bursts[0].anchorId, 'td-4', 'a single completion still anchors on its card')
  const at = pickBurstOrigin(completionBurstCandidates({ card: { x: 1582, y: 200 }, lane, tab }), pane)
  assert.deepEqual(at, { x: 1582, y: 200 })
  assert.ok(at.x >= lane.left && at.x <= lane.right && at.y >= lane.top && at.y <= lane.bottom)
})

test('#174 a card point outside the done lane (still measured in its old lane) is never used', () => {
  const c = completionBurstCandidates({ card: { x: 1057, y: 200 }, lane, tab })
  assert.equal(c[0], null, 'the source-lane point is dropped')
  assert.deepEqual(pickBurstOrigin(c, pane), { x: 1582, y: 133 }, 'falls back to the done lane centre')
})

test('#174 done lane not visible (phone: other lane on screen / tab mode): the burst is the done tab centre', () => {
  const offscreen = { left: 1170, top: 206, right: 1560, bottom: 844 }
  const phone = { left: 0, top: 0, right: 390, bottom: 844 }
  // the card sits inside the off-screen done lane; neither it nor the lane is in the pane, the tab is
  assert.deepEqual(pickBurstOrigin(completionBurstCandidates({ card: { x: 1365, y: 270 }, lane: offscreen, tab }), phone), tab)
  // no laid-out done lane at all
  assert.deepEqual(pickBurstOrigin(completionBurstCandidates({ card: null, lane: { left: 0, top: 0, right: 0, bottom: 0 }, tab }), phone), tab)
  assert.deepEqual(pickBurstOrigin(completionBurstCandidates({ card: { x: 198, y: 270 }, lane: null, tab }), phone), tab,
    'without a done lane a card point is never trusted')
})

test('#174 several cards at once: the merged burst is the done lane centre (rule of #99 unchanged)', () => {
  const plan = planCelebration({ completed: ['a', 'b', 'c'].map(id => ({ id, key: id + ':done:1' })), seenKeys: new Set() })
  const merged = plan.bursts.find(b => b.todoIds.length > 1)
  assert.equal(merged.anchorId, '')
  assert.deepEqual(pickBurstOrigin(completionBurstCandidates({ card: null, lane, tab }), pane), { x: 1582, y: 133 })
})

test('#174 reduced motion keeps its flash and no burst', () => {
  assert.deepEqual(planCelebration({ completed: [{ id: 'a', key: 'a:1' }], seenKeys: new Set(), reduced: true }), { bursts: [], flashIds: ['a'] })
})

test('#174 burstOrigin looks the card up only inside the done lane and measures past its animated slot', () => {
  const fn = board.slice(board.indexOf('function burstOrigin('), board.indexOf('const DEFAULT_FILTERS'))
  assert.match(fn, /lane\?\.querySelector\?\.\('\[data-testid="card-'/, 'the card is searched inside lane-done')
  assert.doesNotMatch(fn, /pane\.querySelector\?\.\('\[data-testid="card-'/, 'no board-wide card lookup')
  assert.match(fn, /closest\?\.\('\.ot-card-slot'\)/)
  assert.match(fn, /slot\.contains\?\.\(host\)/, 'offsets are summed past the transformed slot')
  assert.match(fn, /completionBurstCandidates\(/)
})
