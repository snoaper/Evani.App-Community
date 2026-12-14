// The release grant's looks at a release folder, and the one push Evani.App makes for it (ASK-26; the second Launch Pad
// review's S1 and S2, the third's M1, S1, S2 and S4, the fourth's MF1, S1, S2, S5 and S6). Node only, no Electron:
// tests/launchPadPush.test.mjs, tests/launchPadReview3.test.mjs and tests/launchPadReview4.test.mjs run these against
// throwaway git repositories.
//
// Inert on purpose: every git read here (rev-parse, remote, config, symbolic-ref, ls-tree, cat-file, merge-base) only
// reads, with hooks, fsmonitor, filters, replace objects, lazy fetches and every transport never asked for, git's system
// and global settings and every GIT_* variable left out, a time limit and no window, by the Git for Windows Evani.App
// found in its install folder with its signature checked (useTrustedGit; launchPadToolsCore.ts), never a git on a path.
// Working files are compared with the pinned main commit's in this process (git's blob hash of their bytes), never
// through `git diff`, which could run a clean filter or a diff program the folder's settings name.
//
// The push (pushReleaseBranch) never runs in the helper's shell and never reads a git setting anyone else can write: it
// runs from a throwaway bare copy Evani.App makes for it in its own work folder (the folder's objects through an
// alternates line, no refs, no hooks, no remotes), by that trusted git, in an environment built from nothing (Windows'
// own variables, a PATH of Git's and Windows' folders only), with git's system and global settings switched off and only
// the settings Evani.App sets on the command line. So a [remote "<the push address>"] section, a url.*.insteadOf rewrite,
// a push mapping, a hook or a receive-pack program, in any file, can't move it or run anything. It signs in with Git for
// Windows' own credential manager from that same install folder (the fourth review's MF1: never a gh.exe found on a
// path). And because a program left running could still write into the copy while git works (the fourth review's S1),
// the address's own url and pushurl lists are emptied on the command line, the copy is watched and hashed from its first
// proof to the push's end, and git's own trace (into a pipe only Evani.App serves) must show it connected only to that
// address: anything else reports the push loudly as not pushed.

import { execFile, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  NPM_SETTINGS_FILES,
  PLANTED_WRANGLER_PATHS,
  PRIVATE_COPY_PUSH_URL,
  RELEASE_GUARD_PATHS,
  RELEASE_MAIN_BRANCH,
  RELEASE_NPM_RUN,
  SHADOW_BIN_NAMES,
  isPrivateCopyUrl,
  pushConfigRisk,
  releaseBranchOf,
  releaseFolderKey,
  samePackageScripts
} from '../shared/launchPadGrant'
import { cleanSystemEnv, gitPathDirs, isTrustedTools, toolsUnchanged, type TrustedTools } from './launchPadToolsCore'

const INERT = ['--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never']
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const BRANCH_NAME = /^[\w./-]+$/
const READ_TIMEOUT_MS = 15_000 // the fourth review's S6: 5 s refused once under load (fail-closed, but needless)

// The git every read and the push run: the trusted one once Evani.App has found it (launchPadGrant.ts). Tests keep the
// git on their path; the app sets null at start, so nothing is read until the trusted one is known.
let gitProgram: string | null = 'git'
/** Which git the reads run (the app: Git for Windows from its install folder, launchPadToolsCore.ts; null: none yet). */
export function useTrustedGit(git: string | null): void {
  gitProgram = git
}

// The reads' environment: Evani.App's own, with every GIT_* variable dropped, git's system and global settings off,
// and lazy fetches off (a partial clone's missing object never fetches from a remote the folder names).
const readEnv = (): NodeJS.ProcessEnv => ({ ...cleanGitEnv(process.env, '/dev/null'), GIT_NO_LAZY_FETCH: '1' })

