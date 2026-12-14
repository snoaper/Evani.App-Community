// Disk clean-up's 2-day hold (no Electron; the owner's words of 9 Dec 2026 are in SAFE-52). What Disk clean-up removes
// is MOVED into a hold folder on the
// same drive instead of deleted, whenever that drive has room for it, and deleted for good 2 days later (purgeHold).
//
//   - Has the space: a hold on the same drive is a rename, so it takes no extra room; it only delays the freeing. So the
//     drive "has the space" while its free space, as it stands, is at or above a reserve kept free for the PC to work:
//     5% of the drive, at least 10 GB and at most 30 GB (holdReserve; on this owner's 1.8 TB drive: 30 GB). Judged item
//     by item, with what this run already deleted for good counted as freed: on a drive below the reserve the first
//     removals go for good only until the drive is over its reserve again, and everything after that is held. So as much as fits
//     is held, and only what really can't be is deleted for good (review of 10 Dec 2026, finding 4; until then one rule,
//     free >= max(15% of the drive, 50 GB), held nothing at all on the owner's drive).
//   - Hold places: inside a project `<project>/.evani/hold/` (made like every `.evani` folder: evaniDirCore.ts
//     evaniHoldDir), in Evani.App's work folder `<work>/evani-hold/` (never listed by its scan: diskScanCore.ts
//     WORK_KEEP), in the data folder `<data>/disk-hold/`.
//   - Outside those places (see SAFE-52: an External Project Files folder, a leftover in the system temp folder, a
//     copy elsewhere), or on another drive than its place: held on its OWN drive, under the same
//     reserve rule (REVIEW-2 of 10 Dec 2026, finding 1): in the work folder's hold when the work folder is on that drive,
//     else the data folder's, else `<that drive>/evani-hold/` (kind 'drive'; Put back anywhere on that drive). A piece of
//     a tree that sits on another drive than the rest (EXDEV) gets its own hold on its own drive the same way
//     (pieceHolds). Only a drive short of its reserve deletes for good.
//   - A hold place that is a link or junction, or is reached through one, is never used (holding, listing, purging or
//     putting back): a planned hold whose folder can't be made safely removes nothing (EHOLD).
//   - Each removal gets its own `<hold>/h-<ms>-<rand>/`, holding the moved tree under its own name and `held.json`
//     { from, at, until, bytes }, written BEFORE anything moves (makeHoldDir; its bytes filled in afterwards), so a
//     crash mid-move still leaves a hold the list shows with Put back (diskScanCore.ts removeNoFollow does the move
//     through fastRemoveCore.ts).
//   - holdPlanFor gives the same answer to the "Recently removed" note (written BEFORE the removal; it records the hold
//     folder as `heldIn`) and to the move: a path's plan is kept until the remover takes it (takeHoldPlan), at most
//     PLAN_KEEP_MS for ordinary plans. Refusals last until consumed. A planned hold whose folder can't be
//     made is not removed at all (diskScanCore.ts removeNoFollow: fail closed).
//   - Purge: every hold older than 2 days; and, on a drive below its reserve, the oldest holds first until it is back
//     above it (never one made in the last two minutes).
//   - Settings' "Held for 2 days" (listHeld) shows each hold; Show opens its folder; Put back (putBack) moves it to
//     where it was, never over something that is there now, never outside the place it was held from.
//   - Unconfigured (the default, and every test that doesn't configure it): no hold at all; removal is as before.
// Spec: .evani/tmp/disk-autonomous/SPEC.md "The 2-day hold". Tests: tests/diskHold.test.mjs (temp folders only).

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { extended, plain, removeTree } from './fastRemoveCore'
import { evaniHoldDir } from './evaniDirCore'
import { CACHE_MANIFEST, cacheManifestMatches, planCachePurge, purgeCacheEntries, type CachePurgePlan, type CargoProof } from './diskCacheProof'
import type { HeldItem, PutBackResult } from '../shared/diskRemoved'

export const HOLD_DAYS = 2
// The free space kept for the PC to work while holds sit on its drive: 5% of the drive, between 10 GB and 30 GB.
export const HOLD_RESERVE_FRACTION = 0.05
export const HOLD_RESERVE_MIN = 10 * 1024 ** 3
export const HOLD_RESERVE_MAX = 30 * 1024 ** 3
const DAY = 86_400_000
const SPACE_MS = 60_000 // how long one reading of a drive's free space is used (with what was deleted since added)
const PLAN_KEEP_MS = 10 * 60_000 // how long a path's plan waits for the remover to take it
export const YOUNG_MS = 2 * 60_000 // a hold this new may still be filling: a drive short of space never purges it early
const HOLD_NAME = /^h-(\d+)-[0-9a-z]+$/i

export type HoldKind = 'project' | 'work' | 'data' | 'drive' // ('drive': an outside thing, held on its own drive)
export interface HoldRoot {
  root: string
  kind: HoldKind
}
export interface HoldSpace {
  total: number
  free: number
}
export interface HoldPlan {
  source?: string // checked origin, bound to the plan before the removal note is written
  base: string // the hold place (…/.evani/hold, …/evani-hold, …/disk-hold)
  dir: string // this removal's own folder in it (h-<ms>-<rand>)
  until: number // when it is deleted for good (ms)
  kind?: HoldKind // the place it is held for ('drive': outside every configured place)
  root?: string // that place's folder (for 'drive': the drive's root)
  own?: boolean // in the drive's own `evani-hold` (on Evani.App's register: registerSet)
  blocked?: boolean // it would sit inside the thing removed: never made (EHOLD)
}
export interface HoldConfig {
  lowSpace?: () => void
  roots: () => HoldRoot[]
  space?: (p: string) => HoldSpace | null
  now?: () => number
  log?: (line: string) => void
  days?: number
  reserveFraction?: number
  reserveMin?: number
  reserveMax?: number
  /** The drives whose own `evani-hold` is listed and purged (default: every drive letter on Windows, `/` elsewhere). */
  drives?: () => string[]
  /** A drive's own hold place (default `<drive root>/evani-hold`). */
  driveBase?: (driveRoot: string) => string
  /** The volume a path is on (default: its nearest existing folder's `dev`); tests give another. */
  deviceOf?: (p: string) => number | null
  /** Evani.App's register of the holds it made in drives' own `evani-hold` (a file in its data folder); none: kept in
   *  memory only. */
  register?: string
}

interface Config {
  lowSpace?: () => void
  roots: () => HoldRoot[]
  space: (p: string) => HoldSpace | null
  now: () => number
  log: (line: string) => void
  days: number
  reserveFraction: number
  reserveMin: number
  reserveMax: number
  drives: () => string[]
  driveBase: (driveRoot: string) => string
  deviceOf: (p: string) => number | null
  register?: string
}

const WIN = process.platform === 'win32'
let cfg: Config | null = null
// Each drive's last reading, and what has been planned for deletion for good on it since (counted as freed).
const spaceSeen = new Map<string, { at: number; s: HoldSpace | null; freed: number }>()
const planSeen = new Map<string, { at: number; place: string; plan: HoldPlan | null }>()
let purging: Promise<{ purged: number; freed: number }> | null = null
// The drives' own hold places used in this process (listed and purged even when `drives` doesn't name them).
const driveBases = new Map<string, { base: string; root: string }>()

// The drive's free space, read at the nearest folder that is there.
function statSpace(p: string): HoldSpace | null {
  let q = path.resolve(p)
  for (;;) {
    try {
      const s = fs.statfsSync(q)
      return { total: Number(s.blocks) * Number(s.bsize), free: Number(s.bavail) * Number(s.bsize) }
    } catch {
      const up = path.dirname(q)
      if (up === q) return null
      q = up
    }
  }
}

export function configureHold(o: HoldConfig): void {
  cfg = {
    lowSpace: o.lowSpace,
    roots: o.roots,
    space: o.space ?? statSpace,
    now: o.now ?? Date.now,
    log: o.log ?? (() => {}),
    days: o.days ?? HOLD_DAYS,
    reserveFraction: o.reserveFraction ?? HOLD_RESERVE_FRACTION,
    reserveMin: o.reserveMin ?? HOLD_RESERVE_MIN,
    reserveMax: o.reserveMax ?? HOLD_RESERVE_MAX,
    drives: o.drives ?? defaultDrives,
    driveBase: o.driveBase ?? ((r) => path.join(r, 'evani-hold')),
    deviceOf: o.deviceOf ?? statDevice,
    ...(o.register ? { register: o.register } : {})
  }
  spaceSeen.clear()
  // Changing settings cannot turn a pending refusal into permission to delete.
  for (const [key, seen] of planSeen) if (!seen.plan?.blocked) planSeen.delete(key)
  driveBases.clear()
  driveHeld.clear()
  driveHeldRead = false
}

// Every drive letter but the floppy ones on Windows (a letter with no drive just has no hold); the root elsewhere.
const defaultDrives = (): string[] => (WIN ? 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => `${l}:\\`) : ['/'])

// The volume a path is on: its nearest existing folder's device number (null: none can be read).
function statDevice(p: string): number | null {
  let q = path.resolve(plain(p))
  for (;;) {
    try {
      const d = Number(fs.statSync(q).dev)
      return Number.isFinite(d) ? d : null
    } catch {
      const up = path.dirname(q)
      if (up === q) return null
      q = up
    }
  }
}

/** No hold again (tests). */
export function resetHold(): void {
  cfg = null
  spaceSeen.clear()
  planSeen.clear()
  purging = null
  heldLog.length = 0
  driveBases.clear()
  driveHeld.clear()
  driveHeldRead = false
}

