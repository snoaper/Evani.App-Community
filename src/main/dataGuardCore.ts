// Keeping agents out of Evani.App's own data folder (roadmap Phase 1, F7).
//
// Evani.App's data folder (%APPDATA%\Evani.App, Electron's userData) holds what
// must never be in an agent's hands: the key safeStorage encrypts with
// ("Local State"), the X tab's and Browser tab's sign-ins (Partitions,
// browser-host, Network), the X tab's saved login and approval key (x-web),
// the key vault, the signed safety settings, and the approval ledgers. A
// process running as the same Windows user could read and use them directly.
//
// This is the tool-gate part: a PreToolUse hook (it runs in every permission
// mode, bypass included) refuses
//   - file tools (Read, Write, Edit, Glob, Grep, ...) on those private items,
//     and any write into the data folder outside the places agents work in
//     (each account's Claude folder with its memory and transcripts, the Lobby),
//     so settings, schedules, queues and ledgers can't be forged either;
//   - shell commands (Bash, PowerShell) that name the data folder together with
//     one of those private items, or copy, pack or search the whole folder.
// Logs, settings to read and the rest stay readable (agents working on
// Evani.App itself read its logs). A command that hides the folder's name (built
// up from pieces, or run from a script file) isn't caught: doing that properly
// needs workers under their own Windows user or a sandbox (left for later).
//
// One more place is open to writes, for one kind of helper only (the rule: SAFE-41):
// a job typed on the owner's other PC and placed here (project sync,
// docs/sync-with.md) runs in a work folder of its own, a git worktree that sync makes
// under the data folder (<data>/project-sync/files/<sync id>/w/<job id>,
// syncFilesCore.ts). The helpers filed under that job's request may write inside it
// (ownWork; inOwnWork says what stays out). Every write is checked where it really
// lands on the disk (realPathOf) as well as as written.
//
// No Electron here, so tests run it in Node (tests/dataGuard.test.mjs).

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isLocalHost, looksLikePath } from '../shared/keyFolder'
import { shellWalk, type PathWord, type ProgramRun } from './shellPathWalkCore'

export interface DataGuardContext {
  dataDirs: string[] // Evani.App's data folder(s): this run's, and the standard one
  projectId?: string // its own key files stay readable
  appData?: string // %APPDATA%, to recognise "$env:APPDATA\Evani.App" and the like
  home?: string // the user's home folder, for "~/AppData/Roaming/Evani.App"
  // A helper of a job placed here from the owner's other PC (project sync), while that job runs here: its own work
  // folder and the job's id (syncJobLookup.ts syncWorkOfHelper). Its file tools may write inside that folder. Left out
  // for the chat's own turn and every other helper.
  ownWork?: { folder: string; job: string } | null
  // Where a path really is on the disk (realPathOf); tests may stand in for it. null: the disk can't say.
  realPath?: (p: string) => string | null
  // A hard-linked file's other names (hardLinkNames); tests may stand in for it. null: they can't be listed.
  otherNames?: (real: string) => string[] | null
  // Environment variables a shell command may name its paths through ($env:APPDATA, %LOCALAPPDATA%, $HOME).
  env?: Record<string, string | undefined>
}

// File tools and where each keeps its path.
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']
const WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']
const SHELL_TOOLS = ['Bash', 'PowerShell', 'BashOutput']

// Private items, by their path inside the data folder (lower case, forward slashes).
// A prefix match: "x-web" covers everything under it.
export const PRIVATE_ITEMS = [
  'local state', // the key safeStorage encrypts with
  'partitions', // the X tab's and Browser tab's sessions: cookies, storage
  'browser-host', // the Browser tab's pages process profile
  'network', // the window's own cookies
  'cookies',
  'local storage',
  'session storage',
  'indexeddb',
  'x-web', // the X tab: saved login, approval key, approvals and posts
  'x-share/secrets.bin',
  'x-share/config.json',
  'key-vault',
  'password-vault', // saved website logins (passwordVault.ts)
  'key-files', // a project's own key files are allowed below
  'github-account', // the GitHub tab's sign-in (github.ts)
  'live-studio/secrets.bin', // the Live Stream tab's YouTube sign-in, Google sign-in key, stream key and Google API key, encrypted (liveStudioCore.ts)
  'mail-data', // the Mail tab's accounts, passwords and cached mail (mail.ts), and imported old mail (mail-data/archive, mailImport.ts)
  'provider-accounts', // OpenAI accounts: keys and ChatGPT sign-ins (providerAccounts.ts)
  'codex-guard', // the hook every Codex worker's steps go through (codexGuard.ts): a worker that could change it could switch its own checks off
  'chat-engine-history', // merged chat snapshots: the app owns history and permission-card state
  'permissions', // the owner's saved permissions, including scoped connector reads
  'model-providers.json', // your own model providers: addresses and models (modelProviders.ts); only model_provider_add / _remove change it
  'model-providers-keys.bin', // their keys, encrypted (modelProvidersCore.ts)
  'custom-tabs-state.json', // custom tabs: the permissions the user allowed and each tab's checked hash (customTabsCore.ts)
  'custom-tab-imports', // quarantined packages and authenticated import-review ledger: only the import tools inspect them
  'custom-tabs-blocklist.json', // Evani's block list for custom tabs, as last fetched (tabBlocklistCore.ts); the loader switches off what it names
  'evani-platform', // the Evani library sign-in: device key and session (evaniPlatform.ts)
  'look-guard', // the look approval signing key (encrypted) and its seq ledger (lookGuard.ts)
  'look-approvals', // the pinned look approval key and signed records the engine trusts: only Evani.App writes them
  'device-pins.bin', // the test devices' unlock PINs, encrypted (devicePinCore.ts); only unlock_device uses them
  'files', // the shared file record (fileDeskCore.ts: registry.sqlite, its -wal and -shm, anchors.json): agents reach it only through the tools (FILES-005)
  'files/registry.sqlite', // named on its own in a command
  'safety.key', // signs the safety settings
  // Evani.commons (docs/as-reviewer-model.md): Evani.App's own account-wide store (the reviews and round authors it saw posted
  // through the tab, the owner's auto-share switch, the block holds, the review signing key, the global rounds and pictures),
  // and the tab's boards (round authors, the owner's own Run time, the restart cap). Only Evani.App and the tab write them;
  // agents reach them through the tab's actions. Helpers read reference pictures from their project's own copies.
  'commons-global',
  'custom-tabs-data/evani-commons/storage.json'
]
// Private items whose path has a part that varies: each project's own Evani.commons board.
const PRIVATE_PATTERNS = [/^custom-tabs-data\/evani-commons\/projects\/[^/]+\/storage\.json(?=$|[./])/]
// Named anywhere in a command that also names the data folder (after a cd into a folder of it, say): a board by its own name
// (the round-3 review: `cd <data>/custom-tabs-data/evani-commons/projects/p && cp x storage.json`).
const PRIVATE_LOOSE = [/evani-commons[\s\S]*storage\.json|storage\.json[\s\S]*evani-commons/]

