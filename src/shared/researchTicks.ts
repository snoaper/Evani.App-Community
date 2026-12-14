// The owner's ticks on a research card (PriorArtCard.tsx), kept outside the card so they are never lost (ORCH-39):
// a long chat draws only the rows on screen, so the card is taken down and drawn again as he scrolls, and a refresh of
// its content (a question answered, the same card posted again) draws it anew. Each card starts with its Recommended
// options ticked; from his first change on, his own ticks stand, for as long as the window is open. A refreshed card
// with fewer options keeps the ticks that still have an option (the rest are only hidden, never forgotten).
// Plain data, no imports: the window and the Node tests (tests/researchWaitsForPicks.test.mjs) use it.

export interface KeptTicks<G> {
  ticked: number[]
  github?: G
}

export function createTickKeeper<G = string>(max = 200) {
  const kept = new Map<string, KeptTicks<G>>()
  return {
    // His ticks for the card, or `start` (its Recommended options) when he has changed nothing yet.
    get(cardId: string, start: readonly number[]): number[] {
      return [...(kept.get(cardId)?.ticked ?? start)]
    },
    github(cardId: string): G | undefined {
      return kept.get(cardId)?.github
    },
    // His change: kept by card, the newest last (the oldest go past `max` cards).
    set(cardId: string, ticked: readonly number[], github?: G): void {
      const prev = kept.get(cardId)
      kept.delete(cardId)
      kept.set(cardId, { ticked: [...new Set(ticked)].filter((i) => Number.isInteger(i) && i >= 0), ...(github !== undefined ? { github } : prev?.github !== undefined ? { github: prev.github } : {}) })
      while (kept.size > max) kept.delete(kept.keys().next().value as string)
    },
    // The ticks that still have an option on the card (`count` options), in order.
    shown(ticked: readonly number[], count: number): number[] {
      return ticked.filter((i) => i < count).sort((a, b) => a - b)
    },
    forget(cardId: string): void {
      kept.delete(cardId)
    }
  }
}
