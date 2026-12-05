// #214: cooldown end times are shown as `MM-DD HH:mm` in Asia/Shanghai, 24-hour. The zone is always given:
// the host clock (and the browser) may run in another zone (the maintainer's Mac runs in PST).
const FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

/** `MM-DD HH:mm` of an epoch-ms time in Asia/Shanghai (24-hour). */
export function formatShanghaiTime(ms) {
  const parts = FORMAT.formatToParts(new Date(Number(ms) || 0))
  const v = type => parts.find(x => x.type === type)?.value || '00'
  return `${v('month')}-${v('day')} ${v('hour')}:${v('minute')}`
}

const DAY_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
})

/** #215: `YYYY-MM-DD` calendar day of an epoch-ms time in Asia/Shanghai. */
export function shanghaiDayKey(ms) {
  const parts = DAY_FORMAT.formatToParts(new Date(Number(ms) || 0))
  const v = type => parts.find(x => x.type === type)?.value || '00'
  return `${v('year')}-${v('month')}-${v('day')}`
}

// Day number (days since 1970-01-01) of a Shanghai calendar day key; the weekday follows from it.
function dayNumber(key) {
  const [y, m, d] = key.split('-').map(Number)
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000)
}

/** #215 library groups, in display order. */
export const LIBRARY_GROUPS = [
  { id: 'today', label: '今天' },
  { id: 'yesterday', label: '昨天' },
  { id: 'week', label: '本周' },
  { id: 'month', label: '本月' },
  { id: 'older', label: '更早' },
]

/**
 * #215: which library group an epoch-ms time falls in, judged on Asia/Shanghai calendar days: today, yesterday,
 * earlier this week (weeks start on Monday), earlier this calendar month, older. Yesterday stays 昨天 even when it
 * was last week or last month. A time in the future counts as today.
 */
export function shanghaiDayGroup(ms, nowMs = Date.now()) {
  const key = shanghaiDayKey(ms)
  const nowKey = shanghaiDayKey(nowMs)
  const day = dayNumber(key)
  const today = dayNumber(nowKey)
  if (day >= today) return 'today'
  if (day === today - 1) return 'yesterday'
  const weekday = (new Date(today * 86_400_000).getUTCDay() + 6) % 7 // Monday = 0
  if (day >= today - weekday) return 'week'
  if (key.slice(0, 7) === nowKey.slice(0, 7)) return 'month'
  return 'older'
}