/** The free space a drive of `total` bytes keeps while holds sit on it (5% of it, between 10 GB and 30 GB). */
export function holdReserve(total: number, c: Pick<Config, 'reserveFraction' | 'reserveMin' | 'reserveMax'> = { reserveFraction: HOLD_RESERVE_FRACTION, reserveMin: HOLD_RESERVE_MIN, reserveMax: HOLD_RESERVE_MAX }): number {
  const t = Number.isFinite(total) && total > 0 ? total : 0
  return Math.min(c.reserveMax, Math.max(c.reserveMin, c.reserveFraction * t))
}

// What this process moved into the hold (not deleted): each held removal's start (its plan's time) and bytes.
const heldLog: { at: number; bytes: number }[] = []
const HELD_LOG_MAX = 50_000
/** Told by the remover (diskScanCore.ts removeNoFollow) when a removal that started at `at` held `bytes`. */
export function recordHeld(at: number, bytes: number): void {
  if (!Number.isFinite(at) || !Number.isFinite(bytes) || bytes < 0) return
  heldLog.push({ at, bytes })
  if (heldLog.length > HELD_LOG_MAX) heldLog.splice(0, heldLog.length - HELD_LOG_MAX)
}
/** The bytes moved into the hold by removals that started at or after `at`, in this process. */
export function heldBytesSince(at: number): number {
  let n = 0
  for (const h of heldLog) if (h.at >= at) n += h.bytes
  return n
}

const norm = (p: string): string => {
  const r = path.resolve(p).replace(/[\\/]+$/, '') || path.resolve(p)
  return WIN ? r.toLowerCase() : r
}
const within = (child: string, parent: string): boolean => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)
const driveOf = (p: string): string => {
  const r = path.parse(path.resolve(p)).root
  return WIN ? r.toLowerCase() : r
}

const baseOf = (r: HoldRoot): string => (r.kind === 'project' ? path.join(r.root, '.evani', 'hold') : r.kind === 'work' ? path.join(r.root, 'evani-hold') : path.join(r.root, 'disk-hold'))

function rootsNow(c: Config): { roots: HoldRoot[]; invalid: boolean } {
  const roots: HoldRoot[] = []
  let invalid = false
  try {
    for (const r of c.roots()) {
      // A configured folder may end in "\.". Never resolve a parent traversal or a drive-less name.
      const root = typeof r?.root === 'string' && recoveryPath(WIN ? r.root.replace(/([\\/])\.$/, '$1') : r.root)
      if (root && (r.kind === 'project' || r.kind === 'work' || r.kind === 'data')) roots.push({ root, kind: r.kind })
      else invalid = true
    }
  } catch {
    invalid = true
  }
  return { roots, invalid }
}

// Two paths on the same drive: the same drive letter (Windows) and, when both can be read, the same volume.
function sameDrive(c: Config, a: string, b: string): boolean {
  if (WIN && driveOf(a) !== driveOf(b)) return false
  const da = c.deviceOf(a)
  const db = c.deviceOf(b)
  return da !== null && db !== null ? da === db : driveOf(a) === driveOf(b)
}

// The root of the drive (volume) a path is on: the highest folder above it on the same volume.
function driveRootOf(c: Config, p: string): string {
  let q = path.resolve(plain(p))
  const dev = c.deviceOf(q)
  for (;;) {
    const up = path.dirname(q)
    if (up === q) return q
    if (dev !== null) {
      const d = c.deviceOf(up)
      if (d !== null && d !== dev) return q
    }
    q = up
  }
}

/** No link or junction anywhere on the way to `p`: each part of it that exists is a real folder or file, never a link.
 *  A hold place reached through one would move held things to, and purge them at, wherever it points (REVIEW-2 of
 *  10 Dec 2026, finding 6). */
export function linkFree(p: string): boolean {
  let q = path.resolve(plain(p))
  for (;;) {
    const up = path.dirname(q)
    if (up === q) return true // (a drive's or the file system's root: never a link)
    let there = true
    try {
      if (fs.lstatSync(extended(q)).isSymbolicLink()) return false
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return false // (can't be told: not used)
      there = false
    }
    // lstat calls a junction written with a volume name (\\?\Volume{…}\…) a folder; its parent's listing calls every
    // reparse point a link (REVIEW of 11 Dec 2026, p2).
    if (there && !reparseFreeIn(up, path.basename(q))) return false
    q = up
  }
}

// Is `name` in folder `dir` no reparse point (a junction or link of any kind)? Read from the folder's own listing; a
// folder that can't be listed: its real path must be the path itself.
function reparseFreeIn(dir: string, name: string): boolean {
  try {
    const want = WIN ? name.toLowerCase() : name
    const list = fs.readdirSync(extended(dir), { withFileTypes: true })
    const e = list.find((d) => (WIN ? d.name.toLowerCase() : d.name) === want)
    if (e) return !e.isSymbolicLink()
    // Not listed under this name (an 8.3 short name, JUNCTI~1): the listed entry that is the very same item (the same
    // file id, read without following it) must be no link; none found, or no file id: not used (short review of 11 Dec
    // 2026, finding 2). (Its real path alone can't tell: a junction may point at a folder beside it.)
    try {
      const me = fs.lstatSync(extended(path.join(dir, name)), { bigint: true })
      if (!me.ino) return false
      // An unreadable entry or a second match leaves the short name ambiguous.
      let found = false
      for (const d of list) {
        const s = fs.lstatSync(extended(path.join(dir, d.name)), { bigint: true })
        if (s.ino !== me.ino || s.dev !== me.dev) continue
        if (found || d.isSymbolicLink()) return false
        found = true
      }
      return found
    } catch {
      return false
    }
  } catch {
    try {
      return norm(fs.realpathSync.native(path.join(dir, name))) === norm(path.join(dir, name))
    } catch {
      return false
    }
  }
}

// One key per drive (its letter on Windows; elsewhere the place itself, since a mount can be anywhere). A drive kind's
// root is its volume's own root, so a volume mounted in a folder has a key of its own.
const spaceKey = (r: HoldRoot): string => (WIN && (r.kind !== 'drive' || norm(path.parse(path.resolve(r.root)).root) === norm(r.root)) ? driveOf(r.root) : norm(r.root))

// The drive's free space now: its reading (at most a minute old) plus what was planned for deletion for good since.
function spaceFor(c: Config, r: HoldRoot, fresh = false): HoldSpace | null {
  const key = spaceKey(r)
  const at = c.now()
  const seen = spaceSeen.get(key)
  if (!fresh && seen && Math.abs(at - seen.at) < SPACE_MS) return seen.s ? { total: seen.s.total, free: seen.s.free + seen.freed } : null
  let s: HoldSpace | null = null
  try {
    s = c.space(r.root)
  } catch {
    s = null
  }
  spaceSeen.set(key, { at, s, freed: 0 })
  return s
}

// "Has the space": the drive's free space is at or above its reserve. Unknown: no (deleted for good, as before).
const roomy = (c: Config, s: HoldSpace | null): boolean => !!s && Number.isFinite(s.total) && Number.isFinite(s.free) && s.free >= holdReserve(s.total, c)

// The place a path is held in (the nearest configured place holding it), or null.
function placeFor(roots: HoldRoot[], key: string): HoldRoot | null {
  let best: HoldRoot | null = null
  let bestLen = -1
  for (const r of roots) {
    const nr = norm(r.root)
    if (key === nr || !within(key, nr)) continue // (the place itself is never held)
    if (nr.length > bestLen) {
      best = r
      bestLen = nr.length
    }
  }
  return best
}

// Where a path is held: its nearest configured place when that place's hold is on the same drive; else its own drive's
// (the work folder's hold on that drive, else the data folder's, else the drive's own `evani-hold`). Null: never held
// (a configured place itself, or a folder holding one).
type HoldPlace = { r: HoldRoot; base: string; own?: boolean }
function placeOf(c: Config, abs: string): HoldPlace | 'blocked' | null {
  try {
    return findPlace(c, abs)
  } catch {
    return 'blocked'
  }
}

function findPlace(c: Config, abs: string): HoldPlace | 'blocked' | null {
  const { roots, invalid } = rootsNow(c)
  if (invalid) return 'blocked'
  const key = norm(abs)
  for (const r of roots) if (within(norm(r.root), key)) return null // (a place itself, or what holds it, is never held)
  const best = placeFor(roots, key)
  if (best && sameDrive(c, abs, baseOf(best))) return { r: best, base: baseOf(best) }
  const root = driveRootOf(c, abs)
  const r: HoldRoot = { root, kind: 'drive' }
  for (const kind of ['work', 'data'] as const) for (const w of roots) if (w.kind === kind && sameDrive(c, abs, baseOf(w))) return { r, base: baseOf(w) }
  const base = recoveryPath(c.driveBase(root))
  return base && sameDrive(c, abs, base) ? { r, base, own: true } : 'blocked'
}

// Null can mean permanent removal. An ambiguous path must instead force EHOLD.
const blockedPlan = (): HoldPlan => ({ base: '', dir: '', until: 0, blocked: true })

/** Where this removal is held and until when, or null: deleted for good (no hold configured, the drive below its
 *  reserve, or the thing is a configured place, the hold itself or holds it). Held on its own drive when it is
 *  outside every configured place (placeOf). `bytes`: its size, when
 *  known: a removal planned for good counts as freed on its drive for the next ones (so as much as fits is held). The
 *  same answer until the remover takes it (takeHoldPlan). Only ordinary plans expire. */
