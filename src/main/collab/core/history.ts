// Evani.Collaborate revision history (design §3.3): every accepted write is a revision, kept on every
// PC, and any revision can be looked at or restored (a restore is a new revision under a lease).
//
// Thinning, "staggered" (an idea from Syncthing's versioning, MPL-2.0; ideas only): all revisions from
// the last hour, the newest one per hour for a day, the newest one per day for 30 days, the newest one
// per week after that. The current revision and any pinned revision are never thinned.
// Pure. tests/collabLease.test.mjs.

export interface Revision {
  rev: number
  hash: string // sha-256 of the content
  size: number
  at: number
  author: string // the PC (public key)
  authorName: string
  agent: string
  fence: number
  deleted?: boolean
  pinned?: boolean
  restoredFrom?: number
  source?: 'agent' | 'restore' | 'repo' | 'start' | 'relink'
  local?: 'applied' | 'waiting' | 'rejected' | 'blocked' // on this PC: in the shared folder, in quarantine, or kept out
}

const HOUR = 3_600_000
const DAY = 24 * HOUR
const WEEK = 7 * DAY

export function thinRevisions<R extends Pick<Revision, 'rev' | 'at' | 'pinned'>>(revs: readonly R[], now: number): { keep: R[]; drop: R[] } {
  if (!revs.length) return { keep: [], drop: [] }
  const current = Math.max(...revs.map((r) => r.rev))
  const newestFirst = [...revs].sort((a, b) => b.rev - a.rev)
  const seen = new Set<string>()
  const keep: R[] = []
  const drop: R[] = []
  for (const r of newestFirst) {
    const age = now - r.at
    if (r.rev === current || r.pinned || age < HOUR) {
      keep.push(r)
      continue
    }
    const bucket = age < DAY ? `h${Math.floor(r.at / HOUR)}` : age < 30 * DAY ? `d${Math.floor(r.at / DAY)}` : `w${Math.floor(r.at / WEEK)}`
    if (seen.has(bucket)) drop.push(r)
    else {
      seen.add(bucket)
      keep.push(r)
    }
  }
  return { keep: keep.sort((a, b) => a.rev - b.rev), drop: drop.sort((a, b) => a.rev - b.rev) }
}
