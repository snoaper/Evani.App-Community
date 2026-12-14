// Shred project (no Electron): remove a project and everything Evani.App made for it from this computer, after the owner
// typed its name. The rule is the Evani Bible's SAFE-28; the decisions and their reasons: docs/shred-project.md.
//
// What goes (the proof each needs: see SAFE-28):
//   - the project's folder: to the Recycle Bin / Trash (`trashCore.ts`), always first; when it can't go there (too big
//     for the bin, or the drive has none) the warning says so before anything happens and it is deleted for good;
//   - the working copies git lists for it, its own work folders (`scripts/devWork.mjs devWorkRoot`: the folder named
//     after its exact path in Evani.App's work folder) and outside items marked `created` in `scripts/fileRecord.mjs`
//     (checked by Disk clean-up's own guard `externalRefusal`): to the bin too when everything fits there, else deleted
//     for good (the owner's answer is quoted in SAFE-28);
//   - Evani.App's own records of it, deleted for good: files and folders in its data folder named after the project's
//     own random id, the id's entries in its JSON records, and Claude Code's conversations that ran in its folders (each
//     file read: every working folder it names must be one of the project's own) with their per-conversation files.
// What it never touches, and what it refuses outright (shredRefusal, blockers): see SAFE-28 and docs/shred-project.md.
// Tests: tests/shred.test.mjs (temporary fixture folders only; a stand-in for the bin).

import fs from 'node:fs'
import nodePath from 'node:path'
import { randomUUID } from 'node:crypto'
import { climbs, realOf, within, type ContainDeps, type PathApi } from './diskContainCore'
import { externalRefusal, measureOutside, oddForm, projectHomes, type ExternalDeps } from './diskExternalCore'
import { listCopies, runGit, type GitRun } from './diskCopiesCore'
import { REFERENCE_KEPT, type RemovalError } from './diskScanCore'
import { failureOf, removeTree } from './fastRemoveCore'
import { isReferencePath } from '../shared/diskRetention'
import { projectSlug } from './accountDirs'
import { binName, binRoom, moveToTrash, type BinRoom, type TrashResult } from './trashCore'
import { isOutsideKey, readMade, resolveKey } from '../../scripts/fileRecord.mjs'
import { devWorkRoot } from '../../scripts/devWork.mjs'
import type { ShredHolder } from './shredClearCore'
import { SHRED_BLOCK, SHRED_PARTIAL, holderWhy, SHRED_STOPPED, SHRED_WHY, nameMatches, type ShredBin, type ShredItem, type ShredLocal, type ShredPhase, type ShredPlan, type ShredProgressView, type ShredResult, type ShredWork } from '../shared/shred'
import { SHRED_LATER_WHY, holdsLater, registerLater } from './shredLaterCore'

type Env = Record<string, string | undefined>

export interface ShredTarget {
  id: string
  name: string
  path: string
}

export interface ShredInput {
  project: ShredTarget
  others: readonly ShredTarget[] // every other project in the list
  assistant?: boolean // EVANI AI's own project
  home: string | null
  temp: string | null
  projectsRoot: string | null
  dataDir: string | null // Evani.App's data folder
  workBase: string | null // Evani.App's work folder (scripts/devWork.mjs devWorkBase)
  evaniFolders: readonly { path: string; what: string }[] // its install folder, source folder and the like
  systemFolders: readonly string[]
  yourFolders: readonly string[] // Desktop, Documents, Downloads and the like
  claudeConfigDirs: readonly string[] // each Claude account's config folder (its `projects` holds the conversations)
  sessionIds: readonly string[] // the conversations Evani.App's records name for this project
  env?: Env
  platform?: NodeJS.Platform
}

// (ExternalDeps: a test's fixture folder may stand for the whole PC, as in Disk clean-up's own tests.)
export interface ShredDeps extends ExternalDeps {
  git?: GitRun
  room?: (at: string) => Promise<BinRoom>
  trash?: (paths: string[], o: { mustKeep: boolean }) => Promise<TrashResult>
  running?: () => Promise<string[] | null> // program paths and command lines, lower case with / (diskScanCore listRunning)
  blockers?: () => string[] // what must be dealt with first (none today: its paused and running work no longer blocks)
  // Deleting for good, never following a link. Reference pictures inside are kept (SAFE-49) and said back (`kept`); the
  // shred registers them to go at the next start (SAFE-50).
  remove?: (abs: string) => Promise<void | { kept?: string[] }>
  // Of these kept reference pictures, the ones another project still shows (they stay for good, never registered).
  shownElsewhere?: (paths: string[]) => Promise<string[]> | string[]
  // How far it is (the row's progress note and the notice; shredJob.ts).
  progress?: (p: { phase: ShredPhase; done: number; total: number }) => void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  budgetMs?: number
  settleMs?: number // after its work is stopped, how long its programs get to end and let go of its files (bounded)
  retries?: number // a file Windows still holds (EBUSY, EPERM): tries before the shred stops there
  retryMs?: number
  log?: (line: string) => void
}

// What stopping its work came to (shredStopCore.ts stopForShred): helpers stopped, and what wouldn't stop.
export interface ShredStopOutcome {
  stopped: number
  still: { what: string; why: string }[]
}

export interface ShredHooks {
  // From here on nothing new starts for it (shredGate.ts), and it is marked as being shredded in the list.
  begin?: () => void
  // Stop all its work (paused, running, waiting; its chat, web chats, Browser tab page and local page server), its
  // programs by their recorded ids, and wait (bounded) until they are gone.
  stop: () => Promise<ShredStopOutcome | void>
  // Close what Evani.App itself left running from these paths (its sessions' leftovers, also of ended ones; its scheduled
  // tasks' servers, the tasks switched off first) and name anything else still running from them (shredClearCore.ts).
  // null: couldn't look (then only the program-list check below decides).
  clear?: (paths: string[]) => Promise<{ closed: string[]; others: ShredHolder[] } | null>
  forget: () => Promise<void> // Remove from list's own steps: off the list, its keys list, mail, safety guide, X, web chats
  scrubState?: () => void // the project's id out of the settings the app holds in memory
}

// ---- Paths ----

function api(d: ContainDeps): { P: PathApi; fold: (s: string) => string; win: boolean } {
  const P = d.path ?? nodePath
  const win = P.sep === '\\'
  const foldCase = d.foldCase ?? win
  return { P, fold: (s) => (foldCase ? s.toLowerCase() : s), win }
}

const real = (abs: string, d: ContainDeps): string | null => {
  try {
    return (d.realpath ?? ((p: string) => fs.realpathSync.native(p)))(abs)
  } catch {
    return null
  }
}

// The real location of a folder given in settings or found on the PC (as written when it isn't there).
function realish(p: string | null | undefined, d: ContainDeps): string | null {
  const { P } = api(d)
  if (!p || !P.isAbsolute(p)) return null
  return realOf(P.resolve(p), d) ?? P.resolve(p)
}

const same = (a: string, b: string, d: ContainDeps): boolean => api(d).fold(a) === api(d).fold(b)
// `a` is `b` or holds it.
const isOrHolds = (a: string, b: string | null, d: ContainDeps): boolean => !!b && within(a, b, d, true)

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
// The random part of a project's id: only names holding it are its records. An id without one has no such records.
export const idToken = (id: string): string | null => UUID.exec(String(id ?? ''))?.[0].toLowerCase() ?? null

// ---- May this project be shredded at all? ----

export function shredRefusal(i: ShredInput, d: ContainDeps = {}): string | null {
  const { P } = api(d)
  if (i.assistant) return SHRED_WHY.assistant
  const raw = String(i.project.path ?? '')
  if (!raw || oddForm(raw, d) || !P.isAbsolute(raw) || climbs(raw, d)) return SHRED_WHY.notFull
  const abs = P.resolve(raw)
  if (P.parse(abs).root === abs || P.dirname(abs) === abs) return SHRED_WHY.top
  const at0 = real(abs, d)
  if (at0 && !same(at0, abs, d)) return SHRED_WHY.link
  if (at0) {
    try {
      if (!fs.lstatSync(at0).isDirectory()) return SHRED_WHY.notFolder
    } catch {
      // A made-up file system in a test, or gone between the two looks: read as a folder.
    }
  }
  const at = at0 ?? realish(abs, d) ?? abs
  if (P.parse(at).root === at || P.dirname(at) === at) return SHRED_WHY.top
  const home = realish(i.home, d)
  if (isOrHolds(at, home, d)) return SHRED_WHY.home
  if (i.yourFolders.some((f) => isOrHolds(at, realish(f, d), d))) return SHRED_WHY.yours
  if (isOrHolds(at, realish(i.projectsRoot, d), d)) return SHRED_WHY.projectsRoot
  const temp = realish(i.temp, d)
  if (temp && (isOrHolds(at, temp, d))) return SHRED_WHY.system
  for (const s of i.systemFolders) {
    const r = realish(s, d)
    if (r && (isOrHolds(at, r, d) || within(r, at, d))) return SHRED_WHY.system
  }
  const evani = [
    ...i.evaniFolders,
    ...(i.dataDir ? [{ path: i.dataDir, what: 'data folder' }] : []),
    ...(i.workBase ? [{ path: i.workBase, what: 'work folder' }] : [])
  ]
  for (const f of evani) {
    const r = realish(f.path, d)
    if (r && (isOrHolds(at, r, d) || within(r, at, d))) return f.what === 'source folder' ? SHRED_WHY.source : SHRED_WHY.evani(f.what)
  }
  // Evani.App's own source code, wherever it is (a copy of it is never shredded by mistake either).
  if (fs.existsSync(P.join(at, 'rust-shell', 'shell')) && fs.existsSync(P.join(at, 'src', 'shared', 'bible'))) return SHRED_WHY.source
  for (const o of i.others) {
    const r = realish(o.path, d)
    if (!r) continue
    if (same(r, at, d)) return SHRED_WHY.sameFolder(o.name)
    if (within(at, r, d)) return SHRED_WHY.holdsProject(o.name)
  }
  return null
}

