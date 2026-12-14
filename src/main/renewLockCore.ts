// One renewal of the Evani sign-in at a time across every copy of Evani.App on one data folder
// (evaniPlatform.ts gives it to EvaniPlatformClient as deps.renewLock). A lock file next to
// session.bin, made with exclusive create, holding "<pid>:<random>".
//
// It never holds up the app (independent review, 2026-11-17, finding A1: the first lock waited with
// synchronous calls, and an unreadable lock froze the whole main process for 5 minutes). So:
//   - every file step is asynchronous, and every turn that doesn't get the lock pauses first;
//   - a lock whose program has ended, one this program no longer holds, one with no proper owner
//     (empty or half-written) and older than a few seconds, and one older than staleMs, is stale
//     and taken over at once;
//   - a lock that stays unreadable or can't be moved for a few seconds, or a folder where the lock
//     can't be made, is given up on: the renewal goes ahead without it (the client reads the saved
//     sign-in again first, so a copy that renewed meanwhile still wins);
//   - a lock a running copy really holds is waited for at most waitMs; then this renewal backs off
//     with busy() and is tried again later (the next timed check or request). The sign-in is kept.
// Taking over is atomic (finding A2): the stale lock is renamed to a name of its own and checked
// again; if what was moved turns out to be a fresh lock another copy just made, it is put back.
// Electron-free; tests: tests/evaniRenewLock.test.mjs.

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const RENEW_LOCK_NAME = 'renew.lock'
// Longer than the longest hold: a renewal with its quiet retries (3 tries of at most 2 min running
// time, 23 s of pauses) plus the wait for the save (RENEW_SAVE_HOLD_MS in evaniPlatformCore.ts).
export const RENEW_LOCK_STALE_MS = 10 * 60_000
const WAIT_MS = 2 * 60_000
const PAUSE_MS = 250
const MAX_PAUSE_MS = 2_000
const UNREADABLE_GRACE_MS = 3_000
const OWNERLESS_GRACE_MS = 3_000
const GUARD_STALE_MS = 2_000

export interface RenewLockOptions {
  dir: () => string
  busy: () => Error // thrown when a running copy holds the lock past waitMs (the sign-in is kept)
  log?: (line: string) => void
  pid?: number
  pidAlive?: (pid: number) => boolean
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  waitMs?: number
  staleMs?: number
  pauseMs?: number
  graceMs?: number // how long an unreadable or ownerless lock is given before it is handled
}

export const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

const codeOf = (e: unknown): string => String((e as NodeJS.ErrnoException)?.code ?? 'unknown')

// Locks this program holds right now (another client in the same program, or one in flight).
const heldHere = new Set<string>()

