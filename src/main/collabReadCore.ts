// Evani.Collaborate: a read inside an open collaboration's shared folder needs no card (TOOL-22). The shared folder is
// the one place every party's agents may read; everything around it keeps today's permission step.
//
// A security boundary, so every answer is "can this be proven inside?", and anything else falls back to today's
// behaviour: the card, or the orchestrator's refusal. Only reads with a clear target qualify: Read, NotebookRead, LS,
// Glob, Grep and the Collaborate read tools. A shell line can do anything and never qualifies. What is checked:
//   - the path as written: no "..", UNC or \\?\ forms, data streams (a.txt:stream), names Windows would silently
//     change (a trailing dot or space), and no relative path unless the session's folder is known;
//   - where it really is: the resolved real path of the target must be inside the resolved real root, as whole folders
//     ("shared" never matches "shared-private"), which also settles links, junctions, short 8.3 names, case and mixed
//     slashes. A case-folded match must also be the very same folder on disk, for a case-sensitive Mac volume;
//   - what it reaches: a search walks its whole tree first (bounded), and any link, .git, or file with hard links is
//     refused, because a search could leave by it or read past the shared files. Its patterns can't climb out.
// Names sharing refuses (core/scan.ts checkSharedPath) and secret-looking names don't qualify either. Those aren't
// a new policy: they just keep today's answer, and the safety list's block on a credential file stands.
// A step that passes this still went through every hook first; this only answers "show a card?" and the role step.
// Pure: no Electron. tests/collabSharedRead.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { checkSharedPath } from './collab/core/scan'
import { COLLAB_SHARED_READ_NOTE } from '../shared/bible/tools' // words: the Evani Bible

// ---- What counts as a read ----

const FILE_READS: ReadonlySet<string> = new Set(['Read', 'NotebookRead'])
const SEARCHES: ReadonlySet<string> = new Set(['LS', 'Glob', 'Grep'])
// The Collaborate tools that only read. Their handlers check their own paths (checkSharedPath, confinedDir).
export const COLLAB_READ_TOOLS: ReadonlySet<string> = new Set(['status', 'list_files', 'read_file'].map((n) => `mcp__vibedeck__collab_${n}`))

// Rust's list, word for word (rust-shell/procown/src/policy.rs, the credentials rule; the test compares them).
export const SECRET_PATTERNS: readonly string[] = [
  '(?i)(^|[\\\\/])\\.ssh([\\\\/]|$)',
  '(?i)(^|[\\\\/])id_(rsa|dsa|ecdsa|ed25519)(\\.pub)?$',
  '(?i)\\.(pem|p12|pfx|key|p8|jks|keystore|mobileprovision|provisionprofile)$',
  '(?i)(^|[\\\\/])\\.env(\\.[^\\\\/]+)?$',
  '(?i)(^|[\\\\/])\\.(aws|azure|gcloud|kube|docker)[\\\\/]',
  '(?i)(^|[\\\\/])\\.claude[\\\\/]\\.credentials\\.json$',
  '(?i)(^|[\\\\/])\\.codex[\\\\/]auth\\.json$',
  '(?i)(^|[\\\\/])\\.(git-credentials|netrc|npmrc|pypirc)$',
  '(?i)(^|[\\\\/])(credentials|secrets?)\\.(json|ya?ml|toml)$'
]
const SECRETS = SECRET_PATTERNS.map((p) => new RegExp(p.replace('(?i)', ''), 'i'))
const ENV_EXAMPLE = /\.env\.(example|sample|template)$/i
export const secretLooking = (rel: string): boolean => !ENV_EXAMPLE.test(rel) && SECRETS.some((re) => re.test(rel))

// ---- The disk, as this needs it ----

interface Facts {
  isFile: boolean
  isDir: boolean
  isLink: boolean
  links: number // hard links
  id: string // same id: the same thing on disk
}
export interface SharedReadDisk {
  realpath(p: string): string // throws when it can't be resolved
  lstat(p: string): Facts // throws when it isn't there
  readdir(p: string): string[]
}
const realDisk: SharedReadDisk = {
  realpath: (p) => fs.realpathSync.native(p),
  lstat: (p) => {
    const s = fs.lstatSync(p, { bigint: true })
    return { isFile: s.isFile(), isDir: s.isDirectory(), isLink: s.isSymbolicLink(), links: Number(s.nlink), id: `${s.dev}:${s.ino}` }
  },
  readdir: (p) => fs.readdirSync(p)
}

export interface SharedReadContext {
  root: string // the shared folder
  projectPath?: string // the project it belongs to: a root that holds the project is never open
  cwd?: string // the session's folder, when known (hooks); canUseTool isn't told, so a relative path doesn't qualify there
  platform?: NodeJS.Platform
  disk?: SharedReadDisk
}