// ---- What is there ----

interface Found {
  path: string // real path
  kind: ShredItem['kind']
  label: string
}

// Its working copies, as git lists them (asked about this computer only).
async function copiesOf(root: string, git: GitRun): Promise<string[]> {
  try {
    return (await listCopies(root, git)).copies.filter((c) => !c.prunable).map((c) => c.path)
  } catch {
    return []
  }
}

async function localOf(root: string, copies: readonly string[], git: GitRun): Promise<ShredLocal> {
  const none: ShredLocal = { git: false, remote: false, unpushed: 0, uncommitted: 0, untracked: 0, copiesWithWork: 0 }
  const top = await git(root, ['rev-parse', '--is-inside-work-tree'])
  if (top.code !== 0 || top.stdout.trim() !== 'true') return none
  const remotes = await git(root, ['remote'])
  const remote = remotes.code === 0 && remotes.stdout.split(/\r?\n/).some((l) => l.trim())
  const ahead = await git(root, ['rev-list', '--count', '--branches', '--not', '--remotes'])
  const status = await git(root, ['status', '--porcelain=v1', '--untracked-files=normal'])
  const lines = status.code === 0 ? status.stdout.split(/\r?\n/).filter((l) => l.trim()) : []
  let copiesWithWork = 0
  for (const c of copies) {
    const s = await git(c, ['status', '--porcelain=v1', '--untracked-files=normal'])
    if (s.code !== 0 || s.stdout.trim()) copiesWithWork++
  }
  return {
    git: true,
    remote,
    unpushed: ahead.code === 0 ? Number(ahead.stdout.trim()) || 0 : 0,
    uncommitted: lines.filter((l) => !l.startsWith('??')).length,
    untracked: lines.filter((l) => l.startsWith('??')).length,
    copiesWithWork
  }
}

// Is this real path another project's folder, inside one, or holding one? Or one of the folders never shredded?
function clashes(at: string, i: ShredInput, d: ContainDeps, o: { workInside?: boolean; dataInside?: boolean } = {}): string | null {
  for (const p of i.others) {
    const r = realish(p.path, d)
    if (r && (within(r, at, d, true) || within(at, r, d))) return `It belongs to another project too (${p.name})`
  }
  const home = realish(i.home, d)
  if (isOrHolds(at, home, d)) return 'It is your home folder, or holds it'
  if (i.yourFolders.some((f) => isOrHolds(at, realish(f, d), d))) return 'It is one of your own folders, or holds one'
  if (isOrHolds(at, realish(i.projectsRoot, d), d)) return 'It is your projects folder, or holds it'
  for (const s of i.systemFolders) {
    const r = realish(s, d)
    if (r && (isOrHolds(at, r, d) || within(r, at, d))) return 'It is in a system folder'
  }
  for (const f of i.evaniFolders) {
    const r = realish(f.path, d)
    if (r && (isOrHolds(at, r, d) || within(r, at, d))) return `It is in Evani.App’s own ${f.what}`
  }
  const work = realish(i.workBase, d)
  if (work && (isOrHolds(at, work, d) || (!o.workInside && within(work, at, d)))) return 'It is in Evani.App’s work folder'
  const data = realish(i.dataDir, d)
  if (data && (isOrHolds(at, data, d) || (!o.dataInside && within(data, at, d)))) return 'It is in Evani.App’s data folder'
  return null
}

// The project's own folders in Evani.App's work folder: the one named after its exact path, and each working copy's.
function workFoldersOf(folders: readonly string[], i: ShredInput, d: ContainDeps): string[] {
  const { P } = api(d)
  const base = realish(i.workBase, d)
  if (!base) return []
  const env: Env = { ...(i.env ?? process.env), EVANI_DEV_WORK: base }
  const out: string[] = []
  for (const f of folders) {
    let w: string
    try {
      w = devWorkRoot(f, env)
    } catch {
      continue
    }
    const at = real(w, d)
    if (!at || !same(at, P.resolve(w), d) || !same(P.dirname(at), base, d)) continue
    if (!out.some((x) => same(x, at, d))) out.push(at)
  }
  return out
}

// What the record (in the project and in each working copy) proves a step made for it outside its folders, through
// Disk clean-up's own guard. What it names without that proof stays, and the plan says so.
function madeOutside(roots: readonly string[], i: ShredInput, ownRoots: readonly string[], d: ExternalDeps): { made: string[]; kept: { path: string; why: string }[] } {
  const made: string[] = []
  const kept: { path: string; why: string }[] = []
  const others = i.others.map((o) => realish(o.path, d)).filter((r): r is string => !!r)
  const allRoots = [...ownRoots, ...others, ...[i.workBase, i.dataDir].map((x) => realish(x, d)).filter((r): r is string => !!r)]
  for (const root of roots) {
    const record = readMade(root)
    if (!record.size) continue
    const homes = projectHomes({ realRoot: root, made: record, places: [], roots: allRoots, projects: [...others, ...ownRoots.slice(0, 1)], temp: realish(i.temp, d), home: realish(i.home, d), env: i.env ?? process.env }, d)
    for (const e of record.values()) {
      if (!isOutsideKey(e.path)) continue
      const abs = resolveKey(root, e.path, i.env ?? process.env)
      if (!abs || !fs.existsSync(abs)) continue
      if (!e.created) {
        kept.push({ path: abs, why: 'Nothing proves Evani.App made it' })
        continue
      }
      const why = externalRefusal(abs, homes, d)
      if (why) kept.push({ path: abs, why })
      else made.push(real(abs, d) ?? abs)
    }
  }
  return { made, kept }
}

// ---- Claude Code's conversations that ran in its folders ----

const SESSION_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
const CWD_READ = 512 * 1024

// The working folders a conversation's lines name (its first 512 KB).
export function cwdsOf(file: string): string[] {
  let text = ''
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(CWD_READ)
      const n = fs.readSync(fd, buf, 0, buf.length, 0)
      text = buf.subarray(0, n).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return []
  }
  const out = new Set<string>()
  for (const m of text.matchAll(/"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/g)) {
    try {
      out.add(JSON.parse(m[1]) as string)
    } catch {
      // A cut line: not counted.
    }
  }
  return [...out]
}

// Every folder it names is one of the project's own (and it names at least one).
function ranHere(file: string, folders: readonly string[], d: ContainDeps): boolean {
  const { P } = api(d)
  const cwds = cwdsOf(file)
  return cwds.length > 0 && cwds.every((c) => P.isAbsolute(c) && folders.some((f) => within(f, P.resolve(c), d, true)))
}

