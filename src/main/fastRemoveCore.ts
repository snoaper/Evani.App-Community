// Fast removal of one file or folder tree (Disk clean-up's "turbo delete"). Pure removal: it never decides WHAT may go.
// Every safety check of Disk clean-up (diskScanCore.ts deleteItems, diskCopiesCore.ts, diskPlacesCore.ts,
// diskExternalCore.ts) has already run on the top-level item before this is called; this only does the deleting, faster
// than one file at a time.
//
//   - A link (symlink or junction) is removed, never entered: readdir's own entry type says which (a junction is a
//     "symbolic link" there, not a directory), so nothing is followed.
//   - Many files at once, through ONE shared gate of at most 8 operations in flight (never an unbounded fan-out, and the
//     same bound however many items run side by side). Measured on a synthetic tree: about 4x the speed of one file at
//     a time. A native `rmdir /s` was no faster than the old way and robocopy /MIR was slower, so neither is used.
//   - Long paths ("Filename too long"): on Windows every path is handed over in its extended form (the \\?\ prefix),
//     which has no 260 character limit. robocopy /MIR from an empty folder was tried for this and REJECTED: on a
//     synthetic tree it followed a junction inside the folder and emptied the folder the junction pointed to.
//   - A file that cannot be deleted (locked, refused) is kept in the report and everything else still goes.
//   - `keep` (Disk clean-up's reference pictures, SAFE-49): a thing it names is never removed, wherever it is in the tree;
//     it is listed in `kept`, and the folders around it stay. Without `keep` nothing changes (a project move, App Studio).
//   - `moveTo` (Disk clean-up's 2-day hold, diskHoldCore.ts): the same walk, but each file or link is renamed into the
//     same place under `moveTo` (its folders made there) instead of deleted, and each folder is removed once empty. A
//     link is moved as a link, never entered. `keep` works as above. A thing on another drive than `moveTo` (EXDEV)
//     goes where `elsewhere` says (a hold on its own drive: diskHoldCore.ts pieceHolds), or is deleted for good only
//     when `elsewhere` says its drive is short of room (''). A thing whose place in the hold can't be made, or with no
//     `elsewhere` to ask, stays where it is and is reported (EHOLD): never deleted for good instead of held.

import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_GATE = 8

export interface RemoveOptions {
  /** Its own bound on operations in flight (1..32), for a caller that wants one; default: the shared gate. */
  gate?: number
  /** Treat the path as a Windows path (tests only; default: the platform). */
  win?: boolean
  onStep?: (n: number) => void
  /** Never removed: a file (or a whole folder) this names stays, with the folders around it. */
  keep?: (abs: string, isDir: boolean) => boolean
  /** Move instead of delete: the tree goes to this path (mirrored, its folders made). See the top of the file. */
  moveTo?: string
  /** A working copy keeps its original directory identity until the hold's completion note is durable. */
  retainSourceRoot?: boolean
  /** With `moveTo`: where a file or link on another drive goes instead (a path), '' to delete it for good, null to
   *  keep it (EHOLD). */
  elsewhere?: (src: string, bytes: number) => Promise<string | null>
}

export interface RemoveReport {
  /** Things that could not be deleted (a locked file, a path too long): the tree around them is gone. */
  failed: { path: string; code: string }[]
  /** Things `keep` named, left where they are. */
  kept?: string[]
  /** With `moveTo`: files and links moved (there, or elsewhere for another drive), their bytes, and those deleted for
   *  good instead (on a drive short of room). */
  moved?: { files: number; bytes: number; deleted: number }
}

type Moved = NonNullable<RemoveReport['moved']>
type Elsewhere = RemoveOptions['elsewhere']

/** The code of a thing kept because its place in the 2-day hold couldn't be made (diskScanCore.ts HOLD_UNMADE). */
export const HOLD_KEPT = 'EHOLD'
const holdKept = (p: string): NodeJS.ErrnoException => Object.assign(new Error(`Its place in the 2-day hold couldn’t be made, so it stays: ${p}`), { code: HOLD_KEPT })

class Gate {
  private active = 0
  private waiting: (() => void)[] = []
  max: number
  constructor(max: number) {
    this.max = max
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiting.push(r)) // (the slot is handed over, not freed)
    else this.active++
    try {
      return await fn()
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.active--
    }
  }
}

const code = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? 'error'
const TRANSIENT = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'EACCES'])
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function retried(fn: () => Promise<void>): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (e) {
      if (code(e) === 'ENOENT') return // already gone
      if (i >= 2 || !TRANSIENT.has(code(e))) throw e
      await wait(40 * (i + 1)) // a virus scanner or indexer holding it for a moment
    }
  }
}