const MAX_ENTRIES = 5000 // a bigger tree isn't walked on a permission step: it falls back to today's answer
const MAX_DEPTH = 32

// ---- The path as written ----

const pathsFor = (platform: NodeJS.Platform) => (platform === 'win32' ? path.win32 : path.posix)

/** The absolute path a step names, or null when the way it's written doesn't qualify. */
function writtenOk(raw: unknown, ctx: SharedReadContext, platform: NodeJS.Platform): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 4096) return null
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(raw)) return null
  if (raw.startsWith('\\\\') || raw.startsWith('//')) return null // UNC, \\?\ and \\.\
  const P = pathsFor(platform)
  const win = platform === 'win32'
  if (win && P.isAbsolute(raw) && !/^[a-z]:[\\/]/i.test(raw)) return null // \folder: rooted on whichever drive is current
  const body = win ? raw.replace(/^[a-z]:/i, '') : raw
  if (body.includes(':')) return null // a.txt:stream, C:relative
  for (const part of body.split(win ? /[\\/]/ : /\//)) {
    if (part === '.' || part === '..' || part.trim() === '..') return null
    if (part && /[ .]$/.test(part)) return null // Windows drops a trailing dot or space, so it would name another file
  }
  if (P.isAbsolute(raw)) return raw
  if (raw.startsWith('~') || !ctx.cwd || !P.isAbsolute(ctx.cwd) || ctx.cwd.startsWith('\\\\') || ctx.cwd.startsWith('//')) return null
  return P.resolve(ctx.cwd, raw)
}