function sessionsOf(folders: readonly string[], i: ShredInput, d: ContainDeps): Found[] {
  const { P } = api(d)
  const out: Found[] = []
  const add = (p: string, label: string) => {
    const at = real(p, d)
    if (at && same(at, P.resolve(p), d) && !out.some((x) => same(x.path, at, d))) out.push({ path: at, kind: 'session', label })
  }
  const otherSlugs = new Set(i.others.map((o) => projectSlug(o.path).toLowerCase()))
  for (const cfg of i.claudeConfigDirs) {
    const projects = P.join(cfg, 'projects')
    const proven = new Set<string>()
    const slugs = [...new Set(folders.map((f) => projectSlug(f)))]
    for (const slug of slugs) {
      const dir = P.join(projects, slug)
      let names: string[]
      try {
        names = fs.readdirSync(dir)
      } catch {
        continue
      }
      if (!same(real(dir, d) ?? '', P.resolve(dir), d)) continue
      const mine: string[] = []
      let foreign = false
      for (const n of names) {
        const m = SESSION_FILE.exec(n)
        if (!m) continue
        if (ranHere(P.join(dir, n), folders, d)) mine.push(m[1])
        else foreign = true
      }
      // A conversation's own folder (its helpers' conversations, tool output) goes with it.
      const leftover = names.filter((n) => n !== 'memory' && !mine.some((s) => n === `${s}.jsonl` || n === s))
      if (!foreign && !leftover.length && !otherSlugs.has(slug.toLowerCase())) add(dir, 'Its Claude conversations and memory')
      else for (const s of mine) {
        add(P.join(dir, `${s}.jsonl`), 'A Claude conversation')
        if (fs.existsSync(P.join(dir, s))) add(P.join(dir, s), 'A Claude conversation’s files')
      }
      for (const s of mine) proven.add(s)
    }
    // Conversations the records name that Claude Code filed elsewhere (a very long path it shortened).
    let slugsAll: string[] = []
    try {
      slugsAll = fs.readdirSync(projects)
    } catch {
      slugsAll = []
    }
    for (const sid of i.sessionIds) {
      if (!UUID.test(sid) || proven.has(sid)) continue
      for (const slug of slugsAll) {
        const file = P.join(projects, slug, `${sid}.jsonl`)
        if (!fs.existsSync(file) || !ranHere(file, folders, d)) continue
        add(file, 'A Claude conversation')
        if (fs.existsSync(P.join(projects, slug, sid))) add(P.join(projects, slug, sid), 'A Claude conversation’s files')
        proven.add(sid)
      }
    }
    // Claude Code's own files for each of those conversations, named after it.
    for (const sid of proven) {
      for (const sub of ['file-history', 'session-env']) if (fs.existsSync(P.join(cfg, sub, sid))) add(P.join(cfg, sub, sid), 'A Claude conversation’s saved files')
      if (fs.existsSync(P.join(cfg, 'debug', `${sid}.txt`))) add(P.join(cfg, 'debug', `${sid}.txt`), 'A Claude conversation’s log')
      try {
        for (const n of fs.readdirSync(P.join(cfg, 'todos'))) if (n.toLowerCase().startsWith(`${sid.toLowerCase()}-`) || n.toLowerCase() === `${sid.toLowerCase()}.json`) add(P.join(cfg, 'todos', n), 'A Claude conversation’s to-do list')
      } catch {
        // No to-do lists.
      }
    }
  }
  return out
}

// ---- Evani.App's own records of it, in its data folder ----

// Never looked into: keys, passwords, accounts' own folders and the web views' storage.
export const DATA_NEVER = new Set(['key-vault', 'password-vault', 'key-files', 'accounts', 'provider-accounts', 'claude-config-isolated', 'safety.key', 'partitions', 'ebwebview', 'cache', 'code cache', 'gpucache', 'local storage', 'session storage', 'indexeddb', 'service worker', 'blob_storage', 'webstorage', 'network', 'crashpad', 'shredded.json', 'shred-progress.json', 'shred-later.json'])
const DATA_DEPTH = 4

export function dataRecordsOf(dataDir: string | null, id: string, d: ContainDeps = {}, deadline = Date.now() + 10_000): string[] {
  return dataRecordsOfAll(dataDir, [id], d, deadline).found.get(id) ?? []
}

// Found records, by id; `complete`: false when the deadline cut the walk short (what it didn't reach is unknown).
export interface DataRecords {
  found: Map<string, string[]>
  complete: boolean
}

// The ids (with a random part) and their tokens, each token once.
function tokensOf(ids: readonly string[]): [string, string][] {
  const out: [string, string][] = []
  for (const id of ids) {
    const t = idToken(id)
    if (t && !out.some(([, x]) => x === t)) out.push([id, t])
  }
  return out
}

// One folder's entries: the ones named after an id go to `found`; the folders to look into next are returned.
function sortEntries(dir: string, depth: number, names: fs.Dirent[], tokens: [string, string][], found: Map<string, string[]>, P: PathApi): string[] {
  const next: string[] = []
  for (const e of names) {
    const lower = e.name.toLowerCase()
    if (depth === 1 && DATA_NEVER.has(lower)) continue
    const p = P.join(dir, e.name)
    const hit = tokens.find(([, t]) => lower.includes(t))
    if (hit) {
      found.set(hit[0], [...(found.get(hit[0]) ?? []), p])
      continue
    }
    if (e.isDirectory() && !e.isSymbolicLink() && depth < DATA_DEPTH) next.push(p)
  }
  return next
}

// Every id's records in one walk of the data folder. The start-up sweep looks for all the shredded projects at once: on
// 10 Dec 2026 one walk per project (7 of them, each allowed 10 s) held the start ~50 s before the app's code ran, and
// Restart & update rolled back a good build that didn't report healthy within 60 s (sweepShredded).
export function dataRecordsOfAll(dataDir: string | null, ids: readonly string[], d: ContainDeps = {}, deadline = Date.now() + 10_000): DataRecords {
  const { P } = api(d)
  const tokens = tokensOf(ids)
  const found = new Map<string, string[]>()
  const root = dataDir && tokens.length ? real(dataDir, d) : null
  if (!root) return { found, complete: true }
  let complete = true
  const walk = (dir: string, depth: number) => {
    if (Date.now() > deadline) {
      complete = false
      return
    }
    let names: fs.Dirent[]
    try {
      names = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const p of sortEntries(dir, depth, names, tokens, found, P)) walk(p, depth + 1)
  }
  walk(root, 1)
  return { found, complete }
}

// The same walk without holding the main thread (each folder read asynchronously): the rest of a start-up sweep whose
// walk was cut short (sweepShreddedLater).
export async function dataRecordsOfAllAsync(dataDir: string | null, ids: readonly string[], deadline = Date.now() + 120_000): Promise<DataRecords> {
  const tokens = tokensOf(ids)
  const found = new Map<string, string[]>()
  const root = dataDir && tokens.length ? real(dataDir, {}) : null
  if (!root) return { found, complete: true }
  let complete = true
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (Date.now() > deadline) {
      complete = false
      return
    }
    let names: fs.Dirent[]
    try {
      names = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const p of sortEntries(dir, depth, names, tokens, found, nodePath)) await walk(p, depth + 1)
  }
  await walk(root, 1)
  return { found, complete }
}

// ---- Its id out of Evani.App's JSON records ----

const ID_FIELDS = ['id', 'projectId', 'projectID', 'project_id', 'project']

// Take the id out of a parsed JSON value: keys that are the id, values that are the id, and objects that are the
// project's (one of their id fields is the id). Returns whether anything changed; `drop` when the value itself is the
// project's (its parent then drops it).
export function scrubId(value: unknown, id: string): { changed: boolean; drop: boolean } {
  if (value === id) return { changed: true, drop: true }
  if (Array.isArray(value)) {
    let changed = false
    for (let k = value.length - 1; k >= 0; k--) {
      const r = scrubId(value[k], id)
      if (r.drop) value.splice(k, 1)
      if (r.changed) changed = true
    }
    return { changed, drop: false }
  }
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>
    if (ID_FIELDS.some((f) => o[f] === id)) return { changed: true, drop: true }
    let changed = false
    for (const k of Object.keys(o)) {
      if (k === id) {
        delete o[k]
        changed = true
        continue
      }
      const r = scrubId(o[k], id)
      if (r.drop) delete o[k]
      if (r.changed) changed = true
    }
    return { changed, drop: false }
  }
  return { changed: false, drop: false }
}

// The JSON records at the top of the data folder that name the id: each rewritten without it (a record that is the
// project's own goes). `skip`: records the app holds and saves itself (settings.json, scrubbed through the app).
export function scrubJsonRecords(dataDir: string | null, id: string, o: { skip?: readonly string[]; log?: (line: string) => void } = {}): string[] {
  return scrubJsonRecordsAll(dataDir, [id], o).get(id) ?? []
}

// The same for several ids, each record read once (the start-up sweep, for every shredded project at once). Returns,
// per id, the records it came out of.
export function scrubJsonRecordsAll(dataDir: string | null, ids: readonly string[], o: { skip?: readonly string[]; log?: (line: string) => void } = {}): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const live = tokensOf(ids).map(([id]) => id)
  if (!dataDir || !live.length) return out
  let names: string[] = []
  try {
    names = fs.readdirSync(dataDir)
  } catch {
    return out
  }
  for (const n of names) {
    if (!n.toLowerCase().endsWith('.json') || DATA_NEVER.has(n.toLowerCase()) || o.skip?.includes(n)) continue
    const file = nodePath.join(dataDir, n)
    try {
      const st = fs.lstatSync(file)
      if (!st.isFile() || st.size > 32 * 1024 * 1024) continue
      const text = fs.readFileSync(file, 'utf8')
      const named = live.filter((id) => text.includes(id))
      if (!named.length) continue
      const json = JSON.parse(text) as unknown
      const took: string[] = []
      let drop = false
      for (const id of named) {
        const r = scrubId(json, id)
        if (r.changed || r.drop) took.push(id)
        if (r.drop) {
          drop = true
          break
        }
      }
      if (!took.length) continue
      if (drop) fs.rmSync(file, { force: true })
      else {
        const tmp = `${file}.shred-${process.pid}.tmp`
        fs.writeFileSync(tmp, JSON.stringify(json, null, 2))
        fs.renameSync(tmp, file)
      }
      for (const id of took) out.set(id, [...(out.get(id) ?? []), n])
    } catch (e) {
      o.log?.(`[shred] couldn't take the project out of ${n}: ${(e as Error)?.message ?? e}`)
    }
  }
  return out
}

