// Todo #243: the capability promotion gate (docs/CAPABILITY-PROMOTION.md), minimal landing.
//   - a merge that adds or modifies .agents/skills/** writes one timeline line「本卡带入 N 个技能进 <branch>：…」
//     (names only: no file body, no token); a merge without skills writes none;
//   - get_system_config data.teamSkills lists the skills on each project's default branch, read from git, with
//     the card that brought each in;
//   - manage_memory action=promote: Chief only, approved project memory only, reason required (≤200); a new chief
//     row records promotedFrom / promoteReason / promotedBy / promotedAt; the source row is unchanged; a second
//     promote of the same source is refused (MEMORY_ALREADY_PROMOTED) and writes nothing.
// Every refusal has a twin call that passes with only the refused condition changed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { registerMcpTools } from '../src/server/mcp-tools.mjs'
import { listTeamSkills, skillDirsOfPaths, skillsChangedBetween, skillsMergedTimelineText } from '../src/server/skill-ledger.mjs'

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()
function makeRepo(root, name) {
  const repoPath = join(root, name)
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n'); git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
  return repoPath
}
const writeSkill = (dir, name, description, body = 'SECRET-BODY-LINE do not leak') => {
  mkdirSync(join(dir), { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`)
}
const CONFIGS = [{ id: 'cfg-1', label: '主力', engine: 'codex', mode: 'global', provider: 'p1', model: 'model-one', reasoningEffort: 'high' }]
const TOKEN_RE = /\bm[ac]t\.[A-Za-z0-9_-]+\.[0-9a-f]{32}\b/

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-243-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, { maxConcurrentBuilds: 8 })
  const orch = createOrchestrator({ db, dataDir, config: { maxConcurrentBuilds: 8 }, log: { warn() {}, info() {}, error() {} }, settleDelaysMs: [0, 0, 0, 0] })
  let seq = 0
  const sessions = new Map()
  const host = {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) { const id = `sess-${++seq}`; sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input) {
        const s = sessions.get(id)
        if (s) { s.is_running = true; s.messages.push({ id: `u-${++seq}`, role: 'user', content: input, timestamp: Math.floor(Date.now() / 1000) }) }
        return { run_id: `run-${++seq}` }
      },
      async stop(id) { const s = sessions.get(id); if (s) s.is_running = false; return { ok: true } },
      async get(id) { const s = sessions.get(id); return s ? { session: s, is_running: s.is_running } : null },
      async messages(id) { return { messages: sessions.get(id)?.messages || [], total: 0, offset: 0, limit: 80, hasMore: false } },
      async connect(id, cb) {
        const timer = setTimeout(() => cb({ event: 'resumed', isWorking: Boolean(sessions.get(id)?.is_running), runStartedAt: 0, queueLength: 0 }), 0)
        return { close() { clearTimeout(timer) } }
      },
    },
  }
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {}, notify() {} } }
  const as = sessionId => ({ ...run, identity: { ...run.identity, sessionId } })
  const tools = new Map()
  registerMcpTools({ extensions: { tools: { register(d) { tools.set(d.name, d); return () => {} } } } }, { db, orchestrator: orch })
  db.getSettings(1, 'default')
  db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0 })
  await orch.saveAgent(run, { name: '晋升测试 Agent', role: 'builder', engine: 'codex', autoFallback: false, modelConfigs: CONFIGS })
  const agent = db.listAgents(1, 'default').find(a => a.name === '晋升测试 Agent')
  const { project } = await orch.addProject(run, { name: 'PA', repoPath: makeRepo(root, 'repo-a'), testCommand: 'true' })
  const topic = (await orch.createTopic(run, { projectId: project.id, autopilot: false })).topic
  db.updateTopic(1, 'default', topic.id, { chiefSessionId: 'sess-chief', isRunning: false })
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { root, dataDir, db, orch, run, as, tools, sessions, agent, project, topic, cleanup }
}
const call = (ctx, name, input, sid) => ctx.tools.get(name).execute(input, sid === undefined ? ctx.run : ctx.as(sid))
const refusedWith = (res, code) => {
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.data?.refused, true, JSON.stringify(res))
  assert.equal(res.error, code, JSON.stringify(res))
}
const timeline = (ctx, id) => (ctx.db.getTodo(1, 'default', id).timeline || []).map(e => String(e.event || ''))

// A card at the merge gate whose branch carries `edit(worktreePath)` as one commit, with an approved review.
async function cardAtGate(ctx, title, edit, commitMsg = 'work') {
  const { db, orch, run } = ctx
  const { todo } = await orch.createTodo(run, { projectId: ctx.project.id, topicId: ctx.topic.id, title, agentId: ctx.agent.id })
  const built = await orch.startBuild(run, { todoId: todo.id, withPlan: false })
  assert.equal(built.phase, 'building')
  edit(built.worktreePath)
  git(built.worktreePath, 'add', '-A')
  git(built.worktreePath, 'commit', '-m', commitMsg)
  const s = ctx.sessions.get(built.buildSessionId)
  s.is_running = false
  s.messages.push({ id: `a-${todo.id}`, role: 'assistant', content: 'done', finish_reason: 'stop', timestamp: Math.floor(Date.now() / 1000) })
  await orch.handleHostEvent({ type: 'chat.run.completed', data: { session_id: built.buildSessionId, finish_reason: 'stop' } }, run)
  assert.equal(db.getTodo(1, 'default', todo.id).phase, 'review')
  db.updateTodo(1, 'default', todo.id, { reviewedSha: git(built.worktreePath, 'rev-parse', 'HEAD'), evidence: { reviewVerdict: 'approved', reviewSummary: 'VERDICT: APPROVED' } })
  return db.getTodo(1, 'default', todo.id)
}

// ---- skills: merge timeline -------------------------------------------------------------------------------------

test('#243 merge: a card that adds and modifies skills writes「本卡带入 N 个技能进 main：…」, names only, no body, no token', async () => {
  const ctx = await setup()
  try {
    // main already has skill `beta` (so the card modifies it) — put there by an earlier card.
    writeSkill(join(ctx.project.repoPath, '.agents', 'skills', 'beta'), 'beta', 'old beta')
    git(ctx.project.repoPath, 'add', '-A'); git(ctx.project.repoPath, 'commit', '-m', 'feat(ekko-todo): #7 beta')
    const card = await cardAtGate(ctx, '技能卡', wt => {
      writeSkill(join(wt, '.agents', 'skills', 'alpha'), 'alpha', 'new alpha skill')
      writeSkill(join(wt, '.agents', 'skills', 'beta'), 'beta', 'beta v2')
      writeFileSync(join(wt, 'a.txt'), 'feature\n')
    })
    const done = await ctx.orch.mergeBuild(ctx.run, { todoId: card.id, caller: 'user' })
    assert.equal(done.phase, 'done')
    const lines = timeline(ctx, card.id)
    const skillLines = lines.filter(e => e.startsWith('本卡带入'))
    assert.deepEqual(skillLines, ['本卡带入 2 个技能进 main：alpha、beta'])
    // It comes right after the merge line, and carries no body and no token.
    const at = lines.indexOf(skillLines[0])
    assert.ok(lines[at - 1].startsWith('已合并至 main（'), lines[at - 1])
    assert.ok(!skillLines[0].includes('SECRET-BODY-LINE') && !skillLines[0].includes('new alpha skill'))
    assert.ok(!TOKEN_RE.test(skillLines[0]))
  } finally {
    ctx.cleanup()
  }
})

test('#243 merge: a card without skill changes (control) writes no skill line; the merge line is unchanged', async () => {
  const ctx = await setup()
  try {
    const card = await cardAtGate(ctx, '普通卡', wt => writeFileSync(join(wt, 'a.txt'), 'feature\n'))
    const done = await ctx.orch.mergeBuild(ctx.run, { todoId: card.id, caller: 'user' })
    assert.equal(done.phase, 'done')
    const lines = timeline(ctx, card.id)
    assert.ok(lines.some(e => e.startsWith('已合并至 main（')))
    assert.equal(lines.filter(e => e.startsWith('本卡带入')).length, 0)
  } finally {
    ctx.cleanup()
  }
})

test('#243 merge: deleting a skill or touching a file straight under .agents/skills is not「带入」', async () => {
  const ctx = await setup()
  try {
    writeSkill(join(ctx.project.repoPath, '.agents', 'skills', 'gone'), 'gone', 'to delete')
    git(ctx.project.repoPath, 'add', '-A'); git(ctx.project.repoPath, 'commit', '-m', 'seed')
    const card = await cardAtGate(ctx, '删技能卡', wt => {
      rmSync(join(wt, '.agents', 'skills', 'gone'), { recursive: true, force: true })
      writeFileSync(join(wt, '.agents', 'skills', 'README.md'), 'not a skill\n')
    })
    await ctx.orch.mergeBuild(ctx.run, { todoId: card.id, caller: 'user' })
    assert.equal(timeline(ctx, card.id).filter(e => e.startsWith('本卡带入')).length, 0)
  } finally {
    ctx.cleanup()
  }
})

test('#243 skill-ledger units: path parsing, diff, line text', async () => {
  assert.deepEqual(skillDirsOfPaths(['.agents/skills/b/SKILL.md', '.agents/skills/a/x/y.md', '.agents/skills/README.md', 'src/x.mjs', '.agents/skills/../evil/SKILL.md', '.agents/skills/.hidden/SKILL.md', '']), ['a', 'b'])
  assert.equal(skillsMergedTimelineText('main', []), '')
  assert.equal(skillsMergedTimelineText('dev', ['x']), '本卡带入 1 个技能进 dev：x')
  const many = Array.from({ length: 25 }, (_, i) => `s${String(i).padStart(2, '0')}`)
  const text = skillsMergedTimelineText('main', many)
  assert.ok(text.startsWith('本卡带入 25 个技能进 main：s00、'))
  assert.ok(text.endsWith('等（另 5 个未列出）'), text)
  const root = mkdtempSync(join(tmpdir(), 'ekko-243-u-'))
  try {
    const repo = makeRepo(root, 'r')
    const before = git(repo, 'rev-parse', 'HEAD')
    writeSkill(join(repo, '.agents', 'skills', 'k'), 'k', 'd')
    git(repo, 'add', '-A'); git(repo, 'commit', '-m', 'k')
    assert.deepEqual(await skillsChangedBetween(repo, before, git(repo, 'rev-parse', 'HEAD')), ['k'])
    assert.deepEqual(await skillsChangedBetween(repo, before, before), [])
    assert.deepEqual(await skillsChangedBetween(repo, '', 'HEAD'), [])
    assert.deepEqual(await skillsChangedBetween(join(root, 'nope'), before, 'HEAD'), [], 'git failure → [] (never throws into the merge)')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- skills: read-only listing ---------------------------------------------------------------------------------

test('#243 get_system_config data.teamSkills: the skills on main, from git, with the card that brought each in', async () => {
  const ctx = await setup()
  try {
    // Before: zero team skills.
    let res = await call(ctx, 'get_system_config', {}, 'sess-chief')
    assert.deepEqual(res.data.teamSkills.map(p => [p.projectId, p.branch, p.skills.length, p.error]), [[ctx.project.id, 'main', 0, '']])
    assert.match(res.content, /^Team skills \(0\): none$/m)
    const card = await cardAtGate(ctx, '技能卡', wt => writeSkill(join(wt, '.agents', 'skills', 'alpha'), 'alpha-skill', '"alpha: does a thing"'))
    // A skill only in the worktree is not a team skill (read from the branch, not a working tree).
    res = await call(ctx, 'get_system_config', {}, 'sess-chief')
    assert.equal(res.data.teamSkills[0].skills.length, 0)
    await ctx.orch.mergeBuild(ctx.run, { todoId: card.id, caller: 'user' })
    res = await call(ctx, 'get_system_config', {}, 'sess-chief')
    const [skill] = res.data.teamSkills[0].skills
    assert.equal(skill.dir, 'alpha')
    assert.equal(skill.name, 'alpha-skill')
    assert.equal(skill.description, 'alpha: does a thing')
    assert.equal(skill.sourceCard, card.number, 'traced through the merge commit subject (feat(ekko-todo): #N …)')
    assert.equal(skill.sourceCommit, git(ctx.project.repoPath, 'rev-parse', '--short=12', 'main'))
    assert.ok(!JSON.stringify(res.data.teamSkills).includes('SECRET-BODY-LINE'), 'no body')
    assert.match(res.content, new RegExp(`^Team skills \\(1\\): PA@main\\[alpha←#${card.number}\\]$`, 'm'))
    // Read-only: main did not move and the main checkout stays clean.
    assert.equal(git(ctx.project.repoPath, 'status', '--porcelain'), '')
  } finally {
    ctx.cleanup()
  }
})

test('#243 listTeamSkills: fast-forward commit subject names the card; a missing branch is reported, not thrown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-243-l-'))
  try {
    const repo = makeRepo(root, 'r')
    writeSkill(join(repo, '.agents', 'skills', 'z'), 'z', 'zed')
    writeFileSync(join(repo, '.agents', 'skills', 'loose.md'), 'x')
    mkdirSync(join(repo, '.agents', 'skills', 'nofile'), { recursive: true }); writeFileSync(join(repo, '.agents', 'skills', 'nofile', 'other.md'), 'x')
    git(repo, 'add', '-A'); git(repo, 'commit', '-m', 'feat(ekko-todo): #42 add z')
    const { skills, error } = await listTeamSkills(repo, 'main')
    assert.equal(error, '')
    assert.deepEqual(skills.map(s => [s.dir, s.name, s.description, s.sourceCard]), [['z', 'z', 'zed', 42]])
    const missing = await listTeamSkills(repo, 'nope')
    assert.deepEqual(missing.skills, [])
    assert.match(missing.error, /not found/)
    // A commit subject without #N: the card is null (not guessed).
    writeSkill(join(repo, '.agents', 'skills', 'y'), 'y', 'why')
    git(repo, 'add', '-A'); git(repo, 'commit', '-m', 'manual edit')
    assert.equal((await listTeamSkills(repo, 'main')).skills.find(s => s.dir === 'y').sourceCard, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- memory promote --------------------------------------------------------------------------------------------

async function promoteSetup() {
  const ctx = await setup()
  const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: ctx.project.id, topicId: ctx.topic.id, title: '来源卡', agentId: ctx.agent.id })
  const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id, withPlan: false })
  ctx.sessions.get(built.buildSessionId).is_running = false
  ctx.card = built
  ctx.workerSid = built.buildSessionId
  // A pending project memory written by the worker, then approved by the Chief.
  const w = await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', category: 'pitfall', title: '坑：X', content: '项目里的坑 X' }, ctx.workerSid)
  assert.equal(w.ok, true, JSON.stringify(w))
  ctx.pendingId = w.data.memory.id
  return ctx
}
const approve = (ctx, id) => call(ctx, 'manage_memory', { action: 'approve', memory_id: id }, 'sess-chief')

