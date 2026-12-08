// Todo #138: Chief framework relaxation
//   A. CLI / external-channel Chief calling set_topic_project directly with its own topic_id succeeds when its
//      chiefSessionId has an active run (same userId/profile, not archived); other topics, cross-user/profile,
//      and bare declarations with no active run are still refused.
//   B. Split EXECUTE into read-only exploration ('read', no verdict) vs mutating execution ('execute', verdict),
//      inspecting rawArgs (command for terminal/bash/shell/exec, code for execute_code/run_code/python),
//      taking the strictest subcommand across && / ; / | / newlines, defaulting undetermined commands to 'read'.
//   C. Rewrite Chief IRON LAW in prompts.mjs: read freedom + write boundary, removing "not even for a read-only
//      command" and "every violation is reported to the user".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createDatabase } from '../src/server/db.mjs'
import { createOrchestrator } from '../src/server/orchestrator.mjs'
import { registerMcpTools } from '../src/server/mcp-tools.mjs'
import { buildChiefInstructions } from '../src/server/prompts.mjs'
import {
  classifyChiefToolCall,
  classifyCodeScript,
  classifyShellCommand,
  createChiefTurnTracker,
  observeChiefTool,
} from '../src/shared/chief-guard.mjs'

function initRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, stdio: 'ignore' })
  git('init', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test User')
  writeFileSync(join(repoDir, 'app.txt'), 'ok\n', 'utf8')
  git('add', '.')
  git('commit', '-m', 'init')
}

async function setupIdentityEnv() {
  const root = mkdtempSync(join(tmpdir(), 'ekko-t138-a-'))
  const dataDir = join(root, 'data')
  const db = createDatabase(dataDir, { maxConcurrentBuilds: 4 })
  const infos = []
  const orch = createOrchestrator({
    db,
    dataDir,
    config: { maxConcurrentBuilds: 4 },
    log: { warn() {}, info(message, data) { infos.push({ message, data }) } },
  })
  const sessions = new Map()
  let seq = 0
  const host = {
    agents: { async list() { return { agents: [{ id: 'hermes', name: 'Hermes', status: { installed: true }, modes: ['scoped'] }] } }, async models() { return { models: [] } } },
    models: { async list() { return { data: [] } }, async respond() { return { output_text: '' } } },
    async request() { return null },
    sessions: {
      async create(body) { seq += 1; const id = `s-${seq}`; sessions.set(id, { id, messages: [], is_running: false }); return { session: { id, title: body?.title } } },
      async setWorkspace() { return { ok: true } },
      async setModel() { return { ok: true } },
      async get(sid) { return { session: { id: sid, ended_at: null }, is_running: Boolean(sessions.get(sid)?.is_running) } },
      async connect(sid, cb) { setTimeout(() => cb({ event: 'resumed', isWorking: Boolean(sessions.get(sid)?.is_running), runStartedAt: Date.now() }), 2); return { close() {} } },
      async run(sid) { const s = sessions.get(sid); if (s) s.is_running = true; return { run_id: `r-${++seq}` } },
      async stop(sid) { const s = sessions.get(sid); if (s) s.is_running = false },
      async messages(sid) { return { messages: sessions.get(sid)?.messages || [] } },
    },
  }
  const makeRun = (identity = { userId: 1, profile: 'default' }) => ({ identity, host, messages: { emit() {} } })
  const run = makeRun({ userId: 1, profile: 'default', surface: 'mcp', runtime: 'hermes' })
  const tools = new Map()
  registerMcpTools({ extensions: { tools: { register(def) { tools.set(def.name, def); return () => {} } } } }, { db, orchestrator: orch })
  const call = async (name, input, runCtx = run) => tools.get(name).execute(input, runCtx)
  const addRepo = async name => {
    const repoPath = join(root, name)
    initRepo(repoPath)
    return (await orch.addProject(run, { name, repoPath })).project
  }
  const alpha = await addRepo('alpha')
  const beta = await addRepo('beta')
  const chiefTopic = async (sessionId, opts = {}, runCtx = run) => {
    const { topic } = await orch.createTopic(runCtx, opts)
    db.updateTopic(runCtx.identity.userId, runCtx.identity.profile, topic.id, { chiefSessionId: sessionId })
    sessions.set(sessionId, { id: sessionId, messages: [], is_running: false })
    return db.getTopic(runCtx.identity.userId, runCtx.identity.profile, topic.id)
  }
  const topicA = await chiefTopic('sess-cli-a', { title: 'CLI 话题 A' })
  const topicB = await chiefTopic('sess-cli-b', { title: 'CLI 话题 B' })
  const hostEvent = (type, sessionId, data = {}, runCtx = run) => orch.handleHostEvent({ type, subject: { session_id: sessionId }, data }, runCtx)
  const topicOf = (id, uid = 1, prof = 'default') => db.getTopic(uid, prof, id)
  return {
    db, orch, host, sessions, run, makeRun, alpha, beta, topicA, topicB, call, chiefTopic, hostEvent, topicOf, infos,
    cleanup: () => { try { db.close() } catch {}; rmSync(root, { recursive: true, force: true }) },
  }
}

