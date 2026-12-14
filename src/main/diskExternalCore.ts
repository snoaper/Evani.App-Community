// Disk clean-up outside the project folders (no Electron): the one guard every removal there goes through.
//
// Inside a project, its working copies, Evani.App's work folder and its data folder, diskContainCore.ts decides
// (containRefusal). Anything else on the PC is "outside", and there Evani.App may remove something only when it can
// show the thing is its own (docs/disk-cleanup.md, "External Project Files"; shared/diskExternal.ts has the list of
// places and the words):
//   - it sits inside an own-named folder at a drive's top that a project's own jobs wrote in (`places`);
//   - or the project's record registers it as made by Evani.App: the note proves the step made it (`made`), and the
//     path is that thing or inside it;
//   - or it is one of Evani.App's own-named entries at the top of the system temp folder (`temp`), or inside one.
// Before that, whatever a record or a name says, it is refused when:
//   - it is not a full path, or is written as a network, device, stream or trailing-dot path, or climbs with `..`;
//   - its real location is not the path as written: a link, a junction or another name for a folder on the way is
//     never followed (macOS: `/tmp` and `/var` stand for `/private/...`, and `/System/Volumes/Data/...` is the
//     same disk as `/...`; both are read for what they really are);
//   - it is a drive's top, in the user's own folders (his home folder itself, Desktop, Documents, Downloads,
//     Pictures and the like, anything of another user), a system folder or another program's data;
//   - it is, holds or sits in a folder with a check of its own (a project folder, a working copy git lists, the
//     work folder, the data folder).
// The path rules and the file system are passed in (ContainDeps), so the same code is tested with Windows-style and
// macOS-style paths on any machine. Tests: tests/diskExternal.test.mjs (fixture folders only).

import { climbs, realOf, within, type ContainDeps, type PathApi } from './diskContainCore'
import nodePath from 'node:path'
import fs from 'node:fs'
import { EXT_TICK, EXT_WHY, TEMP_KEPT_ROW_ID, TEMP_ROW_ID, isOwnName, isRunTempName } from '../shared/diskExternal'
import { BIG_TMP_BYTES, DAY_MS, EXTERNAL_TMP_DAYS, firmOf, lifetimeMs, neverByName, reclaimable, type DeleteResult, type DiskItem, type DiskScan, type DiskSettings } from '../shared/diskRetention'
import { verdictOf } from '../shared/diskCategories'
import { NEVER_PLACE } from '../shared/diskVersions'
import { fileStep, started, stopped, watched, type RemoveHooks } from './diskRemoveHooks'
import { CHANGED_SINCE_WHY, IN_USE_WHY, JOB_HELD_WHY, JOB_LEFT_WHY, JOB_UNKNOWN_WHY, JOB_USES_WHY, JOB_WHY, LINKED_COPY_WHY, bornOf, isLinkedCopy, jobsState, noteCovers, removalLeft, removeNoFollow, sortItemsYielding, type Born as BornTime, type JobAround, type JobSeen } from './diskScanCore'
import { bareShape, sizeKey, type DirSize } from './diskFastScanCore'
import { heldBy, shallowNewest } from './diskPlacesCore'
import { NOT_NOTED_WHY } from '../shared/diskRemoved'
import type { RemovalNotes } from './diskRemovedCore'
import { forgetMade, isOutsideKey, madeFor, readMade, resolveKey, type MadeEntry } from '../../scripts/fileRecord.mjs'

export interface ExternalHomes {
  places: readonly string[] // own-named folders at a drive's top that a project's jobs wrote in (real paths)
  made: readonly string[] // what the record registers as made by Evani.App (real paths)
  temp: string | null // the system temp folder (real path): only its own-named top entries count
  roots: readonly string[] // the folders with a check of their own (diskContainCore.ts allowedRoots: real paths)
  home: string | null // the user's own folder
}

export interface HomesInput {
  places?: readonly string[]
  made?: readonly string[]
  temp?: string | null
  roots?: readonly string[]
  // The project folders among `roots`. A place that holds one is never a home; one that only holds working copies
  // (`E:\evani-wt\<name>`) is, and each copy in it is still refused as a folder with a check of its own. Not given:
  // every root counts as a project.
  projects?: readonly string[]
  home?: string | null
}

// Tests only: a fixture folder that stands for the whole PC ("its drives" and "its users' folders" are folders in it),
// so the rules about your own folders and system folders can be tried for real without touching either. It never
// widens anything: a path must still be shown to be Evani.App's own.
export interface ExternalDeps extends ContainDeps {
  fixtureTop?: string
}

function api(d: ContainDeps): { P: PathApi; win: boolean; fold: (s: string) => string; realpath: (p: string) => string } {
  const P = d.path ?? nodePath
  const win = P.sep === '\\'
  const foldCase = d.foldCase ?? win
  return { P, win, fold: (s) => (foldCase ? s.toLowerCase() : s), realpath: d.realpath ?? ((p) => fs.realpathSync.native(p)) }
}

// macOS keeps the user's data on a volume of its own, shown twice: `/System/Volumes/Data/Users/x` is `/Users/x`, and
// `/private/var`, `/private/tmp`, `/private/etc` are what `/var`, `/tmp` and `/etc` stand for. Read as the short form.
function plain(p: string, win: boolean): string {
  if (win) return p
  let s = p
  if (s === '/System/Volumes/Data' || s.startsWith('/System/Volumes/Data/')) s = s.slice('/System/Volumes/Data'.length) || '/'
  if (/^\/private\/(var|tmp|etc)(\/|$)/.test(s)) s = s.slice('/private'.length)
  return s
}

const WIN_SYSTEM = /^(windows|program files( \(x86\))?|programdata|\$recycle\.bin|system volume information|recovery|perflogs|msocache|config\.msi|boot|efi|documents and settings|\$.*)$/i
const WIN_USERS = /^users$/i
const POSIX_SYSTEM = new Set(['System', 'Library', 'Applications', 'usr', 'bin', 'sbin', 'etc', 'var', 'opt', 'dev', 'proc', 'sys', 'boot', 'lib', 'lib32', 'lib64', 'cores', 'Network', 'private', 'tmp', 'run', 'snap', 'srv', 'root'])
const POSIX_USERS = new Set(['Users', 'home'])
// Folders in a user's own folder that are his, or another program's: never Evani.App's to remove from.
const YOURS = /^(desktop|documents|my documents|downloads|pictures|music|videos|movies|public|favorites|links|contacts|saved games|searches|3d objects|onedrive.*|dropbox.*|google drive.*|icloud ?drive.*|creative cloud files.*)$/i
const OTHER_APPS = /^(appdata|library|applications|application data|local settings)$/i

