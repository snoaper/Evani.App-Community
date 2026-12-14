// Folder grants for edits outside the project (the rules: src/shared/editGrant.ts): the parts that
// look at the disk. No Electron here, so tests/editGrant.test.mjs runs it in Node.
//
//   realFile   the file's path with junctions, symlinks and 8.3 short names resolved: the real path
//              of the nearest folder that exists, with the rest (not made yet) added as written;
//   gitRootOf  the repository (or worktree) the file is in: the nearest folder above it holding .git.
//   decide     what the chat's Allow card does with an edit step: go ahead under a grant, or show the
//              card with (or without) an "Allow edits in <folder>" offer.

import fs from 'node:fs'
import path from 'node:path'
import { editTargetOf, grantFor, offerFolder, outsideProject, type GrantContext } from '../shared/editGrant'

export interface DiskLike {
  existsSync(p: string): boolean
  realpathSync: { native(p: string): string }
  // Optional (fs has them): a link that leads nowhere yet is followed to where it points.
  lstatSync?(p: string): { isSymbolicLink(): boolean }
  readlinkSync?(p: string): string
}

const MAX_UP = 40
const MAX_HOPS = 40

// Thrown by realFile in strict mode: the path goes through a link whose target can't be read (or links on links past
// the hop limit), so where it really leads can't be told. The keys folder guard asks then (keyFolderGate.ts). A folder
// Windows only won't let us look in (C:\System Volume Information) is no link: it is climbed past as Evani.app always
// did, so an ordinary step never gets a keys-folder card for it.
export class UnplacedPathError extends Error {
  constructor(p: string) {
    super(`can't tell where ${p} really leads`)
  }
}

// `strict`: a link whose target can't be read (or too many links on links) throws UnplacedPathError instead of being
// climbed past. Anything else that can't be resolved (no link) is climbed past, as Evani.app does.
export function realFile(file: string, disk: DiskLike = fs, strictWanted = false): string {
  const abs = path.win32.resolve(file)
  // A share on another computer is looked at as before (each look at one that doesn't answer costs seconds).
  const local = !/^[\\/]{2}/.test(abs)
  const strict = strictWanted && local
  const rest: string[] = []
  let dir = abs
  let hops = 0
  for (let i = 0; i < MAX_UP + MAX_HOPS; i++) {
    try {
      if (disk.existsSync(dir)) return rest.length ? path.win32.join(disk.realpathSync.native(dir), ...[...rest].reverse()) : disk.realpathSync.native(dir)
    } catch {
      // Unreadable: a link is followed below; anything else is climbed past.
    }
    // Not there by its own name (or not resolvable): a link, even one that leads nowhere yet, is followed; a write
    // through it lands there.
    if (local && disk.lstatSync && disk.readlinkSync) {
      let link = false
      try {
        link = disk.lstatSync(dir).isSymbolicLink()
      } catch {
        // Not there, or not to be looked at: no link we can see (Evani.app climbed past it too).
      }
      if (link && hops++ < MAX_HOPS) {
        let to: string | null = null
        try {
          to = path.win32.resolve(path.win32.dirname(dir), disk.readlinkSync(dir))
        } catch {
          if (strict) throw new UnplacedPathError(dir)
        }
        if (to) {
          dir = to.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '')
          continue
        }
      }
    }
    const up = path.win32.dirname(dir)
    if (up === dir) break
    rest.push(path.win32.basename(dir))
    dir = up
  }
  if (strict && hops > MAX_HOPS) throw new UnplacedPathError(abs)
  return abs
}

// realFile off the main thread: the same climb and the same answer, each look at the disk awaited.
// A share path (\\host\share\…) that doesn't answer takes Windows ~5–6 s per level to give up on; the
// synchronous realFile froze the whole app for that long (health logs, Nov 2026: 11–13 s key-guard stalls).
export interface AsyncDiskLike {
  exists(p: string): Promise<boolean>
  realpathNative(p: string): Promise<string>
  lstatLink?(p: string): Promise<boolean> // whether it is a link (throws when not there)
  readlink?(p: string): Promise<string>
}

const realpathNative = (p: string): Promise<string> =>
  new Promise((ok, fail) => fs.realpath.native(p, (e, r) => (e ? fail(e) : ok(r))))

export const asyncDisk: AsyncDiskLike = {
  // fs.existsSync's answer: false on any error.
  exists: (p) => fs.promises.access(p).then(() => true, () => false),
  realpathNative,
  lstatLink: (p) => fs.promises.lstat(p).then((s) => s.isSymbolicLink()),
  readlink: (p) => fs.promises.readlink(p)
}

export async function realFileAsync(file: string, disk: AsyncDiskLike = asyncDisk, strictWanted = false): Promise<string> {
  const abs = path.win32.resolve(file)
  const local = !/^[\\/]{2}/.test(abs)
  const strict = strictWanted && local
  const rest: string[] = []
  let dir = abs
  let hops = 0
  for (let i = 0; i < MAX_UP + MAX_HOPS; i++) {
    try {
      if (await disk.exists(dir)) return rest.length ? path.win32.join(await disk.realpathNative(dir), ...[...rest].reverse()) : await disk.realpathNative(dir)
    } catch {
      // Unreadable: a link is followed below; anything else is climbed past.
    }
    if (local && disk.lstatLink && disk.readlink) {
      let link = false
      try {
        link = await disk.lstatLink(dir)
      } catch {
        // Not there, or not to be looked at: no link we can see.
      }
      if (link && hops++ < MAX_HOPS) {
        let to: string | null = null
        try {
          to = path.win32.resolve(path.win32.dirname(dir), await disk.readlink(dir))
        } catch {
          if (strict) throw new UnplacedPathError(dir)
        }
        if (to) {
          dir = to.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '')
          continue
        }
      }
    }
    const up = path.win32.dirname(dir)
    if (up === dir) break
    rest.push(path.win32.basename(dir))
    dir = up
  }
  if (strict && hops > MAX_HOPS) throw new UnplacedPathError(abs)
  return abs
}

export function gitRootOf(file: string, disk: DiskLike = fs): string | null {
  let dir = path.win32.dirname(file)
  for (let i = 0; i < MAX_UP; i++) {
    try {
      if (disk.existsSync(path.win32.join(dir, '.git'))) return dir
    } catch {
      // Unreadable: keep climbing.
    }
    const up = path.win32.dirname(dir)
    if (up === dir) return null
    dir = up
  }
  return null
}

export type EditDecision =
  | { kind: 'none' } // not a file edit outside the project: nothing to do here
  | { kind: 'granted'; file: string; folder: string } // goes ahead with no card
  | { kind: 'ask'; file: string; offer: string | null } // the card, with this folder offered (or none)

export function decideEdit(
  tool: string,
  input: unknown,
  p: { projectPath: string; grants?: readonly string[]; ctx: GrantContext },
  disk: DiskLike = fs
): EditDecision {
  const target = editTargetOf(tool, input, p.projectPath)
  if (!target || !outsideProject(target, p.projectPath)) return { kind: 'none' }
  const file = realFile(target, disk)
  // Resolved into the project after all (a junction): not this card's business.
  if (!outsideProject(file, realFile(p.projectPath, disk))) return { kind: 'none' }
  const ctx = { ...p.ctx, projectPath: p.projectPath }
  // Both the path as written and its real path must be under the grant.
  const folder = grantFor(p.grants, file, ctx)
  if (folder && grantFor(p.grants, target, ctx)) return { kind: 'granted', file, folder }
  return { kind: 'ask', file, offer: offerFolder(file, { ...ctx, gitRoot: gitRootOf(file, disk) }) }
}
