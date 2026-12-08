// #240: the memory library shows the review state (待审 / 已驳回 badges, status filter with counts, 批准 / 驳回
// buttons that write through save-memory { id, status } and read the result from the returned snapshot), and the
// card drawer lists the skills of the card's worktree (list-card-skills; a missing worktree is said so).
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { validateModel } from '../sdk/harness/contracts.mjs'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { listCardSkills, registerAllRpcs } from '../src/server/rpc-handlers.mjs'
import {
  MEMORY_STATUS_BADGE, filterMemoriesByStatus, memoryReviewOutcome, memoryReviewPayload, memoryStatusCounts,
  memoryStatusNote, memoryStatusOf, memorySourceCardLabel,
} from '../src/client/memory-review.js'
import { computeStateFingerprint } from '../src/client/state-fingerprint.js'
import { cleanupClient, installPageEnvironment, loadClient, mountElement, walk } from './helpers/mini-dom.mjs'

const pkg = new URL('../', import.meta.url).pathname
const read = rel => readFileSync(join(pkg, rel), 'utf8')
const contract = JSON.parse(read('contracts/plugin.json'))
const txt = el => (el ? el.textContent : null)
const temps = []
const tempDir = name => { const d = mkdtempSync(join(tmpdir(), `ekko-t240-${name}-`)); temps.push(d); return d }
after(() => { cleanupClient(); for (const d of temps) rmSync(d, { recursive: true, force: true }) })

const rows = [
  { id: 'mem-a', title: '已批准条目', content: 'a', scope: 'chief', category: 'convention', enabled: true, status: 'approved' },
  { id: 'mem-p1', title: '待审一', content: 'p1', scope: 'project', category: 'pitfall', enabled: true, status: 'pending', sourceTodoId: 'td-1' },
  { id: 'mem-r', title: '已驳回条目', content: 'r', scope: 'project', category: 'pitfall', enabled: true, status: 'rejected' },
  { id: 'mem-p2', title: '待审二', content: 'p2', scope: 'project', category: 'pitfall', enabled: true, status: 'pending', sourceTodoId: 'td-gone' },
  { id: 'mem-old', title: '旧行没有 status', content: 'o', scope: 'chief', category: 'convention', enabled: true },
]
const todos = [{ id: 'td-1', number: 77 }]

test('#240 pure: status, counts, filter order, badges', () => {
  assert.deepEqual(rows.map(memoryStatusOf), ['approved', 'pending', 'rejected', 'pending', 'approved'])
  assert.deepEqual(memoryStatusCounts(rows), { all: 5, pending: 2, rejected: 1 })
  // each filter's count equals the rows it lists
  for (const f of ['all', 'pending', 'rejected']) assert.equal(filterMemoriesByStatus(rows, f).length, memoryStatusCounts(rows)[f], f)
  assert.deepEqual(filterMemoriesByStatus(rows, 'all').map(m => m.id), ['mem-p1', 'mem-p2', 'mem-a', 'mem-r', 'mem-old'], 'pending first in 全部')
  assert.deepEqual(filterMemoriesByStatus(rows, 'rejected').map(m => m.id), ['mem-r'])
  assert.deepEqual(MEMORY_STATUS_BADGE, { pending: '待审', rejected: '已驳回' })
  assert.equal(MEMORY_STATUS_BADGE.approved, undefined, 'approved takes no badge')
})