// Why a real path is never Evani.App's to remove outside its own folders, or null. `temp`: the system temp folder,
// which sits inside the user's or the system's own folders and is looked at for Evani.App's own-named entries only.
export function neverOutside(at: string, o: { home?: string | null; temp?: string | null }, d: ExternalDeps = {}): string | null {
  const { P, win, fold } = api(d)
  const top0 = d.fixtureTop
  // (Inside a test's fixture folder, a path is read from that folder as if it were the top of the disk.)
  const seen = (s: string): string => (top0 && (fold(s) === fold(top0) || within(top0, s, d)) ? P.join(P.parse(s).root, P.relative(top0, s)) : s)
  const p = seen(plain(at, win))
  if (P.parse(p).root === p || P.dirname(p) === p) return EXT_WHY.top
  const temp = o.temp ? seen(plain(o.temp, win)) : null
  if (temp && (fold(temp) === fold(p) || within(temp, p, d))) return fold(temp) === fold(p) ? EXT_WHY.system : null
  const root = P.parse(p).root
  const parts = p.slice(root.length).split(P.sep).filter(Boolean)
  const top = parts[0] ?? ''
  const users = win ? WIN_USERS.test(top) : POSIX_USERS.has(top)
  if (!users) {
    if (win ? WIN_SYSTEM.test(top) : POSIX_SYSTEM.has(top)) return EXT_WHY.system
    // A volume's own top (macOS `/Volumes/<name>`, Linux `/mnt/<name>`, `/media/<user>/<name>`) is a drive's top.
    if (!win && (top === 'Volumes' || top === 'mnt') && parts.length <= 2) return EXT_WHY.top
    if (!win && top === 'media' && parts.length <= 3) return EXT_WHY.top
    return null
  }
  // Under the users' folder: only inside this user's own folder, and there never in his own folders, a dot-folder
  // (another tool's settings or cache) or another program's data.
  const home = o.home ? seen(plain(o.home, win)) : null
  if (!home || !within(home, p, d)) return EXT_WHY.yours
  const rest = P.relative(fold(home), fold(p)).split(P.sep).filter(Boolean)
  const first = rest[0] ?? ''
  if (YOURS.test(first)) return EXT_WHY.yours
  if (OTHER_APPS.test(first) || first.startsWith('.')) return EXT_WHY.system
  return null
}

// The path as written is one Evani.App never writes: a network share, a device or long-path form, a file's second
// stream, a part ending in a dot or a space (Windows drops those, so two spellings would name one folder), a control
// character.
export function oddForm(raw: string, d: ContainDeps = {}): boolean {
  const { win } = api(d)
  if (/[\x00-\x1f]/.test(raw)) return true
  if (!win) return false
  if (/^[\\/]{2}/.test(raw)) return true // \\server\share, \\?\C:\…, \\.\device
  const rest = raw.replace(/^[A-Za-z]:/, '')
  if (rest.includes(':')) return true
  return rest.split(/[\\/]+/).some((part) => part !== '' && part !== '.' && part !== '..' && /[. ]$/.test(part))
}

// The places Evani.App may clean outside its own folders, as real paths, each once. A place is left out when it is
// not there, is not under Evani.App's own name, is a link, or is somewhere Evani.App never removes from; a recorded
// path likewise (but it needs no name: the record's proof is what makes it Evani.App's).
export function externalHomes(i: HomesInput, d: ExternalDeps = {}): ExternalHomes {
  const { P, fold, realpath } = api(d)
  const real = (p: string | null | undefined): string | null => {
    if (!p || !P.isAbsolute(p)) return null
    try {
      return realpath(P.resolve(p))
    } catch {
      return null
    }
  }
  const roots = [...new Set((i.roots ?? []).map(real).filter((r): r is string => !!r))]
  const temp = real(i.temp)
  const home = real(i.home) ?? (i.home && P.isAbsolute(i.home) ? P.resolve(i.home) : null)
  const projects = i.projects ? [...new Set(i.projects.map(real).filter((r): r is string => !!r))] : roots
  // Never a home: a folder with a check of its own or something inside one, or a folder that holds a project.
  const clash = (at: string): boolean => roots.some((r) => fold(r) === fold(at) || within(r, at, d)) || projects.some((r) => within(at, r, d))
  const keep = (list: readonly string[] | undefined, named: boolean): string[] => {
    const out = new Map<string, string>()
    for (const raw of list ?? []) {
      if (!raw || oddForm(raw, d) || climbs(raw, d)) continue
      const at = real(raw)
      // (Its real location must be the path as written: a link is never a home.)
      if (!at || fold(at) !== fold(P.resolve(raw))) continue
      if (named && !isOwnName(P.basename(at))) continue
      // (Something the record proves a step made may be an entry of the system temp folder; a place never is.)
      if (neverOutside(at, { home, temp: named ? null : temp }, d) || clash(at)) continue
      if (temp && (fold(temp) === fold(at) || within(at, temp, d))) continue // never a folder that holds the temp folder
      if (!out.has(fold(at))) out.set(fold(at), at)
    }
    return [...out.values()]
  }
  return { places: keep(i.places, true), made: keep(i.made, false), temp, roots, home }
}

// Is `at` one of Evani.App's own-named entries at the top of the system temp folder, or inside one?
function inOwnTempEntry(at: string, temp: string, d: ContainDeps): boolean {
  const { P } = api(d)
  if (!within(temp, at, d)) return false
  // (Both are real paths, so the entry's own name is the first part of the way from one to the other.)
  return isOwnName(P.relative(temp, at).split(P.sep)[0] ?? '')
}

