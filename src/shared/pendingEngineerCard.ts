// The prompt engineer's card shown at once (owner, 1 Dec 2026: "after pressing the prompt engineer ... it takes a few
// seconds, and it should be near instant"). Pressing Send used to draw nothing until the main process had taken the
// message, made the card and sent it back; that main process is often busy for a moment (seconds, at worst), and the
// message waited in line. Now the window draws a "working on it" card straight away and hands it over to the real card
// when that arrives: same place, same React key (keyOf), so the brief fills into the card already on screen.
//
// Rules: a pending card never stays. It goes when its real card arrives, when the send went straight on (no card), when
// the send failed, or after a time limit (its card never came: cancelled or replaced meanwhile). It can't be acted on
// (no Cancel or Send original yet: the main process doesn't know it); the real card can, a moment later.
// Electron-free (the window's promptEngineerStore.ts uses it; tests/promptEngineerPendingCard.test.mjs checks it).

import type { EngineerCard, EngineerSource } from './promptEngineer'
import type { SendMode } from './types'

export interface PendingEngineerCard extends EngineerCard {
  pending: true
}

export const isPendingCard = (card: EngineerCard): card is PendingEngineerCard => (card as Partial<PendingEngineerCard>).pending === true

// After the send was accepted as a card: how long its real card may take to arrive before the pending one goes.
export const PENDING_ADOPT_MS = 15_000
// A send with no answer at all (the main process stuck): the pending card goes after this; the words stay in the box.
export const PENDING_MAX_MS = 180_000
// A real card made this long before the pending one is never taken for it (the same words sent earlier).
const CLOCK_SLACK_MS = 2_000

export interface PendingStart {
  text: string
  images: number
  mode: SendMode
  source: EngineerSource
  jobCeo?: boolean
  maxRounds: number
}

interface Entry {
  card: PendingEngineerCard
  cardId?: string // the real card it became (from the send's answer, or matched when the card list arrived first)
  settledAt?: number
}

export interface PendingCards {
  // A pending card for this send, at once. Returns its id (also its React key, kept by the real card).
  start(projectId: string, input: PendingStart): string
  // The send's answer: its card's id, or null (sent straight on, or failed): the pending card goes.
  settle(projectId: string, pendingId: string, cardId: string | null): void
  // The project's real cards arrived: a pending card takes its real one (by id, or by your words when the list came first).
  seen(projectId: string, real: readonly EngineerCard[]): void
  // The cards to show: the real ones, then the pending ones still waiting.
  list(projectId: string, real: readonly EngineerCard[]): readonly EngineerCard[]
  // The React key for a card: a real card that replaced a pending one keeps that one's key.
  keyOf(cardId: string): string
  // Pending cards past their time limit go. True if any went.
  sweep(): boolean
  // How many are waiting (all projects): the store's sweep timer runs only while some are.
  waiting(): number
}

export function createPendingCards(o: { now?: () => number; dropped?: (pendingId: string) => void } = {}): PendingCards {
  const now = o.now ?? Date.now
  const entries = new Map<string, Entry[]>() // by project
  const aliases = new Map<string, string>() // real card id -> pending id
  const known = new Map<string, Set<string>>() // the real card ids each project had last time
  let serial = 0

  const drop = (projectId: string, entry: Entry): void => {
    const list = (entries.get(projectId) ?? []).filter((e) => e !== entry)
    if (list.length) entries.set(projectId, list)
    else entries.delete(projectId)
    o.dropped?.(entry.card.id)
  }

  return {
    start(projectId, input) {
      const at = now()
      const id = `pending-${at.toString(36)}-${++serial}`
      const card: PendingEngineerCard = {
        id,
        projectId,
        original: input.text,
        images: input.images,
        source: input.source,
        mode: input.mode,
        ...(input.jobCeo ? { jobCeo: true as const } : {}),
        state: 'thinking',
        round: 0,
        maxRounds: input.maxRounds,
        costs: [],
        createdAt: at,
        pending: true
      }
      entries.set(projectId, [...(entries.get(projectId) ?? []), { card }])
      return id
    },

    settle(projectId, pendingId, cardId) {
      const entry = entries.get(projectId)?.find((e) => e.card.id === pendingId)
      if (!entry) return
      if (cardId === null) return drop(projectId, entry)
      if (entry.cardId && entry.cardId !== cardId) aliases.delete(entry.cardId)
      entry.cardId = cardId
      entry.settledAt = now()
      aliases.set(cardId, pendingId)
      // Its card is already here (the list came before the answer): nothing left to wait for.
      if (known.get(projectId)?.has(cardId)) drop(projectId, entry)
    },

    seen(projectId, real) {
      const before = known.get(projectId) ?? new Set<string>()
      const ids = new Set(real.map((c) => c.id))
      for (const entry of [...(entries.get(projectId) ?? [])]) {
        if (!entry.cardId) {
          // The list came before the send's answer: a new card with these exact words, made after this one started.
          const taken = new Set([...entries.values()].flat().map((e) => e.cardId))
          const match = real.find((c) => !before.has(c.id) && !taken.has(c.id) && !aliases.has(c.id) && c.original === entry.card.original && c.createdAt >= entry.card.createdAt - CLOCK_SLACK_MS)
          if (match) {
            entry.cardId = match.id
            aliases.set(match.id, entry.card.id)
          }
        }
        if (entry.cardId && ids.has(entry.cardId)) drop(projectId, entry)
      }
      // A card that has gone (confirmed, cancelled) no longer needs its key.
      for (const id of before) if (!ids.has(id)) aliases.delete(id)
      known.set(projectId, ids)
    },

    list(projectId, real) {
      const waiting = entries.get(projectId)
      if (!waiting?.length) return real
      const ids = new Set(real.map((c) => c.id))
      const shown = waiting.filter((e) => !e.cardId || !ids.has(e.cardId)).map((e) => e.card)
      return shown.length ? [...real, ...shown] : real
    },

    keyOf(cardId) {
      return aliases.get(cardId) ?? cardId
    },

    sweep() {
      const t = now()
      let changed = false
      for (const [projectId, list] of [...entries]) {
        for (const entry of list) {
          const late = entry.settledAt !== undefined ? t - entry.settledAt >= PENDING_ADOPT_MS : t - entry.card.createdAt >= PENDING_MAX_MS
          if (!late) continue
          if (entry.cardId) aliases.delete(entry.cardId)
          drop(projectId, entry)
          changed = true
        }
      }
      return changed
    },

    waiting() {
      let n = 0
      for (const list of entries.values()) n += list.length
      return n
    }
  }
}