// Where agents may write inside the data folder: their own Claude folders
// (memory, plans, transcripts) and the Lobby's working folder. A login file is
// never theirs to touch.
const isWorkPlace = (rel: string): boolean => /^accounts\/[^/]+\/claude(\/|$)/.test(rel) || rel === 'lobby' || rel.startsWith('lobby/')
const isLoginFile = (rel: string): boolean => /(^|\/)\.credentials\.json$/.test(rel)

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase()

// The path inside a data folder ('' for the folder itself), or null when it's elsewhere.
// Both in their plain spelling (plainPathOf): \\?\, an admin share, a stream or a trailing dot is the same place.
export function insideDataDir(full: string, dataDirs: string[]): string | null {
  const f = norm(plainPathOf(full) ?? path.resolve(full))
  for (const dir of dataDirs) {
    if (!dir) continue
    const d = norm(plainPathOf(dir) ?? path.resolve(dir))
    if (f === d) return ''
    if (f.startsWith(d + '/')) return f.slice(d.length + 1)
  }
  return null
}

// The path inside a data folder exactly as Evani.app's own check reads it (letter for letter, trailing dots kept): every
// check made on it still runs, first and unchanged, so this guard is never weaker than before.
function insideAsWritten(full: string, dataDirs: string[]): string | null {
  const f = norm(path.resolve(full))
  for (const dir of dataDirs) {
    if (!dir) continue
    const d = norm(path.resolve(dir))
    if (f === d) return ''
    if (f.startsWith(d + '/')) return f.slice(d.length + 1)
  }
  return null
}
// Both readings of a path inside the data folder: Evani.app's letter-for-letter one, and its plain spelling.
const insideBoth = (full: string, dataDirs: string[]): string[] => [insideAsWritten(full, dataDirs), insideDataDir(full, dataDirs)].filter((r): r is string => r !== null)

export function isPrivateItem(rel: string, projectId?: string): boolean {
  const r = norm(rel)
  if (isLoginFile(r)) return true
  if (projectId && (r === `key-files/${projectId.toLowerCase()}` || r.startsWith(`key-files/${projectId.toLowerCase()}/`))) return false
  return PRIVATE_ITEMS.some((item) => r === item || r.startsWith(item + '/')) || PRIVATE_PATTERNS.some((re) => re.test(r))
}