// ---- The plan ----

function binFor(platform: NodeJS.Platform): string {
  return binName(platform)
}

export async function planShred(i: ShredInput, d: ShredDeps = {}): Promise<ShredPlan & { kept: { path: string; why: string }[] }> {
  const { P } = api(d)
  const now = d.now ?? Date.now
  const platform = i.platform ?? process.platform
  const git = d.git ?? runGit
  const refusal = shredRefusal(i, d)
  const abs = P.isAbsolute(String(i.project.path ?? '')) ? P.resolve(i.project.path) : String(i.project.path ?? '')
  const folderAt = refusal ? null : real(abs, d)
  const base: ShredPlan & { kept: { path: string; why: string }[] } = {
    projectId: i.project.id,
    name: i.project.name,
    folder: abs,
    folderThere: !!folderAt,
    refusal,
    blockers: [],
    items: [],
    records: 0,
    local: { git: false, remote: false, unpushed: 0, uncommitted: 0, untracked: 0, copiesWithWork: 0 },
    bin: { name: binFor(platform), all: false, folder: false },
    totals: { bin: 0, permanent: 0, partial: false },
    token: randomUUID(),
    at: now(),
    kept: []
  }
  if (refusal) return base
  base.blockers = d.blockers ? d.blockers() : []

  const found: Found[] = []
  const kept: { path: string; why: string }[] = []
  const copies = folderAt ? await copiesOf(folderAt, git) : []
  const copyReal: string[] = []
  for (const c of copies) {
    const at = real(c, d)
    if (!at || !same(at, P.resolve(c), d)) {
      if (at) kept.push({ path: c, why: 'It is reached through a link' })
      continue
    }
    if (folderAt && (within(folderAt, at, d, true) || within(at, folderAt, d))) continue // inside its folder: goes with it
    const why = clashes(at, i, d, { workInside: true })
    if (why) kept.push({ path: at, why })
    else {
      copyReal.push(at)
      found.push({ path: at, kind: 'copy', label: `Working copy ${P.basename(at)}` })
    }
  }
  const own = [...(folderAt ? [folderAt] : []), ...copyReal]
  for (const w of workFoldersOf(own, i, d)) {
    const why = clashes(w, i, d, { workInside: true })
    if (why) kept.push({ path: w, why })
    else found.push({ path: w, kind: 'work', label: 'Its work folder (test copies, builds and task copies)' })
  }
  const ownFolders = [...own, ...found.filter((f) => f.kind === 'work').map((f) => f.path)]
  const recorded = madeOutside(own, i, ownFolders, d)
  kept.push(...recorded.kept)
  for (const m of recorded.made) found.push({ path: m, kind: 'made', label: 'Made for it outside its folder' })
  // Something inside another item goes with it.
  const top = found.filter((f, k) => !found.some((g, j) => j !== k && within(g.path, f.path, d, false)) && !(folderAt && within(folderAt, f.path, d, true)) && found.findIndex((g) => same(g.path, f.path, d)) === k)

  // Evani.App's own records: its conversations and the data folder's files named after it.
  const records: Found[] = [
    ...sessionsOf(ownFolders, i, d),
    ...dataRecordsOf(i.dataDir, i.project.id, d).map((p) => ({ path: p, kind: 'data' as const, label: 'Evani.App’s record of it' }))
  ]
  base.local = folderAt ? await localOf(folderAt, copyReal, git) : base.local

  // Sizes, within one time budget.
  const deadline = now() + (d.budgetMs ?? 30_000)
  const items: ShredItem[] = []
  if (folderAt) {
    const m = await measureOutside(folderAt, deadline)
    items.push({ path: folderAt, kind: 'folder', label: 'The project’s folder', bytes: m.bytes, ...(m.partial ? { partial: true } : {}), bin: false })
  }
  for (const f of top) {
    const m = await measureOutside(f.path, deadline)
    items.push({ path: f.path, kind: f.kind, label: f.label, bytes: m.bytes, ...(m.partial ? { partial: true } : {}), bin: false })
  }
  for (const r of records) {
    const m = await measureOutside(r.path, deadline)
    items.push({ path: r.path, kind: r.kind, label: r.label, bytes: m.bytes, ...(m.partial ? { partial: true } : {}), bin: false })
  }

  // Where it goes: the folder to the bin when it fits; the other files too when everything fits.
  const files = items.filter((x) => x.kind !== 'data' && x.kind !== 'session')
  const rooms = new Map<string, BinRoom>()
  const roomOf = async (p: string): Promise<BinRoom> => {
    const key = P.parse(p).root.toLowerCase()
    if (!rooms.has(key)) rooms.set(key, await (d.room ?? ((at: string) => binRoom(at, { platform })))(p).catch(() => ({ bytes: 0, off: true, guessed: false })))
    return rooms.get(key)!
  }
  const folderItem = items.find((x) => x.kind === 'folder')
  if (folderItem) {
    const r = await roomOf(folderItem.path)
    base.bin.folder = !r.off && (r.bytes === null || folderItem.bytes <= r.bytes)
    if (!base.bin.folder) base.bin.why = r.off ? `this drive has no ${base.bin.name}` : `it is bigger than the ${base.bin.name} can hold`
  }
  // Everything goes to the bin only when it provably fits, drive by drive: the bin makes room by deleting what went in
  // first for good, and the first thing in is the project's folder. A size that ran out of time proves nothing.
  const perDrive = new Map<string, { bytes: number; partial: boolean; sample: string }>()
  for (const f of files) {
    const key = P.parse(f.path).root.toLowerCase()
    const t = perDrive.get(key) ?? { bytes: 0, partial: false, sample: f.path }
    perDrive.set(key, { bytes: t.bytes + f.bytes, partial: t.partial || !!f.partial, sample: t.sample })
  }
  let all = !!folderItem && base.bin.folder
  for (const t of perDrive.values()) {
    const r = await roomOf(t.sample)
    if (r.off || t.partial || (r.bytes !== null && t.bytes > r.bytes)) all = false
  }
  base.bin.all = all
  for (const it of items) it.bin = it.kind === 'folder' ? base.bin.folder : it.kind === 'data' || it.kind === 'session' ? false : all
  base.items = items
  base.records = records.length
  base.kept = kept
  base.totals = {
    bin: items.filter((x) => x.bin).reduce((s, x) => s + x.bytes, 0),
    permanent: items.filter((x) => !x.bin).reduce((s, x) => s + x.bytes, 0),
    partial: items.some((x) => x.partial)
  }
  return base
}

// The question, at once (see SAFE-50): only the folder's safety is checked here (shredRefusal: a few path checks, nothing measured or
// listed). What goes and where is worked out by planShred in the background once its work has stopped (runShred).
export function askShred(i: ShredInput, d: ShredDeps = {}): ShredPlan {
  const { P } = api(d)
  const now = d.now ?? Date.now
  const refusal = shredRefusal(i, d)
  const abs = P.isAbsolute(String(i.project.path ?? '')) ? P.resolve(i.project.path) : String(i.project.path ?? '')
  return {
    projectId: i.project.id,
    name: i.project.name,
    folder: abs,
    folderThere: !refusal && !!real(abs, d),
    refusal,
    blockers: refusal ? [] : d.blockers ? d.blockers() : [],
    items: [],
    records: 0,
    local: { git: false, remote: false, unpushed: 0, uncommitted: 0, untracked: 0, copiesWithWork: 0 },
    bin: { name: binFor(i.platform ?? process.platform), all: false, folder: false },
    totals: { bin: 0, permanent: 0, partial: false },
    token: randomUUID(),
    at: now(),
    ask: true
  }
}

// The remover a shred uses (deleting for good, never through a link; fastRemoveCore.ts): reference pictures inside are
// kept (SAFE-49) and handed back, so the shred can register them to go at the next start (SAFE-50) instead of stopping.
// A small bound of its own (2 at a time), so a big folder never crowds the app's own file work.
export async function removeForShred(abs: string): Promise<{ kept: string[] }> {
  const r = await removeTree(abs, { keep: (p, isDir) => isReferencePath(p, isDir), gate: 2 })
  const failure = failureOf(r) as RemovalError | null
  if (failure) {
    failure.failedPaths = r.failed.map((f) => f.path)
    throw failure
  }
  return { kept: [...(r.kept ?? [])] }
}

