// Disk clean-up: the places a project's jobs write to outside its folder (another drive, a build
// folder elsewhere), and its older versions ("Archived Versions"), without Electron. The rules are
// in src/shared/diskVersions.ts; diskAllCore.ts calls this while it checks; diskCleanCore.ts deletes
// through deleteVersions after a confirm (Manual review) or by itself (Automatic).
//
// A project's places, from what it says itself, never by searching whole drives:
//   - links (junctions, symlinks) at the top of its folder, its copies and its worktrees;
//   - Cargo's build folder setting (`.cargo/config.toml`: build.target-dir, env CARGO_TARGET_DIR);
//   - its jobs' history: the folders its tool calls set as a build, temp or output folder, made, copied
//     into or wrote a file in (Claude Code's transcripts for the project, its copies and worktrees),
//     read a little at a time and remembered (userData/disk-places.json), so a later check reads only
//     what's new and a place stays known after its history is gone.
// A place is the folder at the top of its drive (E:\evani-b5-p1). One project owns each place: the
// one that links to it or names it in its build settings, else the one whose jobs wrote there most,
// so no place is counted twice. Places holding projects, the system's folders and names that may hold
// keys are never places.
//
// Safety for every older version it would delete (deleteVersions), checked again at that moment:
// listed reclaimable in the confirmed preview; inside the folder it was found in, which is never a
// drive's root; never a link and no link on the way (realpath); never holding a .git; a build still
// marked as a rebuildable cache (CACHEDIR.TAG); nothing a running program names; the newer versions
// it was kept behind still there; nothing written into it since the check; inside the project folder,
// also never protected, never in git and only what git ignores. Tests: tests/diskVersions.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import {
  ARCHIVE_KEEP,
  CACHE_TAG,
  NEVER_PLACE,
  archiveKeepers,
  lineagesOf,
  placeRootOf,
  writtenPaths
} from '../shared/diskVersions'
import { OUTSIDE_WHY, PROTECTED_DIRS, legacyClassOf, neverByName, protectedReason, reclaimable, tagOf, type DeleteResult, type DiskItem, type DiskScan } from '../shared/diskRetention'
import { containRefusal } from './diskContainCore'
import { forgetMade, madeFor, readMade } from '../../scripts/fileRecord.mjs'
import { managedColumnCache } from './diskCacheProof'
import { EVANI_DIR } from '../shared/evaniDir'
import { sizeKey, type DirSize } from './diskFastScanCore'
import {
  IN_USE_WHY,
  JOBS_EARLY_WHY,
  JOBS_UNREAD_WHY,
  JOB_AROUND_LEFT_WHY,
  JOB_AROUND_NOTED_WHY,
  JOB_AROUND_WHY,
  JOB_HELD_WHY,
  JOB_LEFT_WHY,
  JOB_UNKNOWN_WHY,
  readGitFacts,
  removalLeft,
  removalCacheProof,
  removeIdleCargo,
  removeNoFollow,
  type GitFacts
} from './diskScanCore'
import { fileStep, started, stopped, watched, type RemoveHooks } from './diskRemoveHooks'
import { NOT_NOTED_WHY } from '../shared/diskRemoved'
import { CARGO_HELD_DAYS, CARGO_SIGNATURE, CARGO_WHY, cargoBuildKind, cargoBusy } from './diskBuildCore'
import type { RemovalNotes } from './diskRemovedCore'

const DAY_MS = 86_400_000
const isWin = process.platform === 'win32'
const sep = isWin ? '\\' : '/'
const under = (childKey: string, parentKey: string): boolean => childKey.startsWith(parentKey.endsWith(sep) ? parentKey : parentKey + sep)
const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r))