export function holdPlanFor(abs: string, bytes?: number, requireHold = false): HoldPlan | null {
  const c = cfg
  if (!c) return null
  const source = holdSource(abs)
  if (!source) return blockedPlan()
  const place = placeOf(c, source)
  const key = norm(source)
  const identity = place && place !== 'blocked' ? JSON.stringify([place.r.kind, place.r.root, place.base, place.own]) : ''
  const at = c.now()
  const seen = planSeen.get(key)
  if (seen?.plan?.blocked) return seen.plan
  if (seen && Math.abs(at - seen.at) < PLAN_KEEP_MS) {
    // Keep a refusal until the remover consumes it, even if a later lookup would allow permanent removal.
    if (place === 'blocked' || seen.place !== identity) seen.plan = blockedPlan()
    return seen.plan
  }
  const plan = place === 'blocked' ? blockedPlan() : planOf(c, source, at, place, bytes, requireHold).plan
  if (planSeen.size > 20_000) for (const [k, v] of planSeen) if (!v.plan?.blocked && Math.abs(at - v.at) >= PLAN_KEEP_MS) planSeen.delete(k)
  planSeen.set(key, { at, place: identity, plan })
  return plan
}

/** The remover's turn: the plan the note was written with (and forgotten, so a later removal of the same path plans
 *  again), or a plan made now. */
export function takeHoldPlan(abs: string): HoldPlan | null {
  const plan = holdPlanFor(abs)
  const source = recoveryPath(abs)
  if (source) planSeen.delete(norm(source))
  return plan
}

// Ordinary scratch can be deleted outright on a full disk. A configured Git copy
// cannot. Never count anticipated savings or a stale reading as space for its hold.
export function copySpaceAvailable(abs: string): boolean {
  const c = cfg
  if (!c) return true
  const source = holdSource(abs)
  const place = source && placeOf(c, source)
  if (!place || place === 'blocked') return false
  const s = spaceFor(c, place.r, true)
  return !!s && s.total > 0 && s.free <= s.total && roomy(c, s)
}

export function copyPlanSafe(abs: string, plan: HoldPlan | null): boolean {
  return cfg ? !!plan && !plan.blocked && copySpaceAvailable(abs) : plan === null
}

// The plan, and whether "no hold" means its drive is short of its reserve (`short`: deleted for good) rather than that
// it is never held. Outside every configured place a hold that would sit inside the thing itself (a volume mounted in a
// folder of the tree being removed) can't be made: a `blocked` plan, so the remover removes nothing (EHOLD).
function planOf(c: Config, abs: string, at: number, place: HoldPlace | null, bytes?: number, requireHold = false): { plan: HoldPlan | null; short: boolean } {
  const key = norm(abs)
  if (!place) return { plan: null, short: false }
  const { r, base } = place
  const nb = norm(base)
  const dir = path.join(base, `h-${at}-${randomBytes(2).toString('hex')}`)
  const until = at + c.days * DAY
  if (within(key, nb) || within(nb, key)) {
    // Already in the hold, or the hold is inside it.
    return { plan: r.kind === 'drive' ? { base, dir, until, kind: r.kind, root: r.root, blocked: true } : null, short: false }
  }
  const space = spaceFor(c, r, requireHold)
  // A cache is always parked whole on the same volume before any purge,
  // including when space is short. No reliable reading means no move.
  if (requireHold && (!space || !Number.isFinite(space.free) || space.free <= 0 ||
      !Number.isFinite(space.total) || space.total < space.free)) return { plan: blockedPlan(), short: false }
  if (!requireHold && !roomy(c, space)) {
    // Deleted for good: the drive gets that back, so the next removals may be held.
    const seen = spaceSeen.get(spaceKey(r))
    if (seen && Number.isFinite(bytes) && (bytes as number) > 0) seen.freed += bytes as number
    return { plan: null, short: true }
  }
  const own = place.own
  if (r.kind === 'drive') driveBases.set(nb, { base, root: r.root })
  return { plan: { source: abs, base, dir, until, kind: r.kind, root: r.root, ...(own ? { own: true } : {}) }, short: false }
}

// ---- The drives' own holds: only what Evani.App made there counts ----
//
// `<drive>/evani-hold` sits at a drive's top, where any local user may make folders, so a hold folder there is listed,
// put back or purged only when Evani.App's own register (in its data folder: diskClean.ts `register`) says it made it,
// and Put back sends it only to where the register says it came from, never where a note found there says (review of
// 11 Dec 2026). The work and data folders' holds are in the user's own folders and a project's in his project.
export interface CopyFence { folder: string; aside: string; admin: string; hold: string; reason: string; adminId: string; lockId: string; markerId: string }
interface HoldRegistration {
  cache?: CargoProof
  dir: string
  from: string
  folderId?: string
  survivor?: string
  configured?: boolean
  fence?: CopyFence
  // Written before any payload file is removed. An incomplete expiry can
  // only finish expiring, never be presented as a complete restore.
  expiring?: { bytes: number; payloadId?: string }
}
const driveHeld = new Map<string, HoldRegistration>()

// A pathname alone can be reused after a hold is renamed. Never adopt a replacement
// (or infer an identity for old holds that predate this check).
export function recoveryIdentity(dir: string, file = false): string | null {
  try {
    const st = fs.lstatSync(extended(dir), { bigint: true })
    if (!(file ? st.isFile() : st.isDirectory()) || st.isSymbolicLink() || !st.ino) return null
    return `${st.dev}:${st.ino}:${st.birthtimeNs}`
  } catch {
    return null
  }
}
const folderIdentity = (dir: string) => recoveryIdentity(dir)
export const recoveryFile = (folder: string) => folder + '.evani-recovery.json'
export const fenceRecord = ({ folder, aside, admin, hold, reason, adminId }: Omit<CopyFence, 'markerId' | 'lockId'>) =>
  JSON.stringify({ folder, aside, admin, hold, reason, adminId })

function absent(p: string): boolean {
  try { fs.lstatSync(extended(p)); return false } catch (e) { return code(e) === 'ENOENT' }
}

// Neither the marker beside a copy nor its .git file alone authorizes unlocking.
// Only the independently registered pair, including the original file ids, does.
export function fenceMatches(f: CopyFence, retry = false): boolean {
  return fenceAt(f, f.folder, retry)
}

function fenceAt(f: CopyFence, location: string, retry: boolean): boolean {
  try {
    const marker = recoveryFile(f.folder)
    const lock = path.join(f.admin, 'locked')
    const gitdir = path.join(f.admin, 'gitdir')
    if (!f.adminId || !f.lockId || !f.markerId || !linkFree(marker) || !linkFree(lock) || !linkFree(gitdir) ||
        folderIdentity(f.admin) !== f.adminId || path.basename(path.dirname(f.admin)) !== 'worktrees' ||
        norm(fs.readFileSync(gitdir, 'utf8').trim()) !== norm(path.join(location, '.git')) ||
        !f.aside.startsWith(f.folder) || !/^\.evani-removing-\d+-\d+$/.test(f.aside.slice(f.folder.length)) ||
        !validReason(f) ||
        recoveryIdentity(marker, true) !== f.markerId || fs.readFileSync(marker, 'utf8') !== fenceRecord(f)) return false
    return (retry && absent(lock)) || (recoveryIdentity(lock, true) === f.lockId && fs.readFileSync(lock, 'utf8').trim() === f.reason)
  } catch { return false }
}

// A per-operation value distinguishes a lock we created from a pre-existing
// Git lock even if shutdown came before we saved its file identity.
const validReason = (f: CopyFence) => f.reason.startsWith(`Evani.App recovery ${path.basename(f.aside)} `) &&
  /^[a-f0-9]{24}$/.test(f.reason.slice(`Evani.App recovery ${path.basename(f.aside)} `.length))

