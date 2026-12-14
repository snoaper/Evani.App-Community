// Is each process in the list still running? (Electron-free; used by procManager.ts.)
//
// The process manager is told about starts and ends by the process helper, but
// that is not enough: the helper can stop, miss an end, or a look can fail, and a
// row would then stay for good ("Test browser helper, started 16 hours ago", with
// no such process). So the whole list is checked against the PC itself: when you
// open it, and every half minute while anything is listed (nothing runs when the
// list is empty). A row goes when its process id is gone, or when the id now has a
// different start time (Windows reuses ids). Who answers, in order:
//   1. the process helper ("verify": id and start time, exact and cheap);
//   2. if it doesn't answer: Windows itself: signal 0 says whether the id exists
//      (free), and when you open the list one PowerShell look reads start times.
// If nothing can answer, nothing is dropped: a row is never removed on a guess.

import type { ProcRegistry } from './procManagerCore'

export interface PidAt {
  pid: number
  created: string
}

export interface LiveDeps {
  // The helper's answer (the ones alive), or null: it isn't there or didn't answer in time.
  helper: (list: PidAt[]) => Promise<PidAt[] | null>
  // Does this process id exist right now?
  exists: (pid: number) => boolean
  // Start times (as Windows file times) for these ids; ids it can't read are left out. null: couldn't look.
  starts: (pids: number[]) => Promise<Map<number, string> | null>
}

export const MAX_CHECK = 400

// A list item's id ("<pid>:<start time>") as the pair; null when it isn't one.
export function parseItemId(id: string): PidAt | null {
  const m = /^(\d{1,10}):(\d{1,20})$/.exec(String(id))
  const pid = m ? Number(m[1]) : 0
  return m && pid > 0 ? { pid, created: m[2] } : null
}

// Which of these are alive (same id, same start time). null: couldn't tell.
// deep: also read start times when the helper can't (opening the list); otherwise the id alone.
export async function aliveOf(list: PidAt[], deps: LiveDeps, deep: boolean): Promise<PidAt[] | null> {
  if (!list.length) return []
  const asked = list.slice(0, MAX_CHECK)
  const rest = list.slice(MAX_CHECK) // too many to ask about: left alone
  let answer: PidAt[] | null = null
  try {
    answer = await deps.helper(asked)
  } catch {
    answer = null
  }
  if (!answer) {
    const there = asked.filter((p) => safe(() => deps.exists(p.pid), true))
    answer = there
    if (deep && there.length) {
      let times: Map<number, string> | null = null
      try {
        times = await deps.starts(there.map((p) => p.pid))
      } catch {
        times = null
      }
      // Only a start time that is read and differs says the id was reused.
      if (times) answer = there.filter((p) => !times.has(p.pid) || times.get(p.pid) === p.created)
    }
  }
  return [...answer, ...rest]
}

function safe(fn: () => boolean, onError: boolean): boolean {
  try {
    return fn()
  } catch {
    return onError
  }
}

// Checks everything the registry holds and drops what is gone. Returns the ids dropped (empty: nothing changed).
export async function sweepDead(registry: ProcRegistry, deps: LiveDeps, deep: boolean): Promise<PidAt[]> {
  const snapshot = registry.trackedIds()
  if (!snapshot.length) return []
  const alive = await aliveOf(snapshot, deps, deep)
  if (!alive) return []
  const ok = new Set(alive.map((a) => `${a.pid}:${a.created}`))
  const dead = snapshot.filter((s) => !ok.has(`${s.pid}:${s.created}`))
  if (dead.length) registry.dropDead(snapshot, alive)
  return dead
}

// ---- Windows itself (when the helper can't answer) ----

// PowerShell text that prints "<id>:<start time>" for each id that exists. Only digits go in.
export function startsScript(pids: number[]): string {
  const ids = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))].slice(0, MAX_CHECK)
  return `Get-Process -Id ${ids.join(',') || '0'} -ErrorAction SilentlyContinue | ForEach-Object { try { '' + $_.Id + ':' + $_.StartTime.ToFileTimeUtc() } catch {} }`
}

export function parseStarts(text: string): Map<number, string> {
  const out = new Map<number, string>()
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d+):(\d+)$/.exec(line.trim())
    if (m) out.set(Number(m[1]), m[2])
  }
  return out
}