export function createRenewLock(o: RenewLockOptions): <T>(work: () => Promise<T>) => Promise<T> {
  const now = o.now ?? Date.now
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const alive = o.pidAlive ?? pidAlive
  const log = (line: string) => { try { o.log?.(line) } catch { /* a log line never breaks the renewal */ } }
  const myPid = o.pid ?? process.pid
  const waitMs = o.waitMs ?? WAIT_MS
  const staleMs = o.staleMs ?? RENEW_LOCK_STALE_MS
  const grace = o.graceMs ?? UNREADABLE_GRACE_MS
  const ownerlessGrace = o.graceMs ?? OWNERLESS_GRACE_MS

  // Is the lock with this content (and age) still someone's?
  const stale = (content: string, age: number): boolean => {
    const m = /^(\d{1,10}):(.+)$/.exec(content)
    const pid = m ? Number(m[1]) : 0
    if (!m || !Number.isSafeInteger(pid) || pid <= 0) return Math.abs(age) >= ownerlessGrace // empty or half-written
    if (Math.abs(age) > staleMs) return true
    if (pid === myPid) return !heldHere.has(content) // left behind by this program
    return !alive(pid)
  }

  // Clears a stale or unreadable lock. Only one copy does it at a time (a guard file made with
  // exclusive create), and inside the guard the lock is read again: if it changed meanwhile (its
  // owner let go, another copy took over), nothing is touched. The lock is then moved aside under a
  // name of its own and checked once more; if what was moved isn't the one judged stale, it is put
  // back. 'again': look at the lock again now; 'wait': pause first; 'stuck': it can't be cleared.
  const takeOver = async (file: string, expected: string | null): Promise<'again' | 'wait' | 'stuck'> => {
    const guard = `${file}.takeover`
    try {
      await fsp.writeFile(guard, `${myPid}`, { flag: 'wx' })
    } catch (e) {
      if (codeOf(e) !== 'EEXIST') return 'stuck'
      // Another copy is taking over right now. A guard left by a copy that crashed mid-way (it is
      // held for milliseconds) is cleared after a few seconds.
      try { if (Math.abs(now() - (await fsp.stat(guard)).mtimeMs) > GUARD_STALE_MS) await fsp.unlink(guard) } catch { /* gone already */ }
      return 'wait'
    }
    try {
      let content: string | null = null
      try {
        content = await fsp.readFile(file, 'utf8')
      } catch (e) {
        if (codeOf(e) === 'ENOENT') return 'again'
      }
      if (content !== expected) return 'again'
      const aside = `${file}.${randomUUID()}.old`
      try {
        await fsp.rename(file, aside)
      } catch (e) {
        return codeOf(e) === 'ENOENT' ? 'again' : 'stuck'
      }
      let moved: string | null = null
      try { moved = await fsp.readFile(aside, 'utf8') } catch { /* unreadable still */ }
      if (moved !== null && moved !== expected) {
        try { await fsp.link(aside, file) } catch { /* a newer lock is there already */ }
      }
      try { await fsp.unlink(aside) } catch { try { await fsp.rmdir(aside) } catch { /* left aside: it blocks nothing */ } }
      return 'again'
    } finally {
      try { await fsp.unlink(guard) } catch { /* gone already */ }
    }
  }

  return async function renewLock<T>(work: () => Promise<T>): Promise<T> {
    const folder = o.dir()
    const file = path.join(folder, RENEW_LOCK_NAME)
    const token = `${myPid}:${randomUUID()}`
    const start = now()
    let held = false
    let busy: Error | null = null
    let troubleSince: number | null = null // since when the lock has been unreadable or unmovable
    let pause = o.pauseMs ?? PAUSE_MS
    let quick = 0 // turns in a row without a pause (each one made progress); a few at most
    try {
      await fsp.mkdir(folder, { recursive: true })
      for (;;) {
        try {
          await fsp.writeFile(file, token, { flag: 'wx' })
          held = true
          heldHere.add(token)
          break
        } catch (e) {
          // Not "someone has it": the folder can't take the lock at all. Renew without it.
          if (codeOf(e) !== 'EEXIST') { log(`couldn't make the sign-in renewal lock (${codeOf(e)}); renewing without it`); break }
        }
        let content: string | null = null
        let age = 0
        let gone = false
        try {
          const [c, st] = await Promise.all([fsp.readFile(file, 'utf8'), fsp.stat(file)])
          content = c
          age = now() - st.mtimeMs
        } catch (e) {
          gone = codeOf(e) === 'ENOENT'
        }
        if (!gone) {
          if (content !== null && !stale(content, age)) {
            // A running copy holds it: wait for it, but not for ever.
            troubleSince = null
            if (now() - start >= waitMs) { busy = o.busy(); break }
          } else {
            // Stale: take it over at once. Unreadable: give it a few seconds first (a virus
            // scanner, a write in progress). Either way, past the grace renew without it.
            troubleSince ??= now()
            const overdue = now() - troubleSince >= grace
            if (content !== null || overdue) {
              const t = await takeOver(file, content)
              if (t === 'again') {
                troubleSince = null
                if (++quick <= 3) continue
              } else if (overdue && (t === 'stuck' || now() - troubleSince >= 3 * grace)) {
                // Can't be cleared, or another copy's takeover never finishes (its guard is stuck).
                log("the sign-in renewal lock can't be read or moved; renewing without it")
                break
              }
            }
          }
        }
        await sleep(pause)
        quick = 0
        pause = Math.min(pause * 2, MAX_PAUSE_MS)
      }
    } catch (e) {
      log(`the sign-in renewal lock failed (${codeOf(e)}); renewing without it`)
    }
    if (busy) throw busy
    try {
      return await work()
    } finally {
      if (held) {
        heldHere.delete(token)
        try { if ((await fsp.readFile(file, 'utf8')) === token) await fsp.unlink(file) } catch { /* gone already */ }
      }
    }
  }
}