// Why Disk clean-up may not remove this path outside the folders with a check of their own, or null when it is
// Evani.App's own. `homes`: from externalHomes (real paths). `self`: an own-named place itself may be named too
// (looking at it, or a place that is one build folder); a thing inside it is always fine.
export function externalRefusal(target: string, homes: ExternalHomes, d: ExternalDeps = {}, o: { self?: boolean } = {}): string | null {
  const { P, fold } = api(d)
  const raw = String(target ?? '')
  if (!raw) return EXT_WHY.notFull
  if (oddForm(raw, d)) return EXT_WHY.odd
  if (!P.isAbsolute(raw)) return EXT_WHY.notFull
  if (climbs(raw, d)) return EXT_WHY.climbs
  const abs = P.resolve(raw)
  const at = realOf(abs, d)
  if (!at) return EXT_WHY.unread
  if (fold(at) !== fold(abs)) return EXT_WHY.link
  const never = neverOutside(at, { home: homes.home, temp: homes.temp }, d)
  if (never) return never
  if (homes.roots.some((r) => fold(r) === fold(at) || within(r, at, d) || within(at, r, d))) return EXT_WHY.ownCheck
  if (homes.places.some((p) => within(p, at, d, !!o.self))) return null
  if (homes.made.some((m) => within(m, at, d, true))) return null
  if (homes.temp && inOwnTempEntry(at, homes.temp, d)) return null
  return EXT_WHY.notOwned
}

// ---- Finding, sorting and removing what was made for a project outside its folder ("External Project Files") ----
//
// What a check lists there, each with its size, sorted into the same three groups as everything else:
//   - what the project's record names outside its folder (a build, temp, render or download folder a step set or
//     made, a file it wrote);
//   - everything at the top of an own-named folder the project's jobs wrote in (`E:\evani-…`), one row each;
//   - folders next to the project that git does not list, and places its jobs wrote in that are not under
//     Evani.App's name: these are only ever listed.
// Working copies git lists keep their own rule wherever they are (diskCopiesCore.ts), and older versions and build
// caches in those places stay Archived Versions (diskPlacesCore.ts; sortOwnedVersions below gives them the same
// proof rule). How each row may go:
//   - by itself (the timer, the owner's press on Check): only what the record PROVES a step made (the path was not
//     there before the step: scripts/fileRecord.mjs `created`), all of it inside the time its note covers, that the
//     same command makes again (build and temp output), once its job is settled and no job on hold could have
//     written in it. The same questions about jobs as inside a project: diskScanCore.ts sortItems, unchanged.
//   - by the owner's own tick: anything else in one of Evani.App's own places (nothing proves what made it, it
//     changed outside its note's time, it can't be made again, it holds a git project of a step's making);
//   - never: what the guard above refuses, a folder holding a git project nothing vouches for, a link.
// Tests: tests/diskExternalFiles.test.mjs (fixture folders only).

const isWin = process.platform === 'win32'
const under = (parentKey: string, childKey: string): boolean => childKey.startsWith(parentKey.endsWith('\\') || parentKey.endsWith('/') ? parentKey : parentKey + (isWin ? '\\' : '/'))
const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r))
const CHANGED_SLACK_MS = 2_000
const GIT_UNKNOWN_WHY = 'Holds a separate git project'
const NO_RUNNING_WHY = 'Couldn’t check which programs are running, so it stays'

type Env = Record<string, string | undefined>
type Born = (st: fs.Stats, abs: string) => BornTime
// When something was made here, and when it was last moved or renamed (diskScanCore.ts bornOf; a plain number is
// `made` alone). A move counts as a change: something moved in keeps both its dates, so it would read as old as its
// source the day it arrived (second safety check, S9). 0: not known.
function arrivedAt(b: BornTime): { made: number; moved: number } {
  const made = typeof b === 'number' ? b : b.made
  const moved = typeof b === 'number' ? 0 : (b.moved ?? 0)
  return { made: Number.isFinite(made) && made > 0 ? made : 0, moved: Number.isFinite(moved) && moved > 0 ? moved : 0 }
}

// What the project's record says about a path outside its folder.
export interface RecordView {
  near: (abs: string) => MadeEntry | null // its own note, or the note of the nearest folder above it
  inner: (abs: string) => MadeEntry[] // the notes of what is inside it
  lookup: (abs: string) => MadeEntry | null // `near`, with the jobs and the time of every note inside it as well
}

export function recordView(made: ReadonlyMap<string, MadeEntry> | null | undefined, realRoot: string, env: Env = process.env): RecordView {
  const outside: { key: string; e: MadeEntry }[] = []
  for (const e of made?.values() ?? []) {
    if (!isOutsideKey(e.path)) continue
    const abs = resolveKey(realRoot, e.path, env)
    if (abs) outside.push({ key: sizeKey(abs), e })
  }
  const near = (abs: string): MadeEntry | null => (made?.size ? madeFor(made as Map<string, MadeEntry>, realRoot, abs, env) : null)
  const inner = (abs: string): MadeEntry[] => {
    const k = sizeKey(abs)
    return outside.filter((x) => under(k, x.key)).map((x) => x.e)
  }
  // A folder holding noted things is needed while any job that wrote in them is unsettled, and was being written in
  // for as long as any of them was noted.
  const lookup = (abs: string): MadeEntry | null => {
    const base = near(abs)
    const more = inner(abs)
    if (!more.length) return base
    const all = [...more, ...(base ? [base] : [])]
    const jobs: string[] = []
    for (const e of all)
      for (const j of e.jobs?.length ? e.jobs : e.job ? [e.job] : []) {
        const at = jobs.indexOf(j)
        if (at >= 0) jobs.splice(at, 1)
        jobs.push(j)
      }
    const at = Math.max(...all.map((e) => e.at))
    const since = Math.min(...all.map((e) => e.since ?? e.at))
    const start: MadeEntry = base ?? { path: abs.replace(/\\/g, '/'), category: 'outside', by: '', purpose: '', rule: 'review', at }
    const { job: _job, jobs: _jobs, more: _more, ...rest } = start
    return { ...rest, at, since, ...(jobs.length ? { job: jobs[jobs.length - 1], jobs } : {}), ...(all.some((e) => e.more) ? { more: true } : {}) }
  }
  return { near, inner, lookup }
}

