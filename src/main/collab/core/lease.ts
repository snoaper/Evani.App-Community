// Evani.Collaborate: one writer per file, enforced (design §3.2; the owner's rule "only one agent can
// work on a file at a time, and agents must read before entry").
//
// The file's host (in stage 1 the PC that started the workspace hosts every file) grants a write lease:
//   - only when no one else holds that file;
//   - only when the asker read the file's current revision ("read before entry");
//   - with a time limit (5 minutes by default, renewable while the agent works, 30 at most);
//   - with a fencing number that rises on every grant for that file and never goes back.
// Every write carries (fencing number, revision it last read). A write is refused, never merged, when
// its number isn't the current lease's, the lease ran out, it came from someone else, or the file
// changed since it was read. That is Martin Kleppmann's fencing-token fix ("How to do distributed
// locking", 2016; the idea only): a holder that paused and woke up after its lease ended can't
// overwrite newer work, because its number is old. File reservations are an idea from MCP Agent Mail
// (ideas only; its licence was not confirmed).
// Released when the agent finishes, at the time limit, when the holder's PC drops, or when the holder
// is removed. Requests while a file is held wait in arrival order and are told when it is free.
// Pure: the clock is passed in. tests/collabLease.test.mjs.
//
// Where the slots live is the desk's store (Stage 5b C2, docs/refactor/stage5b-file-coordination.md 5.1): Collaborate
// keeps today's in-memory one (memorySlots, the default, unchanged); the shared file record hands it one backed by its
// SQLite tables (reservations, fences, waiters), read and written inside the record's own transaction, so the highest
// number ever given for a file is saved and never goes back (src/main/fileDeskReserveCore.ts).

export const LEASE_TTL_MS = 5 * 60_000
export const LEASE_MAX_TTL_MS = 30 * 60_000
export const LEASE_MAX_FILES = 20

export interface LeaseHolder {
  peer: string // the holder's PC (public key)
  agent: string // which agent on that PC ("hud", "builder"; "person" for a restore from the tab)
}

export interface Lease {
  path: string
  holder: LeaseHolder
  fence: number
  readRev: number // the revision the holder had read when it was granted
  grantedAt: number
  expiresAt: number
  ttlMs: number
}

export type ReleaseWhy = 'done' | 'timeout' | 'drop' | 'removed' | 'revoked'

export type LeaseRefusal =
  | { why: 'held'; heldBy: LeaseHolder; expiresAt: number; place: number }
  | { why: 'stale-read'; currentRev: number }
  | { why: 'too-many' }
  | { why: 'bad-path' }

export type WriteRefusal = 'no-lease' | 'old-fence' | 'wrong-holder' | 'expired' | 'stale-read'

export const WRITE_REFUSAL_TEXT: Record<WriteRefusal, string> = {
  'no-lease': 'There is no lease with that number on this file. Read it, ask for a lease, then write with the number you get.',
  'old-fence': 'This write carries an old lease number: the lease ended and may have been given to someone else. Re-read the file and ask for a lease again.',
  'wrong-holder': 'Someone else holds the lease on this file. Wait for it, or ask them to finish.',
  expired: 'Your lease ran out. Re-read the file and ask for a lease again.',
  'stale-read': 'The file changed since you read it. Re-read it and ask for a lease again; nothing was merged.'
}

const same = (a: LeaseHolder, b: LeaseHolder) => a.peer === b.peer && a.agent === b.agent

export interface FileSlot {
  fence: number // the highest number given for this file
  lease: Lease | null
  waiting: LeaseHolder[] // asked while it was held, in arrival order
}

// Where the desk keeps its slots. `get` gives a slot (undefined: a file it never saw), `put` saves one after the desk
// changed it, `slots` gives every slot holding a lease or a queue (for expiring and dropping a PC).
export interface LeaseSlotStore {
  get(path: string): FileSlot | undefined
  put(path: string, slot: FileSlot): void
  slots(): Iterable<[string, FileSlot]>
}

// Today's store: the slots in memory (Collaborate's host desk).
export function memorySlots(): LeaseSlotStore {
  const files = new Map<string, FileSlot>()
  return {
    get: (path) => files.get(path),
    put: (path, slot) => { files.set(path, slot) },
    slots: () => files.entries()
  }
}