// A file-name pattern can name its own folder: none that climbs, has a drive or starts somewhere else ("{a,/etc}").
function patternOk(pattern: unknown): boolean {
  if (pattern === undefined || pattern === null) return true
  if (typeof pattern !== 'string' || !pattern || pattern.length > 1000) return false
  // eslint-disable-next-line no-control-regex
  return !/[\x00-\x1f\x7f]/.test(pattern) && !pattern.includes('..') && !pattern.includes(':') && !/(^|[{,(|!])\s*[\\/~]/.test(pattern)
}

// An absolute Glob pattern carries its folder ("C:/p/shared/**/*.md"): the folder before the first wildcard, and the rest.
function splitAbsoluteGlob(pattern: string): { base: string; rest: string } | null {
  const wild = pattern.search(/[*?[\]{}()!]/)
  const head = wild < 0 ? pattern : pattern.slice(0, wild)
  const cut = Math.max(head.lastIndexOf('/'), head.lastIndexOf('\\'))
  return cut > 0 ? { base: pattern.slice(0, cut), rest: pattern.slice(cut + 1) } : null
}

/** What a read tool targets as written, with its pattern already judged; null when it has no clear target. */
function targetOf(tool: string, input: unknown, ctx: SharedReadContext, platform: NodeJS.Platform): { raw: unknown; file: boolean } | null {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  if (tool === 'Read') return { raw: i.file_path, file: true }
  if (tool === 'NotebookRead') return { raw: i.notebook_path, file: true }
  if (tool === 'LS') return { raw: i.path, file: false }
  if (tool === 'Grep') return patternOk(i.glob) ? { raw: i.path ?? ctx.cwd, file: false } : null
  if (tool !== 'Glob' || typeof i.pattern !== 'string') return null
  if (pathsFor(platform).isAbsolute(i.pattern)) {
    if (i.path !== undefined && i.path !== null) return null
    const parts = splitAbsoluteGlob(i.pattern)
    return parts && patternOk(parts.rest) ? { raw: parts.base, file: false } : null
  }
  return patternOk(i.pattern) ? { raw: i.path ?? ctx.cwd, file: false } : null
}

// ---- Where it really is ----

/** `real` as a path inside `realRoot` (forward slashes; '' for the root itself), or null. Whole folders only. */
function insideRoot(realRoot: string, real: string, platform: NodeJS.Platform, disk: SharedReadDisk): string | null {
  const P = pathsFor(platform)
  const folds = platform === 'win32' || platform === 'darwin'
  const fold = (s: string) => (folds ? s.toLowerCase() : s)
  const root = realRoot.replace(/[\\/]+$/, '')
  if (!root) return null
  const r = fold(root)
  const t = fold(real)
  if (t !== r && !t.startsWith(r + P.sep)) return null
  // A case-folded match on a case-sensitive volume could be another folder: it must be the very same one.
  if (disk.lstat(real.slice(0, root.length)).id !== disk.lstat(root).id) return null
  return real.slice(root.length + 1).split(P.sep).join('/')
}

function nameOk(rel: string): boolean {
  if (!rel) return true
  return checkSharedPath(rel).ok && !secretLooking(rel)
}

// Every entry a search would reach. Anything it can't vouch for, or too much to check now: not auto-allowed.
function treeOk(realDir: string, rel: string, platform: NodeJS.Platform, disk: SharedReadDisk): boolean {
  const P = pathsFor(platform)
  const stack: { dir: string; rel: string; depth: number }[] = [{ dir: realDir, rel, depth: 0 }]
  let seen = 0
  while (stack.length) {
    const at = stack.pop()!
    if (at.depth > MAX_DEPTH) return false
    for (const name of disk.readdir(at.dir)) {
      if (++seen > MAX_ENTRIES) return false
      const childRel = at.rel ? `${at.rel}/${name}` : name
      if (!nameOk(childRel)) return false
      const full = P.join(at.dir, name)
      const f = disk.lstat(full)
      if (f.isLink) return false
      if (f.isDir) stack.push({ dir: full, rel: childRel, depth: at.depth + 1 })
      else if (!f.isFile || f.links !== 1) return false
    }
  }
  return true
}

// ---- The answer ----

/** Is this step a read that can be proven to stay inside the shared folder? Anything else: false, today's answer. */
export function sharedReadAllowed(tool: string, input: unknown, ctx: SharedReadContext): boolean {
  const platform = ctx.platform ?? process.platform
  const disk = ctx.disk ?? realDisk
  if (!FILE_READS.has(tool) && !SEARCHES.has(tool)) return false
  try {
    const step = targetOf(tool, input, ctx, platform)
    if (!step) return false
    const written = writtenOk(step.raw, ctx, platform)
    if (!written) return false
    const realRoot = disk.realpath(ctx.root)
    // A shared folder linked to the project or anything above it would take the private area with it: never open.
    if (ctx.projectPath && insideRoot(realRoot, disk.realpath(ctx.projectPath), platform, disk) !== null) return false
    const real = disk.realpath(written)
    const rel = insideRoot(realRoot, real, platform, disk)
    if (rel === null || !nameOk(rel)) return false
    const facts = disk.lstat(real)
    if (facts.isFile) return facts.links === 1 // a hard link can be another place's file under a shared name
    return !step.file && facts.isDir && treeOk(real, rel, platform, disk)
  } catch {
    return false // missing, unreadable or unresolvable
  }
}

/** Does a native read touch the shared folder at all (a search from above it counts)? For the reminder only: never an allow. */
export function readsSharedFolder(tool: string, input: unknown, ctx: SharedReadContext): boolean {
  const platform = ctx.platform ?? process.platform
  const disk = ctx.disk ?? realDisk
  const isFile = FILE_READS.has(tool)
  if (!isFile && !SEARCHES.has(tool)) return false
  try {
    const P = pathsFor(platform)
    const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    const pattern = tool === 'Glob' && typeof i.pattern === 'string' && P.isAbsolute(i.pattern) ? splitAbsoluteGlob(i.pattern)?.base : undefined
    const raw = isFile ? (i.file_path ?? i.notebook_path) : (i.path ?? pattern ?? ctx.cwd)
    if (typeof raw !== 'string' || !raw) return false
    const from = P.isAbsolute(raw) ? raw : ctx.cwd ? P.resolve(ctx.cwd, raw) : null
    if (!from) return false
    const realRoot = disk.realpath(ctx.root)
    const real = disk.realpath(from)
    return insideRoot(realRoot, real, platform, disk) !== null || (!isFile && insideRoot(real, realRoot, platform, disk) !== null)
  } catch {
    return false
  }
}

// ---- Wired to the app (collab.ts says which root is open for a project) ----

export interface OpenSharedRoot {
  root: string
  projectPath: string
}
let rootOf: ((projectId: string) => OpenSharedRoot | null) | null = null
/** Registered by collab.ts; none, and nothing is auto-allowed. Tests may give a stand-in. */
export function setSharedReadRoots(fn: typeof rootOf): void {
  rootOf = fn
}
const openRoot = (projectId: string): OpenSharedRoot | null => {
  try {
    return rootOf?.(projectId) ?? null
  } catch {
    return null
  }
}

/** The answer for a step in a project: true only while its workspace is open on this PC. */
export function sharedReadOk(projectId: string, tool: string, input: unknown, cwd?: string): boolean {
  const open = openRoot(projectId)
  if (!open) return false
  return COLLAB_READ_TOOLS.has(tool) || sharedReadAllowed(tool, input, { ...open, cwd })
}

/** The line a native read of the shared folder carries: what's in it came from other people. */
export function sharedReadNote(projectId: string, step: { tool_name?: unknown; tool_input?: unknown; cwd?: unknown }): string | null {
  const tool = String(step?.tool_name ?? '')
  if (!FILE_READS.has(tool) && !SEARCHES.has(tool)) return null
  const open = openRoot(projectId)
  if (!open) return null
  return readsSharedFolder(tool, step.tool_input, { ...open, cwd: typeof step.cwd === 'string' ? step.cwd : undefined }) ? COLLAB_SHARED_READ_NOTE : null
}