export interface ProjectHomesInput {
  realRoot: string
  made: ReadonlyMap<string, MadeEntry> | null | undefined
  places: readonly string[] // the places its jobs wrote in (diskPlacesCore.ts), whatever their names
  roots: readonly string[] // the folders with a check of their own (diskContainCore.ts allowedRoots)
  projects?: readonly string[] // the project folders among them
  temp?: string | null
  home?: string | null
  env?: Env
}

// One project's homes: its own-named places, what its record proves a step made, and the temp folder.
export function projectHomes(i: ProjectHomesInput, d: ExternalDeps = {}): ExternalHomes {
  const made: string[] = []
  for (const e of i.made?.values() ?? []) {
    if (!e.created || !isOutsideKey(e.path)) continue
    const abs = resolveKey(i.realRoot, e.path, i.env ?? process.env)
    if (abs) made.push(abs)
  }
  return externalHomes({ places: i.places, made, temp: i.temp, roots: i.roots, ...(i.projects ? { projects: i.projects } : {}), home: i.home }, d)
}

export interface OutsideMeasure {
  bytes: number
  files: number
  newest: number // the newest change inside, itself included
  git: boolean // a `.git` somewhere inside
  partial: boolean // the time ran out, or part of it couldn't be read
}

// The size of one path, until `deadline` (a clock time). Links are never followed and never counted.
export async function measureOutside(top: string, deadline: number): Promise<OutsideMeasure> {
  const m: OutsideMeasure = { bytes: 0, files: 0, newest: 0, git: false, partial: false }
  const stack = [top]
  let n = 0
  while (stack.length) {
    if (Date.now() > deadline) {
      m.partial = true
      break
    }
    const p = stack.pop()!
    try {
      const st = await fs.promises.lstat(p)
      if (st.isSymbolicLink()) continue
      if (st.mtimeMs > m.newest) m.newest = st.mtimeMs
      if (st.isDirectory()) {
        const names = await fs.promises.readdir(p)
        // (A bare repository has no `.git` entry: HEAD, objects and refs at its top. The final look, E2.)
        if (bareShape(names)) m.git = true
        for (const e of names) {
          if (e === '.git') m.git = true
          stack.push(nodePath.join(p, e))
        }
      } else {
        m.bytes += st.size
        m.files++
      }
    } catch {
      m.partial = true // gone meanwhile, or not readable
    }
    if (++n % 200 === 0) await yieldNow()
  }
  return m
}

export interface ExternalCandidate {
  abs: string
  kind: 'dir' | 'file'
  via: 'record' | 'place' | 'side'
  how: string // how Evani.App knows of it, in plain words
  place?: string // the own-named place it is in
  refusal: string | null // why it is only listed (null: Evani.App's own, to be sorted)
  born: number // when it was made here (0: not known)
  moved: number // when it was last moved or renamed (0: not known)
  mtime: number
  size: number // a file's size
}

export interface FindExternalInput {
  realRoot: string
  made: ReadonlyMap<string, MadeEntry> | null | undefined
  places: readonly { path: string; how: string }[] // the places its jobs wrote in, whatever their names
  sides: readonly string[] // folders next to the project with its name that git does not list
  homes: ExternalHomes
  taken?: readonly string[] // older versions already listed (Archived Versions): never listed twice
  // The timer's light look: only what the record proves a step made (the noted path itself), no walk of any place.
  recordOnly?: boolean
  env?: Env
  born?: Born
}

// What there is to list for one project outside its folder. Looks only at: each path its record names, the top of
// each own-named place its jobs wrote in, and the folders handed in. Never at anything next to them.
export async function findExternal(i: FindExternalInput, d: ExternalDeps = {}): Promise<ExternalCandidate[]> {
  const env = i.env ?? process.env
  const out: ExternalCandidate[] = []
  const seen = new Set<string>()
  const taken = (i.taken ?? []).map(sizeKey)
  const overlaps = (k: string): boolean => taken.some((t) => t === k || under(t, k) || under(k, t))
  const ownPlaces = new Map(i.homes.places.map((p) => [sizeKey(p), p]))
  const placeOf = (k: string): string | null => {
    for (const [pk, p] of ownPlaces) if (under(pk, k)) return p
    return null
  }
  const whole = new Set<string>() // own-named places the record proves a step made: one row each, not their contents
  const add = async (abs: string, via: ExternalCandidate['via'], how: string, refusal: string | null, place?: string): Promise<void> => {
    const k = sizeKey(abs)
    if (seen.has(k)) return
    let st: fs.Stats
    try {
      st = await fs.promises.lstat(abs)
    } catch {
      return // gone: nothing to list
    }
    seen.add(k)
    const link = st.isSymbolicLink()
    const arrived = arrivedAt((i.born ?? bornOf)(st, abs))
    out.push({ abs, kind: st.isDirectory() && !link ? 'dir' : 'file', via, how, ...(place ? { place } : {}), refusal: link ? EXT_WHY.link : refusal, born: arrived.made, moved: arrived.moved, mtime: st.mtimeMs, size: link ? 0 : st.size })
  }
  // Only listed, as one row each: a place its jobs wrote in that is not under Evani.App's name, a side folder.
  const wholes: { abs: string; how: string; why: string; via: ExternalCandidate['via'] }[] = []
  if (!i.recordOnly) {
    for (const pl of i.places) {
      const k = sizeKey(pl.path)
      if (ownPlaces.has(k) || placeOf(k)) continue
      const at = realOf(pl.path, d)
      if (!at || i.homes.roots.some((r) => within(r, at, d, true))) continue // has a check of its own
      const why = externalRefusal(pl.path, i.homes, d, { self: true })
      wholes.push({ abs: pl.path, how: pl.how, why: !why || why === EXT_WHY.ownCheck ? EXT_WHY.notOwned : why, via: 'place' })
    }
    for (const s of i.sides) wholes.push({ abs: s, how: 'a folder next to the project with its name', why: EXT_WHY.side, via: 'side' })
  }
  const wholeKeys = wholes.map((w) => sizeKey(w.abs))

  // 1. What its record names outside its folder: the noted path itself.
  for (const e of i.made?.values() ?? []) {
    if (!isOutsideKey(e.path) || (i.recordOnly && !e.created)) continue
    const abs = resolveKey(i.realRoot, e.path, env)
    if (!abs) continue
    const k = sizeKey(abs)
    const refusal = externalRefusal(abs, i.homes, d, { self: true })
    if (refusal === EXT_WHY.ownCheck) continue // in, or holding, a folder with a check of its own
    if (overlaps(k)) continue // an older version, or something holding one: Archived Versions lists it
    const place = placeOf(k)
    if (place) {
      // Inside an own-named place: its top-level folder is the row (step 2). The timer takes one that is itself noted.
      if (!i.recordOnly || sizeKey(nodePath.dirname(abs)) !== sizeKey(place)) continue
    } else if (ownPlaces.has(k)) {
      if (!e.created) continue // its contents are listed instead
      whole.add(k)
    }
    // (Something inside a place that is only listed is in that place's size, unless it is Evani.App's own to sort.)
    if (refusal && (wholeKeys.includes(k) || wholeKeys.some((w) => under(w, k)))) continue
    await add(abs, 'record', `on record: ${e.purpose || 'made'} by ${e.by || 'Evani.App'}`, refusal, place ?? undefined)
  }
  if (i.recordOnly) return out

  // 2. Everything at the top of each own-named place its jobs wrote in: one row each.
  const hows = new Map(i.places.map((p) => [sizeKey(p.path), p.how]))
  for (const [pk, place] of ownPlaces) {
    if (whole.has(pk)) continue
    let entries: fs.Dirent[] = []
    try {
      entries = await fs.promises.readdir(place, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (neverByName(e.name) || NEVER_PLACE.test(e.name)) continue // may hold keys or signing files: never listed
      const abs = nodePath.join(place, e.name)
      const k = sizeKey(abs)
      if (overlaps(k)) continue
      const refusal = externalRefusal(abs, i.homes, d)
      if (refusal === EXT_WHY.ownCheck) continue // a working copy git lists, or a folder holding one
      await add(abs, 'place', `in ${place} (${hows.get(pk) ?? 'its jobs wrote there'})`, refusal, place)
    }
    await yieldNow()
  }

  // 3. What is only listed.
  for (const w of wholes) await add(w.abs, w.via, w.how, w.why)
  return out
}

export interface DecideExternalInput {
  realRoot: string
  cands: readonly ExternalCandidate[]
  made: ReadonlyMap<string, MadeEntry> | null | undefined
  homes: ExternalHomes
  settings: DiskSettings
  now: number
  running: string[] | null // what running programs name (null: it couldn't be read, so nothing is offered)
  sizes?: ReadonlyMap<string, DirSize> | null // from the check's walk
  sizeDeadline?: number // how long folders the walk didn't cover may be sized (a clock time)
  jobState?: (job: string, topic?: boolean) => JobSeen
  jobUses?: (abs: string) => boolean
  jobAround?: (at: number, abs: string, until?: number) => JobAround
  jobsOf?: (abs: string) => readonly string[]
  env?: Env
}

const cap = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)