function finishRecovery(f: CopyFence): boolean {
  const git = path.join(f.folder, '.git')
  const lock = path.join(f.admin, 'locked')
  if (!linkFree(git) || !fenceMatches(f, true)) return false
  const target = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(git, 'utf8'))?.[1]
  if (!target || norm(path.resolve(f.folder, target.trim())) !== norm(f.admin)) return false
  // The marker is last. A retry after unlocking can still identify the transaction.
  if (!absent(lock)) fs.unlinkSync(lock)
  if (!absent(lock) || !fenceMatches(f, true)) return false
  fs.unlinkSync(recoveryFile(f.folder))
  return true
}
let driveHeldRead = false
let registerText: string | null = null
// Unwrap first: resolving a namespace path can remove its drive or share on "..",
// and path.parse sees only the namespace, not the underlying UNC server and share.
// Use the checked spelling throughout recovery. Only filesystem calls add long-path prefixes.
function recoveryPath(p: string): string | null {
  if (typeof p !== 'string' || !p) return null
  if (!WIN) return path.isAbsolute(p) ? p : null
  let value = p.replaceAll('/', '\\')
  if (/^\\\\[?.]\\/.test(value)) {
    value = value.slice(4)
    if (/^UNC\\/i.test(value)) value = '\\\\' + value.slice(4)
    else if (!/^[a-z]:\\/i.test(value)) return null
  }
  const drive = /^[a-z]:\\/i.test(value)
  if (!drive && !value.startsWith('\\\\')) return null
  const parts = value.slice(2).split('\\')
  if (!drive && (!parts[0] || !parts[1])) return null
  if (parts.some((part) => /[. ]$|[<>:"|?*\x00-\x1f]/.test(part))) return null
  return path.normalize(value)
}

// A hold stores its payload by basename beside the recovery note. They must never share a name.
export function holdSource(p: string): string | null {
  const source = recoveryPath(p)
  return source && path.basename(source).toLowerCase() !== 'held.json' ? source : null
}

function registerContents(file: string): string | null {
  try { return fs.readFileSync(file, 'utf8') } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}

function registerRead(c: Config): boolean {
  if (c !== cfg) return false
  if (driveHeldRead || !c.register) return true
  try {
    const raw = registerContents(c.register)
    const list = raw === null ? [] : JSON.parse(raw)
    if (!Array.isArray(list)) return false
    const verified = new Map<string, HoldRegistration>()
    for (const e of list as Partial<HoldRegistration>[]) {
      if (typeof e?.dir !== 'string' || typeof e?.from !== 'string') return false
      const dir = recoveryPath(e.dir)
      const from = holdSource(e.from)
      if (!dir || !from || !HOLD_NAME.test(path.basename(dir)) || verified.has(norm(dir)) ||
          (e.configured !== true && !ownDriveHold(c, dir))) return false
      verified.set(norm(dir), { ...e, dir, from, configured: e.configured === true })
    }
    driveHeld.clear()
    for (const [k, entry] of verified) driveHeld.set(k, entry)
    registerText = raw
    driveHeldRead = true
    return true
  } catch {
    // A transient read error, malformed JSON or an interrupted write is never an empty register.
    return false
  }
}
// A register entry counts only when it is a hold folder (h-<time>-<id>, absolute) right in its own drive's evani-hold:
// an entry anywhere else (an owner's folder, a relative path) would make its parent a hold place that is listed, put
// back from and purged (short review of 11 Dec 2026, finding 1).
function ownDriveHold(c: Config, dir: string): boolean {
  if (!HOLD_NAME.test(path.basename(dir))) return false
  const parent = path.dirname(dir)
  try {
    const base = recoveryPath(c.driveBase(driveRootOf(c, parent)))
    return !!base && norm(parent) === norm(base)
  } catch {
    return false
  }
}
function replaceRecord(file: string, before: string | null, after: string): void {
  const tmp = `${file}.${randomBytes(12).toString('hex')}.tmp`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(tmp, after, { flag: 'wx', flush: true })
  try {
    if (registerContents(file) !== before) throw Error('The recovery register changed during cleanup')
    fs.renameSync(tmp, file)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch { /* leave an unfinished temporary file alone */ }
    throw error
  }
}
// The app keeps registrations in its data folder. In a standalone configuration
// without that register, keep the binding outside the individual hold as well.
const bindingPath = (dir: string) => path.join(path.dirname(dir), '.' + path.basename(dir) + '.json')
function registerSet(c: Config, dir: string, from: string | null, folderId?: string, configured = false, survivor?: string, fence?: CopyFence, replacing = false, expiring?: HoldRegistration['expiring'], cache?: CargoProof): void {
  if (!registerRead(c)) throw Error('The recovery register is unavailable')
  const key = norm(dir)
  const next = new Map(driveHeld)
  const entry = from ? { dir, from, folderId, configured, survivor, fence, expiring, cache: replacing ? next.get(key)?.cache : cache } : null
  if (entry) {
    if (next.has(key) && (!replacing || next.get(key)?.folderId !== folderId)) throw Error('A different hold already owns this name')
    next.set(key, entry)
  } else next.delete(key)
  // Publish to memory only after the durable record was replaced successfully.
  if (c.register) {
    const text = JSON.stringify([...next.values()])
    try {
      replaceRecord(c.register, registerText, text)
      registerText = text
    } catch (error) {
      driveHeldRead = false
      driveHeld.clear()
      throw error
    }
  } else if (entry) {
    if (replacing) {
      const old = registerContents(bindingPath(dir))
      const before = old && JSON.parse(old)
      if (!before || before.dir !== dir || before.from !== from || before.folderId !== folderId) throw Error('Recovery binding changed')
      replaceRecord(bindingPath(dir), old, JSON.stringify(entry))
    }
    else fs.writeFileSync(bindingPath(dir), JSON.stringify(entry), { flag: 'wx', flush: true })
  } else fs.unlinkSync(bindingPath(dir))
  if (entry) driveHeld.set(key, entry)
  else driveHeld.delete(key)
}
// A cached list is sufficient for display. Revalidate it at each transition
// that moves, finalizes or removes files, including after an async operation.
function currentRegister(c: Config): boolean {
  if (!registerRead(c)) return false
  try { return !c.register || registerContents(c.register) === registerText } catch { return false }
}
const registered = (c: Config, dir: string, location = dir, verify = true): HoldRegistration | null => {
  if (!(verify ? currentRegister(c) : registerRead(c))) return null
  let entry = driveHeld.get(norm(dir))
  if (!c.register) {
    try {
      if (!linkFree(bindingPath(dir))) return null
      entry = JSON.parse(fs.readFileSync(bindingPath(dir), 'utf8')) as HoldRegistration
      if (!entry || entry.dir !== dir || !holdSource(entry.from)) return null
    } catch { return null }
  }
  return entry?.folderId && entry.folderId === folderIdentity(location) ? entry : null
}

/** This removal's own hold folder (`plan.dir`, or it with a suffix when that name is taken), with its `held.json`
 *  ({ from, at, until, bytes: 0 }) written in it BEFORE anything moves (REVIEW-2, finding 3: a crash mid-move still
 *  leaves a hold the list shows, with Put back). A project's hold is made like every `.evani` folder (evaniDirCore.ts
 *  evaniHoldDir: self-ignoring, a cache tag, never through a link); the others with mkdir. Null: it can't be made
 *  safely (a link or junction on the way, a file in the way, no note): the caller removes nothing (EHOLD). */
export async function makeHoldDir(plan: HoldPlan, from: string, renamedCopy?: string, fence?: CopyFence, cache?: CargoProof): Promise<string | null> {
  const c = cfg
  const origin = holdSource(from)
  const preparing = !!fence && !fence.markerId && !fence.lockId
  const survivor = renamedCopy ? folderIdentity(preparing ? from : renamedCopy) : null
  if (renamedCopy && !survivor) return null
  const planned = recoveryPath(plan.dir)
  const base = recoveryPath(plan.base)
  if (plan.blocked || !c || !origin || !planned || !base || !HOLD_NAME.test(path.basename(planned))) return null
  if (fence && (fence.hold !== planned || fence.aside !== renamedCopy || norm(fence.folder) !== norm(origin))) return null
  if (plan.source !== undefined && norm(plan.source) !== norm(origin)) return null
  const place = placeOf(c, origin)
  if (!place || place === 'blocked' || norm(place.base) !== norm(base) || !!place.own !== !!plan.own) return null
  if (norm(path.dirname(planned)) !== norm(base) || within(norm(origin), norm(base)) || within(norm(base), norm(origin))) return null
  if (!registerRead(c)) return null
  // The intent was registered before locking Git or renaming the working
  // directory. The walk must use that exact, still empty hold.
  if (fence && !preparing) {
    const r = registered(c, planned)
    if (!r || r.survivor !== survivor || r.from !== origin || !sameFence(r.fence, fence) || !fenceMatches(fence)) return null
    const note = await readNote(planned)
    return note?.pendingCopy && note.folderId === r.folderId && note.from === origin && onlyNote(planned, r.folderId) ? planned : null
  }
  try {
    if (!linkFree(base)) return null
    if (place.r.kind === 'project') evaniHoldDir(place.r.root)
    else await fs.promises.mkdir(base, { recursive: true })
    if (!linkFree(base) || !fs.lstatSync(base).isDirectory()) return null
  } catch {
    return null
  }
  const at = Number(/^h-(\d+)-/.exec(path.basename(planned))?.[1]) || Date.now()
  for (let i = 0; i < 20; i++) {
    const d = i ? `${planned}${i.toString(36)}` : planned
    try {
      await fs.promises.mkdir(d)
    } catch (e) {
      if (fence || (e as NodeJS.ErrnoException).code !== 'EEXIST') return null
      continue
    }
    try {
      const folderId = linkFree(d) && folderIdentity(d)
      if (!folderId) return null
      await writeNote(d, { from: origin, at, until: plan.until, bytes: 0, folderId, ...(survivor ? { pendingCopy: true } : {}) })
      if (!linkFree(d) || folderIdentity(d) !== folderId) return null
      // Bind the original hold name (including creation time), folder and source independently of its contents.
      registerSet(c, d, origin, folderId, !plan.own, survivor ?? undefined, fence && { ...fence }, false, undefined, cache)
      if (preparing) activeHolds.add(norm(d))
      return d
    } catch {
      // Do not recursively remove a folder whose identity can no longer be proved.
      return null
    }
  }
  return null
}

const writeNote = (dir: string, n: HeldNote): Promise<void> => fs.promises.writeFile(path.join(dir, 'held.json'), JSON.stringify(n), { flag: 'wx' })

const sameFence = (a: CopyFence | undefined, b: CopyFence) =>
  !!a && fenceRecord(a) === fenceRecord(b) && a.markerId === b.markerId && a.lockId === b.lockId

function onlyNote(dir: string, id: string | undefined): boolean {
  try {
    if (!id || !linkFree(path.join(dir, 'held.json')) || folderIdentity(dir) !== id) return false
    const files = fs.readdirSync(extended(dir))
    return files.length === 1 && files[0] === 'held.json'
  } catch { return false }
}

export function confirmCopyFence(f: CopyFence): boolean {
  const c = cfg
  if (!c) return !f.hold
  const r = registered(c, f.hold)
  if (!r?.fence || r.fence.markerId || r.fence.lockId || fenceRecord(r.fence) !== fenceRecord(f) ||
      r.survivor !== folderIdentity(f.folder) || !onlyNote(f.hold, r.folderId) || !fenceMatches(f)) return false
  registerSet(c, f.hold, r.from, r.folderId, r.configured, r.survivor, { ...f }, true)
  return true
}

// The job wrote again before removal started and another folder has taken
// its name. Git has repaired its entry for the intact, relocated copy. Only
// this live attempt may cancel its own empty plan and its own exact lock.
export function cancelIntactAside(f: CopyFence, identity: string): boolean {
  const c = cfg
  const r = c && f.hold ? registered(c, f.hold) : null
  try {
    if (!identity || !linkFree(f.aside) || !linkFree(path.join(f.aside, '.git')) ||
        folderIdentity(f.aside) !== identity || !fenceAt(f, f.aside, false)) return false
    const ptr = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(f.aside, '.git'), 'utf8'))?.[1]
    if (!ptr || norm(path.resolve(f.aside, ptr.trim())) !== norm(f.admin)) return false
    if (f.hold && (!r?.fence || r.expiring || r.survivor !== identity || !sameFence(r.fence, f) ||
        !onlyNote(f.hold, r.folderId) || !activeHolds.has(norm(f.hold)))) return false
    fs.unlinkSync(path.join(f.admin, 'locked'))
    if (!fenceAt(f, f.aside, true)) return false
    fs.unlinkSync(recoveryFile(f.folder))
    if (c && r && onlyNote(r.dir, r.folderId)) {
      fs.unlinkSync(path.join(r.dir, 'held.json'))
      fs.rmdirSync(extended(r.dir))
      registerSet(c, r.dir, null)
    }
    return true
  } catch { return false }
}

// An unstarted removal can only release its own lock, on the original intact
// worktree. On failure keep both the record and the user's files.
function cancelPrepared(c: Config, r: HoldRegistration): boolean {
  const f = r.fence
  if (!f || f.hold !== r.dir || f.folder !== r.from || !validReason(f) || !onlyNote(r.dir, r.folderId) ||
      !r.survivor || folderIdentity(f.folder) !== r.survivor || !absent(f.aside) || folderIdentity(f.admin) !== f.adminId) return false
  const marker = recoveryFile(f.folder)
  const lock = path.join(f.admin, 'locked')
  const git = path.join(f.folder, '.git')
  const pointer = path.join(f.admin, 'gitdir')
  if (![git, pointer, marker, lock].every(p => linkFree(p)) || path.basename(path.dirname(f.admin)) !== 'worktrees') return false
  const target = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(git, 'utf8'))?.[1]
  if (!target || norm(path.resolve(f.folder, target.trim())) !== norm(f.admin) || norm(fs.readFileSync(pointer, 'utf8').trim()) !== norm(git)) return false
  if (!absent(marker)) {
    if (!recoveryIdentity(marker, true) || (f.markerId && recoveryIdentity(marker, true) !== f.markerId) ||
        fs.readFileSync(marker, 'utf8') !== fenceRecord(f)) return false
    if (!absent(lock) && fs.readFileSync(lock, 'utf8').trim() === f.reason) {
      if (!recoveryIdentity(lock, true) || (f.lockId && recoveryIdentity(lock, true) !== f.lockId)) return false
      fs.unlinkSync(lock)
    }
    fs.unlinkSync(marker)
  } else if (!absent(lock) && fs.readFileSync(lock, 'utf8').trim() === f.reason) return false
  if (!onlyNote(r.dir, r.folderId)) return false
  fs.unlinkSync(path.join(r.dir, 'held.json'))
  fs.rmdirSync(extended(r.dir))
  registerSet(c, r.dir, null)
  return true
}