test('#243 promote: an approved project memory becomes a new chief memory with the record; the source is unchanged', async () => {
  const ctx = await promoteSetup()
  try {
    await approve(ctx, ctx.pendingId)
    const before = ctx.db.getMemory(1, 'default', ctx.pendingId)
    const res = await call(ctx, 'manage_memory', { action: 'promote', memory_id: ctx.pendingId, reason: '  所有项目都会踩  ' }, 'sess-chief')
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.notEqual(res.data.refused, true)
    const g = res.data.memory
    assert.notEqual(g.id, ctx.pendingId)
    assert.deepEqual(
      { scope: g.scope, scopeId: g.scopeId, category: g.category, title: g.title, content: g.content, status: g.status, enabled: g.enabled, pinned: g.pinned, source: g.source, sourceTodoId: g.sourceTodoId },
      { scope: 'chief', scopeId: '', category: 'pitfall', title: '坑：X', content: '项目里的坑 X', status: 'approved', enabled: true, pinned: false, source: 'chief', sourceTodoId: ctx.card.id },
    )
    // From which project memory, which card, who (the topic of the Chief), why, when.
    assert.equal(g.promotedFrom, ctx.pendingId)
    assert.equal(g.promoteReason, '所有项目都会踩')
    assert.equal(g.promotedBy, ctx.topic.id)
    assert.ok(g.promotedAt > 0)
    // The source row is kept, byte for byte.
    assert.deepEqual(ctx.db.getMemory(1, 'default', ctx.pendingId), before)
    assert.equal(before.promotedFrom, undefined, 'an ordinary row keeps its shape')
    // Visible record: the Chief topic and the source card's timeline.
    const page = ctx.db.listTopicMessagesPage(1, 'default', ctx.topic.id, { limit: 100 })
    const msgs = (page.messages || page.items || page).map(m => String(m.text || ''))
    const lineIn = list => list.some(t => t.includes(`已晋升为全局记忆 ${g.id}`) && t.includes('理由：所有项目都会踩') && t.includes(`#${ctx.card.number}`))
    assert.ok(lineIn(msgs), 'topic line')
    assert.ok(lineIn(timeline(ctx, ctx.card.id)), 'card timeline line')
    // It is a global memory now: list_memories scope=chief has it.
    const listed = await call(ctx, 'list_memories', { scope: 'chief' }, 'sess-chief')
    assert.ok(listed.data.memories.some(m => m.id === g.id))
    // A later Chief upsert of the global row keeps the record.
    await call(ctx, 'manage_memory', { action: 'upsert', memory_id: g.id, title: '坑：X（全局）', content: '改写' }, 'sess-chief')
    assert.equal(ctx.db.getMemory(1, 'default', g.id).promotedFrom, ctx.pendingId)
  } finally {
    ctx.cleanup()
  }
})

