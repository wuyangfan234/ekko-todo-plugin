/**
 * #241: memory capability tokens, the shape shared by the store (db.mjs), the prompts (prompts.mjs) and the
 * memory tools (mcp-tools.mjs). A token is `<prefix>.<ownerId>.<32 hex>`; the store verifies its sha256 (#242: a chief row also keeps its value).
 *   chief   (mat) owner = topic id: privileged memory operations of that topic's Chief. #242: stable per topic,
 *           handed out again at every Chief launch (instructions, wake, carry pack); void only after rotate_token,
 *           a leak found in a worker prompt, archive or delete.
 *   build   (mct) owner = todo id: pending project writes of that card. Minted for every build launch; valid
 *           only while the card is `building`.
 *   review  (mrt) owner = todo id: card-bound reads of that card's reviewer. Minted for every review launch;
 *           valid only while the card is `reviewing`.
 * The prefix picks the kind and the owner id picks the row, so one kind never stands in for another.
 */
export const MEMORY_TOKEN_PREFIXES = Object.freeze({ chief: 'mat', build: 'mct', review: 'mrt' })
export const MEMORY_TOKEN_KIND_BY_PREFIX = Object.freeze(Object.fromEntries(Object.entries(MEMORY_TOKEN_PREFIXES).map(([k, v]) => [v, k])))
export const MEMORY_TOKEN_SHAPE = /^(mat|mct|mrt)\.([A-Za-z0-9_-]{1,120})\.([0-9a-f]{32})$/
const MEMORY_TOKEN_ANYWHERE = /\bm(?:at|ct|rt)\.[A-Za-z0-9_-]{1,120}\.[0-9a-f]{32}\b/g

/** Text put where a token was taken out of a prompt. */
export const REDACTED_MEMORY_TOKEN = '[已撤下的记忆令牌]'

/**
 * #241: `text` with every memory token replaced by REDACTED_MEMORY_TOKEN, and the tokens found (parsed).
 * Used on every prompt that goes to a worker or reviewer session, so a token pasted into a spec, an instruction
 * or a report never reaches another session.
 */
export function redactMemoryTokens(text) {
  const found = []
  const out = String(text ?? '').replace(MEMORY_TOKEN_ANYWHERE, match => {
    const m = MEMORY_TOKEN_SHAPE.exec(match)
    if (m) found.push({ kind: MEMORY_TOKEN_KIND_BY_PREFIX[m[1]], ownerId: m[2] })
    return REDACTED_MEMORY_TOKEN
  })
  return { text: out, found }
}
