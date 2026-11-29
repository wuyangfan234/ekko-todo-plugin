// C3 (#157): text of the 「数据保留清理」 card in Settings → 运行环境, from the read-only RPC
// get-retention-status (retentionStatusOutput). Pure: the card renders exactly these strings.

function pad(n) {
  return String(n).padStart(2, '0')
}

export function formatRetentionTime(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(n)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function mb(bytes) {
  const n = Number(bytes) || 0
  return `${(n / 1048576).toFixed(2)} MB`
}

const dayText = d => (Number(d) > 0 ? `${d} 天` : '关闭')

/** { policy, lastLine, counts[], detail, error } for the card; `lastLine` says when no run happened yet. */
export function retentionView(status) {
  const s = status && typeof status === 'object' ? status : null
  if (!s) return { policy: '', lastLine: '正在读取…', counts: [], detail: '', error: '' }
  const policy = s.enabled
    ? `每日 ${pad(s.hourLocal)}:00 低峰运行 · 唤醒记录 ${dayText(s.wakeLogDays)} · 关注订阅 ${dayText(s.watchesDays)} · 系统回执 ${dayText(s.systemMessageDays)} · 消息转冷 ${dayText(s.coldMessageDays)} · 卡片裁剪 ${dayText(s.todoTrimDays)}`
    : '已关闭（retentionEnabled = false）'
  const r = s.lastRun
  if (!r) return { policy, lastLine: '上次清理：尚未运行', counts: [], detail: '', error: '' }
  const lastLine = `上次清理：${formatRetentionTime(r.startedAt)}${r.ok ? '' : '（未完成）'}`
  const counts = [
    { id: 'wake_log', label: 'wake_log', value: `删 ${r.wakeLogDeleted}` },
    { id: 'todo_watches', label: 'todo_watches', value: `停用 ${r.watchesDeactivated} / 删 ${r.watchesDeleted}` },
    { id: 'topic_messages', label: 'topic_messages', value: `删回执 ${r.systemMessagesDeleted} / 转冷 ${r.messagesMovedCold}` },
    { id: 'todos', label: 'todos', value: `裁剪 ${r.todosTrimmed}` },
  ]
  const detail = `用时 ${r.durationMs} ms · 单批最长锁 ${r.maxLockMs} ms · 空闲页 ${r.freelistBefore}→${r.freelistAfter} · 库 ${mb(r.fileBytesBefore)}→${mb(r.fileBytesAfter)}${r.backupIntegrity ? ` · 备份校验 ${r.backupIntegrity}` : ''}`
  return { policy, lastLine, counts, detail, error: r.error || '' }
}