async function removeLeaf(p: string): Promise<void> {
  await retried(async () => {
    try {
      await fs.promises.unlink(p)
    } catch (e) {
      const c = code(e)
      if (c === 'EISDIR') return fs.promises.rmdir(p) // a directory junction
      if (c !== 'EPERM' && c !== 'EACCES') throw e
      try {
        await fs.promises.chmod(p, 0o666)
        await fs.promises.unlink(p)
      } catch (e2) {
        if (code(e2) === 'EPERM') return fs.promises.rmdir(p).catch(() => Promise.reject(e2)) // a junction Windows refuses to unlink
        throw e2
      }
    }
  })
}

// One folder: its entries at once (through the gate), then the folder. A failure is kept and the rest carries on.
async function removeDir(dir: string, gate: Gate, failed: RemoveReport['failed'], tick: () => void, keep?: RemoveOptions['keep'], kept: string[] = []): Promise<void> {
  let entries: fs.Dirent[]
  try {
    entries = await gate.run(() => fs.promises.readdir(dir, { withFileTypes: true }))
  } catch (e) {
    if (code(e) !== 'ENOENT') failed.push({ path: dir, code: code(e) })
    return
  }
  await Promise.all(
    entries.map(async (e) => {
      const p = path.join(dir, e.name)
      if (keep && !e.isSymbolicLink() && keep(plain(p), e.isDirectory())) {
        kept.push(p)
        return
      }
      if (e.isDirectory()) return removeDir(p, gate, failed, tick, keep, kept) // (a real folder only: a link is never "isDirectory" here)
      try {
        await gate.run(() => removeLeaf(p))
        tick()
      } catch (err) {
        failed.push({ path: p, code: code(err) })
      }
    })
  )
  // A folder holding something kept stays (never tried, so no waits for a folder that can't be emptied).
  if (kept.some((k) => k.startsWith(dir + path.sep))) return
  try {
    await gate.run(() => retried(() => fs.promises.rmdir(dir)))
    tick()
  } catch (e) {
    // (Left because something inside it could not go: that is already in `failed`; say it for the folder only when it is its own failure.)
    if (!failed.some((f) => f.path.startsWith(dir + path.sep))) failed.push({ path: dir, code: code(e) })
  }
}

// One file or link renamed to `dst` (true). On another drive (EXDEV): renamed where `elsewhere` says (true), or
// deleted for good when it says that drive is short of room (false). Gone already: false, nothing done. Its place in the
// hold can't be made, or no `elsewhere` for another drive: it stays and EHOLD is thrown. A locked file throws, as
// removeLeaf does.
async function moveLeaf(src: string, dst: string, size: number, elsewhere?: Elsewhere): Promise<boolean> {
  let other = false
  for (let i = 0; ; i++) {
    try {
      await fs.promises.rename(src, dst)
      return true
    } catch (e) {
      const c = code(e)
      if (c === 'EXDEV') {
        const to = other || !elsewhere ? null : await elsewhere(plain(src), size)
        if (to === '') {
          await removeLeaf(src) // its own drive is short of room: deleted for good
          return false
        }
        if (!to) throw holdKept(plain(src))
        other = true
        dst = extended(path.resolve(to))
        i = 0
        await fs.promises.mkdir(path.dirname(dst), { recursive: true }).catch(() => undefined)
        continue
      }
      if (c === 'ENOENT') {
        try {
          await fs.promises.lstat(src)
        } catch {
          return false // already gone
        }
        if (i >= 1) throw holdKept(plain(src)) // the place in the hold can't be made: it stays
        await fs.promises.mkdir(path.dirname(dst), { recursive: true }).catch(() => undefined)
        continue
      }
      if (i >= 2 || !TRANSIENT.has(c)) throw e
      await wait(40 * (i + 1))
    }
  }
}

async function moveOne(src: string, dst: string, moved: Moved, elsewhere?: Elsewhere): Promise<void> {
  let size = 0
  try {
    const st = await fs.promises.lstat(src)
    if (!st.isSymbolicLink()) size = st.size
  } catch {
    return // already gone
  }
  if (await moveLeaf(src, dst, size, elsewhere)) {
    moved.files++
    moved.bytes += size
  } else moved.deleted++
}

