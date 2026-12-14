// Where a request's chat bubble goes when the chat has no item for it any more: it was never sent, so
// the history the chat reloads from the orchestrator's own conversation after a restart doesn't have it
// (src/main/promptEngineer.ts sentEdits `changed`). It goes back where it was typed, never at the bottom
// as if just sent (2026-11-01: six requests from 31 Oct that never went out showed under "Resumed after
// the update" once they were marked "Not sent").
//
// Its place: just before the first item that came after it: the bubble of a request sent later (by its
// id, live `you-<id>` or from history `<id>`: cardPlace.ts stableKey), or an item with a real time later
// than it (history items have none). Nothing later in the chat: at the end, where it was typed.
// Plain logic, tested in tests/sentPlace.test.mjs.

import { stableKey } from './cardPlace'

type Item = { kind: string; id: string; time?: number }

export function sentItemPlace(items: readonly Item[], sentAt: number, laterIds: ReadonlySet<string>): number {
  for (let i = 0; i < items.length; i++) {
    const x = items[i]
    if (typeof x.time === 'number' && x.time > sentAt) return i
    const key = stableKey(x)
    if (x.kind === 'user' && key && laterIds.has(key)) return i
  }
  return items.length
}

// The chat with the bubbles of requests it has no item for put back, each at its sentItemPlace (oldest
// first, so ones typed one after another keep their order). `all`: every request of the project, for
// which ones came later. One already in the chat stays where it is.
export function placeSentItems<T extends Item>(items: readonly T[], adds: readonly { item: T; sentAt: number }[], all: readonly { id: string; sentAt?: number }[]): T[] {
  const out = items.slice()
  for (const add of [...adds].sort((a, b) => a.sentAt - b.sentAt)) {
    if (out.some((x) => x.id === add.item.id)) continue
    const later = new Set(all.filter((r) => (r.sentAt ?? 0) > add.sentAt).map((r) => r.id))
    out.splice(sentItemPlace(out, add.sentAt, later), 0, add.item)
  }
  return out
}

// A request's bubble in the chat: live `you-<id>`, or `<id>` once reloaded from saved history.
export function sentItemIds(id: string): string[] {
  return [`you-${id}`, id]
}

// The words a request settled as never sent starts with (src/main/sentMessageEditsCore.ts NOT_SENT_NOTE):
// its bubble says so plainly, whatever state it is in.
export const NOT_SENT_PREFIX = 'Not sent:'
export const isNotSentNote = (note: string | undefined): boolean => !!note?.startsWith(NOT_SENT_PREFIX)