// ---- A shred under way, written down before anything goes (shred-progress.json in the data folder) ----
// Try again carries on from it (nothing already removed is touched or written down again), and a start after Evani.App
// closed part way finds it: the project stays in the list marked as partly shredded and nothing starts for it
// (shredLeftovers.ts shuts shredGate.ts for it) until the owner presses Try again or Leave it.

export const PROGRESS_FILE = 'shred-progress.json'

export interface ShredProgress {
  projectId: string
  name: string
  token: string // the confirmation it carries out (the plan the owner saw and typed the name for)
  at: number
  items: ShredItem[] // exactly what the dialog listed: nothing else is ever removed
  bin: ShredBin
  stopped: number // helpers it stopped
  removed: { path: string; to: 'bin' | 'gone' }[]
  going: string[] // being removed right now (written before it goes)
  begun: boolean // something was removed, or started to be
  left: { path: string; why: string }[] // what stopped it: a helper that wouldn't stop, a file still in use
  kept: { path: string; why: string }[] // no longer provably its own when its turn came: stays (as before)
  why: string
  phase: 'stopping' | 'removing' | 'stopped'
  // false: confirmed from the instant question, so its list is made once its work has stopped (SAFE-50); missing or
  // true: `items` is the list.
  planned?: boolean
  // Reference pictures kept for now and registered to go at the next start (SAFE-50; shred-later.json).
  later?: string[]
}

interface ProgressFile {
  v: 1
  shreds: Record<string, ShredProgress>
}

// No data folder (a test without one): kept in memory.
const memProgress = new Map<string, ShredProgress>()

function readProgressFile(dataDir: string): ProgressFile {
  try {
    const j = JSON.parse(fs.readFileSync(nodePath.join(dataDir, PROGRESS_FILE), 'utf8')) as ProgressFile
    return { v: 1, shreds: j && typeof j.shreds === 'object' && j.shreds ? j.shreds : {} }
  } catch {
    return { v: 1, shreds: {} }
  }
}

export function readProgress(dataDir: string | null, id: string): ShredProgress | null {
  if (!dataDir) return memProgress.get(id) ?? null
  const p = readProgressFile(dataDir).shreds[id]
  return p && p.projectId === id && Array.isArray(p.items) && Array.isArray(p.removed) ? { ...p, going: p.going ?? [], kept: p.kept ?? [], left: p.left ?? [], begun: !!p.begun } : null
}

export function progressIds(dataDir: string | null): string[] {
  if (!dataDir) return [...memProgress.keys()]
  return Object.keys(readProgressFile(dataDir).shreds)
}

function saveProgress(dataDir: string | null, id: string, p: ShredProgress | null): boolean {
  if (!dataDir) {
    if (p) memProgress.set(id, JSON.parse(JSON.stringify(p)) as ShredProgress)
    else memProgress.delete(id)
    return true
  }
  const f = readProgressFile(dataDir)
  if (p) f.shreds[id] = p
  else delete f.shreds[id]
  const file = nodePath.join(dataDir, PROGRESS_FILE)
  try {
    if (!Object.keys(f.shreds).length) {
      fs.rmSync(file, { force: true })
      return true
    }
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(f, null, 2))
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

export const clearProgress = (dataDir: string | null, id: string): void => void saveProgress(dataDir, id, null)

export function progressView(p: ShredProgress): ShredProgressView {
  return {
    started: p.begun || p.removed.length > 0,
    stopped: p.stopped,
    removed: p.removed.map((r) => ({ ...r })),
    left: [...p.left, ...p.kept],
    why: p.why || SHRED_PARTIAL.interrupted,
    ...(p.later?.length ? { later: [...p.later] } : {})
  }
}

// The dialog for a project whose shred stopped part way: what it listed then, what happened, and its confirmation.
export function progressPlan(p: ShredProgress, work?: ShredWork): ShredPlan & { kept: { path: string; why: string }[] } {
  const folder = p.items.find((x) => x.kind === 'folder')
  return {
    projectId: p.projectId,
    name: p.name,
    folder: folder?.path ?? '',
    folderThere: !!folder && fs.existsSync(folder.path),
    refusal: null,
    blockers: [],
    ...(work ? { work } : {}),
    resume: progressView(p),
    items: p.items,
    records: p.items.filter((x) => x.kind === 'data' || x.kind === 'session').length,
    local: { git: false, remote: false, unpushed: 0, uncommitted: 0, untracked: 0, copiesWithWork: 0 },
    bin: p.bin,
    totals: {
      bin: p.items.filter((x) => x.bin).reduce((s, x) => s + x.bytes, 0),
      permanent: p.items.filter((x) => !x.bin).reduce((s, x) => s + x.bytes, 0),
      partial: p.items.some((x) => x.partial)
    },
    token: p.token,
    at: p.at,
    kept: []
  }
}

// ---- Carrying it out ----

// Is a program running from inside this path? (A whole part of the path: C:/x is not C:/xy.)
export function usedBy(abs: string, running: readonly string[]): string | null {
  const p = abs.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '')
  for (const line of running) {
    let at = line.indexOf(p)
    while (at >= 0) {
      const next = line[at + p.length]
      if (next === undefined || next === '/' || next === '"' || next === "'" || next === ' ' || next === '\t') {
        const exe = line.split('\t')[0] ?? ''
        return nodePath.posix.basename(exe) || 'a program'
      }
      at = line.indexOf(p, at + 1)
    }
  }
  return null
}

const keyOf = (items: readonly ShredItem[], fold: (s: string) => string): string =>
  items
    .map((x) => `${x.kind}:${fold(x.path)}:${x.bin ? 1 : 0}`)
    .sort()
    .join('|')

// The list the owner saw against the one made as he confirmed: what is carried out, and what really changed (said back
// to him, with the new list). Not a change: something gone since; a size that only finished measuring (the complete
// measure decides where it goes); a safer place (the Recycle Bin instead of for good); Evani.App's own work folder
// (test copies and builds its own work made). A change: anything else new, or something that would now be deleted for
// good where he was told it goes to the bin (both sizes complete).
export function reconcilePlans(seen: ShredPlan, fresh: ShredPlan, fold: (s: string) => string): { items: ShredItem[]; bin: ShredBin; changes: string[]; notes: string[] } {
  const isFile = (x: ShredItem) => x.kind !== 'data' && x.kind !== 'session'
  const changes: string[] = []
  const notes: string[] = []
  const seenFiles = seen.items.filter(isFile)
  const freshFiles = fresh.items.filter(isFile)
  const seenAt = new Map(seenFiles.map((x) => [`${x.kind}:${fold(x.path)}`, x] as const))
  for (const x of freshFiles) {
    if (seenAt.has(`${x.kind}:${fold(x.path)}`)) continue
    if (x.kind === 'work') notes.push(`its work folder appeared (${x.path})`)
    else changes.push(`New since the list: ${x.label} (${x.path})`)
  }
  for (const x of seenFiles) if (!freshFiles.some((y) => y.kind === x.kind && fold(y.path) === fold(x.path))) notes.push(`gone since the list (${x.path})`)
  // Where a group goes: the complete measure decides; both complete, only a move to the bin passes by itself.
  const decide = (what: string, was: boolean, wasPartial: boolean, now: boolean, nowPartial: boolean): boolean => {
    if (was === now) return now
    if (wasPartial !== nowPartial) {
      notes.push(`${what}: its size ${nowPartial ? 'ran out of time this look' : 'finished measuring'}`)
      return nowPartial ? was : now
    }
    if (now) {
      notes.push(`${what}: it now fits the ${fresh.bin.name}`)
      return true
    }
    changes.push(`${what} has grown too big for the ${fresh.bin.name}: it would be deleted for good`)
    return false
  }
  const sf = seenFiles.find((x) => x.kind === 'folder')
  const ff = freshFiles.find((x) => x.kind === 'folder')
  const folder = sf && ff ? decide('Its folder', seen.bin.folder, !!sf.partial, fresh.bin.folder, !!ff.partial) : fresh.bin.folder
  const rest = freshFiles.filter((x) => x.kind !== 'folder')
  let all = folder && fresh.bin.all
  if (rest.length) {
    const was = seen.bin.all
    const wasPartial = seenFiles.some((x) => !!x.partial)
    all = folder && decide('What goes with it', was, wasPartial, fresh.bin.all, freshFiles.some((x) => !!x.partial))
  }
  const items = fresh.items.map((x) => ({ ...x, bin: x.kind === 'folder' ? folder : isFile(x) ? all : false }))
  return { items, bin: { ...fresh.bin, folder, all }, changes, notes }
}