test('#243 promote: a pending (or rejected) source is refused MEMORY_PROMOTE_NOT_APPROVED; approved twin passes', async () => {
  const ctx = await promoteSetup()
  try {
    refusedWith(await call(ctx, 'manage_memory', { action: 'promote', memory_id: ctx.pendingId, reason: 'r' }, 'sess-chief'), 'MEMORY_PROMOTE_NOT_APPROVED')
    await call(ctx, 'manage_memory', { action: 'reject', memory_id: ctx.pendingId }, 'sess-chief')
    refusedWith(await call(ctx, 'manage_memory', { action: 'promote', memory_id: ctx.pendingId, reason: 'r' }, 'sess-chief'), 'MEMORY_PROMOTE_NOT_APPROVED')
    assert.equal(ctx.db.listMemories(1, 'default', { scope: 'chief' }).length, 0, 'nothing written')
    await approve(ctx, ctx.pendingId)
    const ok = await call(ctx, 'manage_memory', { action: 'promote', memory_id: ctx.pendingId, reason: 'r' }, 'sess-chief')
    assert.equal(ok.data.refused, undefined, JSON.stringify(ok))
  } finally {
    ctx.cleanup()
  }
})

test('#243 promote: a source that is not scope=project is refused MEMORY_PROMOTE_NOT_PROJECT (chief, agent)', async () => {
  const ctx = await promoteSetup()
  try {
    const chiefMem = (await call(ctx, 'manage_memory', { action: 'upsert', scope: 'chief', title: '全局', content: 'g' }, 'sess-chief')).data.memory
    const agentMem = (await call(ctx, 'manage_memory', { action: 'upsert', scope: 'agent', scope_id: ctx.agent.id, title: 'A', content: 'a' }, 'sess-chief')).data.memory
    assert.equal(chiefMem.status, 'approved'); assert.equal(agentMem.status, 'approved')
    for (const id of [chiefMem.id, agentMem.id]) {
      refusedWith(await call(ctx, 'manage_memory', { action: 'promote', memory_id: id, reason: 'r' }, 'sess-chief'), 'MEMORY_PROMOTE_NOT_PROJECT')
    }
    assert.deepEqual(ctx.db.listMemories(1, 'default', { scope: 'chief' }).map(m => m.id), [chiefMem.id], 'nothing written')
    // Twin: an approved project memory written by the Chief passes.
    const proj = (await call(ctx, 'manage_memory', { action: 'upsert', scope: 'project', scope_id: ctx.project.id, title: 'P', content: 'p' }, 'sess-chief')).data.memory
    const ok = await call(ctx, 'manage_memory', { action: 'promote', memory_id: proj.id, reason: 'r' }, 'sess-chief')
    assert.equal(ok.data.memory.promotedFrom, proj.id)
    assert.equal(ok.data.memory.sourceTodoId, '', 'a Chief-written source has no card')
  } finally {
    ctx.cleanup()
  }
})

