// "Pin to chat": what is pinned to each project's chat (shared/pinned.ts has the rules). Shown as
// chips above the message box (components/PinnedChips.tsx); the unsent ones go with the next
// message and the chip stays until you remove it. Kept in this window and in localStorage, so a
// restart (Restart & update) finds them still pinned.
//
//   pinToChat(projectId, item)   'added', or 'already' when it was pinned before (nothing changes)
//   unpin(projectId, key)        takes one off
//   markPinsSent(projectId, keys) those went to the agent with a message
//   usePins(projectId)           the list, live

import { useSyncExternalStore } from 'react'
import { addPin, consumeSent, holdForCard, releaseCard, removePin, settleHeld, type PinnedItem } from '../../shared/pinned'

const STORE_KEY = 'evani.pinnedToChat.v1'
const NONE: PinnedItem[] = []

function load(): Map<string, PinnedItem[]> {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || '{}') as Record<string, PinnedItem[]>
    return new Map(Object.entries(raw).filter(([, v]) => Array.isArray(v) && v.length))
  } catch {
    return new Map()
  }
}

const lists = load()
const listeners = new Set<() => void>()

function save(): void {
  const all = Object.fromEntries(lists)
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(all))
  } catch {
    // Too big for the browser's storage (pictures): keep the text and drop the pictures from what is saved.
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries([...lists].map(([k, v]) => [k, v.map((p) => ({ ...p, images: [] }))]))))
    } catch {
      // Still pinned in this window.
    }
  }
}

function set(projectId: string, list: PinnedItem[]): void {
  if (list.length) lists.set(projectId, list)
  else lists.delete(projectId)
  save()
  for (const l of listeners) l()
}

export const pinsOf = (projectId: string): PinnedItem[] => lists.get(projectId) ?? NONE

export function pinToChat(projectId: string, item: Omit<PinnedItem, 'sent' | 'pinnedAt'>): 'added' | 'already' {
  const r = addPin(pinsOf(projectId), { ...item, sent: false, pinnedAt: Date.now() })
  if (!r.added) return 'already'
  set(projectId, r.list)
  return 'added'
}

// Whether something with this key (or ref) is pinned already, so a second pin needn't even fetch it.
export const isPinned = (projectId: string, key: string): boolean => pinsOf(projectId).some((p) => p.key === key || p.ref === key)

export function unpin(projectId: string, key: string): void {
  set(projectId, removePin(pinsOf(projectId), key))
}

export function markPinsSent(projectId: string, keys: string[]): void {
  if (keys.length) set(projectId, consumeSent(pinsOf(projectId), keys)) // emails leave the pins; files stay, marked sent
}

// The message became a prompt engineer card: its pins wait on that card (see shared/pinned.ts holdForCard).
export function holdPinsForCard(projectId: string, keys: string[], cardId: string, block: string): void {
  if (keys.length) set(projectId, holdForCard(pinsOf(projectId), keys, cardId, block))
}

// Cards being cancelled right now: their pins must not be treated as sent while the card disappears.
const cancelling = new Set<string>()
const seenCards = new Set<string>() // cards seen in the list at least once in this window

// Cancel on a card: pins come back unsent, and the restored words lose the pinned text that was put into them.
export async function cancelCardPins(projectId: string, cardId: string, cancel: () => Promise<string>): Promise<string> {
  cancelling.add(cardId)
  try {
    const text = await cancel()
    const r = releaseCard(pinsOf(projectId), cardId, text)
    if (r.list !== pinsOf(projectId)) set(projectId, r.list)
    return r.text
  } finally {
    cancelling.delete(cardId)
  }
}

// Called with the cards that exist now: emails held by a card that has gone (its brief was sent) are used up.
export function settlePinsForCards(projectId: string, liveCardIds: ReadonlySet<string>): void {
  for (const id of liveCardIds) seenCards.add(id)
  const next = settleHeld(pinsOf(projectId), liveCardIds, cancelling, seenCards)
  if (next !== pinsOf(projectId)) set(projectId, next)
}

export function usePins(projectId: string | undefined): PinnedItem[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
    () => (projectId ? pinsOf(projectId) : NONE)
  )
}
