import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Todo #195 (user request): AUTO moves from the model line above the composer into the composer tool row,
// right after upload and @ (where the "+ new task" icon was), and that "+ new task" icon is removed — the
// empty-chat example, the board header and the command palette keep their own "new task" entries.

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8')
const chat = read('../src/client/components/ChatPane.jsx')
const css = read('../src/client/styles.css').replace(/\/\*[\s\S]*?\*\//g, '')

const contextStart = chat.indexOf('<div className="ot-composer-context"')
const context = chat.slice(contextStart, chat.indexOf('</div>', contextStart))
const tools = chat.slice(chat.indexOf('<div className="ot-composer-tools">'), chat.indexOf('{chiefRunning ? ('))

test('#195: the model line holds only the chief trigger; AUTO is in the composer tool row after upload and @', () => {
  assert.match(context, /<QuickChiefPopover/)
  assert.ok(!context.includes('btn-toggle-auto'), 'AUTO is not on the model line')
  assert.ok(!context.includes('ot-auto-pill'), 'no AUTO pill markup on the model line')
  assert.equal((chat.match(/data-testid="btn-toggle-auto"/g) || []).length, 1, 'exactly one AUTO button is rendered')
  const upload = tools.indexOf('btn-chat-upload')
  const mention = tools.indexOf('btn-chat-mention')
  const auto = tools.indexOf('btn-toggle-auto')
  assert.ok(upload > 0 && mention > upload && auto > mention, 'order inside the tool row: upload, @, AUTO')
  const capsule = tools.indexOf('<ChiefContextCapsule')
  assert.ok(capsule > auto, 'the context capsule stays after AUTO (right-aligned next to send)')
})

test('#195: the "+ new task" icon is gone from the composer; other new-task entries stay', () => {
  assert.ok(!tools.includes('onOpenCreateTask'), 'composer tool row no longer opens the create-task dialog')
  assert.ok(!tools.includes('新建任务'), 'no "新建任务" button in the composer tool row')
  assert.ok(!tools.includes('<Plus'), 'no plus icon in the composer tool row')
  assert.match(chat, /data-testid="empty-chat-new-task"/, 'empty chat keeps its "直接新建任务" example')
  assert.match(chat, /<EmptyChatNext[\s\S]*?onOpenCreateTask=\{onOpenCreateTask\}/, 'ChatPane still passes the handler to the empty chat')
  assert.match(read('../src/client/components/KanbanBoard.jsx'), /新建任务/, 'board header entry kept')
  assert.match(read('../src/client/components/CommandPalette.jsx'), /label: '新建任务'/, 'command palette entry kept')
})

test('#195: AUTO toggle wiring and on/off wording are unchanged', () => {
  const pill = chat.slice(chat.indexOf('className={`ot-auto-pill'), chat.indexOf('</button>', chat.indexOf('className={`ot-auto-pill')))
  assert.match(pill, /onClick=\{\(\) => topic && onToggleAutopilot\(topic\.id, !topic\.autopilot\)\}/)
  assert.match(pill, /aria-pressed=\{topic \? Boolean\(topic\.autopilot\) : true\}/)
  assert.match(pill, /'AUTO 开' : 'AUTO 关'/)
})

test('#195: the tool row is single-line and AUTO keeps its size; phone touch target follows the new place', () => {
  assert.match(css, /\.ot-composer-tools \{[^}]*flex-wrap: nowrap/)
  assert.doesNotMatch(css, /\.ot-composer-tools \{[^}]*flex-wrap: wrap/)
  assert.match(css, /\.ot-composer-tools \.ot-auto-pill \{[^}]*flex: none[^}]*white-space: nowrap/)
  assert.match(css, /@media \(max-width: 600px\) \{[\s\S]*?\.ot-composer-tools \.ot-auto-pill \{ min-height: 40px; \}/)
  assert.doesNotMatch(css, /\.ot-composer-context \.ot-auto-pill/, 'no dead selectors for the old placement')
})

test('#195: a chat column at or below 300px tightens the tool row instead of wrapping or clipping it', () => {
  const m = /@container ot-chat \(max-width: 300px\) \{([\s\S]*?)\n\}/.exec(css)
  assert.ok(m, '300px container block exists')
  assert.match(m[1], /\.ot-composer-tools \.ot-icon-btn \{ width: 26px; min-width: 26px; \}/)
  assert.match(m[1], /\.ot-composer-tools \.ot-auto-pill \{ padding: 0 6px; gap: 0; letter-spacing: 0; \}/)
  assert.match(m[1], /\.ot-composer-tools \.ot-ctx-capsule-label \{ display: none; \}/)
  assert.doesNotMatch(m[1], /flex-wrap/, 'the row never wraps, also not in the narrow column')
})
