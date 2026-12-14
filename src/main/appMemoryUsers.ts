// What Evani.App itself is running that holds a lot of memory inside its own window, by plain name, for the memory
// warning (memoryWarnCore.ts). Electron-free (tests/memoryWarn.test.mjs).
//
// Why (2026-12-08): an Evani.Motion export's hidden stage pages held 36 GB inside the window's own processes, which the
// process census never counts as a job (resourceCensusCore.ts: "Evani.App's own windows are not counted as jobs"), so
// nothing could name it. Each such piece of work says here what it is and what it holds, measured while it runs.
// A live stream and the merge line are never offered to be stopped (NEVER_STOP), whatever registers them.

export interface AppMemoryUser {
  id: string
  kind: string // 'motion-export'; 'live-stream' and 'merge-line' are never stoppable
  label: string // plain words, the start of a sentence: "An Evani.Motion export"
  detail?: string // e.g. its title and format: "Satoshi's Deep, MP4"
  projectId?: string
  bytes: number // what it holds now (measured)
  at: number // when it was measured
  stop?: () => void // Stop on the warning card (the owner's click only)
  stopLabel?: string // the button's words: "Stop the export"
}

export const NEVER_STOP = new Set(['live-stream', 'merge-line'])

const users = new Map<string, AppMemoryUser>()

export function setAppMemoryUser(u: AppMemoryUser): void {
  users.set(u.id, u)
}
export function dropAppMemoryUser(id: string): void {
  users.delete(id)
}
// The ones measured in the last `maxAgeMs` (an export that stopped reporting is not named).
export function appMemoryUsers(now: number, maxAgeMs = 60_000): AppMemoryUser[] {
  return [...users.values()].filter((u) => now - u.at <= maxAgeMs).sort((a, b) => b.bytes - a.bytes)
}
export const canStop = (u: AppMemoryUser): boolean => typeof u.stop === 'function' && !NEVER_STOP.has(u.kind)