export function createLeaseDesk(o: { now?: () => number; ttlMs?: number; maxTtlMs?: number; store?: LeaseSlotStore } = {}) {
  const now = o.now ?? Date.now
  const defaultTtl = o.ttlMs ?? LEASE_TTL_MS
  const maxTtl = o.maxTtlMs ?? LEASE_MAX_TTL_MS
  const store = o.store ?? memorySlots()
  const slot = (path: string): FileSlot => {
    let s = store.get(path)
    if (!s) store.put(path, (s = { fence: 0, lease: null, waiting: [] }))
    return s
  }
  const save = (path: string, s: FileSlot): void => store.put(path, s)
  const live = (s: FileSlot): Lease | null => (s.lease && s.lease.expiresAt > now() ? s.lease : null)

  // Leases past their time limit, released (call it on a timer and before any decision).
  function expire(): Lease[] {
    const out: Lease[] = []
    for (const [path, s] of [...store.slots()]) if (s.lease && s.lease.expiresAt <= now()) {
      out.push(s.lease)
      s.lease = null
      save(path, s)
    }
    return out
  }

  return {
    // Ask for one file or a small set, all or nothing (a set avoids two agents each holding half of
    // what they need). currentRev: the file's revision now (0 for a file that doesn't exist yet).
    request(paths: readonly string[], holder: LeaseHolder, readRevs: Readonly<Record<string, number>>, currentRevs: Readonly<Record<string, number>>, ttlMs = defaultTtl): { ok: true; leases: Lease[] } | ({ ok: false; path: string } & LeaseRefusal) {
      expire()
      const list = [...new Set(paths)]
      if (!list.length || list.length > LEASE_MAX_FILES) return { ok: false, path: list[0] ?? '', why: 'too-many' }
      for (const path of list) {
        if (typeof path !== 'string' || !path) return { ok: false, path: String(path), why: 'bad-path' }
        const s = slot(path)
        const held = live(s)
        if (held && !same(held.holder, holder)) {
          if (!s.waiting.some((w) => same(w, holder))) {
            s.waiting.push(holder)
            save(path, s)
          }
          return { ok: false, path, why: 'held', heldBy: held.holder, expiresAt: held.expiresAt, place: s.waiting.findIndex((w) => same(w, holder)) + 1 }
        }
        const current = currentRevs[path] ?? 0
        if ((readRevs[path] ?? -1) !== current) return { ok: false, path, why: 'stale-read', currentRev: current }
      }
      const ttl = Math.max(10_000, Math.min(maxTtl, ttlMs))
      const leases = list.map((path) => {
        const s = slot(path)
        s.fence++
        s.waiting = s.waiting.filter((w) => !same(w, holder))
        s.lease = { path, holder, fence: s.fence, readRev: currentRevs[path] ?? 0, grantedAt: now(), expiresAt: now() + ttl, ttlMs: ttl }
        save(path, s)
        return s.lease
      })
      return { ok: true, leases }
    },

    // More time for a lease still held (the same number: renewing never changes it).
    renew(path: string, holder: LeaseHolder, fence: number): Lease | null {
      expire()
      const s = slot(path)
      const l = live(s)
      if (!l || !same(l.holder, holder) || l.fence !== fence) return null
      l.expiresAt = now() + l.ttlMs
      save(path, s)
      return l
    },

    // A write's check. currentRev: the file's revision now. On success the lease's readRev moves to the
    // revision the write makes, so the holder can carry on writing under the same lease.
    checkWrite(path: string, holder: LeaseHolder, fence: number, readRev: number, currentRev: number): { ok: true; lease: Lease } | { ok: false; why: WriteRefusal } {
      const s = slot(path)
      if (!s.lease) return { ok: false, why: fence > 0 && fence <= s.fence ? 'old-fence' : 'no-lease' }
      // A number given out before is old; one never given out for this file is no lease at all.
      if (fence !== s.lease.fence) return { ok: false, why: fence > 0 && fence < s.lease.fence ? 'old-fence' : same(s.lease.holder, holder) ? 'no-lease' : 'wrong-holder' }
      if (!same(s.lease.holder, holder)) return { ok: false, why: 'wrong-holder' }
      if (s.lease.expiresAt <= now()) {
        s.lease = null
        save(path, s)
        return { ok: false, why: 'expired' }
      }
      if (readRev !== currentRev) return { ok: false, why: 'stale-read' }
      return { ok: true, lease: s.lease }
    },
    wrote(path: string, newRev: number): void {
      const s = slot(path)
      if (s.lease) {
        s.lease.readRev = newRev
        save(path, s)
      }
    },

    // Give it back. Returns the lease released and who was waiting (to tell them it's free).
    release(path: string, holder: LeaseHolder | null, fence?: number): { lease: Lease; waiting: LeaseHolder[] } | null {
      const s = store.get(path)
      const l = s?.lease
      if (!s || !l) return null
      if (holder && (!same(l.holder, holder) || (fence !== undefined && fence !== l.fence))) return null
      s.lease = null
      const waiting = s.waiting
      s.waiting = []
      save(path, s)
      return { lease: l, waiting }
    },

    // A PC dropped (or was removed): every lease it held ends now, and it waits for nothing.
    dropPeer(peer: string): Lease[] {
      const out: Lease[] = []
      for (const [path, s] of [...store.slots()]) {
        let changed = false
        if (s.lease?.holder.peer === peer) {
          out.push(s.lease)
          s.lease = null
          changed = true
        }
        const left = s.waiting.filter((w) => w.peer !== peer)
        if (left.length !== s.waiting.length) {
          s.waiting = left
          changed = true
        }
        if (changed) save(path, s)
      }
      return out
    },

    expire,
    current: (path: string): Lease | null => live(store.get(path) ?? { fence: 0, lease: null, waiting: [] }),
    all: (): Lease[] => [...store.slots()].map(([, s]) => live(s)).filter((l): l is Lease => !!l),
    fenceOf: (path: string): number => store.get(path)?.fence ?? 0,
    // Who is queued for a file, in arrival order.
    waitingFor: (path: string): LeaseHolder[] => [...(store.get(path)?.waiting ?? [])],
    // A new host starts each file's number above the highest it has seen (host hand-over, stage 2).
    raiseFloor(path: string, fence: number): void {
      const s = slot(path)
      s.fence = Math.max(s.fence, Math.floor(fence))
      save(path, s)
    }
  }
}
export type LeaseDesk = ReturnType<typeof createLeaseDesk>