function toolPaths(tool: string, input: any): string[] {
  const out: string[] = []
  for (const key of ['file_path', 'notebook_path', 'path']) if (typeof input?.[key] === 'string' && input[key].trim()) out.push(input[key])
  // Glob's pattern can carry the folder itself ("C:/Users/.../VibeDeck/**", "data-link/**"): its fixed part, from the
  // search's own folder (a device prefix's ? is no wildcard).
  if (tool === 'Glob' && typeof input?.pattern === 'string') {
    const lead = /^([\\/]{2}[?.][\\/]|\\\?\?\\)/.exec(input.pattern)?.[0] ?? ''
    const body = input.pattern.slice(lead.length)
    const parts = body.split(/[\\/]/)
    const at = parts.findIndex((x: string) => /[*?[{]/.test(x))
    const fixed = lead + (at < 0 ? body : parts.slice(0, at).join('/'))
    // ... and the text before its first wildcard character too: "<data>/key-vault*/*" names the key vault.
    const prefix = lead + body.split(/[*?[{]/)[0]
    for (const f of new Set([fixed, prefix])) {
      if (f && f !== lead) out.push(path.isAbsolute(f) || f.startsWith('~') || lead || typeof input?.path !== 'string' || !input.path.trim() ? f : path.join(input.path, f))
    }
  }
  return out
}

const expandHome = (p: string, home?: string) => (home && /^~([\\/]|$)/.test(p) ? path.join(home, p.slice(1)) : p)

// ---- Where a write really lands ----

// Which rules paths follow: Windows' on Windows, POSIX' elsewhere (a Mac). Tests may pick (setPathRulesForTests).
let posixRules = process.platform !== 'win32'
export function setPathRulesForTests(rules: 'win32' | 'posix' | null): void {
  posixRules = rules === null ? process.platform !== 'win32' : rules === 'posix'
}
export const pathRulesArePosix = (): boolean => posixRules

// The disk as the guard asks it; tests may stand in for it (a mapped drive's share answer, say, or a file id).
interface GuardDisk {
  realpath(p: string): string
  lstat(p: string): { isSymbolicLink(): boolean }
  readlink(p: string): string
  // A file's exact id and link count (BigInt), for its other names (hard links).
  statBig(p: string): fs.BigIntStats
}
const realDisk: GuardDisk = {
  realpath: (p) => fs.realpathSync.native(p),
  lstat: (p) => fs.lstatSync(p),
  readlink: (p) => fs.readlinkSync(p),
  statBig: (p) => fs.lstatSync(p, { bigint: true })
}
let disk: GuardDisk = realDisk
export function setGuardDiskForTests(d: Partial<GuardDisk> | null): void {
  disk = d ? { ...realDisk, ...d } : realDisk
}

// This PC's own names and addresses: a share through one of them (\\localhost\..., \\127.1\..., \\<this PC>\...) is a
// folder on this PC. Asked for only when a share path comes up, and kept a minute (keyFolderGate.ts: asking on every
// step once held the app up).
let hostsSeen: { at: number; hosts: string[] } | null = null
function thisPcHosts(): string[] {
  if (hostsSeen && Date.now() - hostsSeen.at < 60_000) return hostsSeen.hosts
  const out = new Set<string>()
  try {
    out.add(os.hostname().toLowerCase())
  } catch {}
  if (process.env.COMPUTERNAME) out.add(process.env.COMPUTERNAME.toLowerCase())
  try {
    for (const list of Object.values(os.networkInterfaces())) for (const a of list ?? []) if (a?.address) out.add(a.address.toLowerCase())
  } catch {}
  hostsSeen = { at: Date.now(), hosts: [...out] }
  return hostsSeen.hosts
}

const isRemoteShare = (p: string): boolean => {
  const m = /^\\\\([^\\]+)\\/.exec(p)
  return !!m && !isLocalHost(m[1], { localHosts: thisPcHosts() })
}

// A path in its one spelling, before the disk is asked. On Windows as Windows itself reads one: / and \ alike, made
// absolute, . and .. worked out, \\?\ \\.\ and \??\ taken off a drive path and \\?\UNC\ off a share, an admin share
// (C$, on this PC or any other: the safe side) read as that drive, a stream (name:stream, ::$DATA) as its file, and
// trailing dots and spaces off each name; a volume or other device path (\\?\Volume{…}\…) is kept for the disk to say
// what it is. Elsewhere: made absolute, . and .. worked out. null: not a path.
export function plainPathOf(p: string): string | null {
  let s = String(p ?? '').trim()
  if (!s || s.includes('\u0000')) return null
  if (posixRules) return path.posix.resolve(s)
  s = s.replace(/\//g, '\\')
  const dev = /^(?:\\\\[?.]\\|\\\?\?\\)(.*)$/.exec(s)
  if (dev) {
    const r = dev[1]
    if (/^unc\\/i.test(r)) s = `\\\\${r.slice(4)}`
    else if (/^[a-z]:(\\|$)/i.test(r)) s = r
    else return r ? `\\\\?\\${r}` : null
  }
  s = path.win32.resolve(s)
  const admin = /^\\\\[^\\]+\\([a-z])\$(?=\\|$)(.*)$/i.exec(s)
  if (admin) s = path.win32.resolve(`${admin[1].toUpperCase()}:\\${admin[2]}`)
  const root = path.win32.parse(s).root
  const parts = s
    .slice(root.length)
    .split('\\')
    .map((part) => (part.includes(':') ? part.slice(0, part.indexOf(':')) : part).replace(/[. ]+$/, ''))
    .filter(Boolean)
  return root + parts.join('\\')
}

const MAX_HOPS = 40
// A path deeper than this is never looked up part by part (each part is a look at the disk, on the main thread).
export const MAX_PATH_PARTS = 64
// One step's looks at the disk. The count decides (the same step, on the same disk, always gets the same answer); the
// time is only a backstop for a disk that hardly answers (OWN-12: no guard holds the app over about a second). Either
// one spent: the step is refused, never asked about and never let through.
export const STEP_LOOK_MS = 900
export const STEP_LOOKS = 2000

// What the disk says about a path: where it really is, not there, a link to follow, or that it can't say. `gone`: a
// whole path the system couldn't resolve (not there, a link along it that leads nowhere or that it won't open, a folder
// it may not look in); its parts are looked at next, and decide.
type Look = { real: string } | { missing: true } | { link: string } | { fail: true } | { gone: true }

// One step's looks at the disk, shared by its paths (the same folders come up again and again), under one budget.
export interface PathMemo {
  looks: Map<string, Look>
  count: number
  until: number
  // Paths found not to be there yet (as realPathOf gives them): no file there, so no other names to look for.
  absent: Set<string>
  realDirs?: string[]
}
let stepBudget = { ms: STEP_LOOK_MS, looks: STEP_LOOKS }
export function setStepBudgetForTests(b: { ms: number; looks: number } | null): void {
  stepBudget = b ?? { ms: STEP_LOOK_MS, looks: STEP_LOOKS }
}
export const newPathMemo = (ms = stepBudget.ms, looks = stepBudget.looks): PathMemo => ({ looks: new Map(), count: looks, until: Date.now() + ms, absent: new Set() })

// Thrown when a step's budget is spent: the step is refused ("split it up"), never let through.
export class LookBudgetSpent extends Error {
  // byTime: the disk answered too slowly (run it again in a moment); otherwise the step names too many paths (split it).
  readonly byTime: boolean
  constructor(byTime = false) {
    super('the step names more paths than Evani.App can check at once')
    this.byTime = byTime
  }
}

const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException)?.code
const notThere = (e: unknown): boolean => errCode(e) === 'ENOENT' || errCode(e) === 'ENOTDIR'

// A look at the disk. A whole path is asked for where it really is (one look when it is there). A part of a path, on
// the way down from a folder known to be there, is looked at itself first: not there is one look; a link is followed
// (to where the system says it leads, or by hand when it leads nowhere yet); anything else there is asked where it
// really is (8.3 short names, letter case).
function lookAt(at: string, memo?: PathMemo, part = false): Look {
  const seen = memo?.looks.get(at)
  if (seen && !(part && 'gone' in seen)) return seen
  if (memo && --memo.count < 0) throw new LookBudgetSpent()
  if (memo && Date.now() > memo.until) throw new LookBudgetSpent(true)
  let out: Look
  if (!part) {
    try {
      out = { real: disk.realpath(at) }
    } catch {
      out = { gone: true }
    }
  } else {
    let isLink = false
    try {
      isLink = disk.lstat(at).isSymbolicLink()
      try {
        out = { real: disk.realpath(at) }
      } catch {
        // There, but the system can't follow it: a link that leads nowhere (yet), or one it won't open (an app alias
        // such as WindowsApps\winget.exe), is followed by hand, and where it leads is judged; anything else there is
        // unplaceable.
        if (!isLink) out = { fail: true }
        else {
          const p = posixRules ? path.posix : path.win32
          out = { link: p.resolve(p.dirname(at), disk.readlink(at)) }
        }
      }
    } catch (e) {
      out = notThere(e) ? { missing: true } : { fail: true }
    }
  }
  // A look that took the step past its time: refused, though this answer is in (the next one may take as long).
  if (memo && Date.now() > memo.until) throw new LookBudgetSpent(true)
  memo?.looks.set(at, out)
  return out
}

// Where a path really is: the deepest part of it that exists, as the system itself resolves it (links and junctions in
// any part of it, 8.3 short names, letter case, device, volume and share spellings of this PC's drives), with the parts
// that don't exist yet added in their plain spelling; a link that leads nowhere yet is followed to where it points.
// A path that isn't there is looked at from the top down, from the deepest folder this step already knows, stopping at
// the first part that is missing (one look per new part). null when the disk can't say for any reason but "not there
// yet" (a loop of links, a folder it may not look in, a named share on this PC, a device that is no folder, a path
// deeper than MAX_PATH_PARTS): nothing is let through on a guess. A path on another computer (\\server\share, or a
// mapped drive the disk answers with one) is taken as written, never looked up further: a server that doesn't answer
// would hold Evani.App up, and it isn't this PC's data folder. A drive that isn't there (Z:\ unplugged) holds nothing:
// the path is taken as written. With a memo, throws LookBudgetSpent when the step's budget is spent.
export function realPathOf(p: string, memo?: PathMemo): string | null {
  const P = posixRules ? path.posix : path.win32
  const sep = posixRules ? '/' : '\\'
  let at = plainPathOf(p)
  if (at === null) return null
  let hops = 0
  // The disk's answer, in its plain spelling: a mapped drive's share, another computer's, is taken as that share.
  const settle = (real: string, rest: string[]): string | null => {
    const found = posixRules ? real : plainPathOf(real)
    if (found === null) return null
    if (!posixRules && /^\\\\/.test(found) && !(/^\\\\[^?]/.test(found) && isRemoteShare(found))) return null
    return rest.length ? P.join(found, ...rest) : found
  }
  // A path not there yet, in its plain spelling under the real folder it would be made in.
  const absent = (real: string, rest: string[]): string | null => {
    const out = settle(real, rest)
    if (out !== null) memo?.absent.add(out)
    return out
  }
  for (;;) {
    if (at.split(/[\\/]/).length > MAX_PATH_PARTS) return null
    if (!posixRules && /^\\\\[^?]/.test(at)) return isRemoteShare(at) ? at : null // a named share on this PC: can't be told
    const root: string = P.parse(at).root
    const parts: string[] = at.slice(root.length).split(sep).filter(Boolean)
    const prefix = (n: number) => (n === 0 ? root : root + parts.slice(0, n).join(sep))
    const known = (n: number): Look | undefined => memo?.looks.get(prefix(n))
    // A folder on the way this step already found not there: nothing below it is either (it was looked at from its
    // parent, found there, so that parent's real place is known).
    if (memo) {
      for (let k = 1; k <= parts.length; k++) {
        const gone = known(k)
        const up = known(k - 1)
        if (gone && 'missing' in gone && up && 'real' in up) return absent(up.real, parts.slice(k - 1))
      }
    }
    const whole = lookAt(at, memo)
    if ('real' in whole) return settle(whole.real, [])
    // Not there as a whole, or not placed by the system (a link it won't open): from the deepest folder already known,
    // down, to the first part that is missing or a link. A part the disk can't place there ends it (null).
    let i = parts.length - 1
    while (i > 0 && !(known(i) && 'real' in (known(i) as Look))) i--
    // The top of the drive is looked at itself: a drive that isn't there holds nothing (the path is taken as written).
    let base = i === 0 ? lookAt(root, memo, true) : lookAt(prefix(i), memo)
    if (!('real' in base)) {
      if (i === 0 && 'missing' in base && !posixRules && /^[a-z]:\\$/i.test(root)) return at
      if (i !== 0) i = 0
      base = lookAt(root, memo, true)
      if (!('real' in base)) return 'missing' in base && !posixRules && /^[a-z]:\\$/i.test(root) ? at : null
    }
    let followed = false
    for (; i < parts.length; i++) {
      const next = lookAt(prefix(i + 1), memo, true)
      if ('real' in next) {
        base = next
        continue
      }
      if ('fail' in next || 'gone' in next) return null
      if ('link' in next) {
        if (++hops > MAX_HOPS) return null
        const target = plainPathOf(next.link)
        if (target === null) return null
        at = parts.length > i + 1 ? P.join(target, ...parts.slice(i + 1)) : target
        followed = true
        break
      }
      return absent((base as { real: string }).real, parts.slice(i))
    }
    if (!followed) return null // every part there, but not the whole: the disk changed under us
  }
}

// Where project sync makes a job's work folder, inside the data folder (syncFilesCore.ts workOf).
const SYNC_WORK = /^project-sync\/files\/[0-9a-f]{32}\/w\/([0-9a-f]{32})$/
const JOB_ID = /^[0-9a-f]{32}$/

// A part of a path that Windows opens as ".git" (letter case, trailing dots and spaces, a ":stream" ending).
const isGitName = (part: string): boolean => part.toLowerCase().replace(/:.*$/, '').replace(/[. ]+$/, '') === '.git'

// The same file under a second name somewhere else (a hard link): a write to it changes that other file too.
function secondName(real: string): boolean {
  try {
    const st = fs.lstatSync(real)
    return !st.isDirectory() && (st.isSymbolicLink() || st.nlink > 1)
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code !== 'ENOENT'
  }
}

// The data folders where they really are, too (a data folder that is itself a link).
const realDirsOf = (dirs: string[], ctx: DataGuardContext, memo?: PathMemo): string[] => {
  if (memo?.realDirs && !ctx.realPath) return memo.realDirs
  const realOf = ctx.realPath ?? ((p: string) => realPathOf(p, memo))
  const out = [...new Set([...dirs, ...dirs.map((d) => realOf(d)).filter((d): d is string => !!d)])]
  if (memo && !ctx.realPath) memo.realDirs = out
  return out
}

// `full` (`rel` inside the data folder as written, or null) lands, wherever its links lead, inside the helper's own
// job's work folder: under the job's id, not in a .git part, not a second name of another file.
function inOwnWork(rel: string | null, real: string | null, dirs: string[], realDirs: string[], ctx: DataGuardContext, memo?: PathMemo): boolean {
  const own = ctx.ownWork
  if (!own || typeof own.folder !== 'string' || typeof own.job !== 'string' || !JOB_ID.test(own.job) || !real) return false
  const work = (ctx.realPath ?? ((p: string) => realPathOf(p, memo)))(own.folder)
  if (!work) return false
  // The folder itself is one sync made for this very job, as written and where it really is.
  const workRel = insideDataDir(own.folder, dirs)
  const workRealRel = insideDataDir(work, realDirs)
  if (workRel === null || workRealRel === null || SYNC_WORK.exec(workRel)?.[1] !== own.job || SYNC_WORK.exec(workRealRel)?.[1] !== own.job) return false
  // Written through the data folder's own name: inside that folder there too.
  if (rel !== null && !rel.startsWith(workRel + '/')) return false
  const w = norm(work)
  const r = norm(real)
  if (!r.startsWith(w + '/')) return false
  if (r.slice(w.length + 1).split('/').some(isGitName)) return false
  return !secondName(real)
}

// ---- A file with more than one name (a hard link) ----
//
// A write to a hard-linked file changes every name it has. Hard links never cross volumes, so a file on another volume
// than every data folder needs no look. On the data folder's volume its names are asked for off the main thread
// (Windows: fsutil hardlink list; elsewhere: find in the data folders for the same file id), a few at a time, every
// file a step names at once. The answer is kept by the file's exact id (BigInt) and link count, for a short while, and
// used again only while every kept name still is this very file (off Windows, where only the names in the data folders
// are known, only while the file's change time is the same too: a name swapped for another changes it). Until the
// answer is in, or when it can't be had, the step is refused ("try again in a moment"): never asked about, never let
// through on a guess. Tests may stand in (ctx.otherNames, setNameListerForTests, setGuardDiskForTests' statBig).

type Kept = { names: string[]; at: number; ctime: bigint }
type NamesState = Kept | { pending: true } | { failed: number }
const namesSeen = new Map<string, NamesState>()
const NAMES_KEPT = 500
const NAMES_WAIT_MS = 30_000
// A lookup that failed (a busy PC may have timed it out) refuses for this long, then is tried again.
const FAILED_KEPT_MS = 5_000
const NAMES_TRUSTED_MS = process.platform === 'win32' ? 60_000 : 10_000
// Lookups running at once (each starts a small program); the others wait their turn.
const NAMES_AT_ONCE = 4

// The program that lists a file's names, and how its answer reads (exported for tests: the Mac's is checked on Windows).
// The system's own program by its full path: never one found on PATH, which a helper could have put a look-alike on.
export function nameListCommand(platform: string, real: string, ino: bigint, roots: string[], systemRoot = process.env.SystemRoot): { file: string; args: string[] } {
  if (platform === 'win32') return { file: path.win32.join(systemRoot || 'C:\\Windows', 'System32', 'fsutil.exe'), args: ['hardlink', 'list', real] }
  return { file: '/usr/bin/find', args: [...roots, '-xdev', '-inum', ino.toString(), '-print'] }
}
export function nameListOutput(platform: string, real: string, out: string): string[] {
  const drive = platform === 'win32' ? (/^[a-z]:/i.exec(real)?.[0] ?? '') : ''
  return String(out)
    .split(/\r?\n/)
    .map((l) => (platform === 'win32' ? l.trim() : l))
    .filter(Boolean)
    .map((l) => (drive && /^\\(?!\\)/.test(l) ? drive + l : l))
}

type NameLister = (real: string, ino: bigint, roots: string[]) => Promise<string[]>
const listNames: NameLister = (real, ino, roots) =>
  new Promise((ok, fail) => {
    const { file, args } = nameListCommand(process.platform, real, ino, roots)
    execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout: NAMES_WAIT_MS, maxBuffer: 1 << 20 }, (e, out) => (e ? fail(e) : ok(nameListOutput(process.platform, real, out))))
  })
let lister: NameLister = listNames
let running = 0
const waiting: (() => void)[] = []
const inFlight = new Set<Promise<void>>()
export function setNameListerForTests(l: NameLister | null): void {
  lister = l ?? listNames
  namesSeen.clear()
}

// Every name lookup started so far, finished (tests wait on it).
export async function hardLinkLooksSettled(): Promise<void> {
  while (inFlight.size) await Promise.all([...inFlight])
}

function startLookup(id: string, real: string, ino: bigint, ctime: bigint, roots: string[]): void {
  if (namesSeen.size >= NAMES_KEPT) namesSeen.delete(namesSeen.keys().next().value as string)
  namesSeen.set(id, { pending: true })
  // Started just after the step's own check (setImmediate): starting a program can take a moment, and the step never
  // waits for it.
  const done = new Promise<void>((settled) => {
    const go = () => {
      let asked: Promise<string[]>
      try {
        asked = lister(real, ino, roots)
      } catch (e) {
        asked = Promise.reject(e)
      }
      asked
        .then(
          (names) => void namesSeen.set(id, { names, at: Date.now(), ctime }),
          () => void namesSeen.set(id, { failed: Date.now() })
        )
        .finally(() => {
          const next = waiting.shift()
          if (next) setImmediate(next)
          else running--
          settled()
        })
    }
    if (running < NAMES_AT_ONCE) {
      running++
      setImmediate(go)
    } else waiting.push(go)
  })
  inFlight.add(done)
  void done.finally(() => inFlight.delete(done))
}

const idOf = (st: fs.BigIntStats): string => `${st.dev}:${st.ino}:${st.nlink}`

function namesOf(real: string, st: fs.BigIntStats, roots: string[]): NamesState {
  const id = idOf(st)
  const kept = namesSeen.get(id)
  if (kept && 'pending' in kept) return kept
  if (kept && 'failed' in kept && Date.now() - kept.failed <= FAILED_KEPT_MS) return kept
  if (kept && 'names' in kept) {
    const fresh = Date.now() - kept.at < NAMES_TRUSTED_MS && (process.platform === 'win32' || kept.ctime === st.ctimeNs)
    if (fresh && kept.names.every((n) => statBig(n) !== null && idOf(statBig(n) as fs.BigIntStats) === id)) return kept
  }
  startLookup(id, real, st.ino, st.ctimeNs, roots)
  return namesSeen.get(id) as NamesState
}

const statBig = (p: string): fs.BigIntStats | null => {
  try {
    return disk.statBig(p)
  } catch {
    return null
  }
}

const NAMES_PENDING = "it is a second name (a hard link) of another file, and Evani.App is still finding that file's other names; try the step again in a moment"

// A file being written that has a second name (a hard link) inside the data folder outside the work places, or whose
// names aren't known yet or can't be listed: a write to it changes that file too. `memo`: a path this step found not
// there has no names to look for.
function hardLinkRefusal(full: string, real: string, realDirs: string[], ctx: DataGuardContext, memo?: PathMemo): DataGuardRefusal | null {
  if (memo?.absent.has(real)) return null
  const st = statBig(real)
  if (!st || st.isDirectory() || st.nlink <= 1n) return null
  let names: string[] | null
  if (ctx.otherNames) names = ctx.otherNames(real)
  else {
    // Hard links never cross volumes: one on another volume than every data folder has no name there.
    const roots = realDirs.filter((d) => statBig(d)?.dev === st.dev)
    if (!roots.length) return null
    const state = namesOf(real, st, roots)
    if ('pending' in state) return { path: full, retry: true, reason: NAMES_PENDING }
    names = 'names' in state ? state.names : null
  }
  if (names === null) return { path: full, reason: "it is a second name (a hard link) of a file Evani.App can't place, which may be its data; try the step again in a moment" }
  for (const n of names) {
    const r = insideDataDir(n, realDirs)
    if (r !== null && !isWorkPlace(r)) return { path: full, reason: "it is a second name (a hard link) of a file in Evani.App's data folder" }
  }
  return null
}

const CANT_TELL = "Evani.App can't tell where this path really leads (a link it can't follow, a device or share name, a path too deep to look up), so it is kept out on the safe side"

// The verdict on a write from its path as written alone (no disk): a private item, or the data folder outside the work
// places (a helper with its own work folder is judged on the disk too).
function writtenRefusal(full: string, dirs: string[], ctx: DataGuardContext): DataGuardRefusal | null {
  for (const rel of insideBoth(full, dirs)) {
    if (isPrivateItem(rel, ctx.projectId)) return { path: full, reason: PRIVATE_WHY }
    if (!isWorkPlace(rel) && !ctx.ownWork) return { path: full, reason: "agents don't write into Evani.App's data folder" }
  }
  return null
}

// Why a write tool's step is refused, or null. As written and where it really lands: a write into the data folder
// either way is refused outside the work places (and the helper's own job's work folder); one the disk can't place is
// refused too, and so is a hard link onto a file there.
function writeRefusal(full: string, dirs: string[], ctx: DataGuardContext, memo?: PathMemo): DataGuardRefusal | null {
  const asWritten = writtenRefusal(full, dirs, ctx)
  if (asWritten) return asWritten
  const rel = insideDataDir(full, dirs)
  const lit = insideAsWritten(full, dirs)
  const realOf = ctx.realPath ?? ((p: string) => realPathOf(p, memo))
  const realDirs = realDirsOf(dirs, ctx, memo)
  const real = realOf(full)
  if (real === null) return { path: full, reason: CANT_TELL }
  const realRel = insideDataDir(real, realDirs)
  if (rel === null && lit === null && realRel === null) return hardLinkRefusal(full, real, realDirs, ctx, memo)
  if ([rel, lit, realRel].some((r) => r !== null && isPrivateItem(r, ctx.projectId))) return { path: full, reason: PRIVATE_WHY }
  const workPlace = (r: string | null) => r === null || isWorkPlace(r)
  if (workPlace(rel) && workPlace(lit) && workPlace(realRel)) return hardLinkRefusal(full, real, realDirs, ctx, memo)
  if (inOwnWork(rel, real, dirs, realDirs, ctx, memo) && (lit === null || inOwnWork(lit, real, dirs, realDirs, ctx, memo))) return null
  return { path: full, reason: "agents don't write into Evani.App's data folder", ...(ctx.ownWork?.folder ? { work: ctx.ownWork.folder } : {}) }
}

// ---- Shell commands ----

// Every way a command can name the data folder: its full paths, and through
// %APPDATA%, $env:APPDATA, $APPDATA, ~ and the home folder.
export function dataDirNames(ctx: DataGuardContext): string[] {
  const names = new Set<string>()
  for (const dir of ctx.dataDirs) {
    if (!dir) continue
    const d = norm(dir)
    names.add(d)
    if (/^[a-z]:\//.test(d)) names.add(`/${d[0]}/${d.slice(3)}`) // Git Bash: /c/Users/...
    const base = d.split('/').pop()!
    if (ctx.appData && norm(path.dirname(path.resolve(dir))) === norm(ctx.appData)) {
      for (const v of ['%appdata%', '$env:appdata', '${env:appdata}', '$appdata', '${appdata}', '[environment]::getfolderpath("applicationdata")']) names.add(`${v}/${base}`)
    }
    if (ctx.home) {
      const h = norm(ctx.home)
      if (d.startsWith(h + '/')) {
        const rest = d.slice(h.length + 1)
        for (const v of ['~', '$home', '${home}', '$env:userprofile', '%userprofile%', '$userprofile', '${userprofile}']) names.add(`${v}/${rest}`)
      }
    }
  }
  return [...names]
}

// Commands that copy, pack or search a whole folder.
const WHOLE_FOLDER = /\b(cp|copy|copy-item|cpi|xcopy|robocopy|rsync|scp|tar|zip|7z|7za|compress-archive|grep|rg|findstr|select-string|sls|ag|ack|mv|move|move-item|mi)\b/

// Why a shell command is refused, or null. Quotes are ignored; slashes either way.
export function shellRefusal(command: string, ctx: DataGuardContext): string | null {
  if (typeof command !== 'string' || !command) return null
  const text = command.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/["'`]/g, '').toLowerCase()
  const names = dataDirNames(ctx)
  const at = names.filter((n) => text.includes(n))
  if (!at.length) return null
  // What follows each mention of the folder, and anything named later (after a cd).
  let mentionsPrivate = false
  let wholeFolder = false
  for (const name of at) {
    let from = 0
    let i: number
    while ((i = text.indexOf(name, from)) >= 0) {
      from = i + name.length
      const after = text.slice(from)
      const rel = after.startsWith('/') ? (after.slice(1).match(/^[^\s;|&><)]*/)?.[0] ?? '') : ''
      // As Windows reads it: "./" and "x/.." taken out (commons-global/./review-seen.json is that file).
      const plainRel = rel ? path.posix.normalize(rel).replace(/^\.\/?$/, '') : ''
      if (rel && (isPrivateItem(rel, ctx.projectId) || (plainRel && !plainRel.startsWith('..') && isPrivateItem(plainRel, ctx.projectId)))) mentionsPrivate = true
      if (!rel || rel === '*' || rel === '**' || /^\*+\/?/.test(rel)) wholeFolder = true
    }
  }
  if (!mentionsPrivate) {
    // A private item named on its own, after the folder came up ("cd ...Evani.App; cat 'Local State'").
    const ownKeys = ctx.projectId ? `key-files/${ctx.projectId.toLowerCase()}` : null
    const scrubbed = ownKeys ? text.split(ownKeys).join('') : text
    const loose = PRIVATE_ITEMS.filter((item) => item.includes('/') || item.includes('.') || item.includes(' ') || item.includes('-'))
    if (loose.some((item) => scrubbed.includes(item)) || PRIVATE_LOOSE.some((re) => re.test(scrubbed)) || /\.credentials\.json/.test(scrubbed)) mentionsPrivate = true
  }
  if (mentionsPrivate) return 'it names private Evani.App data (saved sign-ins, keys, approvals or settings)'
  if (wholeFolder && WHOLE_FOLDER.test(text)) return "it copies, moves or searches Evani.App's whole data folder"
  return null
}

// ---- The decision ----

export interface DataGuardRefusal {
  path?: string
  reason: string
  work?: string // a helper of a job placed here from another PC: the work folder it may write in
  // Still being looked up off the main thread (a hard link's names): refused for now; the same step goes ahead later.
  // Every lookup the step needs is started before it is refused.
  retry?: boolean
}

const PRIVATE_WHY = 'it is private Evani.App data (saved sign-ins, keys, approvals or settings)'

// A folder in the data folder ('' for its top) that holds private items: a search, a copy or a wildcard from there
// reaches them. Each account's Claude folder holds its login file.
function holdsPrivate(rel: string): boolean {
  const r = norm(rel)
  if (r === '') return true
  return PRIVATE_ITEMS.some((item) => item.startsWith(r + '/')) || /^custom-tabs-data(\/evani-commons(\/projects(\/[^/]+)?)?)?$/.test(r) || /^accounts(\/[^/]+(\/claude)?)?$/.test(r)
}

// The verdict on a read from its path as written alone (no disk).
function readWrittenRefusal(tool: string, input: any, full: string, dirs: string[], ctx: DataGuardContext): DataGuardRefusal | null {
  const deep = tool === 'Grep' || (tool === 'Glob' && /\*\*/.test(String(input?.pattern ?? '')))
  for (const rel of insideBoth(full, dirs)) {
    if (isPrivateItem(rel, ctx.projectId)) return { path: full, reason: PRIVATE_WHY }
    if (deep && holdsPrivate(rel)) return { path: full, reason: 'a search from there would reach private Evani.App data' }
  }
  return null
}

// Why a file tool's read is refused, or null: by its path as written and where it really is.
function readRefusal(tool: string, input: any, full: string, dirs: string[], ctx: DataGuardContext, memo: PathMemo): DataGuardRefusal | null {
  const asWritten = readWrittenRefusal(tool, input, full, dirs, ctx)
  if (asWritten) return asWritten
  const real = (ctx.realPath ?? ((p: string) => realPathOf(p, memo)))(full)
  if (real === null) return { path: full, reason: CANT_TELL }
  const rels = [...insideBoth(full, dirs), insideDataDir(real, realDirsOf(dirs, ctx, memo))].filter((r): r is string => r !== null)
  if (rels.some((r) => isPrivateItem(r, ctx.projectId))) return { path: full, reason: PRIVATE_WHY }
  // A search from the folder's top (or a folder holding a private item) would reach them.
  const deep = tool === 'Grep' || (tool === 'Glob' && /\*\*/.test(String(input?.pattern ?? '')))
  if (deep && rels.some(holdsPrivate)) return { path: full, reason: 'a search from there would reach private Evani.App data' }
  return null
}

// ---- Shell commands, by where their paths really are ----
//
// shellRefusal above reads the command's text for the data folder's names. This places each of its paths
// (shellPathWalkCore.ts: from the folder the command runs in, after any cd) and looks up where it really is, so a
// link, junction, 8.3 short name, device or share spelling, ../ or letter case that leads into the data folder is
// judged as the data folder: private items are refused, writes outside the work places are refused, and a search,
// copy or wildcard from a folder that holds private items is refused; so is a program run inside the data folder
// outside the work places (a cd into a link, then a relative write), and one run from a folder the disk can't place.
// Bounded: the disk's answers are shared across the step (PathMemo), and a word that can't be one path (a line break
// in it, over MAX_WORD_CHARS characters or MAX_PATH_PARTS parts) is never looked up part by part: only judged as
// written, when it names the data folder itself.

const MAX_PATH_WORDS = 2000
const MAX_WORD_CHARS = 1024
// Programs that only read or show what they are given (they change nothing where they run).
const READERS = new Set(
  `cat type get-content gc head tail less more wc sort uniq cut tr nl echo printf write-output write-host select-string sls findstr grep egrep
  fgrep rg ag ack get-filehash file od xxd hexdump strings diff fc compare-object measure-object measure select-object select sort-object
  where-object where format-table ft format-list fl format-wide fw out-string out-host out-null convertfrom-json convertto-json jq`.split(/\s+/).filter(Boolean)
)
// After a listing: these only sort, filter or count the names it listed.
const NAME_FILTERS = new Set(
  `select-object select sort-object sort format-table ft format-list fl format-wide fw measure-object measure where-object where out-string
  out-host out-null wc uniq head tail`.split(/\s+/).filter(Boolean)
)

function shellPathRefusal(tool: string, command: string, cwd: string, dirs: string[], ctx: DataGuardContext, memo: PathMemo): DataGuardRefusal | null {
  if (!command) return null
  // A step that starts by going to the top of its own repository (cd "$(git rev-parse --show-toplevel)" && …): that
  // folder, found the way git finds it, when nothing can move it elsewhere (git's own settings for it, below).
  // Only before && (a cd that fails stops there; after ; or a new line the step would go on in the old folder), and
  // never from inside a data folder (as written or where it really is).
  const top = /^(\s*(?:cd|pushd|set-location|sl|push-location)\s+)(["']?)\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\)\2(?=\s*&&)/i.exec(command)
  const cwdReal = top ? (ctx.realPath ?? ((p: string) => realPathOf(p, memo)))(cwd) : null
  if (top && cwdReal !== null && !insideBoth(cwd, dirs).length && insideDataDir(cwdReal, realDirsOf(dirs, ctx, memo)) === null) {
    const root = gitTopOf(cwd, ctx.env)
    if (root && !/["$`]/.test(root)) command = top[1] + `"${root}"` + command.slice(top[0].length)
  }
  const walk = shellWalk(command, cwd, tool === 'PowerShell' ? 'win' : 'bash', { home: ctx.home, env: ctx.env, posix: pathRulesArePosix() })
  if (walk.tooDeep) return { reason: 'it wraps shells inside shells deeper than Evani.App reads, so where its paths lead can’t be told' }
  if (walk.words.length > MAX_PATH_WORDS) return { reason: `it names more paths than Evani.App checks in one step (${MAX_PATH_WORDS}); split it up` }
  // After a cd to a folder only known when it runs: a relative write there, or a program that may change things there.
  const blind = walk.unplaced.find((u) => u.use === 'write' || u.use === 'link')
  // A word naming a private item there: from the folder's top, or after a data folder's own name (Evani.App/key-vault/…).
  const bases = new Set(dirs.map((d) => norm(d).split('/').pop() as string))
  const namesPrivate = (word: string): boolean => {
    const parts = path.posix.normalize(word.replace(/\\/g, '/')).replace(/^\.\//, '').split('/')
    const tails = [parts, ...parts.flatMap((p, i) => (bases.has(p.toLowerCase().replace(/[. ]+$/, '')) ? [parts.slice(i + 1)] : []))]
    return tails.some((t) => t.length > 0 && isPrivateItem(t.join('/'), ctx.projectId))
  }
  const privateBlind = walk.unplaced.find((u) => namesPrivate(u.word))
  if (privateBlind) return { path: privateBlind.word, reason: PRIVATE_WHY }
  if (blind) return { path: blind.word, reason: "it changes to a folder that is only known when it runs (a variable or a command's output), then writes there; write that folder's path out instead" }
  const P = pathRulesArePosix() ? path.posix : path.win32
  const realOf = ctx.realPath ?? ((p: string) => realPathOf(p, memo))
  const realDirs = realDirsOf(dirs, ctx, memo)
  const listed: PathWord[] = []
  let later: DataGuardRefusal | null = null // a hard link still being looked up: every lookup is started before refusing
  for (const w of walk.words) {
    const target = w.wild ? w.head : w.path
    const rel = insideDataDir(target, dirs)
    // A word with a line break is text (a message, a script), not one path: judged as written only. A path is measured
    // in its tidied form; one too long or too deep to look up is kept out when it looks like a path.
    if (/[\r\n]/.test(w.word) && rel === null) continue
    const plain = plainPathOf(target) ?? target
    const tooBig = plain.length > MAX_WORD_CHARS || plain.split(/[\\/]/).length > MAX_PATH_PARTS
    if (tooBig && rel === null && !looksLikePath(w.word) && w.use !== 'write' && w.use !== 'link') continue
    const real = tooBig ? null : realOf(target)
    if (real === null) {
      // A word that isn't a path (a message, a pattern) can fail to place; a path-like one, or a write, that can't is kept out.
      if (rel !== null || looksLikePath(w.word) || w.use === 'write' || w.use === 'link') return { path: target, reason: tooBig ? `${CANT_TELL}; split it up` : CANT_TELL }
      continue
    }
    const realRel = insideDataDir(real, realDirs)
    const rels = [rel, realRel].filter((r): r is string => r !== null)
    if (!rels.length) {
      if (w.use === 'write' && !w.wild) {
        const why = hardLinkRefusal(target, real, realDirs, ctx, memo)
        if (why?.retry) later ??= why
        else if (why) return why
      }
      continue
    }
    if (rels.some((r) => isPrivateItem(r, ctx.projectId))) return { path: target, reason: PRIVATE_WHY }
    if (w.use === 'write' || w.use === 'link') {
      // A wildcard writes in the folder before it; a link made to a place in the data folder opens it to later writes.
      const why = writeRefusal(w.wild ? P.join(target, '_') : target, dirs, ctx, memo)
      if (why?.retry) {
        later ??= why
        continue
      }
      if (why) return w.use === 'link' ? { ...why, reason: "it makes a link (or a drive letter) into Evani.App's data folder" } : why
      continue
    }
    if (!rels.some(holdsPrivate)) continue
    // A wildcard there may match a private item's name (Windows matches 8.3 names too).
    if (w.wild && w.use !== 'list') return { path: target, reason: 'a wildcard there could reach private Evani.App data' }
    if (w.use === 'list') listed.push(w)
    else return { path: target, reason: w.use === 'search' ? 'a search from there would reach private Evani.App data' : "it reads, copies or hands on a part of Evani.App's data folder that holds private data" }
  }
  // A listing of such a folder handed on to a command that may open what it lists: a later stage of its own pipeline
  // (a pipe, a script block in it), the command around it when it sits inside brackets or a sub-shell, or any later
  // command when the listing is written to a file (it may read the names back from there).
  const opens = (r: ProgramRun) => r.kind !== 'list' && r.kind !== 'cd' && !NAME_FILTERS.has(r.prog)
  for (const l of listed) {
    const toFile = walk.runs.some((r) => r.seq === l.seq && r.toFile)
    if (walk.runs.some((r) => opens(r) && ((r.pipe === l.pipe && r.seq > l.seq) || (l.nested && r.seq !== l.seq) || (toFile && r.seq > l.seq)))) {
      return { path: l.path, reason: "it lists a part of Evani.App's data folder that holds private data and hands what it finds to another command" }
    }
  }
  // Each folder programs run in, judged once.
  const ranIn = new Map<string, DataGuardRefusal | null>()
  for (const r of walk.runs) {
    if (r.here === null) {
      // After a cd to a folder only known when it runs: a program that may change things there.
      if (r.kind === 'list' || r.kind === 'search' || READERS.has(r.prog)) continue
      return { reason: `it changes to a folder that is only known when it runs (a variable or a command's output), then runs ${r.prog} there; write that folder's path out instead` }
    }
    // Run from a folder the disk can't place: where its relative paths go can't be told.
    if (realOf(r.here) === null) return { path: r.here, reason: CANT_TELL }
    // A program that may change things where it runs, run inside the data folder outside the work places.
    if (r.kind === 'list' || r.kind === 'search' || READERS.has(r.prog)) continue
    if (!ranIn.has(r.here)) ranIn.set(r.here, writeRefusal(P.join(r.here, '_'), dirs, ctx, memo))
    const why = ranIn.get(r.here)
    if (why && !why.retry) return { ...why, path: r.here, reason: why.reason === CANT_TELL ? CANT_TELL : `it runs ${r.prog} inside Evani.App's data folder, where it could change things` }
  }
  return later
}

// The repository (or worktree) holding a folder, as `git rev-parse --show-toplevel` finds it: the nearest folder above
// it with a .git. null (left to run-time, so writes after it are refused) when it can't be told that simply: none
// found, git told where to look (GIT_DIR, GIT_WORK_TREE and the like), or the repository's settings name its working
// folder elsewhere (core.worktree).
function gitTopOf(from: string, env?: Record<string, string | undefined>): string | null {
  if (Object.keys(env ?? {}).some((k) => /^GIT_(DIR|WORK_TREE|COMMON_DIR|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG.*)$/i.test(k) && env?.[k])) return null
  const P = pathRulesArePosix() ? path.posix : path.win32
  const read = (f: string): string | null => {
    try {
      return fs.readFileSync(f, 'utf8').slice(0, 1 << 16)
    } catch {
      return null
    }
  }
  const namesWorktree = (dir: string) => /^\s*worktree\s*=/im.test(read(P.join(dir, 'config')) ?? '') || /^\s*worktree\s*=/im.test(read(P.join(dir, 'config.worktree')) ?? '')
  // A real repository's git folder, as git itself requires before it stops looking: a HEAD and an objects folder (its
  // own, or the shared one a linked worktree names). git passes over an empty or half-made .git; so is it here: unpinned.
  const isDir = (p: string) => {
    try {
      return fs.statSync(p).isDirectory()
    } catch {
      return false
    }
  }
  const real = (gitDir: string, common?: string) => /^(ref: refs\/|[0-9a-f]{40})/.test(read(P.join(gitDir, 'HEAD')) ?? '') && isDir(P.join(common ?? gitDir, 'objects'))
  let dir = P.resolve(from)
  for (let i = 0; i < MAX_PATH_PARTS; i++) {
    const dotGit = P.join(dir, '.git')
    let st: fs.Stats | null = null
    try {
      st = fs.statSync(dotGit)
    } catch {}
    if (st?.isDirectory()) return !real(dotGit) || namesWorktree(dotGit) ? null : dir
    if (st?.isFile()) {
      // A linked worktree: its own git folder, and the repository's shared one.
      const to = /^gitdir:\s*(.+?)\s*$/m.exec(read(dotGit) ?? '')?.[1]
      if (!to) return null
      const own = P.resolve(dir, to)
      const common = (read(P.join(own, 'commondir')) ?? '').trim()
      const shared = common ? P.resolve(own, common) : own
      if (!real(own, shared) || namesWorktree(own) || (common && namesWorktree(shared))) return null
      return dir
    }
    const up = P.dirname(dir)
    if (up === dir) return null
    dir = up
  }
  return null
}

const SPLIT_IT_UP = 'it names more paths than Evani.App can check at once without holding the app up; split it into smaller steps'

export function dataGuardRefusal(tool: string, input: any, cwd: string, ctx: DataGuardContext): DataGuardRefusal | null {
  const dirs = ctx.dataDirs.filter(Boolean)
  if (!dirs.length) return null
  // The disk's answers for this one step, under one budget (never kept between steps: the disk may change).
  const memo = newPathMemo()
  const P = pathRulesArePosix() ? path.posix : path.win32
  if (READ_TOOLS.includes(tool) || WRITE_TOOLS.includes(tool)) {
    try {
      const paths = toolPaths(tool, input)
      // A search with no folder named searches where the step runs.
      if (!paths.length && (tool === 'Grep' || tool === 'Glob') && cwd) paths.push(cwd)
      const fulls = paths.map((raw) => P.resolve(cwd || '.', expandHome(raw, ctx.home)))
      for (const full of fulls) {
        const why = WRITE_TOOLS.includes(tool) ? writtenRefusal(full, dirs, ctx) : readWrittenRefusal(tool, input, full, dirs, ctx)
        if (why) return why
      }
      let later: DataGuardRefusal | null = null
      for (const full of fulls) {
        const why = WRITE_TOOLS.includes(tool) ? writeRefusal(full, dirs, ctx, memo) : readRefusal(tool, input, full, dirs, ctx, memo)
        if (why?.retry) later ??= why
        else if (why) return why
      }
      return later
    } catch (e) {
      // Spent before it could tell: refused (never asked about, never let through on a guess).
      if (e instanceof LookBudgetSpent) return { reason: "Evani.App couldn't finish checking where this path really leads in time, so it is kept out on the safe side; try the step again in a moment" }
      throw e
    }
  }
  if (SHELL_TOOLS.includes(tool)) {
    const command = String(input?.command ?? '')
    const why = shellRefusal(command, ctx)
    if (why) return { reason: why }
    try {
      const r = shellPathRefusal(tool, command, cwd || '.', dirs, ctx, memo)
      return r && r.retry ? { path: r.path, reason: r.reason } : r
    } catch (e) {
      if (e instanceof LookBudgetSpent) return { reason: e.byTime ? "Evani.App couldn't finish checking where this step's paths really lead in time (the computer is busy), so it is kept out on the safe side; try the step again in a moment" : SPLIT_IT_UP }
      throw e
    }
  }
  return null
}

// The words the agent gets (plain; it's told not to work around it).
export function dataGuardMessage(r: DataGuardRefusal): string {
  return (
    `Evani.App refused this step: ${r.reason}${r.path ? ` (${r.path})` : ''}. ` +
    "Evani.App's data folder holds the user's saved sign-ins, keys and approvals, and agents are kept out of them. " +
    "Don't try another way to reach them. Its logs and your own Claude folder (memory, transcripts) are still open to you. " +
    (r.work ? `Your job's own work folder is open to you too: write only inside ${r.work}, never in its .git. ` : '') +
    'If the task really needs this, say so in your reply and the user can do it themselves.'
  )
}