async function isRealDir(abs: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(abs)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

// ---- The places record ----

export interface PlaceInfo {
  path: string
  by: Record<string, number> // project id -> how many times its jobs wrote there
  strong?: Record<string, string> // project id -> a link or build setting naming it (how, in plain words)
  first: number
  last: number
}

interface PlacesStore {
  transcripts: Record<string, { size: number; read: number }>
  places: Record<string, PlaceInfo>
}

export interface PlacesDeps {
  file: string // userData/disk-places.json
  now: () => number
  // The folders where Claude Code keeps the transcripts of sessions started in `folder` (one per account).
  transcriptDirs?: (folder: string) => string[]
  maxAgeDays?: number // transcripts older than this are not read the first time (default 60)
  log?: (line: string) => void
  // The place a written path belongs to (default: the folder at the top of its drive,
  // shared/diskVersions.ts placeRootOf). Tests use folders in a temp folder instead of drives.
  rootOf?: PlaceRootOf
}

export type PlaceRootOf = (p: string, blocked: (key: string) => boolean) => string | null

const READ_CHUNK = 4 * 1024 * 1024
const TOOL_USE = Buffer.from('"tool_use"') // a tool call's line, as Claude Code writes it ("type":"tool_use")
// A line worth parsing names a drive: E:\\ or E:/ (as JSON writes it), or Git Bash's /e/ after a
// space, quote, = or > (shared/diskVersions.ts fromGitBashText reads that as E:/).
const DRIVE_IN_LINE = /[A-Za-z]:(?:\\\\|\/)|[\s"'=>]\/[A-Za-z]\//

export function createPlaces(d: PlacesDeps) {
  let store: PlacesStore = { transcripts: {}, places: {} }
  try {
    const raw = JSON.parse(fs.readFileSync(d.file, 'utf8'))
    if (raw && typeof raw.places === 'object' && typeof raw.transcripts === 'object') store = raw
  } catch {
    // Never checked, or unreadable: start empty.
  }
  let dirty = false
  const vote = (root: string, projectId: string, n = 1) => {
    const k = sizeKey(root)
    const p = (store.places[k] ??= { path: root, by: {}, first: d.now(), last: d.now() })
    p.by[projectId] = (p.by[projectId] ?? 0) + n
    p.last = d.now()
    dirty = true
  }

  // One transcript from where the last read stopped, until `deadline`. Only complete lines are read.
  // True when it was read to its end (or needn't be).
  async function readTranscript(file: string, projectId: string, blocked: (key: string) => boolean, deadline: number): Promise<boolean> {
    let st: fs.Stats
    try {
      st = await fs.promises.stat(file)
    } catch {
      return true
    }
    const key = sizeKey(file)
    const seen = store.transcripts[key]
    let read = seen && seen.read <= st.size && seen.size <= st.size ? seen.read : 0
    if (!seen && d.now() - st.mtimeMs > (d.maxAgeDays ?? 60) * 86_400_000) {
      store.transcripts[key] = { size: st.size, read: st.size } // too old to matter: skip it for good
      dirty = true
      return true
    }
    if (read >= st.size) return true
    // The lines with a tool call in `region` (whole lines): found by a byte search, so only those
    // lines are ever decoded (most of a transcript is answers and tool results).
    const scan = (region: Buffer): void => {
      let at = 0
      while ((at = region.indexOf(TOOL_USE, at)) >= 0) {
        const start = region.lastIndexOf(0x0a, at) + 1 // 0 when it's the first line
        let stop = region.indexOf(0x0a, at)
        if (stop < 0) stop = region.length
        at = stop + 1
        const line = region.toString('utf8', start, stop)
        if (!DRIVE_IN_LINE.test(line)) continue
        let j: any
        try {
          j = JSON.parse(line)
        } catch {
          continue
        }
        const content = j?.message?.content
        if (!Array.isArray(content)) continue
        for (const b of content) {
          if (b?.type !== 'tool_use') continue
          for (const w of writtenPaths(String(b.name ?? ''), b.input)) {
            const root = (d.rootOf ?? placeRootOf)(w, blocked)
            if (root) vote(root, projectId)
          }
        }
      }
    }
    const fh = await fs.promises.open(file, 'r')
    try {
      const buf = Buffer.alloc(READ_CHUNK)
      let carry: Buffer = Buffer.alloc(0)
      while (read < st.size && Date.now() < deadline) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(READ_CHUNK, st.size - read), read)
        if (!bytesRead) break
        read += bytesRead
        const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead)
        const end = data.lastIndexOf(0x0a)
        if (end < 0) {
          // One line longer than a chunk: keep going with it (a huge tool result, never a tool call).
          carry = data.length > 64 * READ_CHUNK ? Buffer.alloc(0) : Buffer.from(data) // a copy: buf is reused
          continue
        }
        scan(data.subarray(0, end))
        carry = Buffer.from(data.subarray(end + 1))
        await yieldNow()
      }
      // What's left in carry is an unfinished line: read it again next time.
      store.transcripts[key] = { size: st.size, read: read - carry.length }
      dirty = true
      return read >= st.size
    } finally {
      await fh.close()
    }
  }

  const api = {
    // Learn from a project's jobs: the transcripts of sessions started in its folder, its copies and
    // its worktrees, newest first, until `deadline`. True when all of it has been read.
    async learn(projectId: string, folders: readonly string[], blocked: (key: string) => boolean, deadline: number): Promise<boolean> {
      if (!d.transcriptDirs) return true
      const files: { file: string; mtime: number }[] = []
      for (const folder of folders) {
        for (const dir of d.transcriptDirs(folder)) {
          let names: string[] = []
          try {
            names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith('.jsonl'))
          } catch {
            continue
          }
          for (const n of names) {
            try {
              files.push({ file: path.join(dir, n), mtime: (await fs.promises.stat(path.join(dir, n))).mtimeMs })
            } catch {
              // Gone meanwhile.
            }
          }
        }
      }
      files.sort((a, b) => b.mtime - a.mtime)
      let all = true
      for (const f of files) {
        if (Date.now() >= deadline) return false
        try {
          if (!(await readTranscript(f.file, projectId, blocked, deadline))) all = false
        } catch (e) {
          d.log?.(`disk clean-up: couldn't read ${f.file} (${(e as Error).message})`)
        }
      }
      return all
    },

    // Nothing read yet (the first check after installing): it may take longer, once.
    isNew(): boolean {
      return Object.keys(store.transcripts).length === 0
    },

    // A link or build setting of this project names the place (claimed again on every check).
    claim(projectId: string, root: string, how: string): void {
      const k = sizeKey(root)
      const p = (store.places[k] ??= { path: root, by: {}, first: d.now(), last: d.now() })
      p.strong = { ...(p.strong ?? {}), [projectId]: how }
      p.last = d.now()
      dirty = true
    },

    // Which project a place belongs to: one with a link or build setting naming it, else the one
    // whose jobs wrote there most (ties: the smaller id, so it never flips between checks).
    owner(key: string): string | null {
      const p = store.places[key]
      if (!p) return null
      const strong = Object.keys(p.strong ?? {}).sort()
      const pick = (ids: string[]) => ids.sort((a, b) => (p.by[b] ?? 0) - (p.by[a] ?? 0) || (a < b ? -1 : 1))[0] ?? null
      if (strong.length) return pick(strong)
      return pick(Object.keys(p.by).filter((id) => p.by[id] > 0))
    },

    // The places one project owns, with how they were found.
    placesOf(projectId: string, blocked: (key: string) => boolean): { path: string; how: string }[] {
      const out: { path: string; how: string }[] = []
      for (const [k, p] of Object.entries(store.places)) {
        if (blocked(k) || api.owner(k) !== projectId) continue
        const how = p.strong?.[projectId] ?? `its jobs wrote there ${p.by[projectId] === 1 ? 'once' : `${p.by[projectId]} times`}`
        out.push({ path: p.path, how })
      }
      return out.sort((a, b) => (a.path < b.path ? -1 : 1))
    },

    save(): void {
      if (!dirty) return
      try {
        fs.mkdirSync(path.dirname(d.file), { recursive: true })
        const tmp = `${d.file}.tmp`
        fs.writeFileSync(tmp, JSON.stringify(store))
        fs.renameSync(tmp, d.file)
        dirty = false
      } catch (e) {
        d.log?.(`disk clean-up: couldn't keep the places record (${(e as Error).message})`)
      }
    }
  }
  return api
}