// ── A. CLI / external-channel Chief calling set_topic_project ───────────────────────────────────────

test('#138 A-1: CLI identity (no sessionId) + own topic active run -> set_topic_project succeeds and logs diagnostics', async () => {
  const ctx = await setupIdentityEnv()
  try {
    const { call, hostEvent, alpha, topicA, topicOf, infos } = ctx
    await hostEvent('chat.run.started', 'sess-cli-a')
    const res = await call('set_topic_project', { topic_id: topicA.id, project_id: alpha.id, reason: 'CLI 首呼绑定' })
    assert.equal(res.ok, true, res.content)
    assert.equal(topicOf(topicA.id).projectId, alpha.id)
    assert.deepEqual(res.data, { topicId: topicA.id, projectId: alpha.id, previousProjectId: '', changed: true })
    const diag = infos.find(i => i.message === 'set_topic_project caller diagnostics')
    assert.ok(diag, 'diagnostic log captures identity, openToolCalls, and activeChiefRuns')
    assert.equal(diag.data.identity.userId, 1)
    assert.equal(diag.data.identity.profile, 'default')
    assert.equal(diag.data.identity.sessionId, '')
    assert.deepEqual(diag.data.openToolCalls, [])
    assert.ok(diag.data.activeChiefRuns.some(r => r.sessionId === 'sess-cli-a'))
    assert.equal(diag.data.resolved.tier, 'active-run')
    assert.equal(diag.data.resolved.by, 'declared')
  } finally { ctx.cleanup() }
})

test('#138 A-2: CLI identity + own active run declaring another topic (idle, cross-user, cross-profile) -> refused', async () => {
  const ctx = await setupIdentityEnv()
  try {
    const { call, makeRun, hostEvent, alpha, topicA, topicB, topicOf } = ctx
    // topicA is active; topicB is idle -> declaring topicB is refused
    await hostEvent('chat.run.started', 'sess-cli-a')
    const otherIdle = await call('set_topic_project', { topic_id: topicB.id, project_id: alpha.id })
    assert.equal(otherIdle.ok, true)
    assert.equal(otherIdle.error, 'CALLER_AMBIGUOUS')
    assert.equal(topicOf(topicB.id).projectId, '')
    // Cross-user impersonation (userId=2 trying to bind userId=1's active topicA) -> refused
    const crossUser = await call('set_topic_project', { topic_id: topicA.id, project_id: alpha.id }, makeRun({ userId: 2, profile: 'default', surface: 'mcp' }))
    assert.equal(crossUser.ok, true)
    assert.equal(crossUser.error, 'CALLER_AMBIGUOUS')
    assert.equal(topicOf(topicA.id).projectId, '')
    // Cross-profile impersonation (profile='other' trying to bind default's active topicA) -> refused
    const crossProfile = await call('set_topic_project', { topic_id: topicA.id, project_id: alpha.id }, makeRun({ userId: 1, profile: 'other', surface: 'mcp' }))
    assert.equal(crossProfile.ok, true)
    assert.equal(crossProfile.error, 'CALLER_AMBIGUOUS')
    assert.equal(topicOf(topicA.id).projectId, '')
  } finally { ctx.cleanup() }
})

test('#138 A-3: two CLI Chiefs running concurrently each declaring themselves -> both succeed (even if another session holds tool_call)', async () => {
  const ctx = await setupIdentityEnv()
  try {
    const { call, hostEvent, alpha, beta, topicA, topicB, topicOf } = ctx
    await hostEvent('chat.run.started', 'sess-cli-a')
    await hostEvent('chat.run.started', 'sess-cli-b')
    // Even if a non-Chief session happens to have a tool_call wrapper open, direct CLI Chiefs still succeed
    await hostEvent('chat.tool.started', 'sess-other-worker', { name: 'tool_call' })
    const resA = await call('set_topic_project', { topic_id: topicA.id, project_id: alpha.id })
    const resB = await call('set_topic_project', { topic_id: topicB.id, project_id: beta.id })
    assert.equal(resA.ok, true, resA.content)
    assert.equal(resB.ok, true, resB.content)
    assert.equal(topicOf(topicA.id).projectId, alpha.id)
    assert.equal(topicOf(topicB.id).projectId, beta.id)
  } finally { ctx.cleanup() }
})