test('#243 promote: reason empty / blank / missing → MEMORY_PROMOTE_REASON_REQUIRED; >200 chars → TOO_LONG; 200 passes', async () => {
  const ctx = await promoteSetup()
  try {
    await approve(ctx, ctx.pendingId)
    for (const input of [{}, { reason: '' }, { reason: '   \n ' }]) {
      refusedWith(await call(ctx, 'manage_memory', { action: 'promote', memory_id: ctx.pendingId, ...input }, 'sess-chief'), 'MEMORY_PROMOTE_REASON_REQUIRED')
    }
    refusedWith(await call(ctx, 'manage_memory', { action: 'promote', memory_id: ctx.pendingId, reason: '理'.repeat(201) }, 'sess-chief'), 'MEMORY_PROMOTE_REASON_TOO_LONG')
    assert.equal(ctx.db.listMemories(1, 'default', { scope: 'chief' }).length, 0, 'nothing written')
    const ok = await call(ctx, 'manage_memory', { action: 'promote', memory_id: ctx.pendingId, reason: '理'.repeat(200) }, 'sess-chief')
    assert.equal(ok.data.memory.promoteReason.length, 200)
  } finally {
    ctx.cleanup()
  }
})

test('#243 promote: only the Chief — worker, reviewer, no evidence, invalid token are refused with the existing codes; Chief token passes', async () => {
  const ctx = await promoteSetup()
  try {
    await approve(ctx, ctx.pendingId)
    const input = { action: 'promote', memory_id: ctx.pendingId, reason: 'r' }
    refusedWith(await call(ctx, 'manage_memory', input, ctx.workerSid), 'MEMORY_ACTION_DENIED')
    const raw = new DatabaseSync(join(ctx.dataDir, 'ekko-todo.sqlite'))
    try { raw.prepare("UPDATE todos SET review_session_id = 'sess-review' WHERE id = ?").run(ctx.card.id) } finally { raw.close() }
    refusedWith(await call(ctx, 'manage_memory', input, 'sess-review'), 'MEMORY_CALLER_DENIED')
    refusedWith(await call(ctx, 'manage_memory', input, 'sess-stranger'), 'MEMORY_CALLER_UNKNOWN')
    refusedWith(await call(ctx, 'manage_memory', input), 'MEMORY_CALLER_UNVERIFIED')
    refusedWith(await call(ctx, 'manage_memory', { ...input, memory_token: 'not-a-real-token' }), 'MEMORY_TOKEN_INVALID')
    const buildToken = ctx.db.issueMemoryToken(1, 'default', 'build', ctx.card.id)
    refusedWith(await call(ctx, 'manage_memory', { ...input, memory_token: buildToken }), 'MEMORY_ACTION_DENIED')
    assert.equal(ctx.db.listMemories(1, 'default', { scope: 'chief' }).length, 0, 'nothing written')
    // Twin: the topic's Chief token, no session id (the real host).
    const chiefToken = ctx.db.issueMemoryToken(1, 'default', 'chief', ctx.topic.id)
    const ok = await call(ctx, 'manage_memory', { ...input, memory_token: chiefToken })
    assert.equal(ok.data.memory.promotedBy, ctx.topic.id)
    assert.ok(!TOKEN_RE.test(JSON.stringify(ok)), 'no token in the answer')
    assert.ok(!TOKEN_RE.test(JSON.stringify(ctx.db.getMemory(1, 'default', ok.data.memory.id))), 'no token in the row')
  } finally {
    ctx.cleanup()
  }
})

