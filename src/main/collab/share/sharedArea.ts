// The only way the sharing code touches the disk (design §4): two confined folders, handed to it at
// start.
//   files  the project's shared/ folder: what every peer sees and edits
//   state  this workspace's sharing data under the app's data folder: revision history, quarantine,
//          the group chat, the trust list and the workspace log
// Every path is checked (core/scan.ts checkSharedPath: no "..", no absolute or drive paths, no
// reserved names, no alternate data streams, nothing in .git), then walked one folder at a time: a
// link or junction anywhere on the way is refused, and the real path of what exists must still be
// inside the folder. So a peer's path (or a link someone put in shared/) can never reach the private
// folder, the private chat or anything else on this PC. There is no call here that takes a path
// from outside these two folders.
// tests/collabPrivacy.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { checkSharedPath } from '../core/scan'

// code: 'refused' a path that is never allowed (outside, a link, a bad name); 'missing' the folder itself is no longer
// on disk (a shared folder that was moved or removed); 'unchecked' its real place couldn't be read, so it is refused.
export type CollabPathCode = 'refused' | 'missing' | 'unchecked'

export class CollabPathError extends Error {
  readonly code: CollabPathCode
  constructor(why: string, code: CollabPathCode = 'refused') {
    super(`Refused: ${why}.`)
    this.name = 'CollabPathError'
    this.code = code
  }
}

export const isMissingFolder = (e: unknown): boolean => e instanceof CollabPathError && e.code === 'missing'

export interface ListedFile {
  path: string
  size: number
  mtimeMs: number
}

export interface ConfinedDir {
  readonly root: string
  read(rel: string): Buffer | null
  write(rel: string, data: Uint8Array | string): void
  remove(rel: string): void
  exists(rel: string): boolean
  list(o?: { skipTop?: readonly string[] }): { files: ListedFile[]; links: string[] }
  readJson<T>(rel: string, fallback: T): T
  writeJson(rel: string, value: unknown): void
  appendLine(rel: string, line: string): void
  // Big files a piece at a time (files on group chat messages: attachments.ts).
  size(rel: string): number | null
  readRange(rel: string, position: number, length: number): Buffer | null
  appendBytes(rel: string, data: Uint8Array): void
  rename(from: string, to: string): void
}

const TEMP_PREFIX = '.~collab-'