test('#138 A-4: bare declaration with no active Chief run -> refused', async () => {
  const ctx = await setupIdentityEnv()
  try {
    const { call, alpha, topicA, topicOf } = ctx
    const bare = await call('set_topic_project', { topic_id: topicA.id, project_id: alpha.id })
    assert.equal(bare.ok, true)
    assert.equal(bare.error, 'CALLER_AMBIGUOUS')
    assert.equal(topicOf(topicA.id).projectId, '')
  } finally { ctx.cleanup() }
})

// ── B. Read-only commands allowed; mutating commands & writes flagged ───────────────────────────────

const checkTool = (tool, args) => observeChiefTool(createChiefTurnTracker(), tool, { rawArgs: args ? JSON.stringify(args) : '' })

test('#138 B-1: terminal `rg -n foo src` -> no verdict (read-only)', () => {
  assert.equal(checkTool('terminal', { command: 'rg -n foo src' }), null)
})

test('#138 B-2: terminal `git log -5` -> no verdict (read-only)', () => {
  assert.equal(checkTool('terminal', { command: 'git log -5' }), null)
})

test('#138 B-3: terminal `git commit -am x` -> verdict (mutating)', () => {
  assert.deepEqual(checkTool('terminal', { command: 'git commit -am x' }), { kind: 'forbidden', tool: 'terminal', category: 'execute' })
})

test('#138 B-4: terminal `rm -rf build` -> verdict (mutating)', () => {
  assert.deepEqual(checkTool('terminal', { command: 'rm -rf build' }), { kind: 'forbidden', tool: 'terminal', category: 'execute' })
})

test('#138 B-5: terminal `ls && rm -rf x` -> verdict (strictest subcommand wins)', () => {
  assert.deepEqual(checkTool('terminal', { command: 'ls && rm -rf x' }), { kind: 'forbidden', tool: 'terminal', category: 'execute' })
})

test('#138 B-6: execute_code read-only script -> no verdict (read-only)', () => {
  assert.equal(checkTool('execute_code', { code: 'import json\nwith open("package.json") as f:\n  print(json.load(f)["version"])' }), null)
})

test('#138 B-7: write_file -> verdict (write)', () => {
  assert.deepEqual(checkTool('write_file', { path: 'a.txt', content: 'hi' }), { kind: 'forbidden', tool: 'write_file', category: 'write' })
})

test('#138 B-matrix: shell & execute_code read-only vs mutating edge cases and unknown-defaults-to-read', () => {
  // Read-only commands
  for (const cmd of [
    'ls -la src',
    'cat package.json | head -n 20',
    'grep -rn foo src 2>/dev/null',
    'find src -name "*.mjs" | wc -l',
    'git status && git diff --stat && git show HEAD --stat',
    'git branch --list; git remote -v',
    'ps aux | grep node',
    'df -h && du -sh .',
    'echo hello && env && printenv PATH',
    'curl -I https://example.com',
    'curl -s https://example.com/api',
    'some-unknown-inspect-cli --dump', // undetermined -> defaults to read
  ]) {
    assert.equal(classifyShellCommand(cmd), 'read', `expected read: ${cmd}`)
  }

  // Mutating commands
  for (const cmd of [
    'rm -rf build',
    'mv a.txt b.txt',
    'cp a.txt /tmp/out.txt',
    'echo hi > out.txt',
    'ls | tee log.txt',
    'git add .',
    'git commit -am "fix"',
    'git push origin main',
    'git checkout -b feat/x',
    'git tag v1.0.0',
    'npm i lodash',
    'pnpm i',
    'pip install requests',
    'docker ps',
    'launchctl list',
    'curl -X POST https://example.com -d "{}"',
    'curl -X DELETE https://example.com/1',
    'sudo ls -la',
    'git status; rm -rf tmp',
    'echo $(rm -rf x)',
  ]) {
    assert.equal(classifyShellCommand(cmd), 'execute', `expected execute: ${cmd}`)
  }

  // execute_code scripts
  assert.equal(classifyCodeScript('from hermes_tools import read_file\nprint(len(read_file("package.json")["content"]))'), 'read')
  assert.equal(classifyCodeScript('import pathlib; print(pathlib.Path("package.json").read_text())'), 'read')
  assert.equal(classifyCodeScript('open("out.txt", "w").write("x")'), 'execute')
  assert.equal(classifyCodeScript('from hermes_tools import write_file\nwrite_file("a.txt", "x")'), 'execute')
  assert.equal(classifyCodeScript('import shutil; shutil.rmtree("build")'), 'execute')
  assert.equal(classifyCodeScript('from hermes_tools import terminal\nterminal("rg -n foo src")'), 'read')
  assert.equal(classifyCodeScript('from hermes_tools import terminal\nterminal("rm -rf build")'), 'execute')

  // Wrapper and direct bash / mcp-prefixed tool names
  assert.deepEqual(classifyChiefToolCall('mcp__ide-tools__terminal', JSON.stringify({ command: 'rg -n foo src' })), { category: 'read', tool: 'terminal' })
  assert.deepEqual(classifyChiefToolCall('bash', JSON.stringify({ command: 'ls && rm -rf x' })), { category: 'execute', tool: 'bash' })
})