test('#240 pure: notes say what pending / rejected mean, in Chinese, without 草稿', () => {
  assert.equal(memorySourceCardLabel(rows[1], todos), '#77')
  assert.equal(memorySourceCardLabel(rows[3], todos), '', 'a card not on the board is not invented')
  const pending = memoryStatusNote(rows[1], todos)
  assert.match(pending, /^待审：/)
  assert.match(pending, /卡片 #77 里写入/)
  assert.match(pending, /批准后才进入提示词/)
  assert.doesNotMatch(memoryStatusNote(rows[3], todos), /#/)
  assert.match(memoryStatusNote(rows[2], todos), /^已驳回：.*不会进入提示词/)
  assert.equal(memoryStatusNote(rows[0], todos), '')
  for (const t of [pending, memoryStatusNote(rows[2]), memoryStatusNote(rows[3])]) assert.doesNotMatch(t, /草稿/)
})

test('#240 pure: review payload is { id, status } only; outcome is read from the returned snapshot', () => {
  assert.deepEqual(memoryReviewPayload('mem-p1', 'approved'), { id: 'mem-p1', status: 'approved' })
  assert.deepEqual(memoryReviewPayload(' mem-p1 ', 'rejected'), { id: 'mem-p1', status: 'rejected' })
  assert.throws(() => memoryReviewPayload('mem-p1', 'pending'), /未知的审核结果/)
  assert.throws(() => memoryReviewPayload('', 'approved'), /缺少记忆 ID/)
  const snap = st => ({ projects: [], memories: [{ id: 'mem-p1', title: 'T', status: st, enabled: true }] })
  assert.deepEqual(memoryReviewOutcome(snap('approved'), 'mem-p1', 'approved', 'T'), { ok: true, text: '已批准「T」：下一轮起进入提示词。' })
  assert.match(memoryReviewOutcome(snap('rejected'), 'mem-p1', 'rejected', 'T').text, /^已驳回「T」：保留在「已驳回」里，不会进入提示词。$/)
  const stale = memoryReviewOutcome(snap('pending'), 'mem-p1', 'approved', 'T')
  assert.equal(stale.ok, false, 'a snapshot that still says pending is not reported as approved')
  assert.match(stale.text, /服务端当前状态为「待审」/)
  assert.equal(memoryReviewOutcome(null, 'mem-p1', 'approved', 'T').ok, false)
  assert.equal(memoryReviewOutcome({ memories: [] }, 'mem-p1', 'approved', 'T').ok, false)
  const off = memoryReviewOutcome({ memories: [{ id: 'mem-p1', status: 'approved', enabled: false }] }, 'mem-p1', 'approved', 'T')
  assert.match(off.text, /开关处于关闭/)
})

test('#240 fingerprint changes when only a memory status changes', () => {
  const base = { projects: [], todos: [], topics: [], agents: [], memories: [{ id: 'm', updatedAt: 1, enabled: true, pinned: false, status: 'pending' }] }
  const next = { ...base, memories: [{ ...base.memories[0], status: 'approved' }] }
  assert.notEqual(computeStateFingerprint(base), computeStateFingerprint(next))
})

test('#240 contract: save-memory takes status approved|rejected (not pending), list-card-skills is declared', () => {
  validateModel(contract, 'saveMemoryInput', { id: 'mem-1', status: 'approved' })
  validateModel(contract, 'saveMemoryInput', { id: 'mem-1', status: 'rejected' })
  assert.throws(() => validateModel(contract, 'saveMemoryInput', { id: 'mem-1', status: 'pending' }))
  validateModel(contract, 'saveMemoryInput', { title: 't', content: 'c' })
  assert.equal(contract.rpc['list-card-skills'].input, 'listCardSkillsInput')
  assert.equal(contract.rpc['list-card-skills'].output, 'listCardSkillsOutput')
  assert.throws(() => validateModel(contract, 'listCardSkillsInput', {}))
  validateModel(contract, 'listCardSkillsOutput', { todoId: 't', worktreePath: '', worktreePresent: false, skills: [] })
  assert.throws(() => validateModel(contract, 'listCardSkillsOutput', { todoId: 't', worktreePath: '', skills: [] }), /worktreePresent/)
})

async function setup() {
  const root = tempDir('srv')
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, { maxConcurrentBuilds: 4 })
  const orch = createOrchestrator({ db, dataDir, config: { maxConcurrentBuilds: 4 }, log: { warn() {}, info() {} } })
  const run = { identity: { userId: 1, profile: 'default' }, host: {}, messages: { emit() {} } }
  const handlers = new Map()
  registerAllRpcs({ extensions: { rpc: { register(name, handler) { handlers.set(name, handler); return () => {} } } } }, contract, orch)
  return { root, db, orch, run, call: (name, input) => handlers.get(name)(input, run) }
}

test('#240 end to end: 批准 / 驳回 through the save-memory RPC writes status only and the snapshot shows it', async () => {
  const { db, call } = await setup()
  const p = db.upsertMemory(1, 'default', { scope: 'project', scopeId: 'pj', category: 'pitfall', title: '待审标题', content: '正文不变', source: 'worker', status: 'pending', sourceTodoId: 'td-x' })
  const q = db.upsertMemory(1, 'default', { scope: 'project', scopeId: 'pj', category: 'pitfall', title: '另一条', content: '正文二', source: 'worker', status: 'pending', sourceTodoId: 'td-x' })
  const before = await call('get-state', {})
  assert.equal(before.memories.find(m => m.id === p.id).status, 'pending', 'pending rows are in the snapshot')
  const approved = await call('save-memory', memoryReviewPayload(p.id, 'approved'))
  const row = approved.memories.find(m => m.id === p.id)
  assert.equal(row.status, 'approved')
  assert.equal(memoryReviewOutcome(approved, p.id, 'approved', row.title).ok, true)
  const stored = db.getMemory(1, 'default', p.id)
  assert.deepEqual([stored.status, stored.title, stored.content, stored.scope, stored.scopeId, stored.source, stored.sourceTodoId, stored.enabled], ['approved', '待审标题', '正文不变', 'project', 'pj', 'worker', 'td-x', true])
  const rejected = await call('save-memory', memoryReviewPayload(q.id, 'rejected'))
  assert.equal(rejected.memories.find(m => m.id === q.id).status, 'rejected', 'a rejected row stays in the snapshot (not deleted, not hidden)')
  assert.equal(db.getMemory(1, 'default', q.id).content, '正文二')
  // an edit without status (pin) keeps the stored status: the page never approves by saving
  const r = db.upsertMemory(1, 'default', { scope: 'project', scopeId: 'pj', title: '第三条', content: 'c', source: 'worker', status: 'pending' })
  await call('save-memory', { id: r.id, pinned: true })
  assert.equal(db.getMemory(1, 'default', r.id).status, 'pending')
  await assert.rejects(call('save-memory', { id: r.id, status: 'pending' }), /status/)
})

test('#240 list-card-skills: skills with path, an empty worktree, a removed worktree and a card without one', async () => {
  const { root, db, orch, run, call } = await setup()
  const wt = join(root, 'wt')
  mkdirSync(join(wt, '.agents', 'skills', 'alpha'), { recursive: true })
  writeFileSync(join(wt, '.agents', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha-skill\ndescription: 做甲事\n---\nbody\n')
  mkdirSync(join(wt, '.agents', 'skills', 'beta'), { recursive: true })
  writeFileSync(join(wt, '.agents', 'skills', 'beta', 'SKILL.md'), 'no frontmatter\n')
  const mk = (title, worktreePath) => {
    const todo = db.createTodo(1, 'default', { projectId: 'pj', title })
    if (worktreePath !== undefined) db.updateTodo(1, 'default', todo.id, { worktreePath })
    return db.getTodo(1, 'default', todo.id)
  }
  const withSkills = mk('有技能', wt)
  const out = await call('list-card-skills', { todoId: withSkills.id })
  assert.deepEqual(out, {
    todoId: withSkills.id,
    worktreePath: wt,
    worktreePresent: true,
    skills: [
      { dir: 'alpha', name: 'alpha-skill', description: '做甲事', path: '.agents/skills/alpha/SKILL.md' },
      { dir: 'beta', name: 'beta', description: '', path: '.agents/skills/beta/SKILL.md' },
    ],
  })
  const emptyWt = join(root, 'empty-wt')
  mkdirSync(emptyWt)
  const empty = await call('list-card-skills', { todoId: mk('空工作树', emptyWt).id })
  assert.deepEqual([empty.worktreePresent, empty.skills], [true, []])
  const gone = await call('list-card-skills', { todoId: mk('已清理', join(root, 'removed')).id })
  assert.deepEqual([gone.worktreePresent, gone.skills, gone.worktreePath], [false, [], join(root, 'removed')], 'a removed worktree is not an empty list')
  const none = await call('list-card-skills', { todoId: mk('无工作树').id })
  assert.deepEqual([none.worktreePresent, none.worktreePath, none.skills], [false, '', []])
  await assert.rejects(call('list-card-skills', { todoId: 'td-nope' }), /Todo not found/)
  await assert.rejects(listCardSkills(orch, { ...run, identity: { userId: 2, profile: 'default' } }, { todoId: withSkills.id }), /Todo not found/, 'another user cannot read it')
})

test('#240 source: the RPC reuses listWorktreeSkills and getTodoDetail; db / orchestrator / prompts / mcp memory tools untouched by this card', () => {
  const src = read('src/server/rpc-handlers.mjs')
  assert.match(src, /import \{ listWorktreeSkills \} from '\.\/orchestrator\.mjs'/)
  assert.match(src, /orchestrator\.getTodoDetail\(run, \{ todoId \}\)/)
  assert.match(src, /registerRpc\(ctx, contract, 'list-card-skills'/)
  const app = read('src/client/App.jsx')
  assert.match(app, /callRpc\('save-memory', memoryReviewPayload\(id, status\)/)
  assert.match(app, /onLoadSkills=\{todoId => ctx\.rpc\.call\('list-card-skills', \{ todoId \}\)\}/)
})

const settingsState = memories => ({
  projects: [], agents: [], topics: [], todos, memories,
  settings: { chiefAgentId: '', maxConcurrentBuilds: 2, chiefAuthority: {} },
})

test('#240 render: badges, notes, filter counts and 批准 calling the server, result from the returned snapshot', async () => {
  const mod = await loadClient({ SettingsContent: 'components/SettingsPanel.jsx' })
  const calls = []
  let state = settingsState(rows)
  const props = () => ({
    ctx: { rpc: { call: async () => null }, ui: { notify() {} }, locale: 'zh-CN' },
    state, busy: false, initialTab: 'chief',
    onReviewMemory: async (id, status) => {
      calls.push({ id, status })
      state = settingsState(state.memories.map(m => (m.id === id ? { ...m, status } : m)))
      return state
    },
  })
  const restore = installPageEnvironment()
  const v = await mountElement(mod, mod.React.createElement(mod.SettingsContent, props()))
  assert.equal(txt(v.q('memory-status-mem-p1')), '待审')
  assert.equal(txt(v.q('memory-status-mem-r')), '已驳回')
  assert.equal(Boolean(v.q('memory-status-mem-a')), false, 'approved: no badge')
  assert.equal(Boolean(v.q('memory-status-mem-old')), false)
  assert.match(txt(v.q('memory-status-note-mem-p1')), /卡片 #77 里写入/)
  assert.match(txt(v.q('memory-status-note-mem-r')), /不会进入提示词/)
  assert.equal(Boolean(v.q('btn-approve-memory-mem-r')), false, 'no buttons on a rejected row')
  assert.equal(Boolean(v.q('btn-approve-memory-mem-a')), false)
  assert.equal(txt(v.q('memory-status-filter-all')), '全部 5')
  assert.equal(txt(v.q('memory-status-filter-pending')), '待审 2')
  assert.equal(txt(v.q('memory-status-filter-rejected')), '已驳回 1')
  const listed = () => walk(v.container).filter(el => /^memory-row-/.test(el.getAttribute('data-testid') || '')).map(el => el.getAttribute('data-testid').slice(11))
  assert.deepEqual(listed(), ['mem-p1', 'mem-p2', 'mem-a', 'mem-r', 'mem-old'])
  await v.click(v.q('memory-status-filter-pending'))
  assert.deepEqual(listed(), ['mem-p1', 'mem-p2'])
  await v.click(v.q('memory-status-filter-rejected'))
  assert.deepEqual(listed(), ['mem-r'])
  await v.click(v.q('memory-status-filter-pending'))

  await v.click(v.q('btn-approve-memory-mem-p1'))
  assert.deepEqual(calls, [{ id: 'mem-p1', status: 'approved' }])
  await v.rerender(mod.React.createElement(mod.SettingsContent, props()))
  assert.deepEqual(listed(), ['mem-p2'], 'the approved row leaves 待审')
  assert.equal(txt(v.q('memory-status-filter-pending')), '待审 1')
  assert.equal(txt(v.q('memory-review-msg-mem-p1')), '已批准「待审一」：下一轮起进入提示词。')
  await v.click(v.q('btn-reject-memory-mem-p2'))
  await v.rerender(mod.React.createElement(mod.SettingsContent, props()))
  assert.deepEqual(calls[1], { id: 'mem-p2', status: 'rejected' })
  assert.equal(txt(v.q('memory-list-empty')), '没有待审记忆')
  assert.equal(txt(v.q('memory-status-filter-rejected')), '已驳回 2')
  await v.unmount()
  restore()
})

test('#240 render: a refused or unconfirmed review shows the reason on the row and keeps the buttons', async () => {
  const mod = await loadClient({ SettingsContent: 'components/SettingsPanel.jsx' })
  const state = settingsState(rows)
  let mode = 'throw'
  const props = {
    ctx: { rpc: { call: async () => null }, ui: { notify() {} }, locale: 'zh-CN' },
    state, busy: false, initialTab: 'chief',
    onReviewMemory: async () => { if (mode === 'throw') throw new Error('saveMemoryInput: unknown property status'); return state },
  }
  const restore = installPageEnvironment()
  const v = await mountElement(mod, mod.React.createElement(mod.SettingsContent, props))
  await v.click(v.q('btn-approve-memory-mem-p1'))
  assert.equal(txt(v.q('memory-review-msg-mem-p1')), '「待审一」没有写入：saveMemoryInput: unknown property status')
  assert.equal(v.q('memory-review-msg-mem-p1').getAttribute('role'), 'alert')
  assert.equal(Boolean(v.q('btn-approve-memory-mem-p1')), true)
  mode = 'stale'
  await v.click(v.q('btn-approve-memory-mem-p1'))
  assert.equal(txt(v.q('memory-review-msg-mem-p1')), '「待审一」没有写入：服务端当前状态为「待审」。', 'local state alone never counts as approved')
  await v.unmount()
  restore()
})

test('#240 render: card skills list states are never blank', async () => {
  const mod = await loadClient({ CardSkillsList: 'components/TodoDrawer.jsx' })
  const mount = p => mountElement(mod, mod.React.createElement(mod.CardSkillsList, p))
  let v = await mount({ state: 'ready', result: { todoId: 't', worktreePath: '/Users/example/wt', worktreePresent: true, skills: [{ dir: 'a', name: 'alpha-skill', description: '做甲事', path: '.agents/skills/a/SKILL.md' }] } })
  assert.equal(txt(v.container).includes('本卡技能（1 个）'), true)
  assert.equal(txt(v.q('card-skill-a')), 'alpha-skill做甲事.agents/skills/a/SKILL.md')
  await v.unmount()
  v = await mount({ state: 'ready', result: { todoId: 't', worktreePath: '/Users/example/wt', worktreePresent: true, skills: [] } })
  assert.equal(txt(v.q('card-skills-empty')), '本卡工作树里没有技能（.agents/skills/ 下没有 SKILL.md）。')
  await v.unmount()
  v = await mount({ state: 'ready', result: { todoId: 't', worktreePath: '/Users/example/gone', worktreePresent: false, skills: [] } })
  assert.match(txt(v.q('card-skills-no-worktree')), /^本卡工作树已不存在（合并或清理后会删除）：\/Users\/example\/gone，无法列出技能。$/)
  await v.unmount()
  v = await mount({ state: 'ready', result: { todoId: 't', worktreePath: '', worktreePresent: false, skills: [] } })
  assert.equal(txt(v.q('card-skills-no-worktree')), '本卡还没有工作树，无法列出技能。')
  await v.unmount()
  v = await mount({ state: 'loading', result: null })
  assert.equal(Boolean(v.q('card-skills-loading')), true)
  await v.unmount()
  v = await mount({ state: 'error', result: null, error: 'Todo not found: x' })
  assert.equal(txt(v.q('card-skills-error')), '读取技能失败：Todo not found: x')
  await v.unmount()
})

test('#240 styles: the new block sits before the aurora block, phone rule uses the 780px viewport query', () => {
  const css = read('src/client/styles.css')
  const start = css.indexOf('/* ---------- Todo 240: memory review state + card skills ---------- */')
  const end = css.indexOf('/* ---------- Todo 240 end ---------- */')
  assert.ok(start > 0 && end > start)
  assert.ok(end < css.indexOf('/* ---------- Todo 220: Chief aurora (方案 C) ----------'))
  const block = css.slice(start, end)
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, 'no hard-coded colours')
  assert.match(block, /@media \(max-width: 780px\)/)
  // phone: the row text takes the full width (measured 79px → 277px of a 299px row at 390px viewport)
  assert.match(block.slice(block.indexOf('@media (max-width: 780px)')), /\.ot-mem-item > :first-child \{ flex-basis: 100% !important; \}/)
  assert.doesNotMatch(block, /line-height:\s*\d+px/)
})
