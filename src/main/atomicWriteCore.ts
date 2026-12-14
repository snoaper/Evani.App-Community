// Saving a file so that a crash, a kill or a power cut while it is being
// written never leaves it half written: the new contents go to a temporary file
// beside it, which is then renamed over the old one (atomicRenameSync retries
// the rename for a moment when Windows' scanner or indexer holds the file). The
// old file stays whole until the rename, so a reader sees either the old
// contents or the new, never a mix. No Electron here (tests load it directly).
//
// Code audit 2026-10-22: settings.json, the message queue and other stores
// were rewritten in place, and a file cut short that way was read as empty and
// then saved over (docs/audits/2026-10-22-code-audit.md).
//
// Power cut 12 Nov 2026: the rename alone isn't enough. NTFS journals the
// rename and the new size but not the contents, so a power cut seconds after a
// save left settings.json 8.2 MB of zero bytes and Evani.App started with the
// defaults. The temporary file is now flushed to the disk (fsync) before the
// rename, and the folder after it where the system allows (not on Windows,
// where NTFS's journal already keeps the rename once the contents are flushed).

import fs from 'node:fs'
import path from 'node:path'
import { atomicRenameSync } from './atomicRenameCore'
import { meterWrite } from './writeMeterCore'

let counter = 0
const swept = new Set<string>()
export const STALE_TEMP_MS = 60_000 // a temporary file this old from another process was left by a crash

// Temporary files of `file` (`<name>.<pid>.<n>.tmp`) left behind by a run that was
// killed between writing and renaming: removed the first time this run saves
// `file`. Only other processes' files, and only old ones, so a write still under
// way elsewhere is never touched. Returns how many were removed.
export function sweepStaleTemps(file: string, now = Date.now()): number {
  const dir = path.dirname(file)
  const base = path.basename(file)
  let removed = 0
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return 0
  }
  for (const name of names) {
    if (!name.startsWith(`${base}.`) || !name.endsWith('.tmp')) continue
    const m = /^(\d+)\.\d+$/.exec(name.slice(base.length + 1, -4))
    if (!m || Number(m[1]) === process.pid) continue
    try {
      const full = path.join(dir, name)
      if (now - fs.statSync(full).mtimeMs < STALE_TEMP_MS) continue
      fs.rmSync(full, { force: true })
      removed++
    } catch {
      // Gone already, or held: tried again on the next run.
    }
  }
  return removed
}

// Write `data` to a new file and flush it to the disk before returning, so a
// rename that follows can never point at contents still only in memory.
export function writeFileDurableSync(file: string, data: string | Uint8Array, fsync: (fd: number) => void = fs.fsyncSync): void {
  const fd = fs.openSync(file, 'w')
  try {
    fs.writeFileSync(fd, data)
    fsync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

// The folder's entry for a renamed file flushed too, where the system allows
// opening a folder (Linux, macOS). Best effort: the contents are already safe.
export function fsyncDirSync(dir: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') return
  try {
    const fd = fs.openSync(dir, 'r')
    try {
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    // Not supported here: the rename is still atomic.
  }
}

// Write `data` to `file` through a temporary file, flushed to the disk, and a
// rename. Throws what the write threw (the temporary file is removed first); the
// old file is untouched then.
export function writeFileAtomicSync(file: string, data: string | Uint8Array, deps: { rename?: (from: string, to: string) => void; fsync?: (fd: number) => void } = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (!swept.has(file)) {
    swept.add(file)
    sweepStaleTemps(file)
  }
  const temp = `${file}.${process.pid}.${++counter}.tmp`
  meterWrite(file, data)
  try {
    writeFileDurableSync(temp, data, deps.fsync)
    atomicRenameSync(temp, file, deps.rename ? { rename: deps.rename } : {})
    fsyncDirSync(path.dirname(file))
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true })
    } catch {
      // Left behind; harmless, and never read.
    }
    throw error
  }
}

// The same as writeFileAtomicSync without holding the main thread: the write and the rename run on Node's
// thread pool, and a rename Windows refuses for a moment (scanner, indexer) is tried again after a timer, not a
// blocking wait. Crash report 029178a0 (5 Nov 2026): a usage-history save's renameSync held Evani.App's main
// thread for 24.8 s. `stillWanted` is asked just before the rename: false (a newer save of the same file has
// started meanwhile) drops this one, so an older copy never lands over a newer one.
// Large files can supply chunks, keeping the same flush and replacement guarantees.
export async function writeFileAtomic(
  file: string,
  data: string | Uint8Array | { bytes: number; chunks: AsyncIterable<Uint8Array> },
  deps: { rename?: (from: string, to: string) => Promise<void>; wait?: (ms: number) => Promise<void>; platform?: NodeJS.Platform; stillWanted?: () => boolean; sync?: (handle: fs.promises.FileHandle) => Promise<void> } = {}
): Promise<boolean> {
  const rename = deps.rename ?? ((a: string, b: string) => fs.promises.rename(a, b))
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  if (!swept.has(file)) {
    swept.add(file)
    sweepStaleTemps(file)
  }
  const temp = `${file}.${process.pid}.${++counter}.tmp`
  const stream = typeof data === 'object' && 'chunks' in data
  let created = false
  meterWrite(file, stream ? data.bytes : data)
  try {
    // Flushed to the disk before the rename (see the top of this file).
    const handle = stream ? await fs.promises.open(temp, 'wx', 0o600) : await fs.promises.open(temp, 'w')
    created = true
    try {
      await handle.writeFile(stream ? data.chunks : data)
      await (deps.sync ? deps.sync(handle) : handle.sync())
    } finally {
      await handle.close()
    }
    for (let attempt = 0; ; attempt++) {
      if (deps.stillWanted && !deps.stillWanted()) {
        await fs.promises.rm(temp, { force: true }).catch(() => {})
        return false
      }
      try {
        await rename(temp, file)
        fsyncDirSync(path.dirname(file), deps.platform)
        return true
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if ((deps.platform ?? process.platform) !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error
        await wait(50 * (attempt + 1))
      }
    }
  } catch (error) {
    if (created) await fs.promises.rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

// A store file that exists but can't be read as JSON is kept aside, under a
// name of its own, before the app falls back to empty and saves over it, so
// what was in it can still be recovered by hand. Returns the copy's path, or
// null when there was nothing to keep (no file, or an empty one). A file the same
// as the newest copy isn't copied again, and only the newest KEEP_UNREADABLE
// copies of each store are kept.
export const KEEP_UNREADABLE = 3

export function keepUnreadableCopy(file: string, now = Date.now()): string | null {
  try {
    const st = fs.statSync(file)
    if (!st.isFile() || st.size === 0) return null
    const dir = path.dirname(file)
    const prefix = `${path.basename(file)}.unreadable-`
    const copies = () =>
      fs
        .readdirSync(dir)
        .filter((n) => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length)))
        .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)))
    const newest = copies()[0]
    if (newest) {
      const at = path.join(dir, newest)
      if (fs.statSync(at).size === st.size && fs.readFileSync(at).equals(fs.readFileSync(file))) return at
    }
    const copy = `${file}.unreadable-${now}`
    fs.copyFileSync(file, copy)
    for (const old of copies().slice(KEEP_UNREADABLE)) fs.rmSync(path.join(dir, old), { force: true })
    return copy
  } catch {
    return null
  }
}
