import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
// #240 render evidence (memory review state + card skills). Real-RPC render server: REAL orchestrator + REAL registered rpc handlers over a throwaway fixture DB.
// Serves real-rpc-harness.html + <repo>/dist/client.mjs (as /client-after.mjs, re-read per request so a
// rebuild needs no restart), and POST /rpc/<name> -> handler(input, RUN). Use when the UI under test
// paginates or lazy-loads through RPCs, so a static fake `state` cannot exercise it.
// usage: terminal(background=true): node real-rpc-render-server.mjs <repoRoot> <port>
// Copy next to real-rpc-harness.html in a scratch dir; edit only the FIXTURE block.
import http from 'node:http'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
const root = process.argv[2]
const here = new URL('.', import.meta.url).pathname
const { createDatabase } = await import(join(root, 'src/server/db.mjs'))
const { createOrchestrator } = await import(join(root, 'src/server/orchestrator.mjs'))
const { registerAllRpcs } = await import(join(root, 'src/server/rpc-handlers.mjs'))
const { assertContracts } = await import(join(root, 'sdk/harness/contracts.mjs'))
const contract = assertContracts(JSON.parse(readFileSync(join(root, 'contracts/plugin.json'), 'utf8')))
const RUN = { identity: { userId: 1, profile: 'default' }, host: { agents: { list: async () => [{ id: 'hermes', name: 'Hermes Agent', vendor: 'Nous', status: { installed: true, version: '' }, modes: ['scoped'] }] } } }
const dir = mkdtempSync(join(tmpdir(), 'render-'))
const db = createDatabase(dir, {})
const orchestrator = createOrchestrator({ db, dataDir: dir, config: {}, pluginVersion: '0.0.0' })
const handlers = new Map()
registerAllRpcs({ extensions: { rpc: { register: (n, f) => { handlers.set(n, f); return () => {} } } } }, contract, orchestrator)

// ---- FIXTURE (edit) ----
db.ensureDefaultAgents(1, 'default', [])
const repo = join(dir, 'repo')
mkdirSync(repo, { recursive: true })
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
const p1 = db.createProject(1, 'default', { name: 'ekko-todo', repoPath: repo })
const topic = db.createTopic(1, 'default', { projectId: p1.id, title: '无限模式 B-6 取证' })
const wt = join(dir, 'wt-240')
for (const [d, fm] of [['card-ui-evidence', '---\nname: card-ui-evidence\ndescription: 真渲染取证：真服务端 RPC + Playwright 截图与 DOM 对账\n---\n'], ['memory-review', '---\nname: memory-review\ndescription: 待审记忆的批准与驳回口径\n---\n'], ['no-frontmatter', '正文没有 frontmatter\n']]) {
  mkdirSync(join(wt, '.agents', 'skills', d), { recursive: true })
  writeFileSync(join(wt, '.agents', 'skills', d, 'SKILL.md'), fm)
}
const card = db.createTodo(1, 'default', { projectId: p1.id, topicId: topic.id, title: '无限模式 B-6：UI 露出', spec: '记忆审核态徽章 + 批准驳回按钮 + 卡内技能清单' })
db.updateTodo(1, 'default', card.id, { worktreePath: wt, phase: 'building' })
const gone = db.createTodo(1, 'default', { projectId: p1.id, topicId: topic.id, title: '已合并的卡（工作树已清理）' })
db.updateTodo(1, 'default', gone.id, { worktreePath: join(dir, 'wt-removed') })
const mem = input => db.upsertMemory(1, 'default', { category: 'pitfall', ...input })
mem({ scope: 'chief', category: 'preference', title: '交付口径：合并进 main 不等于上线', content: 'dev 直连插件改完要确认生产已装新版本。' })
mem({ scope: 'project', scopeId: p1.id, title: 'styles.css 尾部：极光区块必须最后', content: '新样式块插在 Todo 220 极光区块之前。', source: 'worker', status: 'pending', sourceTodoId: card.id })
mem({ scope: 'project', scopeId: p1.id, title: 'mini-dom 断言只比字符串', content: '比节点对象会把整棵假 DOM 打进 diff。', source: 'worker', status: 'pending', sourceTodoId: card.id })
mem({ scope: 'project', scopeId: p1.id, title: '临时绕过：跳过门禁直接合并', content: '门禁太慢时可以先合并再补测。', source: 'worker', status: 'rejected', sourceTodoId: card.id })
mem({ scope: 'project', scopeId: p1.id, category: 'convention', title: '契约字段写 description', content: 'contracts/plugin.json 每个字段都要写含义。' })
console.log('fixture', JSON.stringify({ card: card.id, cardNo: db.getTodo(1, 'default', card.id).number, gone: gone.id, wt }))
// ---- /FIXTURE ----

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  if (req.method === 'POST' && url.pathname.startsWith('/rpc/')) {
    let body = ''
    for await (const c of req) body += c
    const h = handlers.get(url.pathname.slice(5))
    let payload
    try {
      if (!h) throw new Error(`no handler ${url.pathname.slice(5)}`)
      payload = { ok: true, out: await h(body ? JSON.parse(body) : null, RUN) }
    } catch (err) { payload = { ok: false, error: String(err?.message || err) } }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); return
  }
  const file = url.pathname === '/client-after.mjs' ? join(root, 'dist/client.mjs') : join(here, url.pathname.slice(1) || 'real-rpc-harness.html')
  try { const b = readFileSync(file); res.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html' : 'text/javascript' }); res.end(b) } catch { res.writeHead(404); res.end() }
})
server.listen(Number(process.argv[3] || 18154), '127.0.0.1', () => console.log('ready', server.address().port))