export function endCopyHold(f: CopyFence, cancelled: boolean): void {
  if (!f.hold) return
  activeHolds.delete(norm(f.hold))
  const c = cfg
  if (!cancelled || !c) return
  const r = registered(c, f.hold)
  if (r?.fence && fenceRecord(r.fence) === fenceRecord(f)) {
    try { cancelPrepared(c, r) } catch { /* a retry through Put back can finish the interrupted operation */ }
  }
}

/** Its size, once the move is done (the note was written before it with 0). */
export async function noteHeldBytes(dir: string, bytes: number, expected?: { source: string; copy?: string; fence?: CopyFence }): Promise<boolean> {
  const c = cfg
  if (!c || !linkFree(dir)) return false
  const note = await readNote(dir)
  if (!note?.folderId || !linkFree(dir) || folderIdentity(dir) !== note.folderId) return false
  const bound = () => {
    const reg = registered(c, dir)
    if (!reg || reg.expiring || reg.folderId !== note.folderId || reg.from !== note.from ||
        (expected && norm(expected.source) !== norm(reg.from))) return false
    if (expected?.copy && (!reg.survivor || folderIdentity(expected.copy) !== reg.survivor || !note.pendingCopy)) return false
    const f = expected?.fence
    return f ? f.hold === dir && f.aside === expected.copy && sameFence(reg.fence, f) && fenceMatches(f) : !reg.fence
  }
  if (!bound()) return false
  // Keep the pre-move note intact until its replacement is complete (atomicWriteCore).
  // A hold also contains user files: create exclusively and never sweep similarly named files.
  const file = path.join(dir, 'held.json')
  const temp = path.join(dir, `.held-${randomBytes(12).toString('hex')}.tmp`)
  const handle = await fs.promises.open(temp, 'wx').catch(() => null)
  if (!handle) return false
  try {
    try {
      const payloadId = note.pendingCopy ? folderIdentity(path.join(dir, path.basename(note.from))) : undefined
      if (note.pendingCopy && !payloadId) return false
      await handle.writeFile(JSON.stringify({ ...note, bytes, payloadId, pendingCopy: undefined }))
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (!linkFree(dir) || !bound()) return false
    await fs.promises.rename(temp, file)
    return linkFree(dir) && bound()
  } catch {
    if (linkFree(dir) && folderIdentity(dir) === note.folderId) await fs.promises.unlink(temp).catch(() => undefined)
    return false
  }
}

/** For one removal of `top`: a hold on its own drive for each piece of it that can't be moved into the removal's own
 *  hold because it sits on another drive (EXDEV). Each piece's hold holds the highest folder of `top` on that drive,
 *  with its own note, so the list shows it and Put back puts it back there. `place` gives where a piece goes: a path,
 *  '' (that drive is short of its reserve: deleted for good), or null (its hold can't be made: it stays, EHOLD).
 *  `finish` fills in each piece hold's bytes. */
export function pieceHolds(top: string): { place: (src: string, bytes: number) => Promise<string | null>; finish: () => Promise<number> } {
  const holds = new Map<string, { dir: string | null; from: string; bytes: number; made: Promise<void> }>()
  const topAbs = holdSource(top)
  return {
    async place(src: string, bytes: number): Promise<string | null> {
      const c = cfg
      const s = recoveryPath(src)
      if (!c || !topAbs || !s || !within(norm(s), norm(topAbs))) return null
      // The highest folder of `top` above the piece that is on the piece's drive.
      let from = s
      for (let up = path.dirname(from); up !== from && within(norm(up), norm(topAbs)) && sameDrive(c, up, s); up = path.dirname(up)) from = up
      if (!holdSource(from)) return null
      const key = norm(from)
      if (planSeen.get(key)?.plan?.blocked || planSeen.get(norm(s))?.plan?.blocked) return null
      let h = holds.get(key)
      if (!h) {
        const entry = { dir: null as string | null, from, bytes: 0, made: Promise.resolve() }
        entry.made = (async () => {
          // Deleted for good only when its drive is short of its reserve; a hold that can't be made keeps it (EHOLD).
          const place = placeOf(c, from)
          if (place === 'blocked') return
          const { plan, short } = planOf(c, from, c.now(), place)
          entry.dir = plan ? await makeHoldDir(plan, from) : short ? '' : null
        })()
        holds.set(key, (h = entry))
      }
      await h.made
      if (h.dir === '' || h.dir === null) return h.dir
      h.bytes += bytes
      return path.join(h.dir, path.basename(from), path.relative(from, s))
    },
    async finish(): Promise<number> {
      let n = 0
      for (const h of holds.values()) {
        await h.made
        if (!h.dir) continue
        n += h.bytes
        const at = Number(/^h-(\d+)-/.exec(path.basename(h.dir))?.[1]) || Date.now()
        // A zero-byte file or an empty folder is still a payload. Only discard a proven note-only hold.
        if (!linkFree(h.dir)) continue
        if (!h.bytes) {
          const names = await fs.promises.readdir(h.dir).catch(() => null)
          if (!names || !linkFree(h.dir)) continue
          if (names.length === 1 && names[0] === 'held.json') {
            await fs.promises.unlink(path.join(h.dir, 'held.json')).catch(() => undefined)
            if (linkFree(h.dir)) await fs.promises.rmdir(h.dir).catch(() => undefined)
            continue
          }
        }
        recordHeld(at, h.bytes)
        await noteHeldBytes(h.dir, h.bytes)
      }
      return n
    }
  }
}

// ---- What is held now (Settings' "Held for 2 days") ----

export type { HeldItem, PutBackResult }

interface HeldNote {
  folderId?: string
  payloadId?: string
  pendingCopy?: boolean
  from: string
  at: number
  until: number
  bytes: number
}
async function readNote(dir: string): Promise<HeldNote | null> {
  try {
    if (!linkFree(path.join(dir, 'held.json'))) return null
    const j = JSON.parse(await fs.promises.readFile(path.join(dir, 'held.json'), 'utf8')) as Partial<HeldNote>
    const from = typeof j?.from === 'string' ? holdSource(j.from) : null
    if (!from) return null
    const at = Number(j.at)
    if (j.folderId !== undefined && j.folderId !== folderIdentity(dir)) return null
    return { from, folderId: j.folderId, payloadId: j.payloadId, pendingCopy: j.pendingCopy, at: Number.isFinite(at) ? at : 0, until: Number.isFinite(Number(j.until)) ? Number(j.until) : 0, bytes: Number.isFinite(Number(j.bytes)) ? Number(j.bytes) : 0 }
  } catch {
    return null
  }
}

// Every hold place now, each with the places it holds for: a configured place's own hold; the work and data folders'
// holds also hold outside things from their drive; each drive's own `evani-hold` (the configured drives, and every one
// used in this process).
interface Place {
  base: string
  roots: HoldRoot[]
  own: boolean // a drive's own evani-hold, not a configured place's: only what Evani.App's register names counts
}
function placesNow(c: Config): Place[] {
  const m = new Map<string, Place>()
  const add = (rawBase: string, r: HoldRoot): void => {
    const base = recoveryPath(rawBase)
    if (!base) return
    const k = norm(base)
    let p = m.get(k)
    if (!p) m.set(k, (p = { base, roots: [], own: true }))
    if (!p.roots.some((x) => x.kind === r.kind && norm(x.root) === norm(r.root))) p.roots.push(r)
  }
  const { roots } = rootsNow(c)
  for (const r of roots) add(baseOf(r), r)
  for (const r of roots) if (r.kind !== 'project') add(baseOf(r), { root: driveRootOf(c, baseOf(r)), kind: 'drive' })
  let drives: string[] = []
  try {
    drives = c.drives() ?? []
  } catch {
    drives = []
  }
  for (const d of drives) {
    const root = recoveryPath(d)
    if (root) add(c.driveBase(root), { root, kind: 'drive' })
  }
  for (const b of driveBases.values()) add(b.base, { root: b.root, kind: 'drive' })
  // Every hold on Evani.App's register, so a drive with no letter (a volume mounted in a folder; every /Volumes drive on
  // a Mac) is still listed and purged after a restart (REVIEW of 11 Dec 2026, p7).
  registerRead(c)
  for (const h of driveHeld.values()) {
    if (h.configured) continue // A former configured place never becomes a trusted drive root.
    const b = path.dirname(h.dir)
    add(b, { root: driveRootOf(c, b), kind: 'drive' })
  }
  const ownBases = new Set(roots.map((r) => norm(baseOf(r))))
  for (const [k, p] of m) p.own = !ownBases.has(k)
  return [...m.values()]
}

// A hold's note, as far as it is trusted: in a drive's own evani-hold, only one Evani.App's register names, and where
// it came from is the register's, never the note's.
async function trustedNote(c: Config, place: Place, dir: string, action: 'look' | 'restore' | 'expire' = 'restore'): Promise<HeldNote | null> {
  const reg = registered(c, dir, dir, action === 'restore')
  if (!reg || (reg.expiring && action !== 'expire')) return null
  const note = await readExpiryNote(dir, reg)
  if (!reg || !note || note.folderId !== reg.folderId || !!reg.configured === place.own) return null
  if (!place.own && norm(note.from) !== norm(reg.from)) return null
  if (note.at && note.at !== Number(HOLD_NAME.exec(path.basename(dir))?.[1])) return null
  return { ...note, from: reg.from }
}

// May a thing held for `r` go back to `to`? Inside the configured place it was held from (never the place itself); for
// an outside thing ('drive'), anywhere on the hold's own drive but the file system's root (a piece that was a whole
// volume mounted in a folder goes back into that folder).
function accepts(c: Config, r: HoldRoot, to: string, dir: string): boolean {
  const nt = norm(to)
  if (r.kind !== 'drive') return nt !== norm(r.root) && within(nt, norm(r.root))
  return nt !== norm(path.parse(to).root) && sameDrive(c, to, dir)
}

/** Every hold of every hold place, newest first. Read only. A hold place reached through a link is skipped. */
export async function listHeld(): Promise<HeldItem[]> {
  const c = cfg
  if (!c) return []
  const out: HeldItem[] = []
  for (const place of placesNow(c)) {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(place.base, { withFileTypes: true })
    } catch {
      continue
    }
    if (!linkFree(place.base)) continue
    for (const e of entries) {
      const m = HOLD_NAME.exec(e.name)
      if (!m || !e.isDirectory() || e.isSymbolicLink()) continue
      const dir = path.join(place.base, e.name)
      const note = await trustedNote(c, place, dir, 'look')
      if (!note) continue
      const made = Number(m[1])
      const r = place.roots.find((x) => accepts(c, x, path.resolve(note.from), dir)) ?? place.roots[0]
      out.push({ id: dir, name: path.basename(note.from), from: note.from, at: note.at || made, until: note.until || made + c.days * DAY, bytes: note.bytes, kind: r.kind, root: r.root })
    }
  }
  return out.sort((a, b) => b.at - a.at)
}