export type Places = ReturnType<typeof createPlaces>

// A fair slice of the reading time left (until `end`): each of the `left` projects still to go gets
// the same, so one with a long job history can't use it all, and time one doesn't need goes to the
// ones after it.
export const fairDeadline = (end: number, now: number, left: number): number => now + Math.max(0, end - now) / Math.max(1, left)

// ---- Links and build settings ----

const CARGO_TARGET = /^\s*target-dir\s*=\s*["']([^"'\n]+)["']/m
const CARGO_ENV = /^\s*CARGO_TARGET_DIR\s*=\s*(?:\{[^}\n]*?value\s*=\s*)?["']([^"'\n]+)["']/m

// The places a project's folders point to by themselves: links at their top, and Cargo's build folder.
export async function namedPlaces(folders: readonly string[], blocked: (key: string) => boolean, rootOf: PlaceRootOf = placeRootOf): Promise<{ root: string; how: string }[]> {
  const out: { root: string; how: string }[] = []
  for (const folder of folders) {
    let entries: fs.Dirent[] = []
    try {
      entries = await fs.promises.readdir(folder, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (!e.isSymbolicLink()) continue
      let target = ''
      try {
        target = path.resolve(folder, await fs.promises.readlink(path.join(folder, e.name)))
      } catch {
        continue
      }
      const root = rootOf(target, blocked)
      if (root) out.push({ root, how: `${path.basename(folder)}\\${e.name} links there` })
    }
    for (const name of ['config.toml', 'config']) {
      let text = ''
      try {
        text = await fs.promises.readFile(path.join(folder, '.cargo', name), 'utf8')
      } catch {
        continue
      }
      for (const re of [CARGO_TARGET, CARGO_ENV]) {
        const m = re.exec(text)
        if (!m) continue
        const root = rootOf(path.resolve(folder, m[1]), blocked)
        if (root) out.push({ root, how: 'its build settings put builds there' })
      }
    }
  }
  return out
}

// ---- Finding older versions ----

export interface VersionCandidate {
  abs: string
  name: string
  isDir: boolean
  place: string // the folder it was found in (the project folder, a copy, a worktree or a place)
  inside: boolean // in the project folder (its id is then its path from there)
  rel?: string
  lineage: string
  build: boolean // a rebuildable build cache (its CACHEDIR.TAG read: hasCacheTag)
  cargo?: boolean // a build cache proven to be Cargo's own output and nothing else (may go by itself)
  evani?: boolean // one of Evani.commons' Cargo build folders in the project's own `.evani/worktrees` (evaniBuildAt)
  project?: boolean // the project's own Cargo build folder (`target`, `target-*`: projectBuildOf), its own lineage
  base?: boolean // the unmarked name next to word-marked ones (`data` beside `data-old`): the current one, always kept
  nums: number[] | null
  newest: number // the newest change near its top (its folder, children and grandchildren)
  bytes?: number // a file's size
}

const SHALLOW_CAP = 4000

// The newest change in a folder's top two levels (a build writes there every time), or a file's.
export async function shallowNewest(abs: string, depth = 2): Promise<number> {
  let newest = 0
  let left = SHALLOW_CAP
  const visit = async (p: string, level: number): Promise<void> => {
    let st: fs.Stats
    try {
      st = await fs.promises.lstat(p)
    } catch {
      return
    }
    if (st.mtimeMs > newest) newest = st.mtimeMs
    if (!st.isDirectory() || st.isSymbolicLink() || level >= depth || left <= 0) return
    let names: string[] = []
    try {
      names = await fs.promises.readdir(p)
    } catch {
      return
    }
    for (const n of names) {
      if (--left <= 0) break
      await visit(path.join(p, n), level + 1)
    }
  }
  await visit(abs, 0)
  return newest
}

// A running program names this path (or something in it). Unlike a plain "contains", a longer name
// that starts the same never counts: a program using `horse-v2` doesn't hold `horse`.
export function heldBy(abs: string, running: readonly string[]): boolean {
  const p = abs.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '')
  for (const raw of running) {
    const line = raw.replace(/\\/g, '/').toLowerCase()
    for (let i = line.indexOf(p); i >= 0; i = line.indexOf(p, i + 1)) {
      if (!/[a-z0-9_.-]/i.test(line.charAt(i + p.length))) return true
    }
  }
  return false
}

// A folder its build tool marked a rebuildable cache: its CACHEDIR.TAG is read, never trusted by its name alone (the
// safety review of 21 Nov 2026, M2): a real file, small, whose first line is the standard signature. Removal BY ITSELF
// needs more: Cargo's own proof (diskBuildCore.ts cargoBuildKind, 'cargo'); any other tagged folder waits for a tick.
export function hasCacheTag(dir: string): boolean {
  try {
    const f = path.join(dir, CACHE_TAG)
    const st = fs.lstatSync(f)
    if (!st.isFile() || st.size > 4096) return false
    return fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)[0].trim() === CARGO_SIGNATURE
  } catch {
    return false
  }
}
// Is it Cargo's own build output and nothing else (the proof by-itself removal needs)?
const cargoOnly = (dir: string): boolean => cargoBuildKind(dir) === 'cargo'
// Evani.commons' build folders: the project's own `.evani/worktrees`, where its jobs build (item 1 above findVersions).
export const evaniBuildsDir = (realRoot: string): string => path.join(realRoot, EVANI_DIR, 'worktrees')
// Is this a direct entry of the project's `.evani/worktrees` (the only place in `.evani` an older build may go from)?
export const evaniBuildAt = (realRoot: string, abs: string): boolean =>
  sizeKey(path.dirname(abs)) === sizeKey(evaniBuildsDir(realRoot)) && /^target-col\d+(?:-[a-z0-9_]+)*$/i.test(path.basename(abs))