// The candidates as clean-up items, sorted: sized, aged, asked about their jobs by the same code as everything else
// (sortItems), then held to the proof rule above.
export async function decideExternal(o: DecideExternalInput, d: ExternalDeps = {}): Promise<DiskItem[]> {
  const env = o.env ?? process.env
  const view = recordView(o.made, o.realRoot, env)
  const deadline = o.sizeDeadline ?? Date.now() + 4_000
  const P = d.path ?? nodePath
  const same = (a: string | null, b: string): boolean => !!a && sizeKey(a) === sizeKey(b)
  // Never sized: a drive's top, the user's own folder, the temp folder itself (whatever a note says).
  const tooWide = (abs: string): boolean => P.parse(abs).root === abs || P.dirname(abs) === abs || same(o.homes.home, abs) || same(o.homes.temp, abs)
  const items: DiskItem[] = []
  const sortable: DiskItem[] = []
  const facts = new Map<DiskItem, { proof: boolean; again: boolean; git: boolean }>()
  for (const c of o.cands) {
    const k = sizeKey(c.abs)
    let m: OutsideMeasure
    if (c.kind === 'file') m = { bytes: c.size, files: c.refusal === EXT_WHY.link ? 0 : 1, newest: c.mtime, git: false, partial: false }
    else {
      const pre = o.sizes?.get(k)
      // What is not Evani.App's own is sized only when the walk already covered it, or it is the one noted path;
      // never by looking through your own or the system's folders.
      const looked = c.refusal === EXT_WHY.yours || c.refusal === EXT_WHY.system || c.refusal === EXT_WHY.top || tooWide(c.abs)
      if (pre && !pre.partial && !pre.link && !pre.missing) m = { bytes: pre.alloc, files: pre.files, newest: pre.newest, git: pre.git, partial: false }
      else if (c.refusal && looked) m = { bytes: 0, files: 0, newest: c.mtime, git: false, partial: true }
      else m = await measureOutside(c.abs, deadline)
    }
    // (When it arrived here counts as a change too: made, or moved in.)
    const known = c.born > 0
    const newest = Math.max(m.newest, c.born, c.moved)
    const it: DiskItem = {
      id: c.abs,
      path: c.abs,
      cls: 'external',
      source: 'external',
      kind: c.kind,
      bytes: m.bytes,
      files: m.files,
      newest,
      made: known ? c.born : 0,
      expired: false,
      deletable: true,
      why: '',
      outside: true,
      external: true,
      byGuard: true,
      ...(c.place ? { place: c.place } : {}),
      ...(m.partial ? { partial: true } : {})
    }
    items.push(it)
    const note = view.near(c.abs)
    if (c.refusal) {
      // Not Evani.App's to remove: listed with its size, whatever its age.
      it.listOnly = true
      it.deletable = false
      it.category = 'outside'
      it.origin = 'none'
      it.why = `${cap(c.how)}. ${c.refusal}`
      if (note?.by) it.creator = note.by
      if (note?.purpose) it.purpose = note.purpose
      continue
    }
    const proof = note?.created === true
    const again = proof && note!.again === true && view.inner(c.abs).every((e) => e.again === true)
    if (again) it.again = true
    const life = again ? lifetimeMs('tmp', o.settings, it.bytes) : EXTERNAL_TMP_DAYS * DAY_MS
    it.expired = !m.partial && newest > 0 && o.now - newest >= life
    it.why = it.expired ? (again && it.bytes >= BIG_TMP_BYTES ? 'Build or temp output over 250 MB, not touched for over a day' : 'Not changed for over a week') : 'Changed lately, so it may still be in use'
    if (m.partial) {
      it.deletable = false
      it.why = 'Too big to measure in one go; check again'
    } else if (!o.running) {
      it.deletable = false
      it.why = NO_RUNNING_WHY
    } else if (heldBy(c.abs, o.running)) {
      it.deletable = false
      it.why = IN_USE_WHY
    } else if (m.git && !proof) {
      it.deletable = false
      it.why = GIT_UNKNOWN_WHY
    }
    sortable.push(it)
    facts.set(it, { proof, again, git: m.git })
  }
  // (allowed: null: the guard has already placed every one of these outside the folders with a check of their own.)
  await sortItemsYielding(sortable, { realRoot: o.realRoot, lookup: view.lookup, now: o.now, allowed: null, jobState: o.jobState, jobUses: o.jobUses, jobAround: o.jobAround, env, ...(o.jobsOf ? { jobsOf: o.jobsOf } : {}) })
  for (const it of sortable) {
    const f = facts.get(it)!
    const tick = (why: string): void => {
      if (!reclaimable(it)) return
      it.tickOnly = true
      if (!it.why.includes(why)) it.why = it.why ? `${it.why}. ${why}` : why
    }
    const linked = !!it.job || !!it.jobs?.length
    if (!f.proof) {
      // A note without proof only says a job wrote there: it is linked to that job, never "made by" anyone.
      delete it.creator
      it.origin = linked ? 'jobs' : 'none'
      it.category = 'outside'
      tick(EXT_TICK.noProof)
    } else {
      it.category = f.again ? 'external-temp' : 'external-result'
      if (it.origin !== 'record') {
        it.origin = linked ? 'jobs' : 'none'
        tick(EXT_TICK.changed)
      } else if (!f.again) tick(EXT_TICK.result)
      if (f.git) tick(EXT_TICK.git)
    }
    if (!reclaimable(it)) delete it.tickOnly
    it.verdict = it.tickOnly ? 'unknown' : verdictOf(it.origin ?? 'none', reclaimable(it))
  }
  // A place that is only listed, holding something sorted on its own row: that row's size is not counted twice.
  for (const it of items) {
    if (!it.listOnly || it.kind !== 'dir') continue
    const k = sizeKey(it.path)
    for (const inner of sortable) {
      if (!under(k, sizeKey(inner.path))) continue
      it.bytes = Math.max(0, it.bytes - inner.bytes)
      it.files = Math.max(0, it.files - inner.files)
    }
  }
  return items
}

