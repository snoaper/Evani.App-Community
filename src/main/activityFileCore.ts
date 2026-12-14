// A project's thread history (activity/<project id>.json: what its Threads tab lists), loaded and
// saved so that a crash or power cut never empties the Threads tab.
//
// Power cut 12 Nov 2026: Evani.App's own activity/p-app.json (2 MB) and Evani.Dev's were found as
// zero bytes, like settings.json. Their saves wrote a temporary file and renamed it without flushing
// it first, so the rename reached the disk and the contents didn't; the next start read "no threads".
// Now the same rules as settings.json (stateFileCore.ts, atomicWriteCore.ts):
//   - a save flushes the new contents to the disk before the rename (writeFileAtomic);
//   - each clean load keeps `<file>.last-good` beside it (rewritten only when it changed);
//   - a damaged file (zero bytes, cut short, empty, not a thread list) is renamed aside to
//     `<file>.corrupt-<when>`, never overwritten, logged, and the last good copy loads and is written back.
// The file's format is unchanged. No Electron here (tests load it directly).

import { writeFileAtomic } from './atomicWriteCore'
import { loadStateFile, type StateLoad } from './stateFileCore'

// What a whole thread history looks like: a JSON object with a `runs` list.
export function isActivityShape(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Array.isArray((value as { runs?: unknown }).runs)
}

// The newest whole copy loads (17 Nov 2026, after the lost records of 16 Nov): a save the engine wrote but didn't get
// to rename before it ended loads instead of the older file, and with the file unreadable the newest of its last-good
// copy and those saves does (stateFileCore.ts `temps`).
export function loadActivityFile<T = unknown>(file: string, log?: (kind: string, data: Record<string, unknown>) => void, now?: () => number): StateLoad<T> {
  return loadStateFile<T>(file, { valid: isActivityShape, temps: true, ...(log ? { log } : {}), ...(now ? { now } : {}) })
}

// What the owner is told when the thread list that loaded is older than the newest one saved (null: nothing to say).
export function olderCopyNote(load: Pick<StateLoad<unknown>, 'from' | 'olderMs' | 'copySavedAt'>, now = Date.now()): string | null {
  if (load.from !== 'last-good' && load.from !== 'temp') return null
  if (!load.olderMs || load.olderMs < 60_000) return null
  const when = load.copySavedAt ? new Date(load.copySavedAt) : null
  const at = when ? `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}${now - when.getTime() > 20 * 3_600_000 ? ` on ${when.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : ''}` : 'earlier'
  const ago = load.olderMs < 90 * 60_000 ? `${Math.round(load.olderMs / 60_000)} minutes` : `${Math.round(load.olderMs / 3_600_000)} hours`
  return `The newest saved copy of this project's list of helpers and threads couldn't be read, so Evani.App loaded the newest good copy instead, saved at ${at} (${ago} older). Helpers and threads that changed after that may be missing or out of date here. The unreadable copy is kept aside in Evani.App's data folder.`
}

// Written through a flushed temporary file and a rename, off the main thread. `stillWanted` false just
// before the rename (quitting wrote the file itself) drops this save. Resolves true when it was written.
export function saveActivityFile(file: string, json: string, stillWanted?: () => boolean, deps: Parameters<typeof writeFileAtomic>[2] = {}): Promise<boolean> {
  return writeFileAtomic(file, json, { ...deps, ...(stillWanted ? { stillWanted } : {}) })
}