// The column a commons job works on, from its folder's name (`as-col87-turf-…`, `commons-col151-…`, `target-col87-native`).
const COL_MARK = /(?:^|-)col(\d+)(?=-|$)/i
export const colOf = (name: string): string | null => COL_MARK.exec(name)?.[1] ?? null
// The working copies of the same column beside a build folder in `.evani/worktrees`: a job working in one may build
// into it again. (A name only ever holds more here; it never lets anything go.)
export function sameColumnCopies(abs: string): string[] {
  const col = colOf(path.basename(abs))
  if (!col) return []
  const dir = path.dirname(abs)
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink() && colOf(e.name) === col && holdsGit(path.join(dir, e.name)))
      .map((e) => path.join(dir, e.name))
  } catch {
    throw new Error('The other working copies of this column could not be read')
  }
}
// Why one of them stays: a job that is unfinished or on hold works in it, or in a working copy of its column.
export const COLUMN_JOB_WHY = 'A job that is not finished, or is on hold, works on its column, so it may build into it again'
function columnInUse(abs: string, uses: (abs: string) => boolean): boolean {
  try { return uses(abs) || sameColumnCopies(abs).some(uses) } catch { return true }
}
// The holds about jobs that SAFE-44's Cargo rule lets go of for such a folder once it has not been built in for
// CARGO_HELD_DAYS: a paused, held, stopped or unplaceable job's, or one that may have been working when it was built.
// Never a job that is unfinished and named on its record (JOB_WHY), one that works in it, or jobs that couldn't be read.
// (Read when asked: diskScanCore.ts and this file load each other.)
const cacheLetsGo = (): string[] => [JOB_HELD_WHY, JOB_AROUND_WHY, JOB_AROUND_NOTED_WHY, JOB_AROUND_LEFT_WHY, JOBS_EARLY_WHY, JOB_LEFT_WHY, JOB_UNKNOWN_WHY]
export const CARGO_CACHE_WHY = `An older Cargo build folder of Evani.commons, not built in for ${CARGO_HELD_DAYS} days: the newest two stay, and the next build makes it again`
// After a check sorted them (sortItems): SAFE-44's Cargo rule for Evani.commons' build folders. `jobUses`: does a job
// that is unfinished or on hold work in this folder (undefined: it can't be asked, so nothing changes).
export function cargoCacheRule(items: readonly DiskItem[], o: { realRoot: string; now: number; running: readonly string[] | null; jobUses?: (abs: string) => boolean }): void {
  for (const it of items) {
    if (it.source !== 'version' || it.listOnly || !evaniBuildAt(o.realRoot, it.path)) continue
    it.rebuild = 'cargo'
    if (!it.expired || it.partial) continue
    if (!o.jobUses || !o.running || o.now - it.newest < CARGO_HELD_DAYS * DAY_MS || !cargoOnly(it.path) || cargoBusy(it.path)) {
      it.deletable = false
      it.why = !o.jobUses ? JOBS_UNREAD_WHY : !o.running ? IN_USE_WHY :
        o.now - it.newest < CARGO_HELD_DAYS * DAY_MS ? 'This build was used recently' : CARGO_WHY.busy
      continue
    }
    // (A job working on its column keeps it, whatever else is true.)
    if (columnInUse(it.path, o.jobUses)) {
      if (reclaimable(it)) {
        it.deletable = false
        it.why = COLUMN_JOB_WHY
        delete it.tickOnly
      }
      continue
    }
    const why = it.why ?? ''
    const jobHold = cacheLetsGo().some((w) => why.includes(w))
    if (!jobHold || why.includes(JOBS_UNREAD_WHY)) continue
    if (o.now - it.newest < CARGO_HELD_DAYS * DAY_MS || heldBy(it.path, o.running) || cargoBusy(it.path) || !cargoOnly(it.path)) continue
    it.deletable = true
    delete it.tickOnly
    it.why = CARGO_CACHE_WHY
  }
}

// ---- A project's own Cargo build folders (11 Dec 2026, brief "Disk clean-up totals and list", item 5) ----
//
// `target` or `target-<anything>` at the project's top or up to three folders down, that git ignores, holding no git
// project, on Cargo's own proof and Cargo's alone (diskBuildCore.ts cargoBuildKind 'cargo', SAFE-44): it goes once
// nothing in it has been written for PROJECT_BUILD_DAYS, while no job of the project is unfinished or on hold, Cargo's
// build lock is free and no running program names it. Each is its own lineage (it is no older version of anything).
// Never a folder with a name that may hold keys or the tools an update is built with (`rust-shell/.tmp-self`, where
// Restart & update builds: neverByName), never in `.evani`, git's, Claude's or Evani.App's own folders.
export const PROJECT_BUILD_DAYS = 14
const PROJECT_BUILD_NAME = /^target(-[\w.+-]+)?$/i
const PROJECT_BUILD_DEPTH = 4 // the top, and up to three folders down
const PROJECT_BUILD_MARK = '|own-build:'
export const projectBuildLineage = (projectId: string, rel: string): string => `builds|${projectId}${PROJECT_BUILD_MARK}${rel}`
export const isProjectBuild = (it: Pick<DiskItem, 'lineage'>): boolean => !!it.lineage?.startsWith('builds|') && it.lineage.includes(PROJECT_BUILD_MARK)
// The path from the project of one of its own Cargo build folders by its name and place (its proof is read apart).
export function projectBuildName(rel: string): boolean {
  const parts = String(rel).replace(/\/+$/, '').split('/').filter(Boolean)
  if (!parts.length || parts.length > PROJECT_BUILD_DEPTH || !PROJECT_BUILD_NAME.test(parts[parts.length - 1])) return false
  if (parts.some((p) => p === '..' || p === '.' || neverByName(p) || PROTECTED_DIRS.has(p.toLowerCase()) || tagOf(p) || p.toLowerCase() === EVANI_DIR)) return false
  return !protectedReason(parts.join('/'))
}
export const PROJECT_BUILD_WHY = `A Cargo build folder of the project, not built in for ${PROJECT_BUILD_DAYS} days, while no job of the project is going: the next build makes it again`
export const PROJECT_BUILD_RECENT_WHY = `A Cargo build folder of the project, built in within the last ${PROJECT_BUILD_DAYS} days`
export const PROJECT_JOB_WHY = 'A job of this project is not finished or is on hold, so it may build here again'
export const PROJECT_JOBS_UNREAD_WHY = 'Whether a job of this project is going couldn’t be read, so it stays'
// After a check sorted them: a project's own build folder stays while a job of the project is open (or that can't be
// told); when none is, the holds about which job may have been working when it was built let go, as for Evani.commons'
// build folders (SAFE-44's Cargo rule). `open`: does the project have a job that is unfinished or on hold (null: unknown).
export function projectBuildRule(items: readonly DiskItem[], o: { now: number; running: readonly string[] | null; open: boolean | null }): void {
  for (const it of items) {
    if (it.source !== 'version' || it.listOnly || !isProjectBuild(it)) continue
    it.rebuild = 'cargo'
    if (!it.expired || it.partial) continue
    if (o.open !== false) {
      if (reclaimable(it)) {
        it.deletable = false
        it.why = o.open === null ? PROJECT_JOBS_UNREAD_WHY : PROJECT_JOB_WHY
        delete it.tickOnly
      }
      continue
    }
    if (reclaimable(it)) {
      if (!o.running || heldBy(it.path, o.running)) continue
      if (cargoBusy(it.path) || !cargoOnly(it.path)) {
        it.deletable = false
        it.why = cargoBusy(it.path) ? CARGO_WHY.busy : 'No longer only a build tool’s output: check again'
      }
      continue
    }
    const why = it.why ?? ''
    if (!cacheLetsGo().some((w) => why.includes(w)) || why.includes(JOBS_UNREAD_WHY)) continue
    if (o.now - it.newest < PROJECT_BUILD_DAYS * DAY_MS || !o.running || heldBy(it.path, o.running) || cargoBusy(it.path) || !cargoOnly(it.path)) continue
    it.deletable = true
    delete it.tickOnly
    it.why = PROJECT_BUILD_WHY
  }
}