test('#243 promote: a second promote of the same source is refused MEMORY_ALREADY_PROMOTED (existingId), writes nothing; after deleting the global row it may be promoted again', async () => {
  const ctx = await promoteSetup()
  try {
    await approve(ctx, ctx.pendingId)
    const first = await call(ctx, 'manage_memory', { action: 'promote', memory_id: ctx.pendingId, reason: 'r1' }, 'sess-chief')
    const again = await call(ctx, 'manage_memory', { action: 'promote', memory_id: ctx.pendingId, reason: 'r2' }, 'sess-chief')
    refusedWith(again, 'MEMORY_ALREADY_PROMOTED')
    assert.equal(again.data.existingId, first.data.memory.id)
    const globals = ctx.db.listMemories(1, 'default', { scope: 'chief' })
    assert.equal(globals.length, 1)
    assert.equal(globals[0].promoteReason, 'r1', 'the first record is not overwritten')
    assert.equal(timeline(ctx, ctx.card.id).filter(e => e.includes('已晋升为全局记忆')).length, 1, 'one record line only')
    await call(ctx, 'manage_memory', { action: 'delete', memory_id: first.data.memory.id }, 'sess-chief')
    const third = await call(ctx, 'manage_memory', { action: 'promote', memory_id: ctx.pendingId, reason: 'r3' }, 'sess-chief')
    assert.equal(third.data.memory.promoteReason, 'r3')
    // Unknown id: MEMORY_NOT_FOUND (ok:false), nothing written.
    const nf = await call(ctx, 'manage_memory', { action: 'promote', memory_id: 'mem-nope', reason: 'r' }, 'sess-chief')
    assert.equal(nf.ok, false); assert.equal(nf.error, 'MEMORY_NOT_FOUND')
  } finally {
    ctx.cleanup()
  }
})