// Older versions and build caches found in one of Evani.App's own places outside its folders (the guard has passed
// each): sorted by the same code as inside, then held to the proof rule. Unless the record proves a step made it, and
// it has not changed outside the time that note covers, it waits for the owner's tick: Archived Versions' Automatic,
// the owner's press and the timer never take it. (Sorted handing the main process back as it goes.)
export async function sortOwnedVersions(
  items: DiskItem[],
  o: { realRoot: string; made: ReadonlyMap<string, MadeEntry> | null | undefined; now: number; jobState?: (job: string, topic?: boolean) => JobSeen; jobUses?: (abs: string) => boolean; jobAround?: (at: number, abs: string, until?: number) => JobAround; jobsOf?: (abs: string) => readonly string[]; env?: Env; born?: Born }
): Promise<void> {
  const env = o.env ?? process.env
  const view = recordView(o.made, o.realRoot, env)
  await sortItemsYielding(items, { realRoot: o.realRoot, lookup: view.lookup, now: o.now, allowed: null, jobState: o.jobState, jobUses: o.jobUses, jobAround: o.jobAround, env, ...(o.jobsOf ? { jobsOf: o.jobsOf } : {}) })
  for (const it of items) {
    it.external = true
    it.byGuard = true
    const note = view.near(it.path)
    let arrived = { made: 0, moved: 0 }
    try {
      arrived = arrivedAt((o.born ?? bornOf)(fs.lstatSync(it.path), it.path))
    } catch {
      // Gone meanwhile: nothing vouches for it.
    }
    const hit = view.lookup(it.path)
    const proven = note?.created === true && !!hit && noteCovers(hit, arrived.made, Math.max(it.newest, arrived.moved))
    if (proven) continue
    if (it.origin === 'record') {
      delete it.creator
      it.origin = it.job || it.jobs?.length ? 'jobs' : 'none'
    }
    if (reclaimable(it)) {
      it.tickOnly = true
      const why = note?.created ? EXT_TICK.changed : EXT_TICK.noProof
      if (!it.why.includes(why)) it.why = it.why ? `${it.why}. ${why}` : why
      it.verdict = 'unknown'
    } else it.verdict = verdictOf(it.origin ?? 'none', false)
  }
}

// ---- The system temp folder's own-named leftovers: two rows of the work folder's check ----

const TEMP_LOOK_MS = 3_000
const TEMP_SIZE_MS = 2_000
const TEMP_DELETE_MS = 120_000
const RECHECK_MS = 60_000 // a folder that goes by itself is looked through again first, for at most this long
// Evani.App's own per-run leftovers in the system temp folder are offered once nobody has touched them for a day (a
// week until the owner's "be more aggressive", 20 Nov 2026; Fable's plan R9). They are outside Evani.App's own
// folders, so they still go only by the owner's tick until the second switch (DISK_EXTERNAL_REMOVAL_READY) is on.
export const OWN_TEMP_DAYS = 1
const prefixOf = (name: string): string => name.replace(/[-_.][A-Za-z0-9]{4,}$/, '').replace(/[-_.]\d+$/, '') || name