// Why a tagged folder that is not proven Cargo's only waits for the owner's tick.
export const NOT_CARGO_WHY = 'Marked as a cache, but not proven to be only a build tool’s output: tick it yourself to remove it'
const holdsGit = (dir: string): boolean => fs.existsSync(path.join(dir, '.git'))
// (`.evani` carries a CACHEDIR.TAG so backup tools skip it, but it is never a build cache: it holds a job's notes,
// the record of what was made, a tab's files and what was published.)
const skipName = (n: string): boolean => PROTECTED_DIRS.has(n.toLowerCase()) || NEVER_PLACE.test(n) || n.toLowerCase() === '.gitignore' || n.toLowerCase() === EVANI_DIR

async function children(dir: string): Promise<fs.Dirent[]> {
  try {
    return (await fs.promises.readdir(dir, { withFileTypes: true })).filter((e) => !e.isSymbolicLink() && !skipName(e.name))
  } catch {
    return []
  }
}

export interface FindVersionsInput {
  projectId: string
  realRoot: string
  copies: readonly string[] // its copies next to it and worktrees outside its folder
  places: readonly string[]
  git: GitFacts | null // the project folder's (only git-ignored names there are looked at)
}

// The older-version candidates of one project (every member of a lineage, the newest included).
// Builds: the rebuildable caches in its copies and places (never the project folder's own build,
// the live one). Versioned names: in its places (two levels down) and among what git ignores in its folder.
export async function findVersions(o: FindVersionsInput): Promise<VersionCandidate[]> {
  const out: VersionCandidate[] = []
  const buildKey = `builds|${o.projectId}`
  const addBuild = async (abs: string, place: string) => {
    if (holdsGit(abs)) return
    out.push({ abs, name: path.basename(abs), isDir: true, place, inside: false, lineage: buildKey, build: true, ...(cargoOnly(abs) ? { cargo: true } : {}), nums: null, newest: await shallowNewest(abs) })
  }
  const addNamed = async (dir: string, entries: { name: string; isDir: boolean }[], place: string, inside: boolean) => {
    for (const g of lineagesOf(entries.map((e) => ({ id: e.name, ...e })))) {
      for (const m of g.members) {
        const abs = path.join(dir, m.name)
        if (m.isDir && holdsGit(abs)) continue
        let bytes: number | undefined
        if (!m.isDir) {
          try {
            bytes = (await fs.promises.lstat(abs)).size
          } catch {
            continue
          }
        }
        const rel = inside ? path.relative(o.realRoot, abs).replace(/\\/g, '/') : undefined
        out.push({ abs, name: m.name, isDir: m.isDir, place, inside, ...(rel ? { rel } : {}), lineage: `v|${sizeKey(dir)}|${g.key}`, build: false, nums: m.nums, ...(m.base ? { base: true } : {}), newest: await shallowNewest(abs), ...(bytes !== undefined ? { bytes } : {}) })
      }
    }
  }
  // Its copies and worktrees: their build caches.
  for (const c of o.copies) {
    for (const e of await children(c)) if (e.isDirectory() && hasCacheTag(path.join(c, e.name))) await addBuild(path.join(c, e.name), c)
    await yieldNow()
  }
  // Its places: build caches, then versioned names two levels down (never inside a build cache).
  for (const p of o.places) {
    if (!(await isRealDir(p))) continue
    if (hasCacheTag(p)) {
      await addBuild(p, p)
      continue
    }
    const top = await children(p)
    const rest: { name: string; isDir: boolean }[] = []
    for (const e of top) {
      const abs = path.join(p, e.name)
      if (e.isDirectory() && hasCacheTag(abs)) await addBuild(abs, p)
      else if (e.isDirectory() || e.isFile()) rest.push({ name: e.name, isDir: e.isDirectory() })
    }
    await addNamed(p, rest, p, false)
    for (const e of rest) {
      if (!e.isDir) continue
      const dir = path.join(p, e.name)
      if (holdsGit(dir)) continue
      const kids = (await children(dir)).filter((k) => k.isFile() || (k.isDirectory() && !hasCacheTag(path.join(dir, k.name))))
      await addNamed(dir, kids.map((k) => ({ name: k.name, isDir: k.isDirectory() })), p, false)
    }
    await yieldNow()
  }
  // The project's own `.evani/worktrees`: the Cargo build folders Evani.commons' jobs build into (`target-col<N>…`, set
  // as CARGO_TARGET_DIR by the Asset Studio guide), never looked at before (11 Dec 2026, brief "Disk clean-up totals and
  // list", item 1). Only a direct entry that is no working copy and is Cargo's own and nothing else ('cargo'); a working
  // copy, a 'mixed' folder or anything else there is never a candidate (their own rules decide).
  const wt = evaniBuildsDir(o.realRoot)
  if ((await isRealDir(path.join(o.realRoot, EVANI_DIR))) && (await isRealDir(wt))) {
    for (const e of await children(wt)) {
      const abs = path.join(wt, e.name)
      if (!e.isDirectory() || !evaniBuildAt(o.realRoot, abs) || holdsGit(abs) || !cargoOnly(abs) || !await managedColumnCache(o.realRoot, abs)) continue
      const rel = path.relative(o.realRoot, abs).replace(/\\/g, '/')
      if (!o.git || o.git.tracked.has(rel) || o.git.trackedDirs.has(rel) || !o.git.ignored.some(e => e.rel === rel || rel.startsWith(e.rel + '/'))) continue
      out.push({ abs, name: e.name, isDir: true, place: wt, inside: true, rel, lineage: buildKey, build: true, cargo: true, evani: true, nums: null, newest: await shallowNewest(abs) })
      await yieldNow()
    }
  }
  // The project folder: versioned names among what git ignores (never git's, Claude's or Evani.App's
  // own folders, .evani/, or tagged folders: those have their own rules).
  if (o.git) {
    // Its own Cargo build folders (item 5 above PROJECT_BUILD_DAYS): each its own lineage, never a named version.
    const own = new Set<string>()
    let records: ReturnType<typeof readMade> | undefined
    for (const e of o.git.ignored) {
      if (!e.dir || !projectBuildName(e.rel)) continue
      const abs = path.join(o.realRoot, ...e.rel.split('/'))
      const made = madeFor(records ??= readMade(o.realRoot), o.realRoot, abs, process.env)
      if (!made?.created || !made.again || made.category !== 'build-cache' || o.git.tracked.has(e.rel) || o.git.trackedDirs.has(e.rel)) continue
      if (!(await isRealDir(abs)) || holdsGit(abs) || !cargoOnly(abs)) continue
      own.add(e.rel)
      out.push({ abs, name: path.basename(abs), isDir: true, place: o.realRoot, inside: true, rel: e.rel, lineage: projectBuildLineage(o.projectId, e.rel), build: true, cargo: true, project: true, nums: null, newest: await shallowNewest(abs) })
      await yieldNow()
    }
    const byDir = new Map<string, { name: string; isDir: boolean }[]>()
    for (const e of o.git.ignored) {
      if (own.has(e.rel)) continue
      const parts = e.rel.split('/')
      if (parts.some((x) => PROTECTED_DIRS.has(x.toLowerCase()) || tagOf(x)) || parts[0].toLowerCase() === EVANI_DIR || protectedReason(e.rel)) continue
      // A leftover of a known kind (temp, logs, installers…) keeps that kind's own rules.
      if (parts.some((_, i) => legacyClassOf(parts.slice(0, i + 1).join('/'), i < parts.length - 1 || e.dir))) continue
      const dir = parts.slice(0, -1).join('/')
      byDir.set(dir, [...(byDir.get(dir) ?? []), { name: parts[parts.length - 1], isDir: e.dir }])
    }
    for (const [dir, entries] of byDir) await addNamed(path.join(o.realRoot, ...dir.split('/').filter(Boolean)), entries, o.realRoot, true)
  }
  return out
}

