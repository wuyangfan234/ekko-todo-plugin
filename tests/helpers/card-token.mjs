// #241: every prompt that goes to a worker ends with its round's memory token line (armCardPrompt). Tests that
// compare the delivered text with the instruction strip that line first, and check it was there.
import assert from 'node:assert/strict'

const CARD_TOKEN_LINE = /\n\nMemory Token \(this (?:round|review) only\): m(?:ct|rt)\.[A-Za-z0-9_-]+\.[0-9a-f]{32} — [^\n]*$/

/** `text` without the trailing card token line; fails when there is none. */
export function withoutCardToken(text) {
  const s = String(text ?? '')
  assert.match(s, CARD_TOKEN_LINE, 'the prompt ends with the card memory token line')
  return s.replace(CARD_TOKEN_LINE, '')
}
