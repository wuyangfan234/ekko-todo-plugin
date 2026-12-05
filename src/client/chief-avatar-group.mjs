// Todo #220 (方案 C ③): in a run of consecutive Chief rows only the first one shows the Chief avatar; the
// rows after it keep an avatar-sized placeholder with a thin thread line so the text's left edge does not move.
//
// `items` is the chat stream in render order. Each entry is a role string or an object with a `role` field:
//   'chief'   – a Chief row (a stored Chief message, the held reply with text, the live stream block)
//   'human'   – a user message
//   'system'  – a system / progress notice, loop-stop notice, the held-reply "已同步" note
//   'divider' – a time divider between messages
// Anything that is not 'chief' ends a run, so the next Chief row shows its avatar again.

function roleOf(item) {
  if (typeof item === 'string') return item
  return item && typeof item === 'object' ? String(item.role || '') : ''
}

/** Role of a stored topic message in the chat stream: human / system, every other kind renders as a Chief row. */
export function chatRoleOfMessage(msg) {
  if (msg?.kind === 'human') return 'human'
  if (msg?.kind === 'system') return 'system'
  return 'chief'
}

/**
 * True when the row at `index` shows the Chief avatar: the first row, or a row whose previous row is not a Chief
 * row. Only a Chief row can continue a run, so non-Chief rows (and out-of-range indexes) answer true.
 */
export function showsChiefAvatar(items, index) {
  const list = Array.isArray(items) ? items : []
  if (!Number.isInteger(index) || index <= 0 || index >= list.length) return true
  if (roleOf(list[index]) !== 'chief') return true
  return roleOf(list[index - 1]) !== 'chief'
}

/** `showsChiefAvatar` for every row, in order. */
export function chiefAvatarFlags(items) {
  const list = Array.isArray(items) ? items : []
  return list.map((_, i) => showsChiefAvatar(list, i))
}