// May this entry of the temp folder be offered? A per-run name of Evani.App's own, a real folder or file (never a
// link), not a working copy, the guard agrees, and its top has not changed for a week. (A delete looks deeper.)
async function tempOffer(tempDir: string, name: string, homes: ExternalHomes, now: number, d: ExternalDeps, born?: Born): Promise<{ abs: string; newest: number } | null> {
  if (!isRunTempName(name)) return null
  const abs = nodePath.join(tempDir, name)
  let st: fs.Stats
  try {
    st = await fs.promises.lstat(abs)
  } catch {
    return null
  }
  if (st.isSymbolicLink()) return null
  const arrived = arrivedAt((born ?? bornOf)(st, abs))
  const newest = Math.max(st.mtimeMs, arrived.made, arrived.moved)
  if (now - newest < OWN_TEMP_DAYS * DAY_MS) return null
  if (st.isDirectory() && fs.existsSync(nodePath.join(abs, '.git'))) return null
  if (externalRefusal(abs, homes, d) !== null) return null
  return { abs, newest }
}

// The two rows: what may be ticked (per-run leftovers no one has touched for a week), and what stays (in use, new,
// or a folder Evani.App keeps using under a fixed name). `skip`: entries listed on a row of their own.
export async function tempRows(
  tempDir: string,
  o: { now: number; running: string[] | null; homes: ExternalHomes; skip?: readonly string[]; lookMs?: number; sizeMs?: number; born?: Born },
  d: ExternalDeps = {}
): Promise<DiskItem[]> {
  let names: string[]
  try {
    names = (await fs.promises.readdir(tempDir)).filter((n) => isOwnName(n))
  } catch {
    return []
  }
  const skip = new Set((o.skip ?? []).map(sizeKey))
  names = names.filter((n) => !skip.has(sizeKey(nodePath.join(tempDir, n))))
  if (!names.length) return []
  const offered: { abs: string; newest: number }[] = []
  const kept: string[] = []
  const lookEnd = Date.now() + (o.lookMs ?? TEMP_LOOK_MS)
  let unseen = 0
  let n = 0
  for (const name of names) {
    if (Date.now() > lookEnd) {
      unseen++
      kept.push(name)
      continue
    }
    const hit = o.running ? await tempOffer(tempDir, name, o.homes, o.now, d, o.born) : null
    if (hit && !heldBy(hit.abs, o.running!)) offered.push(hit)
    else kept.push(name)
    if (++n % 200 === 0) await yieldNow()
  }
  const top = (list: readonly string[]): string => {
    const by = new Map<string, number>()
    for (const x of list) by.set(prefixOf(x), (by.get(prefixOf(x)) ?? 0) + 1)
    return [...by]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([p, c]) => `${p} ${c.toLocaleString('en-GB')}`)
      .join(', ')
  }
  const sizeEnd = Date.now() + (o.sizeMs ?? TEMP_SIZE_MS)
  const sizeOf = async (list: readonly string[]): Promise<{ bytes: number; files: number; partial: boolean }> => {
    const t = { bytes: 0, files: 0, partial: false }
    for (const abs of list) {
      if (Date.now() > sizeEnd) {
        t.partial = true
        break
      }
      const m = await measureOutside(abs, sizeEnd)
      t.bytes += m.bytes
      t.files += m.files
      if (m.partial) t.partial = true
    }
    return t
  }
  const base = { path: tempDir, cls: 'external' as const, source: 'external' as const, kind: 'dir' as const, outside: true, external: true, byGuard: true, category: 'outside' as const, origin: 'none' as const, verdict: 'unknown' as const }
  const rows: DiskItem[] = []
  if (offered.length) {
    const s = await sizeOf(offered.map((x) => x.abs))
    const names2 = offered.map((x) => nodePath.basename(x.abs))
    rows.push({
      ...base,
      id: TEMP_ROW_ID,
      bytes: s.bytes,
      files: s.files,
      newest: Math.max(...offered.map((x) => x.newest)),
      expired: true,
      deletable: true,
      tickOnly: true,
      entries: offered.length,
      why: `${offered.length.toLocaleString('en-GB')} leftover${offered.length === 1 ? '' : 's'} of Evani.App’s tests and tools, none touched for over a day (${top(names2)})${s.partial ? '; sized in part' : ''}. ${EXT_TICK.temp}`
    })
  }
  if (kept.length) {
    const s = await sizeOf(kept.map((x) => nodePath.join(tempDir, x)))
    rows.push({
      ...base,
      id: TEMP_KEPT_ROW_ID,
      bytes: s.bytes,
      files: s.files,
      newest: o.now,
      expired: false,
      deletable: false,
      entries: kept.length,
      why: `${kept.length.toLocaleString('en-GB')} of Evani.App’s own entries that stay: changed in the last day, in use, or kept under a fixed name by Evani.App itself (${top(kept)})${unseen ? `; ${unseen.toLocaleString('en-GB')} not looked at yet` : ''}${s.partial ? '; sized in part' : ''}`
    })
  }
  return rows
}

// ---- Deleting (only what a preview listed, each looked at again as it goes) ----

export interface DeleteExternalOptions {
  homes: ExternalHomes | null // the project's homes as they are now (null: none known, so nothing goes)
  running?: () => Promise<string[] | null>
  now: number
  byItself?: boolean // not the owner's own tick (the timer, his press on Check): only what needs no tick
  // With `byItself`: the owner's press of "Check and remove what can go" (7 Dec 2026), his word for everything Safe to
  // delete: what the check made Safe to delete does not wait for a tick; every other look of a removal by itself runs
  // (proof on record that a step made it, its jobs, the whole folder looked through again).
  press?: boolean
  jobState?: (job: string, topic?: boolean) => JobSeen
  jobUses?: (abs: string) => boolean
  jobAround?: (at: number, abs: string, until?: number) => JobAround
  extDeps?: ExternalDeps
  env?: Env
  log?: (line: string) => void
  born?: Born
  tempBudgetMs?: number
  recheckMs?: number // how long one folder may be looked through again before it goes by itself (default RECHECK_MS)
  // The list of what was removed (diskRemovedCore.ts): each thing is written down right before it goes, and one that
  // can't be written down stays, unless the owner ticked it himself.
  notes?: RemovalNotes
  // Progress and a stop between items (diskRemoveHooks.ts); never skips a check.
  hooks?: RemoveHooks
}