// recreate: the folder is this app's own (the sharing data under its data folder), so a write puts it back when it has
// gone (removed by hand or a clean-up while a workspace ran), at the same real place or not at all. A project's shared
// folder is never put back: a write there is refused as 'missing', and reads find nothing.
export function confinedDir(rootIn: string, o: { recreate?: boolean } = {}): ConfinedDir {
  fs.mkdirSync(rootIn, { recursive: true })
  const root = fs.realpathSync.native(rootIn)
  const inside = (p: string) => p === root || p.startsWith(root + path.sep)

  // The folder itself: still there as a real folder where it was checked at the start, gone, or replaced by a
  // link or junction (refused, never followed).
  function rootState(): 'there' | 'gone' | 'link' {
    let st: fs.Stats
    try {
      st = fs.lstatSync(root)
    } catch {
      return 'gone'
    }
    return st.isSymbolicLink() || !st.isDirectory() ? 'link' : 'there'
  }
  function checkRoot(): void {
    const r = rootState()
    if (r === 'link') throw new CollabPathError('the folder has been replaced by a link or a file')
    if (r === 'gone') throw new CollabPathError('the folder is no longer there', 'missing')
  }

  // Before a write: a folder that has gone is made again (recreate only), and must still really be where it was.
  function ensureRoot(): void {
    const r = rootState()
    if (r === 'there') return
    if (r === 'link') throw new CollabPathError('the folder has been replaced by a link or a file')
    if (!o.recreate) throw new CollabPathError('the folder is no longer there', 'missing')
    try {
      fs.mkdirSync(root, { recursive: true })
    } catch {
      throw new CollabPathError('the folder is no longer there and couldn’t be made again', 'missing')
    }
    let real: string
    try {
      real = fs.realpathSync.native(root)
    } catch {
      throw new CollabPathError('the path can’t be checked', 'unchecked')
    }
    if (real !== root || fs.lstatSync(root).isSymbolicLink()) throw new CollabPathError('the folder came back somewhere else', 'refused')
  }

  // For reads: a folder that has gone holds nothing (null), while a refused path still throws.
  function resolveForRead(rel: string): string | null {
    try {
      return resolve(rel)
    } catch (e) {
      if (isMissingFolder(e)) return null
      throw e
    }
  }

  // The full path for a checked relative path. Links and junctions anywhere on the way are refused.
  function resolve(rel: string): string {
    const c = checkSharedPath(rel)
    if (!c.ok) throw new CollabPathError(c.why)
    const parts = c.path.split('/')
    let cur = root
    for (let i = 0; i < parts.length; i++) {
      cur = path.join(cur, parts[i])
      let st: fs.Stats | null = null
      try {
        st = fs.lstatSync(cur)
      } catch {
        break // the rest doesn't exist yet
      }
      if (st.isSymbolicLink()) throw new CollabPathError('links and junctions are never followed')
      if (i < parts.length - 1 && !st.isDirectory()) throw new CollabPathError('a file is in the way of that folder')
    }
    const full = path.join(root, ...parts)
    // The folder itself has gone: nothing in it can be proven, and there is nothing to read.
    checkRoot()
    // Second guard: the real place of the deepest part that exists must be inside the folder.
    let probe = full
    while (!fs.existsSync(probe) && probe.length > root.length) probe = path.dirname(probe)
    let real: string
    try {
      real = fs.realpathSync.native(probe)
    } catch {
      throw new CollabPathError('the path can’t be checked', 'unchecked')
    }
    if (!inside(real)) throw new CollabPathError('path escapes the shared folder')
    return full
  }

  function mkdirs(full: string): void {
    const rel = path.relative(root, path.dirname(full))
    if (!rel) return
    let cur = root
    for (const part of rel.split(path.sep)) {
      cur = path.join(cur, part)
      try {
        const st = fs.lstatSync(cur)
        if (st.isSymbolicLink() || !st.isDirectory()) throw new CollabPathError('a link or file is in the way of that folder')
      } catch (e) {
        if (e instanceof CollabPathError) throw e
        fs.mkdirSync(cur)
      }
    }
  }

  const dir: ConfinedDir = {
    root,
    read(rel) {
      const full = resolveForRead(rel)
      if (!full) return null
      try {
        const st = fs.lstatSync(full)
        if (!st.isFile()) return null
        return fs.readFileSync(full)
      } catch {
        return null
      }
    },
    write(rel, data) {
      ensureRoot()
      const full = resolve(rel)
      mkdirs(full)
      try {
        if (fs.lstatSync(full).isSymbolicLink()) throw new CollabPathError('links and junctions are never followed')
      } catch (e) {
        if (e instanceof CollabPathError) throw e
      }
      const tmp = path.join(path.dirname(full), `${TEMP_PREFIX}${crypto.randomBytes(6).toString('hex')}.tmp`)
      fs.writeFileSync(tmp, data)
      try {
        fs.renameSync(tmp, full)
      } catch (e) {
        try {
          fs.rmSync(tmp, { force: true })
        } catch {
          /* gone */
        }
        throw e
      }
    },
    remove(rel) {
      const full = resolveForRead(rel)
      if (!full) return
      try {
        if (fs.lstatSync(full).isFile()) fs.rmSync(full, { force: true })
      } catch {
        /* not there */
      }
    },
    exists(rel) {
      try {
        return fs.lstatSync(resolve(rel)).isFile()
      } catch {
        return false
      }
    },
    // Every plain file, by its shared path. Links found on the way are listed (never followed), so
    // they can be reported; the .git folder and our own temp files are left out.
    list(o = {}) {
      const files: ListedFile[] = []
      const links: string[] = []
      const walk = (abs: string, rel: string, depth: number) => {
        if (depth > 24) return
        let entries: fs.Dirent[]
        try {
          entries = fs.readdirSync(abs, { withFileTypes: true })
        } catch {
          return
        }
        for (const e of entries) {
          const r = rel ? `${rel}/${e.name}` : e.name
          if (!rel && (e.name === '.git' || o.skipTop?.includes(e.name))) continue
          if (e.name.startsWith(TEMP_PREFIX)) continue
          const full = path.join(abs, e.name)
          let st: fs.Stats
          try {
            st = fs.lstatSync(full)
          } catch {
            continue
          }
          if (st.isSymbolicLink()) links.push(r)
          else if (st.isDirectory()) walk(full, r, depth + 1)
          else if (st.isFile()) files.push({ path: r, size: st.size, mtimeMs: st.mtimeMs })
        }
      }
      walk(root, '', 0)
      files.sort((a, b) => a.path.localeCompare(b.path))
      return { files, links }
    },
    readJson(rel, fallback) {
      const b = dir.read(rel)
      if (!b) return fallback
      try {
        return JSON.parse(b.toString('utf8'))
      } catch {
        return fallback
      }
    },
    writeJson(rel, value) {
      dir.write(rel, JSON.stringify(value))
    },
    appendLine(rel, line) {
      ensureRoot()
      const full = resolve(rel)
      mkdirs(full)
      fs.appendFileSync(full, line.replace(/\n/g, ' ') + '\n')
    },
    size(rel) {
      try {
        const st = fs.lstatSync(resolve(rel))
        return st.isFile() ? st.size : null
      } catch {
        return null
      }
    },
    readRange(rel, position, length) {
      const full = resolveForRead(rel)
      if (!full) return null
      let fd: number | null = null
      try {
        if (!fs.lstatSync(full).isFile()) return null
        fd = fs.openSync(full, 'r')
        const buf = Buffer.alloc(length)
        const n = fs.readSync(fd, buf, 0, length, position)
        return buf.subarray(0, n)
      } catch {
        return null
      } finally {
        if (fd !== null) fs.closeSync(fd)
      }
    },
    appendBytes(rel, data) {
      ensureRoot()
      const full = resolve(rel)
      mkdirs(full)
      fs.appendFileSync(full, data)
    },
    rename(from, to) {
      ensureRoot()
      const a = resolve(from)
      const b = resolve(to)
      mkdirs(b)
      fs.renameSync(a, b)
    }
  }
  return dir
}

export interface SharedArea {
  files: ConfinedDir // <project>/shared
  state: ConfinedDir // <app data>/collab/share/<workspace>
}

export function openSharedArea(o: { sharedDir: string; stateDir: string }): SharedArea {
  const files = confinedDir(o.sharedDir)
  const state = confinedDir(o.stateDir, { recreate: true }) // this app's own data: put back if it goes
  const overlap = (a: string, b: string) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep)
  if (overlap(files.root, state.root)) throw new CollabPathError('the shared folder and the sharing data must be apart')
  return { files, state }
}