// Is it still what the plan found, at the moment it goes? (Its real location unchanged, not a link, and for what is
// outside the folder, the same proof as when the plan was made.)
function stillSame(it: ShredItem, i: ShredInput, d: ShredDeps): string | null {
  const { P } = api(d)
  const at = real(it.path, d)
  if (!at) return 'gone'
  if (!same(at, P.resolve(it.path), d)) return 'It is now reached through a link'
  if (it.kind === 'data') {
    const data = i.dataDir ? real(i.dataDir, d) : null
    const token = idToken(i.project.id)
    if (!data || !within(data, at, d) || !token || !P.basename(at).toLowerCase().includes(token)) return 'It is no longer one of its records'
  }
  if (it.kind === 'session' && !i.claudeConfigDirs.some((c) => { const r = real(c, d); return !!r && within(r, at, d) })) return 'It is no longer one of its conversations'
  if (it.kind === 'copy' || it.kind === 'work' || it.kind === 'made') {
    const why = clashes(at, i, d, { workInside: true })
    if (why) return why
  }
  return null
}

const gone = (p: string): boolean => {
  try {
    fs.lstatSync(p)
    return false
  } catch {
    return true
  }
}

// Windows' "a program still has it open" (and the like): worth a few more tries once that program has let go.
const HELD = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'])