export async function deleteExternal(scan: DiskScan, ids: readonly string[], o: DeleteExternalOptions): Promise<DeleteResult> {
  const result: DeleteResult = watched({ deleted: [], skipped: [], freed: 0 }, o.hooks)
  const skip = (id: string, why: string): void => void result.skipped.push({ id, why })
  const running = await (o.running ?? (async () => null))().catch(() => null)
  if (!running) {
    for (const id of ids) skip(id, 'Couldn’t check which programs are running, so nothing was deleted')
    return result
  }
  const env = o.env ?? process.env
  const homes = o.homes
  const view = recordView(readMade(scan.root), scan.root, env)
  for (const id of ids) {
    if (stopped(o.hooks)) break
    started(o.hooks, id)
    const it = scan.items.find((i) => i.id === id && i.cls === 'external')
    if (!it || it.listOnly || !reclaimable(it)) {
      skip(id, 'Not something this check offered')
      continue
    }
    if (!homes) {
      skip(id, EXT_WHY.notOwned)
      continue
    }
    if (o.byItself && it.tickOnly && !(o.press && firmOf(it) === 'safe')) {
      skip(id, 'It waits for your own tick')
      continue
    }
    if (id === TEMP_ROW_ID) {
      // The temp folder's leftovers: listed again now, each one looked at again before it goes.
      if (!homes.temp || sizeKey(homes.temp) !== sizeKey(it.path)) {
        skip(id, EXT_WHY.notOwned)
        continue
      }
      const end = Date.now() + (o.tempBudgetMs ?? TEMP_DELETE_MS)
      let names: string[] = []
      try {
        names = await fs.promises.readdir(homes.temp)
      } catch {
        skip(id, EXT_WHY.unread)
        continue
      }
      let gone = 0
      let freed = 0
      let left = 0
      for (const name of names) {
        if (Date.now() > end) {
          left++
          continue
        }
        const hit = await tempOffer(homes.temp, name, homes, o.now, o.extDeps ?? {}, o.born)
        if (!hit) continue
        if (heldBy(hit.abs, running) || o.jobUses?.(hit.abs) || o.now - (await shallowNewest(hit.abs)) < OWN_TEMP_DAYS * DAY_MS) continue
        const m = await measureOutside(hit.abs, end)
        // (Each leftover is written down on its own, under the row's id.)
        if (o.notes && !o.notes.before(id, hit.abs, m.bytes)) {
          left++
          continue
        }
        try {
          await removeNoFollow(hit.abs, fileStep(o.hooks))
          gone++
          freed += m.bytes
        } catch {
          o.notes?.failed(id, false, 'Couldn’t delete it all')
          left++
        }
      }
      if (gone) {
        result.deleted.push({ id, bytes: freed })
        result.freed += freed
        o.log?.(`disk clean-up: removed ${gone} of Evani.App's own leftovers from the system temp folder (${freed} bytes)${left ? `, ${left} left for the next check` : ''}`)
      } else skip(id, left ? 'The time ran out before any could be removed: check again' : 'None of them can go now (in use, or changed since the check)')
      continue
    }
    const why = await (async (): Promise<string | null> => {
      const refusal = externalRefusal(it.path, homes, o.extDeps ?? {})
      if (refusal) return refusal
      let st: fs.Stats
      try {
        st = await fs.promises.lstat(it.path)
      } catch {
        return 'Already gone'
      }
      if (st.isSymbolicLink()) return EXT_WHY.link
      if (st.isDirectory() && isLinkedCopy(it.path)) return LINKED_COPY_WHY
      if (heldBy(it.path, running)) return IN_USE_WHY
      // Its jobs as they stand now: one that is unfinished or on hold keeps it, whoever ticked it.
      const jobs = it.jobs ?? (it.job ? [it.job] : [])
      const state = jobsState(jobs, o.jobState, it.jobsMore)
      if (state === 'open') return JOB_WHY
      if (state === 'held') return JOB_HELD_WHY
      if (o.jobUses?.(it.path)) return JOB_USES_WHY
      if (o.byItself) {
        // By itself: only with the proof still on record, every question about jobs answered, and none of them
        // leaving a job on hold that could have written in it.
        if (state === 'left') return JOB_LEFT_WHY
        if (state === 'unknown') return JOB_UNKNOWN_WHY
        if (view.near(it.path)?.created !== true) return 'No longer on record as something Evani.App made'
        if (!o.jobState || !o.jobUses || !o.jobAround) return 'Who still needs it can’t be asked here'
        const around = [o.jobAround(it.newest, it.path), o.jobAround(it.made ?? 0, it.path, it.newest)]
        if (around.some((a) => a !== 'none')) return 'A job that is not finished, or is on hold, may have been working in it'
      }
      const arrived = arrivedAt((o.born ?? bornOf)(st, it.path))
      const newestNow = Math.max(await shallowNewest(it.path), arrived.made, arrived.moved)
      if (newestNow > it.newest + CHANGED_SLACK_MS) return CHANGED_SINCE_WHY
      if (o.byItself && st.isDirectory()) {
        // By itself: the whole folder is looked through again, as a delete inside a project does (the final look,
        // E1: the top two levels alone missed a film written four folders down after the list was made). Anything
        // newer than the list, or a git project that was not there then, keeps it; so does a folder too big to look
        // through in the time.
        const m = await measureOutside(it.path, Date.now() + (o.recheckMs ?? RECHECK_MS))
        if (m.partial) return 'Too big to look through again in one go, so it stays: check again'
        if (m.newest > it.newest + CHANGED_SLACK_MS) return CHANGED_SINCE_WHY
        if (m.git) return EXT_TICK.git
      }
      return null
    })()
    if (why) {
      skip(id, why)
      continue
    }
    // Written down first (removal is permanent): what can't be written down is not removed by itself.
    if (o.notes && !o.notes.before(id, it.path, it.bytes)) {
      skip(id, NOT_NOTED_WHY)
      continue
    }
    try {
      await removeNoFollow(it.path, fileStep(o.hooks))
      result.deleted.push({ id, bytes: it.bytes })
      result.freed += it.bytes
      forgetMade(scan.root, [it.path], { env }) // off the record of what was made
      o.log?.(`disk clean-up: deleted ${it.path} outside the project folder (${it.bytes} bytes)`)
    } catch (e) {
      const left = removalLeft(e, it.bytes)
      o.notes?.failed(id, it.kind === 'dir', left.why)
      result.freed += left.freed
      result.skipped.push({ id, why: left.why, ...(left.freed ? { freed: left.freed } : {}) })
    }
  }
  return result
}
