// #235: worker skill index (`.agents/skills/*/SKILL.md`, name + description only) and the AGENTS.md pointer.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator, listWorktreeSkills, readRepoGuidelinePointer, readRepoGuidelines } from '../src/server/orchestrator.mjs'
import { SKILL_INDEX_HEADING, SKILL_INDEX_MAX_CHARS, SKILL_WRITE_RULE, buildWorkerPrompt, formatSkillIndex } from '../src/server/prompts.mjs'

const BODY = 'SKILL-BODY-235：这段正文绝不能进 prompt'
const GUIDE = 'GUIDE-235-RULE：提交前必须运行 npm test'
const skillMd = (name, description, body = BODY) => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`

function writeSkill(root, dir, text) {
  mkdirSync(join(root, '.agents', 'skills', dir), { recursive: true })
  writeFileSync(join(root, '.agents', 'skills', dir, 'SKILL.md'), text)
}

const TODO = { id: 'td-235', number: 235, title: 'T235', spec: 'SPEC-235', branch: 'b', worktreePath: '/w', kind: 'feature' }
const PROJECT = { name: 'P', defaultBranch: 'main' }

// ---- formatSkillIndex, called directly -------------------------------------------------------------------

test('#235: formatSkillIndex lists name + description + path of each skill and says how to write a new one', () => {
  const out = formatSkillIndex([
    { dir: 'db-migrate', name: 'db-migrate', description: '迁移 sqlite 表结构的步骤' },
    { dir: 'x', name: 'release', description: 'line one\n  line two' },
  ])
  assert.equal(out.split('\n')[1], '- db-migrate: 迁移 sqlite 表结构的步骤 (.agents/skills/db-migrate/SKILL.md)')
  assert.equal(out.split('\n')[2], '- release: line one line two (.agents/skills/x/SKILL.md)', 'one line per skill')
  assert.equal(out.split('\n')[0], 'Read a SKILL.md with your file tool before using that skill.', 'intro: read before use, nothing else')
  assert.ok(!out.includes(SKILL_WRITE_RULE) && !/write it as a skill|You may write/.test(out), 'how to write a skill lives in the Execution Rules')
  assert.doesNotMatch(out, /另有/, 'nothing cut, no note')
  assert.equal(formatSkillIndex([]), '')
  assert.equal(formatSkillIndex(), '')
  assert.equal(formatSkillIndex([{ dir: '', name: '' }, null]), '', 'nothing usable, nothing')
})

test('#235: formatSkillIndex has a hard limit, the note included, and counts the skills it leaves out', () => {
  const skills = Array.from({ length: 60 }, (_, i) => ({ dir: `s${String(i).padStart(2, '0')}`, name: `skill-${i}`, description: '描'.repeat(40) }))
  const out = formatSkillIndex(skills)
  assert.ok(out.length <= SKILL_INDEX_MAX_CHARS, `${out.length} <= ${SKILL_INDEX_MAX_CHARS}`)
  const shown = out.split('\n').filter(l => l.startsWith('- ')).length
  assert.ok(shown > 0 && shown < 60)
  assert.ok(out.endsWith(`…（另有 ${60 - shown} 个技能因索引上限 ${SKILL_INDEX_MAX_CHARS} 字未列出，用 ls .agents/skills 查看）`), out.slice(-120))
  const small = formatSkillIndex(skills, 500)
  assert.ok(small.length <= 500)
  assert.match(small, /因索引上限 500 字未列出/, 'the limit given by the caller is the one named')
  const long = formatSkillIndex([{ dir: 'a', name: 'a', description: '长'.repeat(1000) }])
  assert.ok(long.includes(`${'长'.repeat(200)}…`) && !long.includes('长'.repeat(201)), 'a description is clipped at 200 chars')
})

// ---- listWorktreeSkills -----------------------------------------------------------------------------------

test('#235: listWorktreeSkills reads the frontmatter only, sorted by directory; no skills directory → []', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-235-'))
  try {
    assert.deepEqual(listWorktreeSkills(root), [])
    assert.deepEqual(listWorktreeSkills(''), [])
    writeSkill(root, 'zeta', skillMd('zeta', '"最后一个"'))
    writeSkill(root, 'alpha', skillMd('alpha-skill', '第一个'))
    writeSkill(root, 'nofront', `${BODY}\n`)
    mkdirSync(join(root, '.agents', 'skills', 'empty-dir'))
    const skills = listWorktreeSkills(root)
    assert.deepEqual(skills, [
      { dir: 'alpha', name: 'alpha-skill', description: '第一个' },
      { dir: 'nofront', name: 'nofront', description: '' },
      { dir: 'zeta', name: 'zeta', description: '最后一个' },
    ])
    assert.ok(!JSON.stringify(skills).includes('SKILL-BODY'), 'no body read into the list')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('#235: path traversal — a name with .., a symlinked skill dir or SKILL.md outside the worktree is not read', () => {
  const base = mkdtempSync(join(tmpdir(), 'ekko-235-trav-'))
  const root = join(base, 'wt')
  const outside = join(base, 'outside')
  try {
    mkdirSync(root)
    mkdirSync(join(outside, 'evil'), { recursive: true })
    writeFileSync(join(outside, 'evil', 'SKILL.md'), skillMd('evil', 'OUTSIDE-DIR'))
    writeFileSync(join(outside, 'lone.md'), skillMd('lone', 'OUTSIDE-FILE'))
    writeSkill(root, 'good', skillMd('good', 'inside'))
    // a whole skill directory linked to a directory outside the worktree
    symlinkSync(join(outside, 'evil'), join(root, '.agents', 'skills', 'linked-dir'))
    // a SKILL.md linked to a file outside the worktree
    mkdirSync(join(root, '.agents', 'skills', 'linked-file'))
    symlinkSync(join(outside, 'lone.md'), join(root, '.agents', 'skills', 'linked-file', 'SKILL.md'))
    // frontmatter names that try to climb out
    writeSkill(root, 'climb', skillMd('../../etc', 'BAD-NAME'))
    writeSkill(root, 'abs', skillMd('/etc/passwd', 'BAD-ABS'))
    writeSkill(root, '..hidden', skillMd('x', 'BAD-DIR'))
    // a link that stays inside the worktree is fine
    mkdirSync(join(root, 'docs-skill'))
    writeFileSync(join(root, 'docs-skill', 'SKILL.md'), skillMd('inner', 'INSIDE-LINK'))
    symlinkSync(join(root, 'docs-skill'), join(root, '.agents', 'skills', 'inner'))

    const skills = listWorktreeSkills(root)
    assert.deepEqual(skills.map(s => s.dir).sort(), ['good', 'inner'])
    const text = JSON.stringify(skills)
    for (const bad of ['OUTSIDE-DIR', 'OUTSIDE-FILE', 'BAD-NAME', 'BAD-ABS', 'BAD-DIR']) assert.ok(!text.includes(bad), bad)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

// ---- buildWorkerPrompt ------------------------------------------------------------------------------------

test('#235: the worker prompt carries the skill index as its own section, never a SKILL.md body', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-235-p-'))
  try {
    writeFileSync(join(root, 'AGENTS.md'), `${GUIDE}\n`)
    writeSkill(root, 'db-migrate', skillMd('db-migrate', '迁移步骤'))
    const prompt = buildWorkerPrompt({ todo: TODO, project: PROJECT, repoGuidelines: readRepoGuidelinePointer(root), skills: listWorktreeSkills(root) })
    const guide = prompt.indexOf('Repository Guidelines (AGENTS.md / CLAUDE.md):')
    const skills = prompt.indexOf(`\n${SKILL_INDEX_HEADING}\n`)
    assert.ok(guide > 0 && skills > guide, 'two separate sections, guidelines first')
    assert.ok(prompt.slice(guide, skills).includes(`（共 ${GUIDE.length} 字，此处不内嵌正文）`), 'the pointer is inside the guidelines section')
    assert.ok(prompt.includes('- db-migrate: 迁移步骤 (.agents/skills/db-migrate/SKILL.md)'))
    assert.ok(!prompt.includes(BODY), 'no SKILL.md body')
    assert.ok(!prompt.includes(GUIDE), 'no AGENTS.md text')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// The worker prompt of the commit before #235 (b679b3c, buildWorkerPrompt), frozen for four card kinds with the
// arguments of CASES (no memories: formatMemoryBlock belongs to another card). #235 may only add SKILL_WRITE_RULE.
// #238 R14/R15 rewrote two worker sentences; AFTER_238 applies exactly those two edits to the frozen text.
const P235 = { name: 'P', defaultBranch: 'main', githubRepo: 'o/r', testCommand: 'npm test' }
const CASES = {
  feature: { todo: { id: 'td-235', number: 235, title: 'T235', spec: 'SPEC-235', branch: 'b', worktreePath: '/w', kind: 'feature', evidence: { acceptance: ['a', 'b'] } }, project: P235, repoGuidelines: '[AGENTS.md] /w/AGENTS.md（共 3 字，此处不内嵌正文）', linkedDeps: ['node_modules'] },
  question: { todo: { id: 'td-235', number: 235, title: 'T235', branch: 'b', worktreePath: '/w', kind: 'question' }, project: P235 },
  plan: { todo: { id: 'td-235', number: 235, title: 'T235', spec: 'S', branch: 'b', worktreePath: '/w', kind: 'deploy' }, project: P235, withPlan: true },
  deploy: { todo: { id: 'td-235', number: 235, title: 'T235', spec: 'S', branch: 'b', worktreePath: '/w', kind: 'deploy' }, project: P235 },
}
const BEFORE_235 = {
  feature: "Implement Todo #235: \"T235\".\nProject: P (default branch: main, GitHub: o/r)\nIsolated Worktree Branch: b\nWorking Directory: /w\nBootstrapped local dependencies (symlinked from main repo): node_modules\nConfigured Test Gate: npm test\nTask Specification:\nSPEC-235\n\nAcceptance Checklist (the Chief checks your result against every item; in your final report give, per item number, the evidence that it holds: file:line, command and output, or the passage of the report):\n1. a\n2. b\n\nRepository Guidelines (AGENTS.md / CLAUDE.md):\n[AGENTS.md] /w/AGENTS.md（共 3 字，此处不内嵌正文）\nExecution Rules:\n- Work strictly inside the assigned isolated worktree directory.\n- Implement cleanly, run targeted tests, and report exact changed files, test commands, exit codes, and any caveats.\n- If a genuine business fork requires a decision before proceeding, call `ask_user` with this todo_id on the `ekko-todo` MCP server (or clearly state the blocking question and stop). The question goes to the Chief of this card first, who answers or hands it to the user. Never use the host `clarify` tool: it bypasses the Chief and opens a dialog in front of the user.",
  question: "Complete the research / investigation task Todo #235: \"T235\".\nProject: P (default branch: main, GitHub: o/r)\nIsolated Worktree Branch: b\nWorking Directory: /w\nConfigured Test Gate: npm test\nTask Specification:\nT235\nExecution Rules:\n- Work strictly inside the assigned isolated worktree directory.\n- This task does NOT require code changes; do not modify repository files unless the specification explicitly asks for a file. Your FINAL reply is collected verbatim as the deliverable: put the complete findings / text in it (conclusions first, then evidence with sources), not a status line.\n- If a genuine business fork requires a decision before proceeding, call `ask_user` with this todo_id on the `ekko-todo` MCP server (or clearly state the blocking question and stop). The question goes to the Chief of this card first, who answers or hands it to the user. Never use the host `clarify` tool: it bypasses the Chief and opens a dialog in front of the user.",
  plan: "Prepare an implementation plan ONLY (do not modify repository files yet) for Todo #235: \"T235\".\nProject: P (default branch: main, GitHub: o/r)\nIsolated Worktree Branch: b\nWorking Directory: /w\nConfigured Test Gate: npm test\nTask Specification:\nS\nExecution Rules:\n- Work strictly inside the assigned isolated worktree directory.\n- Produce a concise step-by-step plan listing exact files to edit, edge cases, and verification commands. Stop after presenting the plan.\n- If a genuine business fork requires a decision before proceeding, call `ask_user` with this todo_id on the `ekko-todo` MCP server (or clearly state the blocking question and stop). The question goes to the Chief of this card first, who answers or hands it to the user. Never use the host `clarify` tool: it bypasses the Chief and opens a dialog in front of the user.",
  deploy: "Implement Todo #235: \"T235\".\nProject: P (default branch: main, GitHub: o/r)\nIsolated Worktree Branch: b\nWorking Directory: /w\nConfigured Test Gate: npm test\nTask Specification:\nS\nExecution Rules:\n- Work strictly inside the assigned isolated worktree directory.\n- This is a deployment task. Commit only if the specification asks for a repository change; a deployment that changes nothing in the repository is a valid result. Actually run the deployment with your tools (do not stop after describing it). Your FINAL reply is collected as the deployment report: target, exact commands run, and the live verification output (HTTP status, version / commit served).\n- If a genuine business fork requires a decision before proceeding, call `ask_user` with this todo_id on the `ekko-todo` MCP server (or clearly state the blocking question and stop). The question goes to the Chief of this card first, who answers or hands it to the user. Never use the host `clarify` tool: it bypasses the Chief and opens a dialog in front of the user.",
}
const R238 = [
  ['Actually run the deployment with your tools (do not stop after describing it).', 'Run the deployment with your tools.'],
  ['- Implement cleanly, run targeted tests, and report', '- Run the tests that cover your change and report'],
]
const AFTER_238 = Object.fromEntries(Object.entries(BEFORE_235).map(([k, v]) => [k, R238.reduce((s, [a, b]) => s.replace(a, b), v)]))

test('#235: without skills the worker prompt has no skills section; removing the write-skill rule gives the old prompt verbatim', () => {
  for (const [kind, args] of Object.entries(CASES)) {
    for (const prompt of [buildWorkerPrompt(args), buildWorkerPrompt({ ...args, skills: [] })]) {
      assert.doesNotMatch(prompt, /Worktree Skills/, kind)
      assert.ok(prompt.endsWith(`\n${SKILL_WRITE_RULE}`), `${kind}: the write-skill rule is the last Execution Rule`)
      assert.equal(prompt.replace(`\n${SKILL_WRITE_RULE}`, ''), AFTER_238[kind], `${kind}: the rule is the only difference`)
    }
  }
})

test('#235: with skills the write-skill rule is still there exactly once, and the index section is the only other addition', () => {
  const skills = [{ dir: 'a', name: 'a', description: 'd' }]
  for (const [kind, args] of Object.entries(CASES)) {
    const prompt = buildWorkerPrompt({ ...args, skills })
    assert.ok(prompt.includes(`\n${SKILL_INDEX_HEADING}\n`), kind)
    assert.equal(prompt.split(SKILL_WRITE_RULE).length - 1, 1, `${kind}: exactly once`)
    assert.ok(prompt.endsWith(`\n${SKILL_WRITE_RULE}`), kind)
    assert.doesNotMatch(prompt, /You may write a new skill/, 'not repeated in the index section')
    const stripped = prompt.replace(`\n\n${SKILL_INDEX_HEADING}\n${formatSkillIndex(skills)}`, '').replace(`\n${SKILL_WRITE_RULE}`, '')
    assert.equal(stripped, AFTER_238[kind], kind)
  }
})

test('#235: readRepoGuidelinePointer gives path + size + read-first instruction; readRepoGuidelines still quotes', () => {
  const root = mkdtempSync(join(tmpdir(), 'ekko-235-g-'))
  try {
    assert.equal(readRepoGuidelinePointer(root), '')
    assert.equal(readRepoGuidelinePointer(''), '')
    writeFileSync(join(root, 'CLAUDE.md'), '  claude rules  \n')
    assert.equal(readRepoGuidelinePointer(root), `[CLAUDE.md] ${join(root, 'CLAUDE.md')}（共 12 字，此处不内嵌正文）\n动手前先用读文件工具把 ${join(root, 'CLAUDE.md')} 读完（共 12 字），再按其中的规则工作。`)
    writeFileSync(join(root, 'AGENTS.md'), 'Q'.repeat(5000))
    const p = readRepoGuidelinePointer(root)
    assert.ok(p.startsWith(`[AGENTS.md] ${join(root, 'AGENTS.md')}（共 5000 字`), 'AGENTS.md first, as readRepoGuidelines')
    assert.ok(!p.includes('QQ'), 'no text')
    assert.match(readRepoGuidelines(root), /已截断：AGENTS\.md 共 5000 字/, 'the review side is unchanged')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// ---- end to end: the dispatch reads the worktree --------------------------------------------------------

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-235-e2e-'))
  const db = createDatabase(join(root, 'data'), {})
  const orch = createOrchestrator({ db, dataDir: join(root, 'data'), config: {}, log: { warn() {}, info() {}, error() {} }, settleDelaysMs: [0, 0, 0, 0] })
  let seq = 0
  const sessions = new Map()
  const inputs = []
  const host = {
    agents: { async list() { return { agents: [{ id: 'codex', name: 'Codex', status: { installed: true }, modes: ['global'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(input) { const id = `sess-${++seq}`; sessions.set(id, { id, ...input, messages: [], is_running: false }); return { session: { id } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async run(id, input) { inputs.push(String(input)); const s = sessions.get(id); if (s) s.is_running = true; return { run_id: `run-${++seq}` } },
      async stop(id) { const s = sessions.get(id); if (s) s.is_running = false; return { ok: true } },
      async get(id) { const s = sessions.get(id); return s ? { session: s, is_running: s.is_running } : null },
      async messages(id) { return { messages: sessions.get(id)?.messages || [], total: 0, offset: 0, limit: 80, hasMore: false } },
      async connect(id, cb) { const t = setTimeout(() => cb({ event: 'resumed', isWorking: false, runStartedAt: 0, queueLength: 0 }), 0); return { close() { clearTimeout(t) } } },
    },
  }
  const run = { identity: { userId: 1, profile: 'default' }, host, messages: { emit() {}, notify() {} } }
  const cleanup = () => { try { orch.dispose?.() } catch {} try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) }
  return { root, db, orch, run, inputs, cleanup }
}

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()

test('#235: a dispatched worker gets the AGENTS.md pointer and the index of the skills committed in the repo', async () => {
  const ctx = setup()
  try {
    const repoPath = join(ctx.root, 'repo')
    mkdirSync(repoPath)
    git(repoPath, 'init', '-b', 'main'); git(repoPath, 'config', 'user.name', 'T'); git(repoPath, 'config', 'user.email', 't@e.x')
    writeFileSync(join(repoPath, 'AGENTS.md'), `${GUIDE}\n`)
    writeSkill(repoPath, 'db-migrate', skillMd('db-migrate', '迁移步骤'))
    git(repoPath, 'add', '.'); git(repoPath, 'commit', '-m', 'init')
    await ctx.orch.saveAgent(ctx.run, { name: 'A235', role: 'builder', engine: 'codex', modelConfigs: [{ id: 'c1', label: 'c', engine: 'codex', mode: 'global', provider: 'p', model: 'm' }] })
    const agent = ctx.db.listAgents(1, 'default').find(a => a.name === 'A235')
    const { project } = await ctx.orch.addProject(ctx.run, { name: 'P', repoPath, testCommand: 'true' })
    const { topic } = await ctx.orch.createTopic(ctx.run, { projectId: project.id, autopilot: false })
    const { todo } = await ctx.orch.createTodo(ctx.run, { projectId: project.id, topicId: topic.id, title: 'T235', spec: 'SPEC-235', agentId: agent.id, actor: 'chief' })
    const built = await ctx.orch.startBuild(ctx.run, { todoId: todo.id })
    assert.equal(built.phase, 'building', built.lastError)
    const prompt = ctx.inputs.at(-1)
    assert.ok(prompt.includes(`${SKILL_INDEX_HEADING}\n`), 'skills section')
    assert.ok(prompt.includes('- db-migrate: 迁移步骤 (.agents/skills/db-migrate/SKILL.md)'))
    assert.ok(prompt.includes(`[AGENTS.md] ${join(built.worktreePath, 'AGENTS.md')}（共 ${GUIDE.length} 字`), 'pointer at the worktree copy')
    assert.ok(!prompt.includes(BODY) && !prompt.includes(GUIDE), 'neither body is quoted')
  } finally { ctx.cleanup() }
})

test('#238 R14/R15/R16: the two rewritten worker sentences, and the write-skill rule says where the skill goes', () => {
  assert.notEqual(AFTER_238.feature, BEFORE_235.feature, 'R14 changed the code-card rule')
  assert.notEqual(AFTER_238.deploy, BEFORE_235.deploy, 'R15 changed the deployment rule')
  for (const [kind, args] of Object.entries(CASES)) {
    const prompt = buildWorkerPrompt(args)
    assert.doesNotMatch(prompt, /Implement cleanly|do not stop after describing it/, kind)
  }
  assert.ok(SKILL_WRITE_RULE.endsWith('If this card commits changes, commit the skill with them (it is reviewed like any other change); a text-only card must not commit just for this.'))
})