test('#243 migration: the promote columns are added idempotently to an older memories table, old rows keep their shape', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-243-m-'))
  try {
    const dataDir = join(root, 'data')
    const file = join(dataDir, 'ekko-todo.sqlite')
    const db1 = createDatabase(dataDir, {})
    const old = db1.upsertMemory(1, 'default', { scope: 'project', scopeId: 'p1', title: 't', content: 'c' })
    db1.close()
    const PROMOTE_COLS = ['promoted_from', 'promote_reason', 'promoted_by', 'promoted_at']
    // Make it a table of before #243.
    let raw = new DatabaseSync(file)
    for (const c of PROMOTE_COLS) raw.exec(`ALTER TABLE memories DROP COLUMN ${c}`)
    const cols = () => raw.prepare('PRAGMA table_info(memories)').all().map(c => c.name)
    assert.ok(PROMOTE_COLS.every(c => !cols().includes(c)))
    raw.close()
    for (let i = 0; i < 2; i++) createDatabase(dataDir, {}).close() // twice: idempotent
    raw = new DatabaseSync(file)
    for (const c of PROMOTE_COLS) assert.ok(cols().includes(c), c)
    assert.deepEqual({ ...raw.prepare('SELECT promoted_from, promote_reason, promoted_by, promoted_at FROM memories WHERE id = ?').get(old.id) }, { promoted_from: '', promote_reason: '', promoted_by: '', promoted_at: 0 })
    raw.close()
    const db2 = createDatabase(dataDir, {})
    assert.deepEqual(db2.getMemory(1, 'default', old.id), old, 'an older row maps exactly as before')
    db2.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
