// Move a project's old loose folders into `.evani/` (no Electron). Before the single `.evani/`
// folder, every agent made `.evani-tmp-<name>` and `.evani-shot-<name>` at a project's top level;
// this moves each one to `.evani/tmp/<name>` or `.evani/shots/<name>`. Layout and names:
// src/shared/evaniDir.ts. It runs inside the disk clean-up sweep (diskCleanCore.ts sweepShots).
// Tests: tests/evaniDir.test.mjs (temp folders only).
//
// Rules, in this order, for every folder:
//   - only the app's own folders: a real folder directly under the project, named exactly
//     `.evani-tmp-<name>` or `.evani-shot-<name>` (LEGACY_FOLDER); never a link, never a file,
//     never anything else (`.evani-build-*`, `.evani-keep-*`, `.vibedeck`, ...);
//   - never a folder git tracks (the index or the last commit), and if git is there but can't be
//     read, nothing moves this time;
//   - not one a running program names, and not one touched in the last few minutes (a worker may
//     be using it right now): both just wait for the next sweep;
//   - a plain rename, never a copy and delete. A rename a program refuses (a locked folder on
//     Windows: EBUSY, EPERM, EACCES) or that can't be done in one step (EXDEV) leaves the folder
//     where it is, to be tried again next time;
//   - if the target name exists, a number is added (`name-2`); nothing is overwritten.

import fs from 'node:fs'
import path from 'node:path'
import { EVANI_DIR, EVANI_SUBDIR, legacyFolderOf } from '../shared/evaniDir'
import { ensureEvaniRoot } from './evaniDirCore'
import { inUse, listRunning, readGitFacts, type GitFacts } from './diskScanCore'

export interface MoveDeps {
  // null: not a git repository. Throws: it is one, but git couldn't be read (nothing moves).
  git?: (root: string) => Promise<GitFacts | null>
  // What running programs name (program paths and command lines), or null when it couldn't be read.
  running?: () => Promise<string[] | null>
  now?: () => number
  idleMs?: number // a folder changed more recently than this waits (default 10 minutes)
  log?: (line: string) => void
}

export interface MoveResult {
  moved: { from: string; to: string }[] // project-relative, with /
  skipped: { name: string; why: string }[]
}

export const MOVE_IDLE_MS = 10 * 60_000

const slash = (p: string): string => p.replace(/\\/g, '/')

// The newest change of the folder itself and of what is directly in it (cheap; capped).
async function newestTouch(abs: string): Promise<number> {
  let newest = (await fs.promises.lstat(abs)).mtimeMs
  let names: string[] = []
  try {
    names = (await fs.promises.readdir(abs)).slice(0, 200)
  } catch {
    return newest
  }
  for (const n of names) {
    try {
      newest = Math.max(newest, (await fs.promises.lstat(path.join(abs, n))).mtimeMs)
    } catch {
      // Gone meanwhile.
    }
  }
  return newest
}

async function exists(abs: string): Promise<boolean> {
  try {
    await fs.promises.lstat(abs)
    return true
  } catch {
    return false
  }
}

// The first free name: `name`, then `name-2`, `name-3`...
async function freeName(parent: string, label: string): Promise<string> {
  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? label : `${label}-${n}`
    if (!(await exists(path.join(parent, name)))) return name
  }
  throw new Error('no free name')
}

const RETRY_LATER = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EEXIST', 'EXDEV', 'EMFILE'])

export async function moveLegacyFolders(projectRoot: string, o: MoveDeps = {}): Promise<MoveResult> {
  const result: MoveResult = { moved: [], skipped: [] }
  const skip = (name: string, why: string) => {
    result.skipped.push({ name, why })
    o.log?.(`evani folder: left ${name} where it is (${why}); will try again next time`)
  }

  let realRoot: string
  let entries: fs.Dirent[]
  try {
    realRoot = await fs.promises.realpath(projectRoot)
    entries = await fs.promises.readdir(realRoot, { withFileTypes: true })
  } catch {
    return result
  }
  const candidates = entries.filter((e) => legacyFolderOf(e.name))
  if (!candidates.length) return result

  let git: GitFacts | null
  try {
    git = await (o.git ?? readGitFacts)(realRoot)
  } catch {
    for (const e of candidates) skip(e.name, 'git couldn’t be read')
    return result
  }
  const running = await (o.running ?? listRunning)().catch(() => null)
  const now = (o.now ?? Date.now)()
  const idleMs = o.idleMs ?? MOVE_IDLE_MS
  let ready = false

  for (const e of candidates.sort((a, b) => a.name.localeCompare(b.name))) {
    const parsed = legacyFolderOf(e.name)!
    const from = path.join(realRoot, e.name)
    try {
      const st = await fs.promises.lstat(from)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        skip(e.name, 'not a plain folder')
        continue
      }
      if (git && (git.tracked.has(e.name) || git.trackedDirs.has(e.name))) {
        skip(e.name, 'saved in git')
        continue
      }
      if (!running) {
        skip(e.name, 'couldn’t check which programs are running')
        continue
      }
      if (inUse(from, running)) {
        skip(e.name, 'a running program uses it')
        continue
      }
      if (now - (await newestTouch(from)) < idleMs) {
        skip(e.name, 'changed in the last few minutes')
        continue
      }
      if (!ready) {
        ensureEvaniRoot(realRoot)
        ready = true
      }
      const parent = path.join(realRoot, EVANI_DIR, EVANI_SUBDIR[parsed.kind])
      await fs.promises.mkdir(parent, { recursive: true })
      const name = await freeName(parent, parsed.label)
      const to = path.join(parent, name)
      await fs.promises.rename(from, to)
      const rel = { from: e.name, to: slash(path.relative(realRoot, to)) }
      result.moved.push(rel)
      o.log?.(`evani folder: moved ${rel.from} to ${rel.to}`)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? 'error'
      if (code === 'ENOENT') continue // gone meanwhile
      skip(e.name, RETRY_LATER.has(code) ? `locked or in use (${code})` : `${code}: ${(err as Error).message}`)
    }
  }
  return result
}
