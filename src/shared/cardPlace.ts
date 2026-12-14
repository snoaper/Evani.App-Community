// Where a card goes back into a chat after a restart, so it sits among the
// messages exactly where it first appeared (e.g. a research card,
// src/main/researchCore.ts). When a card first shows, it remembers the keys of
// the chat's latest items (anchorKeys); when the chat reopens from its saved
// history, it goes right after the newest of those items that came back
// (placeCards). Cards whose items didn't come back (older than the history the
// chat reloads, e.g. from before Claude Code tidied the conversation) go at the
// top, oldest first: they came before everything shown. Plain logic, tested in
// tests/cardPlace.test.mjs.

// How many of the latest items a card remembers.
export const ANCHOR_KEYS = 6

type Item = { kind: string; id: string }

// The key of a chat item that is the same live and after a restart (chat.ts):
// a tool call's id; a reply's message id (live `<message id>:<block index>`, from
// history `<message id>:<n>`); your message's uuid (live `you-<uuid>`, from
// history the uuid). Items that never come back from history (notices, cards,
// questions) have none.
export function stableKey(item: Item): string | null {
  if (item.kind === 'tool') return item.id || null
  if (item.kind === 'assistant') {
    const cut = item.id.lastIndexOf(':')
    return cut > 0 ? item.id.slice(0, cut) : item.id || null
  }
  if (item.kind === 'user') return item.id.startsWith('you-') ? item.id.slice(4) || null : item.id || null
  return null
}

// The keys of a chat's latest items, newest first: what a new card remembers.
export function anchorKeys(items: readonly Item[], count = ANCHOR_KEYS): string[] {
  const keys: string[] = []
  for (let i = items.length - 1; i >= 0 && keys.length < count; i--) {
    const key = stableKey(items[i])
    if (key && !keys.includes(key)) keys.push(key)
  }
  return keys
}

export interface CardPlace<T> {
  item: T
  // The item keys it goes after, best first (its anchorKeys, then e.g. its Agent call's id).
  after: (string | null | undefined)[]
}

// The chat with the cards put back: each right after the newest of its items
// that's there (after any card already put there, so cards keep their order),
// else at the top. `cards` oldest first. A card already in the chat stays put.
export function placeCards<T extends Item>(items: readonly T[], cards: readonly CardPlace<T>[]): T[] {
  const out = items.slice()
  const placed = new Set<string>()
  const lastWith = (key: string) => {
    for (let i = out.length - 1; i >= 0; i--) if (out[i].id === key || stableKey(out[i]) === key) return i
    return -1
  }
  for (const card of cards) {
    if (out.some((x) => x.id === card.item.id)) continue
    let at = -1
    for (const key of card.after) {
      if (!key) continue
      at = lastWith(key)
      if (at >= 0) break
    }
    let pos = at + 1
    while (pos < out.length && placed.has(out[pos].id)) pos++
    out.splice(pos, 0, card.item)
    placed.add(card.item.id)
  }
  return out
}
