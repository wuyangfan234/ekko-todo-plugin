// Todo 224: the user-facing name of the library view (the old two-character name) is now 「档案」 (two characters, so the phone tab cell of 47.8px at 12px fits).
// Only display text changed: the route / view key stays `library`, RPC names, the documents table and every
// data-testid are unchanged. These checks pin the new name at each visible spot and keep the old name out of src/.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MOBILE_NAV_ITEMS } from '../src/client/mobile-nav.mjs'
import { readBundleText } from './helpers/dist-text.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = rel => readFileSync(join(root, rel), 'utf8')
const OLD = '\u6587\u5e93' // the old name, written escaped so this file itself never contains it

function walkFiles (dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walkFiles(p))
    else out.push(p)
  }
  return out
}

test('#224 sidebar entry btn-open-library shows 档案 as text, aria-label, data-short, RailTip and title', () => {
  const sidebar = read('src/client/components/Sidebar.jsx')
  const at = sidebar.indexOf('data-testid="btn-open-library"')
  assert.ok(at > 0, 'library entry exists')
  const block = sidebar.slice(sidebar.lastIndexOf('<RailTip', at), sidebar.indexOf('</RailTip>', at))
  assert.match(block, /<RailTip enabled=\{isRail\} label="档案">/)
  assert.match(block, /aria-label="档案"/)
  assert.match(block, /title=\{tipTitle\('档案（Agent 写的方案与文档，按时间归档）'\)\}/)
  assert.match(block, /<span className="ot-nav-item-label" data-short="档案">档案<\/span>/)
})

test('#224 phone tab: label and short are 档案, key / view / testid unchanged', () => {
  const item = MOBILE_NAV_ITEMS.find(i => i.key === 'library')
  assert.ok(item)
  assert.equal(item.label, '档案')
  assert.equal(item.short, '档案')
  assert.equal(item.view, 'library')
  assert.equal(item.testid, 'btn-open-library')
})

test('#224 library view and delete confirm use 档案', () => {
  const view = read('src/client/components/LibraryView.jsx')
  assert.match(view, /<strong className="ot-proj-topbar-name">档案<\/strong>/)
  assert.match(view, /aria-label="搜索档案"/)
  assert.match(view, /档案加载失败：\{error\}/)
  assert.match(view, /aria-label="返回档案列表"/)
  const interaction = read('src/client/interaction.js')
  assert.ok(interaction.includes("'删除后这篇文档从档案移除，无法恢复。', '来源任务卡及卡上的方案与交付记录不受影响。'"))
})

test('#224 the old name is gone from src/ and from the built client bundle', () => {
  const hits = walkFiles(join(root, 'src')).filter(f => readFileSync(f, 'utf8').includes(OLD))
  assert.deepEqual(hits, [], 'no 「' + OLD + '」 left in src/')
  const bundle = readBundleText('dist/client.mjs')
  assert.equal(bundle.includes(OLD), false, 'dist/client.mjs has no old name')
  assert.ok(bundle.includes('搜索档案') && bundle.includes('返回档案列表'), 'dist/client.mjs carries the new name')
})