// The hold folder `id` names, checked: directly in a hold place, with a name a hold has, never reached through a link.
// Never any other path (the window names a hold by its id; this is the only way in).
function holdOf(c: Config, id: string): { dir: string; place: Place } | null {
  const dir = typeof id === 'string' ? recoveryPath(id) : null
  if (!dir || !HOLD_NAME.test(path.basename(dir))) return null
  const parent = norm(path.dirname(dir))
  for (const place of placesNow(c)) {
    if (norm(place.base) !== parent) continue
    const folder = path.join(place.base, path.basename(dir))
    return linkFree(folder) ? { dir: folder, place } : null
  }
  return null
}

/** A held thing's own path in its hold, for Show (null: not a hold of a hold place, or nothing left in it). */
export async function heldPath(id: string): Promise<string | null> {
  const c = cfg
  const h = c ? holdOf(c, id) : null
  if (!h) return null
  const note = await trustedNote(c!, h.place, h.dir)
  if (!note?.folderId || !linkFree(h.dir) || folderIdentity(h.dir) !== note.folderId) return null
  const inside = note ? path.join(h.dir, path.basename(note.from)) : null
  try {
    if (inside) {
      await fs.promises.lstat(extended(inside))
      return linkFree(inside) && folderIdentity(h.dir) === note.folderId ? inside : null
    }
  } catch {
    // Gone: the folder itself.
  }
  return linkFree(h.dir) && folderIdentity(h.dir) === note.folderId ? h.dir : null
}

const code =(e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? 'error'
async function lstatOrNull(p: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(extended(p))
  } catch (e) {
    if (code(e) === 'ENOENT') return null
    throw e
  }
}

// Move `src` to `dst`: whole when nothing is at `dst`; into it entry by entry when both are real folders (a reference
// picture kept where it was leaves its folders behind). Never over anything: what is in the way stays in the hold and is
// counted. Links are moved as links, never entered.
async function moveBack(src: string, dst: string, sameHold: () => boolean): Promise<number> {
  // A destination can have missing parents, but none may redirect the move. Check both
  // paths again after asynchronous work, including each step of a folder merge.
  const safe = () => sameHold() && linkFree(path.dirname(src)) && linkFree(path.dirname(dst))
  if (!safe()) throw new Error('Unsafe recovery path')
  const st = await lstatOrNull(src)
  if (!st) return 1
  const there = await lstatOrNull(dst)
  if (!there) {
    if (!safe()) throw new Error('Unsafe recovery path')
    await fs.promises.mkdir(extended(path.dirname(dst)), { recursive: true })
    if (await lstatOrNull(dst)) return 1 // something arrived while the parent was being made
    if (!safe()) throw new Error('Unsafe recovery path')
    await fs.promises.rename(extended(src), extended(dst))
    return 0
  }
  if (!st.isDirectory() || st.isSymbolicLink() || !there.isDirectory() || there.isSymbolicLink()) return 1
  if (!linkFree(src) || !linkFree(dst)) return 1
  let left = 0
  for (const e of await fs.promises.readdir(extended(src))) {
    try {
      left += await moveBack(path.join(src, e), path.join(dst, e), sameHold)
    } catch (error) {
      // One locked entry must not strand unrelated siblings (especially the worktree's .git file).
      if (!sameHold() || !linkFree(src) || !linkFree(dst)) throw error
      left++
    }
  }
  if (!left) {
    if (!sameHold() || !linkFree(src)) return 1
    try { await fs.promises.rmdir(extended(src)) } catch { return 1 }
  }
  return left
}