/** git's own answer, read-only, time-limited, no window. Null when git can't say (or says no). */
export function gitRead(folder: string, args: string[], maxBuffer = 16 * 1024 * 1024, git: string | null = gitProgram): string | null {
  if (!git) return null
  try {
    return execFileSync(git, ['-C', folder, ...INERT, ...args], { encoding: 'utf8', timeout: READ_TIMEOUT_MS, windowsHide: true, maxBuffer, env: readEnv(), stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

/** Where `git push origin` from that folder goes by its own settings: only the private GitHub copy. */
export function isPrivateOriginIn(folder: string): boolean {
  const out = gitRead(folder, ['remote', 'get-url', '--push', '--all', 'origin'])
  const urls = (out ?? '').split(/\r?\n/).filter(Boolean)
  return urls.length > 0 && urls.every(isPrivateCopyUrl)
}

/**
 * Why the folder's git settings show tampering or could bend a push (null: none). The names (never the values) of every
 * setting the folder sees, in every file git would read there (system, global, folder), with the kind of file each comes
 * from (src/shared/launchPadGrant.ts pushConfigRisk).
 */
export function pushConfigRiskIn(folder: string): string | null {
  if (!gitProgram) return 'Evani.App hasn’t found Git for Windows in its install folder yet'
  // Without INERT, and with Evani.App's own environment: this is git's view of the folder as any git there would see it
  // (INERT's -c settings would read as "passed in from outside").
  let out: string | null
  try {
    out = execFileSync(gitProgram, ['-C', folder, 'config', '--show-scope', '--name-only', '--get-regexp', '.'], { encoding: 'utf8', timeout: READ_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    out = null
  }
  if (out === null) return 'its git settings couldn’t be read'
  return pushConfigRisk(out.split(/\r?\n/))
}

// ---- What a release command really runs (the third review's S1 and S2, the fourth's S2 and S5) ----

/** The project's main branch and its commit when the owner pressed Start: the only release scripts the run may use. */
export interface MainPin { branch: string; commit: string }

const SEMVER = /^\d+\.\d+\.\d+$/

/**
 * The main branch's commit now, or why it can't be pinned (the fourth review's S5): the main branch is Evani.App's own
 * record of it (RELEASE_MAIN_BRANCH, as docs/release.md and scripts/release/releaseDelta.mjs name it), never whatever the
 * folder's HEAD file says; the project folder must be on it; its settings must show no tampering; and, given the
 * version that was current at the press, that release's tag must be part of it (an older commit of main, or a branch
 * someone pointed HEAD at, never is).
 */
export function pinMainOf(projectPath: string, previous?: string): MainPin | { why: string } {
  const proj = releaseFolderKey(projectPath)
  if (!proj) return { why: 'the project folder couldn’t be read' }
  const risk = pushConfigRiskIn(proj)
  if (risk) return { why: `the project folder’s git settings: ${risk}` }
  const head = gitRead(proj, ['symbolic-ref', '--quiet', 'HEAD'])
  if (head !== `refs/heads/${RELEASE_MAIN_BRANCH}`) return { why: `the project folder isn’t on ${RELEASE_MAIN_BRANCH} (it is on ${head ? head.replace(/^refs\/heads\//, '') : 'no branch'})` }
  const commit = gitRead(proj, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${RELEASE_MAIN_BRANCH}^{commit}`])
  if (!commit || !OID.test(commit)) return { why: `${RELEASE_MAIN_BRANCH}’s commit couldn’t be read` }
  if (previous !== undefined) {
    if (!SEMVER.test(previous)) return { why: 'the version before this release couldn’t be read' }
    const tag = gitRead(proj, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/tags/v${previous}^{commit}`])
    if (!tag || !OID.test(tag)) return { why: `the last release’s tag v${previous} isn’t there` }
    if (gitRead(proj, ['merge-base', '--is-ancestor', tag, commit]) === null) return { why: `${RELEASE_MAIN_BRANCH} doesn’t contain the last release (v${previous}), so it isn’t the main branch’s newest work` }
  }
  return { branch: RELEASE_MAIN_BRANCH, commit }
}

/** pinMainOf without the reason (null: it couldn't be pinned). */
export function pinMainIn(projectPath: string, previous?: string): MainPin | null {
  const p = pinMainOf(projectPath, previous)
  return 'why' in p ? null : p
}

// git's blob id of these bytes (sha1, or sha256 in a sha256 repository).
function blobId(bytes: Buffer, algo: 'sha1' | 'sha256'): string {
  return crypto.createHash(algo).update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}
// A working file matches its committed blob as stored, or with its line endings as git's autocrlf writes them.
function sameBlob(file: string, oid: string): boolean {
  let bytes: Buffer
  try {
    const st = fs.lstatSync(file)
    if (!st.isFile()) return false
    bytes = fs.readFileSync(file)
  } catch {
    return false
  }
  const algo = oid.length === 64 ? 'sha256' : 'sha1'
  if (blobId(bytes, algo) === oid) return true
  if (!bytes.includes(13)) return false
  return blobId(Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'), algo) === oid
}

// Every file under the guarded folders on disk, as forward-slash paths from the folder's top.
function filesUnder(top: string, rel: string, out: string[], cap = 5000): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(path.join(top, rel), { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (out.length > cap) return
    const p = `${rel}/${e.name}`
    if (e.isDirectory()) filesUnder(top, p, out, cap)
    else out.push(p)
  }
}

// Anything at that path (a file, a folder, a link, even a broken one). Never opens it.
function present(p: string): boolean {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
}

// The folder and every folder above it: npm puts each one's node_modules/.bin on the path of a script it runs.
function selfAndParents(folder: string): string[] {
  const out: string[] = []
  let dir = path.resolve(folder)
  for (let i = 0; i < 64; i++) {
    out.push(dir)
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  return out
}

/**
 * Why what a release command runs in that folder isn't the main branch's as pinned when the owner pressed Start (null:
 * it is). Every file in the release scripts' folders (RELEASE_GUARD_PATHS) must be byte for byte the one at the pinned
 * commit, with no extra file among them; package.json's whole npm scripts entry must be that commit's (npm also runs a
 * "pre"/"post" script around the one named); no npm settings file may sit in it, nor a planted copy of wrangler; and no
 * node_modules/.bin in it or any folder above it may hold a program npm would find before the real node, npm, git or
 * shell (any name Windows runs: .exe, .cmd, .js, .vbs, .wsf, ...). A merge into the main branch after the press, or the
 * folder's HEAD naming an older commit, changes nothing: only the pinned commit counts. The project folder's own git
 * settings must show no tampering (its reads are made there), and each release npm script the pinned package.json has
 * must be exactly the node command Evani.App runs for it (RELEASE_NPM_RUN: a covered line runs that, never npm).
 * Anything unreadable refuses.
 */
export function releaseScriptsRiskIn(projectPath: string, folder: string, pin?: MainPin | null): string | null {
  const f = releaseFolderKey(folder)
  const proj = releaseFolderKey(projectPath)
  if (!f || !proj) return 'its folder couldn’t be read'
  if (!pin || typeof pin.commit !== 'string' || !OID.test(pin.commit) || typeof pin.branch !== 'string' || !BRANCH_NAME.test(pin.branch)) return 'the main branch’s release scripts weren’t pinned when Start was pressed'
  const main = pin.branch
  const projRisk = pushConfigRiskIn(proj)
  if (projRisk) return `the project folder’s git settings: ${projRisk}`
  // Read from the project folder (the owner's own settings), at the pinned commit only.
  const tree = gitRead(proj, ['ls-tree', '-r', '-z', '--full-tree', pin.commit, '--', ...RELEASE_GUARD_PATHS], 64 * 1024 * 1024)
  if (tree === null) return 'its release scripts couldn’t be read'
  const want = new Map<string, string>()
  for (const entry of tree.split('\0')) {
    const m = /^(\d{6}) (\w+) ([0-9a-f]+)\t(.+)$/.exec(entry)
    if (!m) continue
    if (m[2] !== 'blob') return `its release scripts hold something other than files (${m[4]})`
    want.set(m[4], m[3])
  }
  if (!want.size) return 'its release scripts couldn’t be read'
  for (const [rel, oid] of want) if (!sameBlob(path.join(f, rel), oid)) return `its release scripts differ from ${main}’s when Start was pressed (${rel})`
  const onDisk: string[] = []
  for (const top of RELEASE_GUARD_PATHS) filesUnder(f, top, onDisk)
  const extra = onDisk.find((rel) => !want.has(rel))
  if (extra) return `it has a file among its release scripts that ${main} didn’t have when Start was pressed (${extra})`
  const pkgMain = gitRead(proj, ['cat-file', 'blob', `${pin.commit}:package.json`])
  let same = false
  try {
    same = pkgMain !== null && samePackageScripts(JSON.parse(fs.readFileSync(path.join(f, 'package.json'), 'utf8')), JSON.parse(pkgMain))
  } catch {
    same = false
  }
  if (!same) return `its package.json scripts differ from ${main}’s when Start was pressed`
  try {
    const scripts = (JSON.parse(pkgMain ?? '{}') as { scripts?: Record<string, unknown> }).scripts ?? {}
    for (const [name, argv] of Object.entries(RELEASE_NPM_RUN)) {
      if (Object.prototype.hasOwnProperty.call(scripts, name) && scripts[name] !== argv.join(' ')) return `${main}’s ${name} isn’t the command Evani.App runs for it (${argv.join(' ')})`
    }
  } catch {
    return 'its package.json couldn’t be read'
  }
  // Only whether it exists (SAFE-29: npm's settings file is never read here).
  for (const rel of NPM_SETTINGS_FILES) if (present(path.join(f, rel))) return `npm’s settings file ${rel} sits in it (it can change how npm runs a script)`
  for (const rel of PLANTED_WRANGLER_PATHS) if (present(path.join(f, rel))) return `a copy of Cloudflare’s upload tool sits in it (${rel})`
  for (const dir of selfAndParents(f)) {
    for (const name of SHADOW_BIN_NAMES) {
      if (present(path.join(dir, 'node_modules', '.bin', name))) return `a program named ${name} sits in ${releaseFolderKey(dir) === f ? 'its' : `${dir.replace(/\\/g, '/')}’s`} node_modules/.bin`
    }
  }
  return null
}

// ---- The push (the third review's M1 and S4; the fourth review's MF1 and S1) ----

/** What Evani.App's own push did: `detail` is plain words (git's own last lines on a failure). */
export interface PushResult {
  ok: boolean
  detail: string
  sha?: string
  // Set when the push's own copy changed while it ran, or git connected anywhere else (the fourth review's S1): the
  // push may have gone somewhere it shouldn't, so it is reported loudly as not pushed.
  tampered?: string
}

export interface PushOptions {
  // A host tool can lose its run while the isolated repository is being prepared.
  beforePush?: (sha: string) => boolean
  signal?: AbortSignal
  url?: string // where to push (tests: a stand-in copy); the real one is always PRIVATE_COPY_PUSH_URL
  tools?: TrustedTools | null // Git for Windows from its install folder, signatures checked (launchPadToolsCore.ts): required
  // The one sign-in helper git may ask. Unset: Git for Windows' own credential manager from that same folder (never a
  // program found on a path). Null: none (a local stand-in in the tests).
  credentialHelper?: string | null
  timeoutMs?: number
  workRoot?: string // where its throwaway copy goes: Evani.App's own work folder (tests: their temp folder)
  env?: NodeJS.ProcessEnv // Windows' own variables come from here (default: Evani.App's own, never the helper's shell)
}

/**
 * Evani.App's own environment for git, with nothing from outside that could change it: every GIT_* variable dropped
 * (config parameters, GIT_DIR, exec path, askpass, ssl, trace), the system and global settings files switched off.
 */
export function cleanGitEnv(base: NodeJS.ProcessEnv, emptyConfig: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !/^GIT_/i.test(k)) env[k] = v
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_SYSTEM = emptyConfig
  env.GIT_CONFIG_GLOBAL = emptyConfig
  env.GIT_NO_REPLACE_OBJECTS = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

/**
 * The push's environment, built from nothing (launchPadToolsCore.ts cleanSystemEnv): Windows' own variables, a PATH of
 * Git's own folders and Windows' only, HOME in Evani.App's own folder, and git's settings files switched off.
 */
export function pushEnv(base: NodeJS.ProcessEnv, tools: TrustedTools, home: string): NodeJS.ProcessEnv {
  const env = cleanSystemEnv(base, gitPathDirs(tools), tools.systemRoot.replace(/\//g, '\\'))
  env.HOME = home
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_SYSTEM = '/dev/null'
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_NO_REPLACE_OBJECTS = '1'
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

/**
 * The sign-in helper Evani.App's push asks for GitHub: Git for Windows' own credential manager, from Git's install
 * folder (signature checked, launchPadToolsCore.ts), never a program found on a path (the fourth review's MF1). It only
 * answers for a sign-in: it can't change where the push goes.
 */
export const credentialManagerHelper = (tools: TrustedTools): string => `!'${tools.credentialManager.replace(/'/g, '')}'`

interface Ran { code: number; stdout: string; stderr: string }
function run(git: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(git, args, { cwd: o.cwd, env: o.env, signal: o.signal, timeout: o.timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}
const fwd = (p: string): string => p.replace(/\\/g, '/')
const lastLines = (text: string, n = 3): string => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-n).join(' / ').slice(0, 400)

// Which transport the address needs: https for the private copy; a local stand-in (tests) is git's file transport.
function schemeOf(url: string): 'https' | 'file' | null {
  if (/^https:\/\//i.test(url)) return 'https'
  if (/^file:\/\//i.test(url) || path.isAbsolute(url) || /^[a-zA-Z]:\//.test(url)) return 'file'
  return null
}

// ---- Where git really connected (the fourth review's S1): its own trace, into a pipe only Evani.App serves ----

/** One place git connected to, from its trace: a remote helper (https) or a receive-pack (a local stand-in). */
export interface Connection { kind: 'remote' | 'receive-pack'; url: string; name?: string }

/** The places git connected to, from its trace2 event lines (pure: tests feed it lines). */
export function connectionsOf(lines: readonly string[]): Connection[] {
  const out: Connection[] = []
  for (const line of lines) {
    let e: { event?: unknown; argv?: unknown }
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (e.event !== 'start' || !Array.isArray(e.argv)) continue
    const argv = e.argv.map(String)
    const prog = path.basename(fwd(argv[0] ?? '')).toLowerCase().replace(/\.exe$/, '')
    if (/^git-remote-/.test(prog)) out.push({ kind: 'remote', name: argv[1] ?? '', url: argv[2] ?? argv[1] ?? '' })
    else if (prog === 'git-receive-pack') out.push({ kind: 'receive-pack', url: argv[1] ?? '' })
    else if (prog === 'git' && /^remote-/.test(argv[1] ?? '')) out.push({ kind: 'remote', name: argv[2] ?? '', url: argv[3] ?? argv[2] ?? '' })
  }
  return out
}

const sameAddress = (a: string, b: string): boolean => {
  const k = (u: string) => fwd(u.replace(/^file:\/\//i, '')).replace(/\/+$/, '').toLowerCase()
  return k(a) === k(b)
}

/** Why git's trace shows it connected anywhere but `url` (null: only there, at least once). Pure. */
export function connectionProblem(conns: readonly Connection[], url: string, scheme: 'https' | 'file'): string | null {
  const want = scheme === 'https' ? 'remote' : 'receive-pack'
  const mine = conns.filter((c) => c.kind === want)
  if (!mine.length) return 'git’s own trace didn’t show where it connected'
  const other = conns.find((c) => c.kind !== want || !sameAddress(c.url, url) || (c.kind === 'remote' && !sameAddress(c.name ?? '', url)))
  return other ? `git connected to ${other.url || 'another place'}, not only ${url}` : null
}

// A trace pipe of Evani.App's own (Windows: a named pipe, so no file anyone else can write into or rewrite).
async function tracePipe(): Promise<{ target: string; lines: () => string[]; close: () => Promise<void> } | null> {
  if (process.platform !== 'win32') return null
  const target = `\\\\.\\pipe\\evani-release-push-${crypto.randomBytes(12).toString('hex')}`
  const chunks: Buffer[][] = []
  const server = net.createServer((sock) => {
    const mine: Buffer[] = []
    chunks.push(mine)
    sock.on('data', (d) => mine.push(d))
    sock.on('error', () => undefined)
  })
  const ok = await new Promise<boolean>((resolve) => {
    server.once('error', () => resolve(false))
    server.listen(target, () => resolve(true))
  })
  if (!ok) return null
  return {
    target,
    lines: () => chunks.flatMap((c) => Buffer.concat(c).toString('utf8').split('\n')).filter(Boolean),
    close: () => new Promise((resolve) => server.close(() => resolve()))
  }
}

// ---- The copy's own folder, watched and hashed (the fourth review's S1) ----

function filesAndDirs(top: string, rel = '', files: string[] = [], dirs: string[] = []): { files: string[]; dirs: string[] } {
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(path.join(top, rel), { withFileTypes: true })
  } catch {
    return { files, dirs }
  }
  for (const e of entries) {
    const p = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) {
      dirs.push(p)
      filesAndDirs(top, p, files, dirs)
    } else files.push(p)
  }
  return { files, dirs }
}
/** Every file in the copy (its name and bytes) as one hash: a change anywhere changes it. */
export function folderHash(top: string): string {
  const h = crypto.createHash('sha256')
  const { files, dirs } = filesAndDirs(top)
  for (const d of dirs.sort()) h.update(`d ${d}\n`)
  for (const f of files.sort()) {
    h.update(`f ${f}\n`)
    try {
      h.update(fs.readFileSync(path.join(top, f)))
    } catch {
      h.update('(unreadable)')
    }
  }
  return h.digest('hex')
}

/**
 * Pushes `release/<version>` of the release folder to the private copy, the way the grant covers it (see the top of this
 * file). The folder is only read (its release branch's commit, its object store); everything else is Evani.App's own.
 * Refuses (pushes nothing) when anything about it can't be proven first: the trusted Git, the branch, the objects, git
 * reading any setting Evani.App didn't set, or git resolving the address to anything else. After the push it checks
 * that nothing changed its copy while it ran and that git connected only to that address (the fourth review's S1).
 */
export async function pushReleaseBranch(folder: string, version: string, o: PushOptions = {}): Promise<PushResult> {
  const url = o.url ?? PRIVATE_COPY_PUSH_URL
  const scheme = schemeOf(url)
  const f = releaseFolderKey(folder)
  if (!f || !/^\d+\.\d+\.\d+$/.test(version) || !scheme) return { ok: false, detail: 'its folder, version or address couldn’t be read, so nothing was pushed' }
  const tools = o.tools
  if (!isTrustedTools(tools)) return { ok: false, detail: 'Evani.App couldn’t find Git for Windows in its install folder with a valid signature, so nothing was pushed' }
  if (!toolsUnchanged(tools)) return { ok: false, detail: 'Git for Windows changed since Evani.App checked its signature, so nothing was pushed' }
  const ref = `refs/heads/${releaseBranchOf(version)}`
  const sha = gitRead(f, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], undefined, tools.git)
  if (!sha || !OID.test(sha)) return { ok: false, detail: `${releaseBranchOf(version)} isn’t in that folder, so nothing was pushed` }
  const common = gitRead(f, ['rev-parse', '--path-format=absolute', '--git-common-dir'], undefined, tools.git)
  const objects = common ? path.join(common, 'objects') : ''
  try {
    if (!objects || !fs.lstatSync(objects).isDirectory()) throw new Error('no objects')
  } catch {
    return { ok: false, detail: 'that folder’s git objects couldn’t be found, so nothing was pushed' }
  }
  const format = gitRead(f, ['rev-parse', '--show-object-format'], undefined, tools.git) === 'sha256' ? 'sha256' : 'sha1'
  const helper = o.credentialHelper === undefined ? credentialManagerHelper(tools) : o.credentialHelper
  let work = ''
  let watcher: fs.FSWatcher | null = null
  let trace: Awaited<ReturnType<typeof tracePipe>> = null
  try {
    const root = o.workRoot ?? os.tmpdir()
    fs.mkdirSync(root, { recursive: true })
    work = fs.mkdtempSync(path.join(root, 'evani-release-push-'))
    const home = path.join(work, 'home')
    const repo = path.join(work, 'push.git')
    fs.mkdirSync(home)
    const env = pushEnv(o.env ?? process.env, tools, home)
    const t = { cwd: work, env, timeoutMs: 30_000 }
    // Only Evani.App's own settings: hooks nowhere, only this one transport, one sign-in helper (or none), and the
    // address's own url and pushurl lists emptied (git 2.46+: an empty value clears them), so a [remote "<address>"]
    // section written into the copy at any moment can't send it elsewhere.
    const own = [
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.fsmonitor=false',
      '-c', 'protocol.allow=never',
      '-c', `protocol.${scheme}.allow=always`,
      '-c', `remote.${url}.url=`,
      '-c', `remote.${url}.pushurl=`,
      '-c', 'credential.helper=',
      ...(helper ? ['-c', `credential.helper=${helper}`] : []),
      ...(scheme === 'https' ? ['-c', 'http.sslVerify=true', ...(process.platform === 'win32' ? ['-c', 'http.sslBackend=schannel'] : [])] : [])
    ]
    const init = await run(tools.git, ['init', '--bare', '--quiet', '--template=', `--object-format=${format}`, fwd(repo)], t)
    if (init.code !== 0) return { ok: false, detail: `its clean copy couldn’t be made (${lastLines(init.stderr)}), so nothing was pushed` }
    fs.mkdirSync(path.join(repo, 'objects', 'info'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'objects', 'info', 'alternates'), `${fwd(objects)}\n`)
    for (const file of [path.join(repo, 'config'), path.join(repo, 'objects', 'info', 'alternates')]) fs.chmodSync(file, 0o444)
    // From here on, git only reads the copy: anything that changes in it (a file written, made or removed; only the
    // folders git reads may show "change") is tampering.
    const before = filesAndDirs(repo)
    const dirs = new Set(before.dirs)
    const touched: string[] = []
    watcher = fs.watch(repo, { recursive: true }, (kind, name) => {
      const rel = name ? fwd(String(name)) : ''
      if (!(kind === 'change' && dirs.has(rel))) touched.push(`${kind} ${rel || '(unnamed)'}`)
    })
    watcher.on('error', () => touched.push('the watch on it stopped'))
    const hashBefore = folderHash(repo)
    const G = ['--git-dir', fwd(repo), '--no-replace-objects', ...own]
    // Proof 1, git's own list of the settings it reads there: only the copy's own (made just now) and Evani.App's.
    const seen = await run(tools.git, [...G, 'config', '--list', '--show-scope', '--name-only'], t)
    if (seen.code !== 0) return { ok: false, detail: 'git’s settings for the push couldn’t be read, so nothing was pushed' }
    for (const line of seen.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      const [scope, name = ''] = line.split('\t')
      const mine = scope === 'command' || (scope === 'local' && /^(core\.[a-z]+|extensions\.objectformat)$/i.test(name))
      if (!mine) return { ok: false, detail: `git still read a setting Evani.App didn’t set (${name}, ${scope}), so nothing was pushed` }
    }
    // Proof 2, git's own reading of the address: exactly the one it was given.
    const resolved = await run(tools.git, [...G, 'ls-remote', '--get-url', url], t)
    if (resolved.code !== 0 || resolved.stdout.trim() !== url) return { ok: false, detail: 'git read the push address as another one, so nothing was pushed' }
    // Proof 3: the release commit is there, through the folder's objects.
    const has = await run(tools.git, [...G, 'cat-file', '-e', `${sha}^{commit}`], t)
    if (has.code !== 0) return { ok: false, detail: 'the release commit couldn’t be read, so nothing was pushed' }
    if (touched.length) return { ok: false, detail: `its own copy changed before the push (${touched[0]}), so nothing was pushed` }
    trace = await tracePipe()
    if (!trace && process.platform === 'win32') return { ok: false, detail: 'Evani.App couldn’t open its own record of where git connects, so nothing was pushed' }
    if (o.signal?.aborted || (o.beforePush && !o.beforePush(sha))) return { ok: false, detail: 'The release or its checkout changed before the push.' }
    const pushed = await run(tools.git, [...G, 'push', '--porcelain', '--no-verify', '--no-recurse-submodules', url, `${sha}:${ref}`], { ...t, signal: o.signal, env: trace ? { ...env, GIT_TRACE2_EVENT: trace.target } : env, timeoutMs: o.timeoutMs ?? 15 * 60_000 })
    // Let the last notices and trace lines arrive, then look at what happened.
    await new Promise((r) => setTimeout(r, 300))
    watcher.close()
    watcher = null
    const lines = trace ? trace.lines() : []
    if (trace) await trace.close()
    trace = null
    const after = await run(tools.git, [...G, 'config', '--list', '--show-scope', '--name-only'], t)
    const problems: string[] = []
    if (touched.length) problems.push(`its own copy changed while it ran (${touched.slice(0, 3).join(', ')})`)
    if (folderHash(repo) !== hashBefore) problems.push('its own copy’s files are not what they were before the push')
    if (after.code !== 0 || after.stdout !== seen.stdout) problems.push('git read other settings after the push than before it')
    if (process.platform === 'win32') {
      const where = connectionProblem(connectionsOf(lines), url, scheme)
      if (where) problems.push(where)
    }
    // --porcelain: "<flag>\t<from>:<to>\t<summary>" per ref; ' ' fast-forward, '*' new, '=' already there.
    const line = pushed.stdout.split(/\r?\n/).find((l) => l.includes(`\t${sha}:${ref}\t`) || l.includes(`:${ref}\t`))
    const flag = line ? line[0] : ''
    const went = pushed.code === 0 && (flag === ' ' || flag === '*' || flag === '=')
    if (problems.length) {
      const what = problems.join('; ')
      return { ok: false, sha, tampered: what, detail: `${went ? 'git sent it, but' : 'it didn’t go through, and'} ${what}, so Evani.App can’t be sure it went only to the private GitHub copy: treat it as NOT pushed and tell the owner` }
    }
    if (went) {
      const how = flag === '*' ? 'a new branch' : flag === '=' ? 'already up to date' : 'moved forward'
      return { ok: true, sha, detail: `${releaseBranchOf(version)} (${sha.slice(0, 12)}) is on the private GitHub copy: ${how}` }
    }
    return { ok: false, sha, detail: `git refused it: ${lastLines(`${line ?? ''}\n${pushed.stderr}`) || `exit ${pushed.code}`}` }
  } catch (e) {
    return { ok: false, detail: `it couldn’t run (${lastLines(e instanceof Error ? e.message : String(e))}), so nothing was pushed` }
  } finally {
    try {
      watcher?.close()
    } catch {
      // already closed
    }
    if (trace) await trace.close().catch(() => undefined)
    if (work) {
      try {
        for (const file of [path.join(work, 'push.git', 'config'), path.join(work, 'push.git', 'objects', 'info', 'alternates')]) {
          try {
            fs.chmodSync(file, 0o644)
          } catch {
            // not there
          }
        }
        fs.rmSync(work, { recursive: true, force: true })
      } catch {
        // its own throwaway folder: removed with the work folder later
      }
    }
  }
}
