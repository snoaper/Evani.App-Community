// Loading a JSON store (settings.json: the projects, accounts and settings) so
// that a damaged file never turns into the defaults without a trace.
//
// Power cut 12 Nov 2026: settings.json was found as 8.2 MB of zero bytes (the
// rename of a save survived the power cut, its contents didn't; the save now
// flushes, atomicWriteCore.ts), and Evani.App started with the defaults: every
// project and account but one was gone from the sidebar. Now:
//   - each clean load keeps a last-known-good copy beside the file
//     (`<file>.last-good`, written only when it changed, through the safe write);
//   - a file that can't be read is renamed aside to `<file>.corrupt-<when>`
//     (never overwritten or deleted) and logged;
//   - the last-good copy is then loaded and written back as the file, so the
//     projects stay even if the app is closed again before its next save;
//   - only with no good copy at all are the defaults used, and that is logged too.
// The file's format is unchanged. No Electron here (tests load it directly).

import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomicSync } from './atomicWriteCore'

export const LAST_GOOD_SUFFIX = '.last-good'
export const CORRUPT_INFIX = '.corrupt-'

export type StateSource = 'file' | 'last-good' | 'temp' | 'none'

export interface StateLoad<T> {
  saved: T | null // null: use the defaults
  from: StateSource
  quarantined: string[] // where damaged files were set aside
  /** When not `file`: the copy it came from and when that copy was written. */
  copy?: string
  copySavedAt?: number
  /** When the file itself couldn't be read: how much older the copy that loaded is than it (0: as new or newer). */
  olderMs?: number
}

export interface StateLoadDeps {
  log?: (kind: string, data: Record<string, unknown>) => void
  now?: () => number
  // What a whole, usable store looks like; settings.json is a JSON object.
  valid?: (value: unknown) => boolean
  // Also look at the temporary files a save left behind (`<file>.<pid>.<n>.tmp`, atomicWriteCore.ts and
  // saveThreadCore.ts): one that is whole and newer than the file is the newest save, made by a process that ended
  // between writing it and renaming it, and it loads (and is written back as the file). With the file unreadable,
  // the newest whole copy of all (temporary files and the last-good copy) loads.
  temps?: boolean
}

// A save's temporary files beside `file`, newest first (at most `max`).
export function tempsOf(file: string, max = 5): { path: string; mtimeMs: number }[] {
  const dir = path.dirname(file)
  const base = path.basename(file)
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  const out: { path: string; mtimeMs: number }[] = []
  for (const name of names) {
    if (!name.startsWith(`${base}.`) || !name.endsWith('.tmp') || !/^\d+\.\d+$/.test(name.slice(base.length + 1, -4))) continue
    const full = path.join(dir, name)
    try {
      out.push({ path: full, mtimeMs: fs.statSync(full).mtimeMs })
    } catch {
      // Gone meanwhile.
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, max)
}

const mtimeOf = (file: string): number | null => {
  try {
    return fs.statSync(file).mtimeMs
  } catch {
    return null
  }
}

const isObject = (v: unknown): boolean => !!v && typeof v === 'object' && !Array.isArray(v)

type Read = { kind: 'missing' } | { kind: 'ok'; text: string; value: unknown } | { kind: 'bad'; size: number; why: string }

function readStore(file: string, valid: (v: unknown) => boolean): Read {
  let buf: Buffer
  try {
    buf = fs.readFileSync(file)
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'bad', size: -1, why: `unreadable (${(e as NodeJS.ErrnoException)?.code ?? 'error'})` }
  }
  const text = buf.toString('utf8')
  if (buf.length === 0) return { kind: 'bad', size: 0, why: 'empty' }
  if (buf.every((b) => b === 0)) return { kind: 'bad', size: buf.length, why: 'all zero bytes (contents lost in a power cut or crash)' }
  try {
    const value = JSON.parse(text)
    if (!valid(value)) return { kind: 'bad', size: buf.length, why: 'not the expected shape' }
    return { kind: 'ok', text, value }
  } catch {
    // Parser errors can contain part of the settings or transcript itself.
    return { kind: 'bad', size: buf.length, why: 'not whole JSON' }
  }
}

// Move a damaged file aside under a name of its own; copy it when it can't be
// moved (held open). Never deletes or overwrites anything. Returns the new path, or null.
export function quarantineFile(file: string, now: number): string | null {
  let target = `${file}${CORRUPT_INFIX}${now}`
  for (let n = 1; fs.existsSync(target); n++) target = `${file}${CORRUPT_INFIX}${now}-${n}`
  try {
    fs.renameSync(file, target)
    return target
  } catch {
    try {
      fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL)
      return target
    } catch {
      return null
    }
  }
}