// ---- Deciding ----

// The candidates as clean-up items: sizes from the check's walk (a folder it had no clean answer for
// is left listed, never offered), the newest of each lineage kept (shared/diskVersions.ts
// archiveKeepers), in-use ones never offered. Returns the items and each lineage's kept versions.
export function decideVersions(
  cands: readonly VersionCandidate[],
  o: { now: number; running: string[] | null; sizes: Map<string, DirSize> | null; keep?: number }
): { items: DiskItem[]; lineages: Record<string, string[]> } {
  const keep = o.keep ?? ARCHIVE_KEEP
  const byLineage = new Map<string, VersionCandidate[]>()
  for (const c of cands) byLineage.set(c.lineage, [...(byLineage.get(c.lineage) ?? []), c])
  const items: DiskItem[] = []
  const lineages: Record<string, string[]> = {}
  for (const [lineage, list] of byLineage) {
    const sized = list.map((c) => {
      const dir = c.isDir ? o.sizes?.get(sizeKey(c.abs)) : undefined
      const newest = Math.max(c.newest, dir?.newest ?? 0)
      return { c, dir, newest }
    })
    // The newest two of each lineage stay, a project's build caches included (the safety review of 21 Nov 2026, M2:
    // the aggressive plan's "only one built in the last day stays" is taken back; Cargo's own build folders in the
    // work folder have their own, faster rule: diskBuildCore.ts).
    // (A project's own build folder is its own lineage: kept while it was built in within PROJECT_BUILD_DAYS.)
    const own = sized.length === 1 && sized[0].c.project
    const kept = own ? new Set(o.now - sized[0].newest < PROJECT_BUILD_DAYS * DAY_MS ? [sized[0].c.abs] : []) : archiveKeepers(sized.map((s) => ({ id: s.c.abs, newest: s.newest, nums: s.c.nums })), keep, o.now)
    for (const s of sized) if (s.c.base) kept.add(s.c.abs) // the current one, beside its backups
    lineages[lineage] = [...kept]
    const keptNames = sized.filter((s) => kept.has(s.c.abs)).map((s) => s.c.name)
    for (const s of sized) {
      const c = s.c
      const isKept = kept.has(c.abs)
      const unsized = c.isDir ? !s.dir || s.dir.partial || s.dir.link || s.dir.missing : c.bytes === undefined
      const it: DiskItem = {
        id: c.inside ? c.rel! : c.abs,
        path: c.abs,
        cls: 'archive',
        source: 'version',
        kind: c.isDir ? 'dir' : 'file',
        bytes: c.isDir ? (s.dir?.alloc ?? 0) : (c.bytes ?? 0),
        files: c.isDir ? (s.dir?.files ?? 0) : 1,
        newest: s.newest,
        expired: !isKept,
        deletable: true,
        why: '',
        ...(c.inside ? {} : { outside: true }),
        place: c.place,
        lineage,
        ...(unsized ? { partial: true } : {})
      }
      if (own) it.why = isKept ? PROJECT_BUILD_RECENT_WHY : PROJECT_BUILD_WHY
      else if (isKept)
        it.why = o.now - s.newest < 86_400_000 ? 'Changed in the last day, so still in use' : c.base ? 'The current one (its copies carry the marks)' : c.build ? `One of the ${keep} newest builds of this project` : `One of the ${keep} newest versions`
      else it.why = c.build ? `An older build: the ${keep} newest builds of this project are kept` : `An older version: ${keptNames.slice(0, 2).join(' and ')} ${keptNames.length === 1 ? 'is' : 'are'} kept`
      if (s.dir?.git) {
        it.deletable = false
        it.why = 'Holds a separate git project'
      } else if (o.running && heldBy(c.abs, o.running)) {
        it.deletable = false
        it.why = IN_USE_WHY
      } else if (unsized) {
        it.deletable = false
        it.why = 'Too big to measure in one go; check again'
      } else if (c.build && !c.cargo && !isKept) {
        it.tickOnly = true
        it.why = NOT_CARGO_WHY
      }
      items.push(it)
    }
  }
  return { items, lineages }
}