// One folder moved: its folder made under `dst`, its entries moved at once (through the gate), then the folder removed
// once empty. A folder whose place can't be made stays whole (EHOLD), never deleted for good instead.
async function moveDir(src: string, dst: string, gate: Gate, failed: RemoveReport['failed'], tick: () => void, moved: Moved, keep?: RemoveOptions['keep'], kept: string[] = [], elsewhere?: Elsewhere, retainRoot = false): Promise<void> {
  let entries: fs.Dirent[]
  try {
    entries = await gate.run(() => fs.promises.readdir(src, { withFileTypes: true }))
  } catch (e) {
    if (code(e) !== 'ENOENT') failed.push({ path: src, code: code(e) })
    return
  }
  try {
    await gate.run(() => fs.promises.mkdir(dst, { recursive: true }))
  } catch {
    failed.push({ path: src, code: HOLD_KEPT })
    return
  }
  await Promise.all(
    entries.map(async (e) => {
      const p = path.join(src, e.name)
      if (keep && !e.isSymbolicLink() && keep(plain(p), e.isDirectory())) {
        kept.push(p)
        return
      }
      if (e.isDirectory()) return moveDir(p, path.join(dst, e.name), gate, failed, tick, moved, keep, kept, elsewhere) // (a real folder only)
      try {
        await gate.run(() => moveOne(p, path.join(dst, e.name), moved, elsewhere))
        tick()
      } catch (err) {
        failed.push({ path: p, code: code(err) })
      }
    })
  )
  if (retainRoot || kept.some((k) => k.startsWith(src + path.sep))) return
  try {
    await gate.run(() => retried(() => fs.promises.rmdir(src)))
    tick()
  } catch (e) {
    if (!failed.some((f) => f.path.startsWith(src + path.sep))) failed.push({ path: src, code: code(e) })
  }
}

const shared = new Gate(DEFAULT_GATE)
/** Change how many file operations all removals together may have in flight (a job lowers it when the PC is busy). */
export function setRemoveGate(n: number): void {
  shared.max = Math.min(32, Math.max(1, Math.round(n)))
}
export const removeGate = (): number => shared.max

const PREFIX = '\\\\?\\'
// `C:\a\b` -> `\\?\C:\a\b`, and `\\server\share\x` -> `\\?\UNC\server\share\x`: the forms with no length limit.
export function extended(abs: string, win = process.platform === 'win32'): string {
  if (!win || abs.startsWith(PREFIX)) return abs
  if (/^[a-zA-Z]:\\/.test(abs)) return `${PREFIX}${abs}`
  if (abs.startsWith('\\\\')) return `${PREFIX}UNC\\${abs.slice(2)}`
  return abs
}
export function plain(p: string): string {
  if (p.startsWith(`${PREFIX}UNC\\`)) return `\\\\${p.slice(PREFIX.length + 4)}`
  return p.startsWith(PREFIX) ? p.slice(PREFIX.length) : p
}

export async function removeTree(abs: string, o: RemoveOptions = {}): Promise<RemoveReport> {
  const failed: RemoveReport['failed'] = []
  const gate = o.gate === undefined ? shared : new Gate(Math.min(32, Math.max(1, Math.round(o.gate))))
  let steps = 0
  const tick = () => o.onStep?.(++steps)
  const top = extended(path.resolve(abs), o.win)
  const st = await fs.promises.lstat(top)
  const moved: Moved | null = o.moveTo ? { files: 0, bytes: 0, deleted: 0 } : null
  const dst = o.moveTo ? extended(path.resolve(o.moveTo), o.win) : ''
  if (o.keep && !st.isSymbolicLink() && o.keep(plain(top), st.isDirectory())) return { failed, kept: [plain(top)], ...(moved ? { moved } : {}) }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    if (moved) {
      await fs.promises.mkdir(path.dirname(dst), { recursive: true }).catch(() => undefined)
      try {
        await moveOne(top, dst, moved, o.elsewhere)
      } catch (e) {
        if (code(e) !== HOLD_KEPT) throw e
        failed.push({ path: plain(top), code: HOLD_KEPT })
      }
      return { failed, moved }
    }
    await removeLeaf(top)
    return { failed }
  }
  const kept: string[] = []
  if (moved) await moveDir(top, dst, gate, failed, tick, moved, o.keep, kept, o.elsewhere, o.retainSourceRoot)
  else await removeDir(top, gate, failed, tick, o.keep, kept)
  return { failed: failed.map((f) => ({ ...f, path: plain(f.path) })), ...(o.keep ? { kept: kept.map(plain) } : {}), ...(moved ? { moved } : {}) }
}

/** The error the way removeNoFollow's callers want it: the first failure's code, or nothing when all went. */
export function failureOf(r: RemoveReport): NodeJS.ErrnoException | null {
  const f = r.failed[0]
  if (!f) return null
  const e = new Error(`Couldn’t delete ${r.failed.length} thing${r.failed.length === 1 ? '' : 's'} (${f.code})`) as NodeJS.ErrnoException
  e.code = f.code
  return e
}