export async function runShred(i: ShredInput, confirm: { token: string; typed: string }, seen: ShredPlan | null, d: ShredDeps, h: ShredHooks): Promise<ShredResult> {
  const { fold } = api(d)
  const log = d.log ?? (() => {})
  const platform = i.platform ?? process.platform
  const now = d.now ?? Date.now
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const stop = (why: string): ShredResult => ({ ok: false, why, binned: [], deleted: [], left: [], removedFromList: false })

  let p = readProgress(i.dataDir, i.project.id)
  if (p && p.token === String(confirm.token ?? '')) {
    // Try again (or after a start that interrupted it): the owner confirmed this shred already, with its name typed; it
    // carries on with exactly the list he saw then. The folder's safety is checked again all the same.
    const refusal = shredRefusal(i, d)
    if (refusal) return stop(refusal)
  } else {
    if (!seen || seen.token !== confirm.token || seen.projectId !== i.project.id) return stop(SHRED_STOPPED.stale)
    if (!nameMatches(confirm.typed, i.project.name)) return stop(SHRED_STOPPED.typed)
  }
  if (!(p && p.token === String(confirm.token ?? '')) && seen?.ask) {
    // Confirmed from the instant question (SAFE-50): written down at once; its list is made after its work has stopped.
    const refusal = shredRefusal(i, d)
    if (refusal) return stop(refusal)
    p = { projectId: i.project.id, name: i.project.name, token: confirm.token, at: now(), items: [], bin: { ...seen.bin }, stopped: 0, removed: [], going: [], begun: false, left: [], kept: [], why: '', phase: 'stopping', planned: false, later: [] }
    if (!saveProgress(i.dataDir, i.project.id, p)) return stop(SHRED_PARTIAL.notNoted)
  } else if (!(p && p.token === String(confirm.token ?? '')) && seen) {
    const fresh = await planShred(i, d)
    if (fresh.refusal) return stop(fresh.refusal)
    if (fresh.blockers.length) return stop(fresh.blockers[0])
    // Only the files the owner saw go, and only where he was told they go (Evani.App's own records always all go). What
    // is gone since, a size that only finished measuring, a safer place, or Evani.App's own work folder isn't a change
    // to ask him about (Ground Zero Ops, 2026-12-07: a size that ran out of time when the list was made, and finished
    // when he confirmed, said "Something changed" every time). A real change comes back with the new list.
    const r = reconcilePlans(seen, fresh, fold)
    if (r.changes.length) {
      log(`[shred] ${i.project.name}: changed since the list: ${r.changes.join('; ')}`)
      return { ...stop(SHRED_STOPPED.changedShown), changes: r.changes, fresh }
    }
    if (r.notes.length) log(`[shred] ${i.project.name}: carried on past: ${r.notes.join('; ')}`)
    p = { projectId: i.project.id, name: i.project.name, token: confirm.token, at: now(), items: r.items, bin: r.bin, stopped: 0, removed: [], going: [], begun: false, left: [], kept: [], why: '', phase: 'stopping' }
    if (!saveProgress(i.dataDir, i.project.id, p)) return stop(SHRED_PARTIAL.notNoted)
  }
  if (!p) return stop(SHRED_STOPPED.stale)
  const pr: ShredProgress = p
  pr.later ??= []
  const write = (): boolean => saveProgress(i.dataDir, i.project.id, pr)
  const tell = (phase: ShredPhase): void => {
    try {
      d.progress?.({ phase, done: pr.removed.length, total: pr.items.length })
    } catch {
      // A progress note is only shown; it never stops the shred.
    }
  }
  const isDone = (path: string): boolean => pr.removed.some((r) => fold(r.path) === fold(path))
  const take = (it: ShredItem, to: 'bin' | 'gone'): void => {
    if (!isDone(it.path)) pr.removed.push({ path: it.path, to })
    pr.going = pr.going.filter((g) => fold(g) !== fold(it.path))
    pr.begun = true
    write()
    tell('removing')
  }
  const outcome = (ok: boolean, why?: string): ShredResult => ({
    ok,
    ...(why ? { why } : {}),
    binned: pr.removed.filter((r) => r.to === 'bin').map((r) => r.path),
    deleted: pr.removed.filter((r) => r.to === 'gone').map((r) => r.path),
    left: ok ? [...pr.kept] : [...pr.left, ...pr.kept],
    removedFromList: false,
    stopped: pr.stopped,
    ...(ok ? {} : { partial: progressView(pr) }),
    ...(pr.later?.length ? { later: [...pr.later] } : {})
  })
  // It stops here, said plainly, and stays written down for Try again or Leave it. Nothing past this point is touched.
  const halt = (why: string, left: { path: string; why: string }[]): ShredResult => {
    pr.phase = 'stopped'
    pr.why = why
    pr.left = left
    write()
    log(`[shred] ${i.project.name}: stopped part way: ${why}`)
    return outcome(false, why)
  }

  // From here nothing new starts for it.
  h.begin?.()
  // Something that was going when Evani.App closed, and is gone now: written down once, as planned.
  for (const g of pr.going) {
    const it = pr.items.find((x) => fold(x.path) === fold(g))
    if (it && gone(it.path)) take(it, it.bin ? 'bin' : 'gone')
  }
  pr.going = []
  pr.phase = 'stopping'
  pr.left = []
  pr.why = ''
  write()
  tell('stopping')

  // 1. All its work stops first (see SAFE-28; the wiring, shredStopCore.ts). Anything that won't stop stops the shred
  //    before anything goes.
  const got = await h.stop()
  const out = got && typeof got === 'object' && Array.isArray(got.still) ? got : null
  if (out) pr.stopped = Math.max(pr.stopped, Number(out.stopped) || 0)
  if (out && out.still.length) return halt(SHRED_PARTIAL.wontStop(out.still.length), out.still.map((s) => ({ path: s.what, why: s.why })))

  // 1b. Confirmed from the instant question: now that nothing of it works any more, what goes and where is worked out,
  //     by the same rules and proofs as ever (planShred, SAFE-28), and written down before anything goes.
  if (pr.planned === false) {
    tell('looking')
    const fresh = await planShred(i, d)
    if (fresh.refusal) return halt(fresh.refusal, [])
    pr.items = fresh.items
    pr.bin = fresh.bin
    for (const k of fresh.kept) if (!pr.kept.some((x) => fold(x.path) === fold(k.path))) pr.kept.push(k)
    pr.planned = true
    if (!write()) return halt(SHRED_PARTIAL.notNoted, [])
    log(`[shred] ${i.project.name}: ${pr.items.length} part${pr.items.length === 1 ? '' : 's'} to remove, ${pr.kept.length} staying`)
  }

  // 2. Its programs get a moment to end and let go of its files (bounded); anything still running from its files stops
  //    the shred before anything more goes.
  const todo = pr.items.filter((x) => !isDone(x.path))
  const files = todo.filter((x) => x.kind !== 'data' && x.kind !== 'session')
  //    First what Evani.App itself left running from them is closed (never anything it didn't start): the leftovers of
  //    its sessions, ended ones too, and the servers of the project's own scheduled tasks (Broadside3D, 2026-12-07: a
  //    task a helper made ran its game server again every 5 minutes, outside every session the stop above ends).
  const paths = files.map((f) => f.path)
  let others: ShredHolder[] = []
  const clear = async (): Promise<void> => {
    if (!h.clear) return
    try {
      const got = await h.clear(paths)
      if (got) others = got.others
    } catch (e) {
      log(`[shred] ${i.project.name}: closing what Evani.App left running: ${(e as Error)?.message ?? e}`)
    }
  }
  await clear()
  const settleUntil = now() + (d.settleMs ?? 20_000)
  let lastLook = false
  for (;;) {
    const running = d.running ? await d.running().catch(() => null) : []
    if (running === null) return halt(SHRED_BLOCK.cantCheck, [])
    const hit = files.find((f) => !gone(f.path) && usedBy(f.path, running))
    if (!hit) break
    if (now() >= settleUntil) {
      // One more look first: something of Evani.App's that started again meanwhile is closed, and what isn't its own
      // is named as it is now.
      if (h.clear && !lastLook) {
        lastLook = true
        await clear()
        await sleep(1000)
        continue
      }
      const by = usedBy(hit.path, running) ?? 'a program'
      const who = others.find((o) => fold(o.path) === fold(hit.path)) ?? others[0]
      if (who) {
        // One line per place, each program there named.
        const byPath = new Map<string, { path: string; why: string }>()
        for (const o of others) {
          const k = fold(o.path)
          const had = byPath.get(k)
          byPath.set(k, had ? { path: had.path, why: `${had.why}; ${holderWhy(o)}` } : { path: o.path, why: holderWhy(o) })
        }
        return halt(SHRED_BLOCK.inUseBy(who), [...byPath.values()])
      }
      return halt(SHRED_BLOCK.inUse(by), [{ path: hit.path, why: `${by} is still running from it` }])
    }
    await sleep(1000)
  }

  const remove = d.remove ?? removeForShred
  const trash = d.trash ?? ((paths: string[], o: { mustKeep: boolean }) => moveToTrash(paths, { platform, mustKeep: o.mustKeep }))
  const tries = Math.max(1, d.retries ?? 6)
  const retryMs = d.retryMs ?? 500
  // What holds it, in plain words (the program, when one runs from it), and whether it is really held (in use) or
  // refused for another reason (said as it is, never as "in use").
  const holderOf = async (path: string, e: unknown): Promise<{ why: string; locked: boolean }> => {
    const running = d.running ? await d.running().catch(() => null) : null
    const by = running ? usedBy(path, running) : null
    if (by) return { why: `${by} still has it open`, locked: true }
    const code = (e as NodeJS.ErrnoException)?.code ?? ''
    return HELD.has(code) ? { why: 'A program still has a file in it open', locked: true } : { why: `${(e as Error)?.message ?? e}`, locked: false }
  }
  const holder = async (path: string, e: unknown): Promise<string> => (await holderOf(path, e)).why
  // Reference pictures the remover kept inside an item (SAFE-49): the shred doesn't stop for them (SAFE-50). Those no
  // other project shows are registered to go at the next start; one another project shows stays, never registered.
  const keptRefs = async (it: ShredItem, paths: readonly string[]): Promise<void> => {
    if (!paths.length) return
    let shown: string[] = []
    try {
      shown = d.shownElsewhere ? [...(await d.shownElsewhere([...paths]))] : []
    } catch {
      shown = [...paths] // can't tell: they stay
    }
    const isShown = (p: string): boolean => shown.some((x) => fold(x) === fold(p))
    const later = paths.filter((p) => !isShown(p))
    for (const p of paths.filter(isShown)) if (!pr.kept.some((k) => fold(k.path) === fold(p))) pr.kept.push({ path: p, why: SHRED_LATER_WHY.shared })
    if (later.length) {
      registerLater(i.dataDir, later.map((p) => ({ path: p, root: it.path, projectId: i.project.id, at: now() })))
      for (const p of later) if (!pr.later!.some((x) => fold(x) === fold(p))) pr.later!.push(p)
      log(`[shred] ${i.project.name}: kept ${later.length} reference picture${later.length === 1 ? '' : 's'} for now, to go at the next start`)
    }
  }
  // Deleted for good, with a few tries while Windows lets go of it; null: gone (reference pictures inside kept and
  // registered), else why it is still there and whether a program holds it.
  const removeHard = async (it: ShredItem): Promise<{ why: string; locked: boolean } | null> => {
    const path = it.path
    for (let k = 0; ; k++) {
      try {
        const r = await remove(path)
        await keptRefs(it, r && Array.isArray(r.kept) ? r.kept : [])
        return null
      } catch (e) {
        const err = e as RemovalError
        if (err?.code === REFERENCE_KEPT) {
          await keptRefs(it, err.keptPaths ?? [])
          return null
        }
        if (gone(path)) return null
        if (!HELD.has(err?.code ?? '') || k >= tries - 1) return holderOf(path, e)
        await sleep(retryMs)
      }
    }
  }
  const stuck = (h: { why: string; locked: boolean }): string => (h.locked ? SHRED_PARTIAL.locked(h.why) : SHRED_PARTIAL.failed(h.why))
  const going = (paths: string[]): boolean => {
    pr.going = paths
    return write()
  }
  const keep = (it: ShredItem, why: string): void => {
    if (!pr.kept.some((k) => fold(k.path) === fold(it.path))) pr.kept.push({ path: it.path, why })
  }
  pr.phase = 'removing'
  write()
  tell('removing')

  // 3. The project's folder, first: to the bin (Windows asks before it would delete it instead), or for good when the
  //    owner was told it can't go there. If it can't be moved, nothing else is touched.
  const folder = pr.items.find((x) => x.kind === 'folder')
  if (folder && !isDone(folder.path)) {
    const why = stillSame(folder, i, d)
    if (why && why !== 'gone') return halt(SHRED_STOPPED.folderFailed(pr.bin.name, why), [{ path: folder.path, why }])
    if (!why) {
      if (!going([folder.path])) return halt(SHRED_PARTIAL.notNoted, [])
      if (folder.bin) {
        let r: TrashResult = { ok: false }
        for (let k = 0; k < tries && !gone(folder.path); k++) {
          if (k) await sleep(retryMs)
          r = await trash([folder.path], { mustKeep: true })
        }
        if (!gone(folder.path)) {
          pr.going = []
          const held = r.why ?? (await holder(folder.path, null))
          return halt(SHRED_STOPPED.folderFailed(pr.bin.name, held), [{ path: folder.path, why: held }])
        }
        take(folder, 'bin')
      } else {
        pr.begun = true
        const held = await removeHard(folder)
        if (held) return halt(stuck(held), [{ path: folder.path, why: held.why }])
        take(folder, 'gone')
      }
      log(`[shred] ${i.project.name}: its folder ${folder.bin ? `went to the ${pr.bin.name}` : 'was deleted for good'} (${folder.path})`)
    }
  }

  // 4. Its working copies, work folders and what was made for it outside: to the bin when everything fits, else for good.
  const ready: ShredItem[] = []
  for (const it of pr.items.filter((x) => (x.kind === 'copy' || x.kind === 'work' || x.kind === 'made') && !isDone(x.path))) {
    const why = stillSame(it, i, d)
    if (why === 'gone') continue
    if (why) keep(it, why)
    else ready.push(it)
  }
  if (pr.bin.all && ready.length) {
    if (!going(ready.map((x) => x.path))) return halt(SHRED_PARTIAL.notNoted, [])
    const r = await trash(ready.map((x) => x.path), { mustKeep: false })
    if (!r.ok) log(`[shred] ${i.project.name}: the ${pr.bin.name} refused some of the rest (${r.why}); what is left is deleted for good`)
    for (const it of ready) if (gone(it.path)) take(it, 'bin')
  }
  for (const it of ready) {
    if (isDone(it.path) || gone(it.path)) continue
    if (!going([it.path])) return halt(SHRED_PARTIAL.notNoted, [])
    pr.begun = true
    const held = await removeHard(it)
    if (held) return halt(stuck(held), [{ path: it.path, why: held.why }])
    take(it, 'gone')
  }

  // 5. Evani.App's own records of it: its conversations and its data folder's files, for good.
  for (const it of pr.items.filter((x) => (x.kind === 'session' || x.kind === 'data') && !isDone(x.path))) {
    const why = stillSame(it, i, d)
    if (why === 'gone') continue
    if (why) {
      keep(it, why)
      continue
    }
    if (!going([it.path])) return halt(SHRED_PARTIAL.notNoted, [])
    pr.begun = true
    const held = await removeHard(it)
    if (held) return halt(stuck(held), [{ path: it.path, why: held.why }])
    take(it, 'gone')
  }

  // 6. Off the list, with Remove from list's own steps, then its id out of the settings and the JSON records.
  tell('finishing')
  const done = outcome(true)
  await forgetAll(i, h, now(), log)
  clearProgress(i.dataDir, i.project.id)
  log(`[shred] ${i.project.name}: ${done.binned.length} to the ${pr.bin.name}, ${done.deleted.length} deleted for good, ${done.left.length} left`)
  return { ...done, removedFromList: true }
}