// ---- Deleting (only reclaimable older versions a preview listed) ----

const sameKey = (a: string, b: string): boolean => sizeKey(a) === sizeKey(b)
const CHANGED_SLACK_MS = 2_000

export async function deleteVersions(
  scan: DiskScan,
  ids: readonly string[],
  // `allowed`: the folders Disk clean-up may clean (diskContainCore.ts allowedRoots); default: the project folder alone.
  // `owned`: the guard for a version outside them (diskExternalCore.ts externalRefusal with the project's homes): why
  // it may not go, or null when it is in one of Evani.App's own places there. Not given: nothing outside ever goes.
  // `notes`: the list of what was removed (diskRemovedCore.ts): each version is written down right before it goes,
  // and one that can't be written down stays, unless the owner ticked it himself.
  // `uses`: does a job that is unfinished or on hold work in this folder (asked again of Evani.commons' build folders;
  // not given: they stay).
  // `open`: does the project have a job that is unfinished or on hold (asked again of its own build folders; not given,
  // or an error: they stay).
  o: { open?: () => Promise<boolean>; running?: () => Promise<string[] | null>; git?: (root: string) => Promise<GitFacts | null>; log?: (line: string) => void; allowed?: readonly string[] | null; env?: Record<string, string | undefined>; owned?: (abs: string) => string | null; notes?: RemovalNotes; hooks?: RemoveHooks; uses?: (abs: string) => boolean; current?: (item: DiskItem) => Promise<boolean> } = {}
): Promise<DeleteResult> {
  const result: DeleteResult = watched({ deleted: [], skipped: [], freed: 0 }, o.hooks)
  const running = await (o.running ?? (async () => null))().catch(() => null)
  if (!running) {
    for (const id of ids) result.skipped.push({ id, why: 'Couldn’t check which programs are running, so nothing was deleted' })
    return result
  }
  let git: GitFacts | null | undefined
  const realRoot = await fs.promises.realpath(scan.root).catch(() => scan.root)
  const allowed = o.allowed ?? [realRoot]
  for (const id of ids) {
    if (stopped(o.hooks)) break // (a stop from the owner: the one before it finished; nothing after it is begun)
    started(o.hooks, id)
    const it = scan.items.find((i) => i.id === id && i.cls === 'archive')
    if (!it || !reclaimable(it)) {
      result.skipped.push({ id, why: 'Not an older version this check offered' })
      continue
    }
    const why = await (async (): Promise<string | null> => {
      // Its real location must be inside a folder Evani.App may clean (a project, one of its working copies, the
      // work folder, the data folder). Outside them only what the check passed through the outside guard (byGuard)
      // and that guard passes again now: one of Evani.App's own places there. A plain side copy, or a place that is
      // not Evani.App's own, is only ever listed.
      if (it.listOnly) return OUTSIDE_WHY
      if (containRefusal(it.path, allowed) && (!it.byGuard || !o.owned || o.owned(it.path) !== null)) return OUTSIDE_WHY
      // Evani.commons' Cargo build folders, the one kind of build in a project's `.evani` (a direct entry of its
      // `.evani/worktrees`, Cargo's own and nothing else: asked again below). Who works on its column is asked again now.
      const evani = !it.outside && evaniBuildAt(realRoot, it.path) && !!it.lineage?.startsWith('builds|')
      if (it.path.split(/[\\/]/).some((part) => part.toLowerCase() === EVANI_DIR) && !evani) return 'Part of Evani.App’s own folder in a project (notes, records and results), never a build'
      if (evani) {
        if (!await managedColumnCache(realRoot, it.path)) return NOT_CARGO_WHY
        const rel = path.relative(realRoot, it.path).replace(/\\/g, '/')
        if (it.id !== rel || !sameKey(it.place ?? '', evaniBuildsDir(realRoot)) || it.tickOnly || !cargoOnly(it.path)) return NOT_CARGO_WHY
        if (git === undefined) git = await (o.git ?? readGitFacts)(realRoot).catch(() => null)
        if (!git || git.tracked.has(rel) || git.trackedDirs.has(rel)) return 'Git could not confirm an untracked cache'
        if (!git.ignored.some(e => e.rel === rel || rel.startsWith(e.rel + '/'))) return 'Not something git ignores'
        if (Date.now() - it.newest < CARGO_HELD_DAYS * DAY_MS) return 'This build was used recently'
        if (!o.uses) return 'Who still needs it can’t be asked here'
        if (columnInUse(it.path, o.uses)) return COLUMN_JOB_WHY
      }
      // A project's own Cargo build folder (item 5): its name and place, no job of the project open, and idle, asked again now.
      if (isProjectBuild(it)) {
        if (it.outside || !projectBuildName(it.id)) return 'Not one of the project’s own build folders'
        const made = madeFor(readMade(realRoot), realRoot, it.path, o.env ?? process.env)
        if (!made?.created || !made.again || made.category !== 'build-cache') return 'No record of this job creating a rebuildable folder'
        if (!o.open) return 'Who still needs it can’t be asked here'
        const open = await o.open().catch(() => true)
        if (open) return PROJECT_JOB_WHY
        if (Date.now() - (await shallowNewest(it.path)) < PROJECT_BUILD_DAYS * DAY_MS) return PROJECT_BUILD_RECENT_WHY
      }
      const place = it.place ?? ''
      const placeKey = sizeKey(place)
      const key = sizeKey(it.path)
      if (!place || path.parse(place).root === place || placeKey.length <= 3) return 'Not in a folder Evani.App may clean'
      if (!(key === placeKey || under(key, placeKey))) return 'Outside the folder it was found in'
      if (!it.outside && !evani) {
        if (!sameKey(place, realRoot) || !under(key, sizeKey(realRoot))) return 'Outside the project folder'
        const prot = protectedReason(it.id)
        if (prot) return prot
        if (git === undefined) git = await (o.git ?? readGitFacts)(realRoot).catch(() => null)
        if (!git) return 'Git couldn’t be read, so nothing is offered'
        if (git.tracked.has(it.id) || git.trackedDirs.has(it.id)) return 'Saved in git'
        if (!git.ignored.some((e) => e.rel === it.id || it.id.startsWith(`${e.rel}/`))) return 'Not something git ignores'
      }
      let st: fs.Stats
      try {
        st = await fs.promises.lstat(it.path)
      } catch {
        return 'Already gone'
      }
      if (st.isSymbolicLink()) return 'A shortcut to another place (never followed)'
      try {
        if (!sameKey(await fs.promises.realpath(it.path), it.path)) return 'Reached through a shortcut to another place'
      } catch {
        return 'Can’t be read'
      }
      if (st.isDirectory() && holdsGit(it.path)) return 'Holds a separate git project'
      if (it.lineage?.startsWith('builds|') && !hasCacheTag(it.path)) return 'No longer marked as a build cache'
      if (heldBy(it.path, running)) return IN_USE_WHY
      const keepers = scan.lineages?.[it.lineage ?? ''] ?? []
      if (!isProjectBuild(it) && (!keepers.length || keepers.some((k) => !fs.existsSync(k)))) return 'The newer versions it was kept behind have changed: check again'
      // Offered to go by itself as Cargo's own output: it must still be only that now (asked again, by its contents).
      if (it.lineage?.startsWith('builds|') && !it.tickOnly && !cargoOnly(it.path)) return 'No longer only a build tool’s output: check again'
      if (it.lineage?.startsWith('builds|') && st.isDirectory() && cargoBusy(it.path)) return CARGO_WHY.busy
      if ((await shallowNewest(it.path)) > it.newest + CHANGED_SLACK_MS) return 'Changed since the check: check again'
      return null
    })()
    if (why) {
      result.skipped.push({ id, why })
      continue
    }
    const build = !!it.lineage?.startsWith('builds|') && !it.tickOnly
    const proof = build ? await removalCacheProof(it.path, realRoot, allowed, it.newest, () => stopped(o.hooks)) : null
    if (build && (!proof || !o.notes || !o.current)) {
      result.skipped.push({ id, why: 'The build contents, ownership or recovery hold could not be confirmed' })
      continue
    }
    // Written down before moving anything.
    if (o.notes && !o.notes.before(id, it.path, it.bytes)) {
      result.skipped.push({ id, why: NOT_NOTED_WHY })
      continue
    }
    try {
      if (proof) {
        await removeIdleCargo(it.path, it.bytes, proof, async () => {
          if (!await o.current!(it) || !o.uses || o.uses(it.path)) return false
          const programs = await o.running?.().catch(() => null)
          if (!programs || heldBy(it.path, programs)) return false
          if (isProjectBuild(it) && (!o.open || await o.open())) return false
          if (evaniBuildAt(realRoot, it.path) &&
              (!await managedColumnCache(realRoot, it.path) || columnInUse(it.path, o.uses))) return false
          if (!it.outside) {
            const latest = await (o.git ?? readGitFacts)(realRoot).catch(() => null)
            if (!latest || latest.tracked.has(it.id) || latest.trackedDirs.has(it.id)) return false
            // After quarantine an empty ignored directory no longer appears
            // in ls-files. Its tracked and staged descendants must stay absent.
            if (fs.existsSync(it.path) && !latest.ignored.some(e => e.rel === it.id || it.id.startsWith(e.rel + '/'))) return false
          }
          return true
        }, () => stopped(o.hooks))
      } else {
        await removeNoFollow(it.path, fileStep(o.hooks))
      }
      result.deleted.push({ id, bytes: it.bytes })
      result.freed += it.bytes
      forgetMade(realRoot, [it.path], { env: o.env ?? process.env }) // off the record of what was made
      o.log?.(`disk clean-up: deleted the older version ${it.path} (${it.bytes} bytes)`)
    } catch (e) {
      const left = removalLeft(e, it.bytes)
      o.notes?.failed(id, it.kind === 'dir', left.why)
      result.freed += left.freed
      result.skipped.push({ id, why: left.why, ...(left.freed ? { freed: left.freed } : {}) })
    }
  }
  return result
}