// Load `file`, falling back to its last-known-good copy (and, with `temps`, to the newest whole copy of all). See the
// top of this file.
export function loadStateFile<T = unknown>(file: string, deps: StateLoadDeps = {}): StateLoad<T> {
  const log = deps.log ?? (() => {})
  const now = deps.now ?? Date.now
  const valid = deps.valid ?? isObject
  const lastGood = `${file}${LAST_GOOD_SUFFIX}`
  const quarantined: string[] = []
  const keepLastGood = (text: string): void => {
    // Rotated on each clean load, and only when it differs (the file can be megabytes).
    try {
      let same = false
      try {
        same = fs.readFileSync(lastGood, 'utf8') === text
      } catch {
        // No last-good copy yet.
      }
      if (!same) writeFileAtomicSync(lastGood, text)
    } catch (e) {
      log('state-last-good-failed', { file, error: String((e as Error)?.message ?? e) })
    }
  }
  // The whole temporary files newer than `than`, newest first.
  const wholeTemps = (than: number): { path: string; mtimeMs: number; text: string; value: unknown }[] => {
    if (!deps.temps) return []
    const out: { path: string; mtimeMs: number; text: string; value: unknown }[] = []
    for (const t of tempsOf(file)) {
      if (t.mtimeMs <= than) break
      const r = readStore(t.path, valid)
      if (r.kind === 'ok') out.push({ ...t, text: r.text, value: r.value })
    }
    return out
  }

  const mainAt = mtimeOf(file)
  const main = readStore(file, valid)
  if (main.kind === 'ok') {
    // A process that ended between writing its newest save and renaming it over the file: that save is the newest.
    const newer = wholeTemps(mainAt ?? 0)[0]
    if (newer) {
      try {
        writeFileAtomicSync(file, newer.text)
      } catch (e) {
        log('state-restore-write-failed', { file, error: String((e as Error)?.message ?? e) })
      }
      keepLastGood(newer.text)
      log('state-newer-temp-loaded', { file, from: newer.path, savedAt: new Date(newer.mtimeMs).toISOString(), fileSavedAt: mainAt ? new Date(mainAt).toISOString() : null })
      return { saved: newer.value as T, from: 'temp', quarantined, copy: newer.path, copySavedAt: newer.mtimeMs, olderMs: 0 }
    }
    keepLastGood(main.text)
    return { saved: main.value as T, from: 'file', quarantined }
  }

  // The file's place is free for the good copy only when it was missing or its
  // damaged contents were moved aside (a file that couldn't be read or moved is left as it is).
  let placeFree = main.kind === 'missing'
  if (main.kind === 'bad') {
    const aside = main.size === -1 ? null : quarantineFile(file, now())
    if (aside) quarantined.push(aside)
    placeFree = !!aside && !fs.existsSync(file)
    log('state-file-damaged', { file, size: main.size, why: main.why, keptAs: aside })
  }

  // The newest whole copy: the last-good copy, or a save's temporary file newer than it.
  const backup = readStore(lastGood, valid)
  const backupAt = backup.kind === 'ok' ? (mtimeOf(lastGood) ?? 0) : -1
  const temp = wholeTemps(backupAt)[0]
  const pick = temp
    ? { from: 'temp' as const, copy: temp.path, at: temp.mtimeMs, text: temp.text, value: temp.value }
    : backup.kind === 'ok'
      ? { from: 'last-good' as const, copy: lastGood, at: backupAt, text: backup.text, value: backup.value }
      : null
  if (pick) {
    // Written back at once: closing the app before its next save keeps the projects.
    if (placeFree) {
      try {
        writeFileAtomicSync(file, pick.text)
      } catch (e) {
        log('state-restore-write-failed', { file, error: String((e as Error)?.message ?? e) })
      }
    }
    // How much older than the file that couldn't be read (its time is still that file's, kept aside).
    const olderMs = main.kind === 'bad' && mainAt !== null ? Math.max(0, Math.round(mainAt - pick.at)) : undefined
    log(pick.from === 'temp' ? 'state-restored-from-temp' : 'state-restored-from-last-good', {
      file,
      from: pick.copy,
      reason: main.kind === 'missing' ? 'file missing' : 'file damaged',
      savedAt: new Date(pick.at).toISOString(),
      ...(olderMs !== undefined ? { olderMs } : {})
    })
    return { saved: pick.value as T, from: pick.from, quarantined, copy: pick.copy, copySavedAt: pick.at, ...(olderMs !== undefined ? { olderMs } : {}) }
  }
  if (backup.kind === 'bad') log('state-last-good-damaged', { file: lastGood, size: backup.size, why: backup.why })
  if (main.kind === 'bad') log('state-defaults-used', { file, reason: 'no good copy to fall back to' })
  return { saved: null, from: 'none', quarantined }
}