// A renamed working copy cannot be split across drives. If any entry failed, reunite
// everything moved so far before the caller puts the working copy's name back. A
// collision or an uncertain result leaves the pending note intact and exempt from purge.
export async function undoCopyHold(dir: string, original: string, aside: string): Promise<boolean> {
  const c = cfg
  const h = c && holdOf(c, dir)
  if (!c || !h || !aside.startsWith(original) || !/^\.evani-removing-\d+-\d+$/.test(aside.slice(original.length))) return false
  try {
    const note = await trustedNote(c, h.place, h.dir)
    if (!note?.pendingCopy || !note.folderId || norm(note.from) !== norm(original)) return false
    const survivor = registered(c, dir)?.survivor
    const sameHold = () => !!survivor && folderIdentity(aside) === survivor && linkFree(dir) && folderIdentity(dir) === note.folderId
    if (!sameHold() || !linkFree(aside) || !fs.lstatSync(extended(aside)).isDirectory()) return false
    const payload = path.join(dir, path.basename(original))
    if (await lstatOrNull(payload)) {
      if (await moveBack(payload, aside, sameHold)) return false
    }
    if (!sameHold()) return false
    const names = await fs.promises.readdir(dir)
    if (names.length !== 1 || names[0] !== 'held.json' || !sameHold()) return false
    // The caller must put the surviving directory back before the recovery
    // lock and its note can go. This also covers a crash between those steps.
    if (registered(c, dir)?.fence) return true
    await fs.promises.unlink(path.join(dir, 'held.json'))
    if (sameHold()) await fs.promises.rmdir(dir)
    registerSet(c, dir, null)
    return true
  } catch {
    return false
  }
}

/** Put a held thing back where it was. Refused (nothing moved): not a hold, a note that can't be read, a place outside
 *  the one it was held from, or a file where it was. Things already there again are never overwritten: they stay in the
 *  hold (`left`), and the hold stays until the rest is back or its 2 days are up. */
const activeHolds = new Set<string>()

// Register the exact directory identity and original name before an atomic
// rename. A crash leaves either the original or a pending, non-expiring hold.
// No per-file move and no fallback to recursively deleting the source.
export async function parkBuildCache(source: string, bytes: number, proof: CargoProof, verify: (folder: string) => Promise<boolean>): Promise<void> {
  const c = cfg
  const plan = takeHoldPlan(source)
  const identity = linkFree(source) && folderIdentity(source)
  if (!c || !plan || plan.blocked || !identity || !Number.isFinite(bytes) || bytes < 0) throw new Error('No safe cache hold')
  if (proof.identity !== identity) throw new Error('The cache no longer has the verified identity')
  const dir = await makeHoldDir(plan, source, source, undefined, proof)
  if (!dir) throw new Error('Unable to register the cache hold')
  const key = norm(dir)
  activeHolds.add(key)
  const target = path.join(dir, path.basename(source))
  const valid = () => {
    const r = registered(c, dir)
    return !!r?.folderId && r.from === source && r.survivor === identity && r.cache?.signature === proof.signature && !r.fence && !r.expiring &&
      linkFree(dir) && folderIdentity(dir) === r.folderId && currentRegister(c)
  }
  try {
    if (!await verify(source) || !valid() || !linkFree(source) || folderIdentity(source) !== identity || !absent(target)) throw new Error('Cache changed before moving')
    await fs.promises.rename(source, target)
    if (!valid() || !linkFree(target) || folderIdentity(target) !== identity || !await verify(target) || !valid() ||
        folderIdentity(target) !== identity || !await noteHeldBytes(dir, bytes, { source, copy: target })) {
      throw new Error('Cache changed during the move')
    }
    recordHeld(c.now(), bytes)
    if (c.lowSpace && plan.root) {
      try {
        const space = c.space(plan.root)
        if (space && !roomy(c, space)) c.lowSpace()
      } catch { /* the periodic pass will check the reserve */ }
    }
  } catch (error) {
    // Never replace a newly created build directory. Put back can recover
    // the original once the collision has been resolved.
    if (valid() && absent(source) && linkFree(source) && linkFree(target) && folderIdentity(target) === identity) {
      try { fs.renameSync(target, source) } catch { /* the pending hold protects the payload */ }
    }
    if (valid() && folderIdentity(target) === identity) throw new Error(`The original cache is intact in its recovery folder ${dir}`)
    const r = registered(c, dir)
    if (r?.cache && valid()) cancelCacheIntent(c, r)
    throw error
  } finally { activeHolds.delete(key) }
}
export async function putBack(id: string): Promise<PutBackResult> {
  const c = cfg
  if (!c) return { ok: false, why: 'The 2-day hold is off here' }
  const dir = holdOf(c, id)?.dir
  if (!dir) return { ok: false, why: 'That isn’t one of the 2-day hold’s folders' }
  const key = norm(dir)
  if (activeHolds.has(key)) return { ok: false, why: 'This recovery folder is already in use' }
  activeHolds.add(key)
  try { return await putBackNow(id) } finally { activeHolds.delete(key) }
}

async function putBackNow(id: string): Promise<PutBackResult> {
  const c = cfg
  if (!c) return { ok: false, why: 'The 2-day hold is off here' }
  const h = holdOf(c, id)
  if (!h) return { ok: false, why: 'That isn’t one of the 2-day hold’s folders' }
  const note = await trustedNote(c, h.place, h.dir)
  if (!note && h.place.own) return { ok: false, why: 'That isn’t one of the 2-day hold’s folders' }
  if (!note) {
    const unverified = await readNote(h.dir)
    if (unverified && !h.place.roots.some(r => accepts(c, r, unverified.from, h.dir))) {
      return { ok: false, why: 'Where it came from is outside the place it was held from' }
    }
    return { ok: false, why: 'The original recovery folder could not be verified' }
  }
  // Only back into the place it was held from (a note can't send it anywhere else): inside its configured place, or for
  // an outside thing anywhere on the hold's own drive; never into any hold.
  const to = path.resolve(note.from)
  if (!h.place.roots.some((r) => accepts(c, r, to, h.dir))) return { ok: false, why: 'Where it came from is outside the place it was held from' }
  if (placesNow(c).some((p) => within(norm(to), norm(p.base)))) return { ok: false, why: 'Where it came from is inside the hold itself' }
  const inside = path.join(h.dir, path.basename(note.from))
  const reg = registered(c, h.dir)
  const survivor = reg?.survivor
  const active = reg?.fence
  const sameDir = () => !!note.folderId && linkFree(h.dir) && folderIdentity(h.dir) === note.folderId && currentRegister(c)
  const changed = { ok: false as const, why: 'The original copy or its recovery lock has changed. Its recovery note has been kept.' }
  // A whole-directory cache move can stop after its rename, before its
  // completion record. Git holds use a different survivor or a fence.
  if (reg?.cache && !active && survivor && sameDir() && linkFree(to)) {
    const manifest = path.join(h.dir, CACHE_MANIFEST)
    if (!absent(manifest)) {
      if (!cacheManifestMatches(manifest, reg.cache) || !sameDir()) return changed
      try { fs.unlinkSync(manifest) } catch { return changed }
    }
    // Never mix the old output with a build that has since reused the name.
    if (absent(to) && linkFree(inside) && folderIdentity(inside) === survivor) {
      try { fs.renameSync(inside, to) } catch { return changed }
    }
    return cancelCacheIntent(c, reg) ? { ok: true, to, left: 0 } : changed
  }
  if (active) {
    if (reg && note.pendingCopy && sameDir() && onlyNote(h.dir, note.folderId) && folderIdentity(to) === survivor) {
      try { return cancelPrepared(c, reg) ? { ok: true, to, left: 0 } : changed } catch { return changed }
    }
    if (!sameDir() || !survivor || !linkFree(to) || norm(active.folder) !== norm(to) || active.hold !== h.dir || !fenceMatches(active, true)) return changed
    // The process may have stopped before the caller returned the surviving root.
    if (absent(to) && linkFree(active.aside) && folderIdentity(active.aside) === survivor) {
      try { fs.renameSync(active.aside, to) } catch { return changed }
    }
  }
  const sameCopy = () => !!survivor && (folderIdentity(to) === survivor ||
    (!note.pendingCopy && !!note.payloadId && (absent(to) ? folderIdentity(inside) : folderIdentity(to)) === note.payloadId))
  const sameHold = () => sameDir() && (!(note.pendingCopy || active) || sameCopy())
  if (!sameHold() || !linkFree(to)) return { ok: false, why: 'A folder on the recovery path has changed, so it stays in the hold' }
  let left: number
  try {
    const payload = await lstatOrNull(inside)
    if (!payload && !active) return { ok: false, why: 'Nothing is left in it to put back' }
    const there = await lstatOrNull(to)
    if (there && (!there.isDirectory() || there.isSymbolicLink())) return { ok: false, why: 'Something else is where it was now, so it stays in the hold' }
    left = payload ? await moveBack(inside, to, sameHold) : 0
    if (!left && active && (!sameHold() || !absent(inside) || !finishRecovery(active))) return changed
  } catch (e) {
    c.log(`[disk hold] could not put back ${plain(inside)} (${code(e)})`)
    return { ok: false, why: `It couldn’t be put back (${code(e)})` }
  }
  if (!left && sameHold()) {
    await fs.promises.rm(path.join(h.dir, 'held.json'), { force: true }).catch(() => undefined)
    if (sameHold()) await fs.promises.rmdir(extended(h.dir)).catch(() => undefined)
    try { registerSet(c, h.dir, null) } catch { /* an absent folder cannot be restored again */ }
  }
  c.log(`[disk hold] put back ${to}${left ? ` (${left} thing(s) already there stay in the hold)` : ''}`)
  return { ok: true, to, left }
}

// ---- Purge ----

/** Delete for good every hold older than `days`; and on a drive below its reserve, the oldest holds first until it is
 *  back above it (removeTree, no hold). */
export function purgeHold(): Promise<{ purged: number; freed: number }> {
  if (purging) return purging
  const run = purgeNow().finally(() => {
    if (purging === run) purging = null
  })
  purging = run
  return run
}

