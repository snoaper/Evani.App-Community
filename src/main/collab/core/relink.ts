// Evani.Collaborate: pausing a link and stepping back in (design "Pausing and relinking").
//
// A pause belongs to the person who pressed it. Each PC keeps its own (it is never told it isn't paused),
// and what it knows of everyone else's as a separate list, so nobody can lift someone else's pause: the
// only message that can change an entry is one from that person, over their own sealed link. A link runs
// again only when nobody who holds it has a pause left.
//
// What crosses a paused link is a short list, so anything new (attachments, say) is held by default.
//
// Stepping back in compares this PC's shared folder with what it last agreed with the group, file by
// file, and sends the differences through the normal leases and writes. A revision from someone else that
// lands on a file changed here never overwrites it (landing() below). All of this works from what is on
// disk and in the manifest, so an app that closes halfway starts the comparison again and ends in the same
// place.
//
// Pure: no files, no network. tests/collabPause.test.mjs.

import { checkSharedPath } from './scan'

export interface PauseEntry {
  name: string
  at: number
}

export interface PauseRecord {
  mine: { at: number } | null // this person's own pause: only they lift it
  others: Record<string, PauseEntry> // other people's, as they (or the host) said
  due: boolean // a comparison is owed: the link was paused and the files haven't been checked yet
}

export const NO_PAUSE: PauseRecord = { mine: null, others: {}, due: false }

export function cleanPauseRecord(v: unknown): PauseRecord {
  const r = (v && typeof v === 'object' ? v : {}) as Partial<PauseRecord>
  const others: Record<string, PauseEntry> = {}
  if (r.others && typeof r.others === 'object') for (const [k, e] of Object.entries(r.others)) if (e && typeof e === 'object' && Number.isFinite((e as PauseEntry).at)) others[k] = { name: String((e as PauseEntry).name ?? ''), at: Number((e as PauseEntry).at) }
  return { mine: r.mine && Number.isFinite(r.mine.at) ? { at: Number(r.mine.at) } : null, others, due: r.due === true }
}

// What may still cross while a link is paused. Everything else is refused (a request) or dropped (a
// notice), and comes through the normal catching-up after the link resumes.
const HOST_PASS = new Set(['ping', 'pause-state', 'consents'])
// caps: the host saying it takes files on chat messages (node.ts), sent once as a link opens; nothing to hold back.
const MEMBER_PASS = new Set(['ping', 'res', 'bye', 'addr', 'presence', 'pause-state', 'status', 'caps'])
export const passesPausedHost = (m: { t?: unknown; op?: { op?: unknown } }): boolean => HOST_PASS.has(String(m.t)) || (m.t === 'op' && m.op?.op === 'leave')
export const passesPausedMember = (m: { t?: unknown }): boolean => MEMBER_PASS.has(String(m.t))

// ---- Comparing a file with what was last agreed ----

export type LocalChange = 'same' | 'new' | 'edited' | 'deleted'

// agreed: the hash this PC last agreed for the file (null: no file). disk: what is there now (null: none).
export function localChange(agreed: string | null, disk: string | null): LocalChange {
  if (agreed === disk) return 'same'
  if (disk === null) return 'deleted'
  return agreed === null ? 'new' : 'edited'
}

export type ConflictKind = 'both-edited' | 'edited-here-deleted-there' | 'deleted-here-edited-there'

export type Landing =
  | { do: 'apply' } // nothing here to protect (or the edit there wins over a delete here: see conflict)
  | { do: 'same' } // both sides made the same change: nothing to write
  | { do: 'keep-copy'; conflict: 'both-edited' } // both kept: a copy of ours under a new name, theirs in place
  | { do: 'apply'; conflict: 'deleted-here-edited-there' } // their edit comes back: an edit is never lost to a delete
  | { do: 'keep-here'; conflict: 'edited-here-deleted-there' } // our edit stays where it is and is shared again

// What to do when a revision from someone else arrives for a file. agreed and disk as above; incoming: its
// hash, or null for a delete.
export function landing(agreed: string | null, disk: string | null, incoming: string | null): Landing {
  if (disk === agreed) return { do: 'apply' }
  if (disk === incoming) return { do: 'same' }
  if (incoming === null) return { do: 'keep-here', conflict: 'edited-here-deleted-there' }
  if (disk === null) return { do: 'apply', conflict: 'deleted-here-edited-there' }
  return { do: 'keep-copy', conflict: 'both-edited' }
}

// The name of the kept copy: beside the original, saying whose it is. It depends only on the content, so
// doing it twice (an app that closed halfway) makes the same file, not a second one.
export function conflictCopyName(filePath: string, who: string, hash: string): string {
  const slash = filePath.lastIndexOf('/')
  const dir = slash >= 0 ? filePath.slice(0, slash + 1) : ''
  const base = filePath.slice(slash + 1)
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const ext = dot > 0 ? base.slice(dot) : ''
  const name = who.replace(/[^\p{L}\p{N} _-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 30) || 'other'
  const tag = ` (${name} copy ${hash.slice(0, 8)})`
  const room = Math.max(1, 200 - dir.length - tag.length - ext.length)
  const out = `${dir}${stem.slice(0, room).trimEnd()}${tag}${ext}`
  return checkSharedPath(out).ok ? out : `${dir}shared copy ${hash.slice(0, 8)}${ext}`
}

export const conflictText = (c: { path: string; kind: ConflictKind; copy?: string; other?: string }): string => {
  const who = c.other || 'someone else'
  if (c.kind === 'both-edited') return `${c.path} changed on both sides. Both are kept: ${c.path} and ${c.copy ?? 'a copy'}.`
  if (c.kind === 'edited-here-deleted-there') return `${c.path} was deleted by ${who} but edited on the other side, so the edit is kept.`
  return `${c.path} was edited by ${who} but deleted on the other side, so the edit is kept.`
}
