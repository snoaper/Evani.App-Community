// Disk clean-up's containment (no Electron): the only folders it may ever clean, and the one check every scan and
// delete goes through before it acts on a path.
//
// Allowed roots, and nothing else:
//   - every registered project's folder;
//   - the working copies git itself lists for a registered project (`<project>/.git/worktrees`), wherever they are:
//     git's own record in the project's folder is what makes them part of that project;
//   - Evani.App's own work folder (scripts/devWork.mjs devWorkBase: `%LOCALAPPDATA%\Evani.App-dev`, REPO-04);
//   - the app's data folder.
// A drive's or the file system's top is never a root, whatever was registered.
//
// The check (containRefusal) compares real locations, not spellings: the path must be a full path with no `..`
// part, and the real path of what it names (links, junctions and drive aliases followed to where they really lead;
// for something not there yet, the real path of the deepest folder that is, plus the rest) must sit inside one
// root's real path. So `..`, a symlink or a junction that leads outside is refused, and a folder reached through
// an aliased drive letter is the same folder as under its real one.
//
// The path rules and the file system are passed in (ContainDeps), so the same code is tested with Windows-style and
// macOS-style paths on any machine (tests/diskContain.test.mjs). Anything outside is only ever listed ("Saved
// outside Evani.App's folders"), never removed. Rule: the Evani Bible's SAFE-25.

import fs from 'node:fs'
import nodePath from 'node:path'

export interface PathApi {
  sep: string
  resolve: (...parts: string[]) => string
  relative: (from: string, to: string) => string
  isAbsolute: (p: string) => boolean
  dirname: (p: string) => string
  basename: (p: string) => string
  join: (...parts: string[]) => string
  parse: (p: string) => { root: string }
}

export interface ContainDeps {
  path?: PathApi // path.win32 or path.posix (default: this system's)
  realpath?: (p: string) => string // the real location of something that is there; throws when it is not
  foldCase?: boolean // names differ only by case are the same (default: Windows-style paths)
}

const real = (p: string): string => fs.realpathSync.native(p)

function api(d: ContainDeps): { P: PathApi; realpath: (p: string) => string; fold: (s: string) => string } {
  const P = d.path ?? nodePath
  const foldCase = d.foldCase ?? P.sep === '\\'
  return { P, realpath: d.realpath ?? real, fold: (s) => (foldCase ? s.toLowerCase() : s) }
}

// Does a path, as written, climb with `..`? (Refused outright: nothing Evani.App makes is ever named that way.)
export function climbs(p: string, d: ContainDeps = {}): boolean {
  const { P } = api(d)
  return String(p ?? '')
    .split(P.sep === '\\' ? /[\\/]+/ : /\/+/)
    .some((part) => part === '..')
}

// The real location of a path that may not be there yet: the real path of its deepest existing ancestor, plus the
// rest as written. Null when nothing on the way can be read.
export function realOf(abs: string, d: ContainDeps = {}): string | null {
  const { P, realpath } = api(d)
  const rest: string[] = []
  let cur = P.resolve(abs)
  for (let i = 0; i < 256; i++) {
    try {
      const base = realpath(cur)
      return rest.length ? P.join(base, ...rest.reverse()) : base
    } catch {
      const up = P.dirname(cur)
      if (up === cur) return null
      rest.push(P.basename(cur))
      cur = up
    }
  }
  return null
}

const isTop = (p: string, P: PathApi): boolean => P.parse(p).root === p || P.dirname(p) === p

// Is `child` inside `parent` (both real paths)? `self`: the folder itself counts too.
export function within(parent: string, child: string, d: ContainDeps = {}, self = false): boolean {
  const { P, fold } = api(d)
  const rel = P.relative(fold(parent), fold(child))
  if (rel === '') return self
  return !rel.startsWith('..') && !P.isAbsolute(rel)
}

export interface RootsInput {
  projects: readonly string[] // every registered project's folder
  worktrees?: readonly string[] // the working copies git lists for them
  workBase?: string | null // Evani.App's own work folder (devWorkBase)
  dataDir?: string | null // the app's data folder
}

// The folders Disk clean-up may clean, as real paths, each once. One that isn't there, can't be read or is a
// drive's top is left out.
export function allowedRoots(i: RootsInput, d: ContainDeps = {}): string[] {
  const { P, realpath, fold } = api(d)
  const out = new Map<string, string>()
  for (const raw of [...i.projects, ...(i.worktrees ?? []), i.workBase, i.dataDir]) {
    if (!raw || !P.isAbsolute(raw)) continue
    let r: string
    try {
      r = realpath(P.resolve(raw))
    } catch {
      continue
    }
    if (isTop(r, P)) continue
    if (!out.has(fold(r))) out.set(fold(r), r)
  }
  return [...out.values()]
}

// The two places a running Evani.App looks at besides the projects: its own work folder and the system temp folder
// (whose own-named leftovers are listed, never removed). A hidden test instance never looks at this PC's real ones:
// only the ones its check names (EVANI_DEV_WORK, EVANI_DISK_TEMP), else none. So no test run can list, size or clean
// anything in the owner's real work folder or temp folder.
export function ownPlaces(o: { headless: boolean; env: Record<string, string | undefined>; workBase: () => string; tmpdir: () => string }): { workBase: string | null; tempDir: string | null } {
  if (!o.headless) return { workBase: o.workBase(), tempDir: o.tmpdir() }
  return { workBase: o.env.EVANI_DEV_WORK ? o.workBase() : null, tempDir: o.env.EVANI_DISK_TEMP || null }
}

export const NOT_FULL_PATH = 'Not a full path'
export const CLIMBS_WHY = 'Its path climbs out with “..”'
export const LINK_OUT_WHY = 'Reached through a link that leads outside the folders Evani.App may clean'
export const OUTSIDE_ROOTS_WHY = 'Outside the folders Evani.App may clean'

// Why Disk clean-up may not act on this path, or null when it is inside one of the allowed roots.
// `roots`: from allowedRoots (real paths). `self`: a root itself is fine too (looking at it; never for a delete).
export function containRefusal(target: string, roots: readonly string[], d: ContainDeps = {}, o: { self?: boolean } = {}): string | null {
  const { P, fold } = api(d)
  const raw = String(target ?? '')
  if (!raw || !P.isAbsolute(raw)) return NOT_FULL_PATH
  if (climbs(raw, d)) return CLIMBS_WHY
  const abs = P.resolve(raw)
  const at = realOf(abs, d)
  if (!at) return 'Can’t be read'
  for (const root of roots) {
    if (isTop(root, P)) continue
    if (within(root, at, d, !!o.self)) return null
  }
  return fold(at) !== fold(abs) && roots.some((root) => within(root, abs, d, true)) ? LINK_OUT_WHY : OUTSIDE_ROOTS_WHY
}

// The paths of `targets` that are outside every root, with why (for the "saved outside" list).
export function outsideOf(targets: readonly string[], roots: readonly string[], d: ContainDeps = {}): { path: string; why: string }[] {
  const out: { path: string; why: string }[] = []
  for (const t of targets) {
    const why = containRefusal(t, roots, d, { self: true })
    if (why) out.push({ path: t, why })
  }
  return out
}