// A hold's public path may be reused while the asynchronous walk is running.
// Claim it under a fresh sibling name, then verify the object that actually
// moved against the independent registration. Never walk the old path.
const PURGE_NAME = /^\.purging-(h-\d+-[0-9a-z]+)-[a-f0-9]{24}$/i
function returnClaim(c: Config, dir: string, claim: string): boolean {
  if (!absent(dir) || !linkFree(claim) || !registered(c, dir, claim)) return false
  try {
    fs.renameSync(extended(claim), extended(dir))
    return !!registered(c, dir)
  } catch { return false }
}

// Keep Git's own registration and lock for as long as a copy is recoverable.
// The normal, guarded prune can reclaim the administrative entry only after the
// held payload is gone. Nothing in an interrupted copy is eligible for expiry.
async function readExpiryNote(dir: string, reg: HoldRegistration): Promise<HeldNote | null> {
  const note = await readNote(dir)
  if (note || !reg.expiring || !reg.folderId) return note
  // Last crash boundary: the note was removed but the folder still exists.
  try {
    if ((await fs.promises.readdir(dir)).length || folderIdentity(dir) !== reg.folderId) return null
  } catch { return null }
  return { ...reg.expiring, from: reg.from, at: 0, until: 0, folderId: reg.folderId }
}

function cancelCacheIntent(c: Config, r: HoldRegistration): boolean {
  try {
    if (!r.cache || r.expiring || r.fence || !r.survivor || r.cache.identity !== r.survivor ||
        !linkFree(r.from) || folderIdentity(r.from) !== r.survivor || registered(c, r.dir)?.folderId !== r.folderId ||
        !onlyNote(r.dir, r.folderId)) return false
    fs.unlinkSync(path.join(r.dir, 'held.json'))
    fs.rmdirSync(extended(r.dir))
    registerSet(c, r.dir, null)
    return true
  } catch { return false }
}

// A hold can live across restarts. Confirm the same snapshot inside the
// private claim before letting the ordinary purge touch it.
async function cachePlan(r: HoldRegistration, note: HeldNote, dir: string): Promise<CachePurgePlan | null> {
  if (!r.cache) return null
  try {
    if (r.fence || !r.survivor || note.from !== r.from || r.survivor !== r.cache.identity || note.payloadId !== r.survivor) return null
    const name = path.basename(r.from)
    const list = await fs.promises.readdir(dir)
    if (list.some(n => n !== 'held.json' && n !== CACHE_MANIFEST && n !== name)) return null
    const folder = path.join(dir, name)
    return await planCachePurge(folder, r.cache, !!r.expiring)
  } catch { return null }
}

function expirableCopy(r: HoldRegistration, note: HeldNote, at: string): boolean {
  const f = r.fence
  if (!f) return !r.survivor || absent(recoveryFile(r.from))
  if (f.hold !== r.dir || f.folder !== r.from || !absent(f.folder) || !absent(f.aside) ||
      !note.payloadId || note.pendingCopy || (r.expiring && r.expiring.payloadId !== note.payloadId)) return false
  const payload = path.join(at, path.basename(f.folder))
  if (r.expiring && absent(payload)) {
    // Nothing besides the old note may have appeared since the interrupted removal.
    try { if (fs.readdirSync(extended(at)).some(n => n !== 'held.json')) return false } catch { return false }
    return fenceMatches(f, true) || (absent(recoveryFile(f.folder)) && absent(path.join(f.admin, 'locked')))
  }
  return fenceMatches(f) && linkFree(payload) && folderIdentity(payload) === note.payloadId
}

function releaseExpiredLock(f: CopyFence): boolean {
  if (absent(recoveryFile(f.folder)) && absent(path.join(f.admin, 'locked'))) return true
  if (!absent(f.folder) || !absent(f.aside) || !fenceMatches(f, true)) return false
  const lock = path.join(f.admin, 'locked')
  if (!absent(lock)) fs.unlinkSync(lock)
  if (!absent(lock) || !fenceMatches(f, true)) return false
  fs.unlinkSync(recoveryFile(f.folder))
  return true
}

async function purgeRegistered(c: Config, dir: string, folderId: string): Promise<boolean> {
  const key = norm(dir)
  const reg = registered(c, dir)
  if (activeHolds.has(key) || !linkFree(dir) || !reg || reg.folderId !== folderId) return false
  activeHolds.add(key)
  const claim = path.join(path.dirname(dir), `.purging-${path.basename(dir)}-${randomBytes(12).toString('hex')}`)
  let claimed = false
  try {
    if (!absent(claim)) return false
    await fs.promises.rename(extended(dir), extended(claim))
    claimed = true
    const same = () => linkFree(claim) && registered(c, dir, claim)?.folderId === folderId
    if (!same()) return false
    const note = await readExpiryNote(claim, reg)
    if (!note || note.folderId !== folderId || note.pendingCopy || !same() || !expirableCopy(reg, note, claim)) return false
    const plan = reg.cache ? await cachePlan(reg, note, claim) : null
    if ((reg.cache && !plan) || !same()) return false
    if (!reg.expiring) {
      registerSet(c, dir, reg.from, reg.folderId, reg.configured, reg.survivor, reg.fence, true, { bytes: note.bytes, payloadId: note.payloadId })
      if (!same()) return false
    }
    // Keep the recovery note until every other file has gone. A partial purge
    // can then be retried after a busy file, a restart or a disk error.
    const keep = path.join(claim, 'held.json')
    if (plan && reg.cache) {
      if (!await purgeCacheEntries(path.join(claim, path.basename(reg.from)), reg.cache, plan, same) || !same()) return false
      if (!absent(plan.manifest)) {
        if (!cacheManifestMatches(plan.manifest, reg.cache) || !same()) return false
        await fs.promises.unlink(plan.manifest)
      }
    } else {
      const report = await removeTree(claim, { keep: p => p === keep || folderIdentity(claim) !== folderId })
      if (report.failed.length || !same()) return false
    }
    const rest = await fs.promises.readdir(claim)
    if (rest.some(n => n !== 'held.json') || !same() || !linkFree(keep)) return false
    if (reg.fence && !releaseExpiredLock(reg.fence)) return false
    if (rest.length) fs.unlinkSync(extended(keep))
    try { fs.rmdirSync(extended(claim)) } catch (error) {
      if (same()) await writeNote(claim, note).catch(() => undefined)
      throw error
    }
    claimed = false
    return true
  } finally {
    if (claimed && !returnClaim(c, dir, claim)) c.log(`[disk hold] kept interrupted cleanup for verification: ${claim}`)
    activeHolds.delete(key)
  }
}

async function purgeNow(): Promise<{ purged: number; freed: number }> {
  const c = cfg
  let purged = 0
  let freed = 0
  if (!c) return { purged, freed }
  // Every hold, by drive (a hold place reached through a link is never purged: its target isn't Evani.App's).
  const byDrive = new Map<string, { r: HoldRoot; holds: { dir: string; folderId: string; made: number; bytes: number; own: boolean }[] }>()
  for (const place of placesNow(c)) {
    const base = place.base
    const r = place.roots[0]
    const own = place.own
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(base, { withFileTypes: true })
    } catch {
      continue // no hold here
    }
    if (!linkFree(base)) {
      c.log(`[disk hold] ${base} is reached through a link, so it is never purged`)
      continue
    }
    const key = spaceKey(r)
    let d = byDrive.get(key)
    if (!d) byDrive.set(key, (d = { r, holds: [] }))
    for (const e of entries) {
      // Rejoin a claim interrupted by shutdown only if its original identity
      // still matches. An arbitrary folder with the same spelling is ignored.
      const prior = PURGE_NAME.exec(e.name)
      const name = prior?.[1] ?? e.name
      const m = HOLD_NAME.exec(name)
      if (!m || !e.isDirectory() || e.isSymbolicLink()) continue
      const dir = path.join(base, name)
      if (prior && !returnClaim(c, dir, path.join(base, e.name))) continue
      const note = await trustedNote(c, place, dir, 'expire')
      if (!note?.folderId || note.pendingCopy) continue
      const reg = registered(c, dir, dir, false)
      if (!reg || !expirableCopy(reg, note, dir)) continue
      d.holds.push({ dir, folderId: note.folderId, made: reg.expiring ? -Infinity : Number(m[1]), bytes: note.bytes, own })
    }
  }
  for (const { r, holds } of byDrive.values()) {
    const now = c.now()
    const s = spaceFor(c, r, true)
    // How much this drive is short of its reserve (0: none; unknown space: none, the 2 days still count).
    let short = s && Number.isFinite(s.total) && Number.isFinite(s.free) ? Math.max(0, holdReserve(s.total, c) - s.free) : 0
    for (const h of holds.sort((a, b) => a.made - b.made)) {
      const old = now - h.made > c.days * DAY
      const early = !old && short > 0 && now - h.made > YOUNG_MS
      if (!old && !early) continue
      if (!linkFree(h.dir) || folderIdentity(h.dir) !== h.folderId) continue
      try {
        if (!await purgeRegistered(c, h.dir, h.folderId)) {
          c.log(`[disk hold] kept ${h.dir} for another check`)
          continue
        }
        try { registerSet(c, h.dir, null) } catch { /* the folder is already gone */ }
        purged++
        freed += h.bytes
        short = Math.max(0, short - h.bytes)
        c.log(`[disk hold] deleted for good ${old ? 'after its 2 days' : 'early, the drive is short of space'}: ${h.dir}`)
      } catch (err) {
        c.log(`[disk hold] could not delete ${h.dir} (${code(err)}); tried again later`)
      }
    }
  }
  return { purged, freed }
}