test('#138 B-e2e: orchestrator handleHostEvent passes rawArgs (and falls back to transcript) — no topic notice for read-only, notice for mutating', async () => {
  const ctx = await setupIdentityEnv()
  try {
    const { db, orch, run, sessions, topicA, hostEvent } = ctx
    db.getSettings(1, 'default')
    db.updateSettings(1, 'default', { quotaAutoRefreshMin: 0, chiefStrictOrchestration: true })
    const notices = () => db.getTopic(1, 'default', topicA.id).messages.filter(m => m.kind === 'system' && m.text.startsWith('提醒：总管调用了'))

    // 1. Direct read-only terminal with args in event -> no notice
    await hostEvent('chat.tool.started', 'sess-cli-a', { name: 'terminal', arguments: { command: 'rg -n resolveChiefCaller src' } })
    assert.equal(notices().length, 0)

    // 2. Read-only execute_code with args only in transcript (event omits arguments) -> no notice
    sessions.get('sess-cli-a').messages.push({
      role: 'assistant',
      tool_calls: [{ function: { name: 'execute_code', arguments: JSON.stringify({ code: 'print(sum(range(10)))' }) } }],
    })
    await hostEvent('chat.tool.started', 'sess-cli-a', { name: 'execute_code' })
    assert.equal(notices().length, 0)

    // 3. Mutating terminal with args only in transcript -> writes notice
    sessions.get('sess-cli-a').messages.push({
      role: 'assistant',
      tool_calls: [{ function: { name: 'terminal', arguments: JSON.stringify({ command: 'ls && rm -rf dist' }) } }],
    })
    await hostEvent('chat.tool.started', 'sess-cli-a', { name: 'terminal' })
    assert.equal(notices().length, 1)
    assert.match(notices()[0].text, /terminal（自己跑命令\/代码）/)
  } finally { ctx.cleanup() }
})

// ── C. prompts.mjs: read freedom + write boundary ───────────────────────────────────────────────────

test('#138 C: Chief instructions grant read freedom, keep write boundary, and drop old violation phrasing', () => {
  const text = buildChiefInstructions({
    topic: { id: 'topic-1', title: 'Test', autopilot: true, isUserNamed: true },
    projects: [],
    agents: [],
    activeTodos: [],
    chiefAgent: {},
    settings: { chiefStrictOrchestration: true },
    memories: [],
  })
  assert.match(text, /读的自由/)
  // #246: the two read-freedom lines are one.
  assert.match(text, /读的自由：读代码、配置、git 历史，跑只读命令/)
  assert.match(text, /写的边界：交付一律派卡，改动执行会被提醒/)
  assert.match(text, /禁止自己改文件、提交、推送、部署、开子代理/)
  assert.match(text, /不用道歉/)
  assert.doesNotMatch(text, /not even for a read-only command/i)
  assert.doesNotMatch(text, /every violation is reported to the user/i)
  assert.doesNotMatch(text, /Every such call is shown to the user as a boundary violation/i)
  // Check concise Chinese rule lines (<= 25 chars each after "- ")
  const cnLines = text.split('\n').filter(l => /^- (读的自由|允许|写的边界|禁止|核对事实)/.test(l))
  assert.equal(cnLines.length, 4)
  for (const line of cnLines) {
    const body = line.slice(2)
    assert.ok(body.length <= 25, `Chinese rule line exceeds 25 chars (${body.length}): ${body}`)
  }
})