// Its place in the list and in Evani.App's records goes (the end of a shred, and Leave it once something was removed).
async function forgetAll(i: ShredInput, h: Pick<ShredHooks, 'forget' | 'scrubState'>, at: number, log: (line: string) => void): Promise<void> {
  await h.forget()
  try {
    h.scrubState?.()
  } catch (e) {
    log(`[shred] couldn't take it out of the settings: ${(e as Error)?.message ?? e}`)
  }
  scrubJsonRecords(i.dataDir, i.project.id, { skip: ['settings.json'], log })
  // Records the app saves again from memory after this are taken out at the next start (shredLeftovers).
  noteShredded(i.dataDir, i.project.id, at)
}

// "Leave it" on a shred that stopped part way. Nothing removed yet: the project stays as it is (its work stays stopped;
// the wiring opens the gate again). Something removed: the project leaves the list and Evani.App's records as a full
// shred's would, and what is still on disk stays where it is (listed back to the owner). Nothing is removed here.
export async function leaveShred(i: ShredInput, h: Pick<ShredHooks, 'forget' | 'scrubState'>, o: { now?: () => number; log?: (line: string) => void } = {}): Promise<ShredResult> {
  const log = o.log ?? (() => {})
  const p = readProgress(i.dataDir, i.project.id)
  const base: ShredResult = { ok: true, binned: [], deleted: [], left: [], removedFromList: false }
  if (!p) return base
  const result: ShredResult = {
    ...base,
    binned: p.removed.filter((r) => r.to === 'bin').map((r) => r.path),
    deleted: p.removed.filter((r) => r.to === 'gone').map((r) => r.path),
    stopped: p.stopped,
    left: p.items.filter((x) => !p.removed.some((r) => r.path === x.path) && !gone(x.path)).map((x) => ({ path: x.path, why: 'Left where it is' }))
  }
  if (!(p.begun || p.removed.length)) {
    clearProgress(i.dataDir, i.project.id)
    log(`[shred] ${i.project.name}: left as it is (nothing was removed)`)
    return { ...result, left: [] }
  }
  await forgetAll(i, h, (o.now ?? Date.now)(), log)
  clearProgress(i.dataDir, i.project.id)
  log(`[shred] ${i.project.name}: left part way; ${result.left.length} still there`)
  return { ...result, removedFromList: true }
}

// ---- What is left to take out at the next start ----

export const SHREDDED_FILE = 'shredded.json'
const SHREDDED_KEEP_MS = 30 * 86_400_000

interface Shredded {
  v: 1
  ids: { id: string; at: number }[]
}

function readShredded(dataDir: string): Shredded {
  try {
    const j = JSON.parse(fs.readFileSync(nodePath.join(dataDir, SHREDDED_FILE), 'utf8')) as Shredded
    return { v: 1, ids: Array.isArray(j?.ids) ? j.ids.filter((x) => typeof x?.id === 'string' && Number.isFinite(x?.at)) : [] }
  } catch {
    return { v: 1, ids: [] }
  }
}

// The projects shredded in the last 30 days (shredLeftovers.ts keeps the gate shut for them at start).
export const shreddedIds = (dataDir: string | null): string[] => (dataDir ? readShredded(dataDir).ids.map((x) => x.id) : [])

export function noteShredded(dataDir: string | null, id: string, now: number): void {
  if (!dataDir || !idToken(id)) return
  const s = readShredded(dataDir)
  s.ids = [...s.ids.filter((x) => x.id !== id && now - x.at < SHREDDED_KEEP_MS), { id, at: now }]
  try {
    fs.writeFileSync(nodePath.join(dataDir, SHREDDED_FILE), JSON.stringify(s))
  } catch {
    // Not noted: what the app saves again from memory stays until the project's records are next looked at.
  }
}

// Synchronous, before anything loads its records: removing on the way never follows a link.
export function removeNoFollowSync(abs: string): void {
  const st = fs.lstatSync(abs)
  if (st.isSymbolicLink()) {
    try {
      fs.unlinkSync(abs)
    } catch {
      fs.rmdirSync(abs)
    }
    return
  }
  if (!st.isDirectory()) {
    fs.unlinkSync(abs)
    return
  }
  for (const e of fs.readdirSync(abs)) removeNoFollowSync(nodePath.join(abs, e))
  fs.rmdirSync(abs)
}

// How long the start-up sweep may walk the data folder, before anything loads (shredLeftovers.ts runs it while the
// app's code loads, before it can report healthy). Restart & update gives a new version 60 s to report healthy; on
// 10 Dec 2026 seven walks (one per shredded project, each allowed 10 s) on a busy PC took ~50 s of them and a good
// build was rolled back. One walk for all of them now, cut at this; what it didn't reach is swept after the healthy
// report (sweepShreddedLater), and no id is forgotten after a walk that was cut short. The sweeps while the app runs
// (after a shred) keep 10 s. tests/shredStartSweep.test.mjs.
export const START_SWEEP_WALK_MS = 3_000
export const RUNNING_SWEEP_WALK_MS = 10_000

export interface SweepResult {
  removed: number
  // The walk reached every folder it looks in (false: its time ran out first).
  complete: boolean
  ms: number
}

// Records of a shredded project the app saved again from memory after the shred go too: soon after the shred, and at
// the next start before anything loads them (`atStart`). An id is forgotten after a start whose whole walk found
// nothing more of it, or after 30 days.
export function sweepShredded(dataDir: string | null, now: number, log: (line: string) => void = () => {}, atStart = true): number {
  return sweepShreddedNow(dataDir, now, { log, atStart }).removed
}

function removeFound(dataDir: string, paths: readonly string[], log: (line: string) => void): number {
  let n = 0
  for (const p of paths) {
    // Reference pictures a shred kept for now (SAFE-50) stay until their own turn at the start (shredLaterCore.ts).
    if (holdsLater(dataDir, p)) continue
    try {
      removeNoFollowSync(p)
      n++
    } catch (e) {
      log(`[shred] couldn't remove a leftover record (${p}): ${(e as Error)?.message ?? e}`)
    }
  }
  return n
}

export function sweepShreddedNow(dataDir: string | null, now: number, o: { log?: (line: string) => void; atStart?: boolean; walkMs?: number } = {}): SweepResult {
  const started = Date.now()
  const log = o.log ?? (() => {})
  const atStart = o.atStart ?? true
  if (!dataDir) return { removed: 0, complete: true, ms: 0 }
  const s = readShredded(dataDir)
  if (!s.ids.length) return { removed: 0, complete: true, ms: 0 }
  const ids = s.ids.map((x) => x.id)
  const walk = dataRecordsOfAll(dataDir, ids, {}, started + (o.walkMs ?? (atStart ? START_SWEEP_WALK_MS : RUNNING_SWEEP_WALK_MS)))
  const scrubbed = scrubJsonRecordsAll(dataDir, ids, { log })
  let removed = 0
  const keep: Shredded['ids'] = []
  for (const x of s.ids) {
    const n = removeFound(dataDir, walk.found.get(x.id) ?? [], log) + (scrubbed.get(x.id)?.length ?? 0)
    removed += n
    if ((n > 0 || !atStart || !walk.complete) && now - x.at < SHREDDED_KEEP_MS) keep.push(x)
  }
  try {
    if (keep.length) fs.writeFileSync(nodePath.join(dataDir, SHREDDED_FILE), JSON.stringify({ v: 1, ids: keep }))
    else fs.rmSync(nodePath.join(dataDir, SHREDDED_FILE), { force: true })
  } catch {
    // Tried again next start.
  }
  if (removed) log(`[shred] took ${removed} leftover record${removed === 1 ? '' : 's'} of shredded projects out at start-up`)
  return { removed, complete: walk.complete, ms: Date.now() - started }
}

// The rest of a start-up sweep whose walk ran out of time: after the healthy report, reading each folder
// asynchronously so the main thread isn't held. It forgets nothing (the next start does, after a whole walk).
export async function sweepShreddedLater(dataDir: string | null, log: (line: string) => void = () => {}, walkMs = 120_000): Promise<SweepResult> {
  const started = Date.now()
  if (!dataDir) return { removed: 0, complete: true, ms: 0 }
  const ids = readShredded(dataDir).ids.map((x) => x.id)
  if (!ids.length) return { removed: 0, complete: true, ms: 0 }
  const walk = await dataRecordsOfAllAsync(dataDir, ids, started + walkMs)
  let removed = 0
  for (const id of ids) removed += removeFound(dataDir, walk.found.get(id) ?? [], log)
  if (removed) log(`[shred] took ${removed} more leftover record${removed === 1 ? '' : 's'} of shredded projects out after the start`)
  return { removed, complete: walk.complete, ms: Date.now() - started }
}
