// Git for App Studio's reviews of existing apps (src/shared/appStudioApps.ts):
// which refs there are, what changed between the "before" and the "after",
// a fingerprint of the after-version (approvals are per fingerprint), and the
// "before" tree itself.
//
// A "before" from a git ref is exported with `git archive <commit> | tar -x`
// into a temporary folder in Evani.App's app data, never with `git worktree`
// or a checkout: those write into the project's .git. Every git call here is
// read-only (GIT_OPTIONAL_LOCKS=0, so even `git status` doesn't refresh the
// index). The tree gets its building blocks (node_modules) by a junction to
// the project's own when the dependencies are the same, otherwise from one
// `npm ci` into a cache in app data (kept per lockfile, reused). Trees are
// removed when the review closes, oldest first beyond a size cap; links are
// removed as links first, so a clean-up never reaches into what they point to.
// No Electron here, so the tests run it on temporary repositories.

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { BeforeFacts, ChangeFacts } from '../shared/appStudioApps'
import { gitEnvironment } from './boundedRunCore'
import { runNpm, toolEnv, type RunResult } from './appStudioDev'

const isWindows = process.platform === 'win32'

export const MAX_TREE_BYTES = 1536 * 1024 * 1024 // one exported tree
export const MAX_TREES_BYTES = 4 * 1024 * 1024 * 1024 // all of them together
const LOG_FORMAT = '--format=%x1e%s%x1f%b'

// ---- Running git (read-only) ----

export function gitEnv(): NodeJS.ProcessEnv {
  // Clean environment (no inherited GIT_DIR / GIT_WORK_TREE ...), same as git.ts.
  return { ...gitEnvironment(process.env, true), GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
}

export function git(cwd: string, args: string[], o: { maxBytes?: number; timeoutMs?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.quotepath=off', ...args], { cwd, env: gitEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    let size = 0
    const max = o.maxBytes ?? 20 * 1024 * 1024
    const timer = setTimeout(() => child.kill(), o.timeoutMs ?? 30_000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      size += d.length
      if (size <= max) out += d
    })
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(out)
      else reject(new Error(err.trim().split(/\r?\n/).filter((l) => !/^warning:/i.test(l)).join(' ') || `git ${args[0]} failed (${code})`))
    })
  })
}

const quiet = <T>(p: Promise<T>, fallback: T) => p.catch(() => fallback)

export async function gitRoot(dir: string): Promise<string | null> {
  const out = await quiet(git(dir, ['rev-parse', '--show-toplevel']), '')
  return out.trim() ? path.resolve(out.trim()) : null
}

// A ref's commit, or null when there's no such ref.
export async function commitOf(root: string, ref: string): Promise<string | null> {
  if (!ref || ref.startsWith('-')) return null
  const out = await quiet(git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]), '')
  return /^[0-9a-f]{40,64}$/.test(out.trim()) ? out.trim() : null
}

// Release-looking tags: v1.2.3, 1.2, release-…, …-live, prod-…; not backups or retired ones.
export const RELEASE_TAG = /(^|[/_-])v?\d+(\.\d+)+|release|live|prod/i
export const NOT_RELEASE_TAG = /retired|backup|stash|wip|tmp|temp|old|archive|draft|test/i

// The newest release tag that's part of HEAD's history.
export async function releaseTag(root: string): Promise<string | null> {
  const out = await quiet(git(root, ['tag', '--merged', 'HEAD', '--sort=-creatordate']), '')
  return (
    out
      .split(/\r?\n/)
      .map((t) => t.trim())
      .find((t) => t && RELEASE_TAG.test(t) && !NOT_RELEASE_TAG.test(t)) ?? null
  )
}

export async function mainRef(root: string): Promise<string | null> {
  for (const ref of ['origin/main', 'origin/master', 'main', 'master']) if (await commitOf(root, ref)) return ref
  return null
}

// Everything resolveBefore (src/shared/appStudioApps.ts) needs, as of now.
// refExists is synchronous there, so the one ref asked for is looked up first.
export async function beforeFacts(root: string, asked?: string): Promise<BeforeFacts> {
  const [head, tag, main, askedCommit] = await Promise.all([commitOf(root, 'HEAD'), releaseTag(root), mainRef(root), asked ? commitOf(root, asked) : Promise.resolve(null)])
  return { head, releaseTag: tag, mainRef: main, refExists: (ref) => ref === asked && !!askedCommit }
}

// ---- The app's folder as a git pathspec ----

// The app folder relative to the repository root ('.' for the root itself), forward slashes.
export function specOf(gitRootDir: string, appDir: string): string {
  const rel = path.relative(gitRootDir, appDir).split(path.sep).join('/')
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('The app’s folder isn’t inside its git repository.')
  return rel || '.'
}

// ---- Fingerprints (approval is per after-version) ----

function hashCommand(cwd: string, args: string[], hash: crypto.Hash, timeoutMs = 60_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.quotepath=off', ...args], { cwd, env: gitEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.stdout.on('data', (d: Buffer) => hash.update(d))
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`git ${args[0]} failed (${code})`))
    })
  })
}

// The working copy of the app's folder: HEAD, its uncommitted changes (the
// diff itself) and its new files (name, size, time). Any edit gives a new one.
export async function workingFingerprint(gitRootDir: string, spec: string): Promise<string> {
  const head = (await quiet(git(gitRootDir, ['rev-parse', 'HEAD']), '')).trim()
  const hash = crypto.createHash('sha256')
  hash.update(`head:${head}\n`)
  await hashCommand(gitRootDir, ['diff', 'HEAD', '--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--', spec], hash)
  const untracked = await quiet(git(gitRootDir, ['ls-files', '--others', '--exclude-standard', '-z', '--', spec]), '')
  for (const rel of untracked.split('\0').filter(Boolean).sort()) {
    try {
      const st = fs.statSync(path.join(gitRootDir, rel))
      hash.update(`new:${rel}:${st.size}:${Math.round(st.mtimeMs)}\n`)
    } catch {
      // gone meanwhile
    }
  }
  return `w:${hash.digest('hex').slice(0, 24)}`
}

export const refFingerprint = (commit: string) => `c:${commit.slice(0, 24)}`

// ---- What changed between before and after ----

export function parseCommitLog(raw: string): { subject: string; body: string }[] {
  return raw
    .split('\x1e')
    .map((chunk) => {
      const [subject = '', body = ''] = chunk.split('\x1f')
      return {
        subject: subject.trim(),
        body: body
          .split('\n')
          .filter((l) => !/^\s*(co-authored-by|signed-off-by|🤖|generated with)\b/i.test(l))
          .join('\n')
          .trim()
      }
    })
    .filter((c) => c.subject)
}

// `git diff --name-status` → files relative to the app folder.
export function parseNameStatus(raw: string, spec: string): { path: string; status: string }[] {
  const prefix = spec === '.' ? '' : `${spec}/`
  const out: { path: string; status: string }[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    const status = (parts[0] ?? '').charAt(0)
    const file = (parts[parts.length - 1] ?? '').replace(/\\/g, '/')
    if (!status || !file) continue
    out.push({ status, path: prefix && file.startsWith(prefix) ? file.slice(prefix.length) : file })
  }
  return out
}

// The facts for "What changed": commits from `base` to the after-version, the
// files changed in the app's folder (with new files when after is the working
// copy), the size of the change and a trimmed diff for the summary.
export async function changeFacts(o: { gitRootDir: string; spec: string; base: string; baseLabel: string; after: 'working' | string }): Promise<ChangeFacts> {
  const { gitRootDir: root, spec, base } = o
  const afterRef = o.after === 'working' ? 'HEAD' : o.after
  const range = `${base}..${afterRef}`
  const [log, count] = await Promise.all([
    quiet(git(root, ['log', '--no-merges', '-n40', LOG_FORMAT, range, '--', spec]), ''),
    quiet(git(root, ['rev-list', '--no-merges', '--count', range, '--', spec]), '0')
  ])
  const commits = parseCommitLog(log)
  const diffArgs = o.after === 'working' ? [base] : [base, o.after]
  const [names, stat, diff, untracked] = await Promise.all([
    quiet(git(root, ['diff', '--name-status', '--no-renames', ...diffArgs, '--', spec]), ''),
    quiet(git(root, ['diff', '--shortstat', ...diffArgs, '--', spec]), ''),
    quiet(git(root, ['diff', '--no-color', '--no-ext-diff', '-U2', ...diffArgs, '--', spec], { maxBytes: 200_000 }), ''),
    o.after === 'working' ? quiet(git(root, ['ls-files', '--others', '--exclude-standard', '--', spec]), '') : Promise.resolve('')
  ])
  const files = parseNameStatus(names, spec)
  for (const rel of untracked.split(/\r?\n/).filter(Boolean)) {
    const p = parseNameStatus(`?\t${rel}`, spec)[0]
    if (p && !files.some((f) => f.path === p.path)) files.push(p)
  }
  return {
    base: o.baseLabel,
    commits,
    moreCommits: Math.max(0, (parseInt(count, 10) || 0) - commits.length),
    files,
    diffStat: stat.trim(),
    diff: trimDiff(diff)
  }
}

// The diff for the summary: text hunks only, each file capped, binary and lock files left out.
export function trimDiff(diff: string, perFile = 2500, total = 30_000): string {
  const parts = diff.split(/^(?=diff --git )/m)
  const out: string[] = []
  let size = 0
  for (const part of parts) {
    if (!part.startsWith('diff --git')) continue
    if (/^Binary files /m.test(part) || /(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|\.min\.(js|css)|\.map)\b/.test(part.split('\n')[0])) continue
    const piece = part.length > perFile ? `${part.slice(0, perFile)}\n… (cut)\n` : part
    if (size + piece.length > total) break
    out.push(piece)
    size += piece.length
  }
  return out.join('')
}

// ---- Exporting a "before" tree ----

export function tarCommand(): string {
  if (isWindows) {
    // Windows' own bsdtar (Windows 10 1803+): Git for Windows' GNU tar reads "C:" as a remote host.
    const sys = path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'tar.exe')
    if (fs.existsSync(sys)) return sys
  }
  return 'tar'
}

export interface TreeMeta {
  commit: string
  gitRoot: string
  createdAt: number
  usedAt: number
  bytes: number
  links: string[] // junctions/symlinks made in the tree (removed as links before the tree is deleted)
  deps?: 'linked' | 'cached' | 'none'
}

const META = 'tree.json'

export function readTreeMeta(dir: string): TreeMeta | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, META), 'utf8'))
  } catch {
    return null
  }
}

export function writeTreeMeta(dir: string, meta: TreeMeta): void {
  fs.writeFileSync(path.join(dir, META), JSON.stringify(meta, null, 2))
}

// `git archive <commit> | tar -x` into <dir>/repo. Stops if it grows past maxBytes.
export async function exportTree(o: { gitRootDir: string; commit: string; dir: string; maxBytes?: number; signal?: AbortSignal }): Promise<{ repo: string; bytes: number }> {
  const repo = path.join(o.dir, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  const max = o.maxBytes ?? MAX_TREE_BYTES
  const bytes = await new Promise<number>((resolve, reject) => {
    const archive = spawn('git', ['archive', '--format=tar', o.commit], { cwd: o.gitRootDir, env: gitEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const tar = spawn(tarCommand(), ['-x', '-f', '-', '-C', repo], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] })
    let size = 0
    let failed: Error | null = null
    let err = ''
    let done = 0
    const fail = (e: Error) => {
      if (failed) return
      failed = e
      archive.kill()
      tar.kill()
    }
    const onAbort = () => fail(new Error('Cancelled.'))
    o.signal?.addEventListener('abort', onAbort, { once: true })
    archive.stdout.on('data', (d: Buffer) => {
      size += d.length
      if (size > max) fail(new Error(`That version is too big to preview (over ${Math.round(max / 1024 / 1024)} MB).`))
    })
    archive.stdout.pipe(tar.stdin)
    tar.stdin.on('error', () => {
      // tar stopped early; its exit code says why
    })
    archive.stderr.on('data', (d) => (err += d))
    tar.stderr.on('data', (d) => (err += d))
    archive.on('error', fail)
    tar.on('error', (e) => fail(new Error(`Couldn’t unpack it (tar): ${e.message}`)))
    const finish = (which: string) => (code: number | null) => {
      if (code !== 0 && !failed) fail(new Error(`${which} failed: ${err.trim().slice(0, 300) || `exit ${code}`}`))
      if (++done === 2) {
        o.signal?.removeEventListener('abort', onAbort)
        if (failed) reject(failed)
        else resolve(size)
      }
    }
    archive.on('close', finish('git archive'))
    tar.on('close', finish('tar'))
  })
  return { repo, bytes }
}

// ---- Building blocks (node_modules) for a tree ----

// What decides whether two folders need the same node_modules: the
// dependency lists in package.json and the lockfile.
export function depsSignature(appDir: string): string | null {
  let pkg: any
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'))
  } catch {
    return null
  }
  const hash = crypto.createHash('sha256')
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides', 'resolutions', 'workspaces']) {
    hash.update(`${key}:${JSON.stringify(sortKeys(pkg?.[key] ?? null))}\n`)
  }
  for (const lock of ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml']) {
    try {
      let text = fs.readFileSync(path.join(appDir, lock), 'utf8').replace(/\r\n/g, '\n')
      // The root package's own name/version don't change what gets installed.
      if (lock.endsWith('.json')) {
        try {
          const j = JSON.parse(text)
          delete j.name
          delete j.version
          if (j.packages?.['']) {
            delete j.packages[''].name
            delete j.packages[''].version
          }
          text = JSON.stringify(j)
        } catch {
          // hashed as text
        }
      }
      hash.update(`${lock}:${text}\n`)
    } catch {
      // no such lockfile
    }
  }
  return hash.digest('hex').slice(0, 24)
}

function sortKeys(v: unknown): unknown {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v
  return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]))
}

// A directory link: a junction on Windows (no admin rights needed), a symlink elsewhere.
export function linkDir(target: string, link: string): void {
  fs.mkdirSync(path.dirname(link), { recursive: true })
  fs.symlinkSync(target, link, isWindows ? 'junction' : 'dir')
}

// Remove a link itself (never what it points to). True if it was a link.
export function removeLink(link: string): boolean {
  let st: fs.Stats
  try {
    st = fs.lstatSync(link)
  } catch {
    return false
  }
  if (!st.isSymbolicLink()) return false
  try {
    fs.unlinkSync(link)
  } catch {
    fs.rmdirSync(link) // a junction on some Windows versions
  }
  return true
}

export interface DepsResult {
  how: 'linked' | 'cached' | 'none'
  nodeModules?: string // the real node_modules folder the tree uses
  links: string[]
}

// Give the tree's app folder its node_modules: a link to the project's own when
// the dependencies match, else a cached install (npm ci once per lockfile).
export async function provideDeps(o: {
  treeAppDir: string
  sourceAppDir: string
  cacheRoot: string // Evani.App's app data: app-studio/deps
  onLine?: (line: string) => void
  signal?: AbortSignal
}): Promise<DepsResult> {
  const link = path.join(o.treeAppDir, 'node_modules')
  const wanted = depsSignature(o.treeAppDir)
  if (!wanted) return { how: 'none', links: [] }
  const source = path.join(o.sourceAppDir, 'node_modules')
  if (wanted === depsSignature(o.sourceAppDir) && fs.existsSync(source)) {
    linkDir(source, link)
    return { how: 'linked', nodeModules: source, links: [link] }
  }
  const cache = path.join(o.cacheRoot, wanted)
  const ready = path.join(cache, '.vibedeck-installed')
  if (!fs.existsSync(ready)) {
    fs.rmSync(cache, { recursive: true, force: true })
    fs.mkdirSync(cache, { recursive: true })
    for (const f of ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', '.npmrc']) {
      const from = path.join(o.treeAppDir, f)
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(cache, f))
    }
    const patches = path.join(o.treeAppDir, 'patches')
    if (fs.existsSync(patches)) fs.cpSync(patches, path.join(cache, 'patches'), { recursive: true })
    const hasLock = fs.existsSync(path.join(cache, 'package-lock.json')) || fs.existsSync(path.join(cache, 'npm-shrinkwrap.json'))
    o.onLine?.(`Installing that version’s building blocks once (${hasLock ? 'npm ci' : 'npm install'}); later reviews reuse them…`)
    const r: RunResult = await runNpm(cache, [hasLock ? 'ci' : 'install', '--include=dev', '--no-audit', '--no-fund', '--loglevel=error'], {
      env: toolEnv({}, 'development'),
      onLine: (l) => l.trim() && o.onLine?.(l),
      signal: o.signal,
      timeoutMs: 15 * 60_000
    })
    if (r.code !== 0) {
      fs.rmSync(cache, { recursive: true, force: true })
      throw new Error(`Installing that version’s building blocks failed: ${r.output.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 300)}`)
    }
    fs.writeFileSync(ready, String(Date.now()))
  }
  linkDir(path.join(cache, 'node_modules'), link)
  return { how: 'cached', nodeModules: path.join(cache, 'node_modules'), links: [link] }
}

// ---- Cleaning up ----

// The size of a folder, not following links.
export function folderBytes(dir: string, limit = Number.MAX_SAFE_INTEGER): number {
  let total = 0
  const stack = [dir]
  while (stack.length && total < limit) {
    const d = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const full = path.join(d, e.name)
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) stack.push(full)
      else if (e.isFile()) {
        try {
          total += fs.statSync(full).size
        } catch {
          // gone
        }
      }
    }
  }
  return total
}

// Delete a tree: its links first (as links), then a check that no link is
// left inside, then the folder. Only folders that look like ours (tree.json) are touched.
export function removeTree(dir: string): void {
  const meta = readTreeMeta(dir)
  if (!meta && fs.existsSync(dir) && !fs.existsSync(path.join(dir, 'repo'))) throw new Error(`Not a review tree: ${dir}`)
  for (const link of meta?.links ?? []) removeLink(link)
  // Any other links (made by tools in the tree): removed as links too.
  const stack = [dir]
  while (stack.length) {
    const d = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const full = path.join(d, e.name)
      if (e.isSymbolicLink()) removeLink(full)
      else if (e.isDirectory()) {
        if (isJunction(full)) removeLink(full)
        else stack.push(full)
      }
    }
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
}

function isJunction(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}

// Keep the trees under the cap: the least recently used go first (never the ones in use).
export function pruneTrees(root: string, o: { maxBytes?: number; keep: Set<string> }): string[] {
  const max = o.maxBytes ?? MAX_TREES_BYTES
  let dirs: { dir: string; meta: TreeMeta | null }[]
  try {
    dirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => ({ dir: path.join(root, e.name), meta: readTreeMeta(path.join(root, e.name)) }))
  } catch {
    return []
  }
  const removed: string[] = []
  // Half-made trees (no tree.json) that aren't in use: gone.
  for (const d of dirs.filter((x) => !x.meta && !o.keep.has(x.dir))) {
    try {
      removeTree(d.dir)
      removed.push(d.dir)
    } catch {
      // left for next time
    }
  }
  const live = dirs.filter((x) => x.meta).sort((a, b) => a.meta!.usedAt - b.meta!.usedAt)
  let total = live.reduce((n, x) => n + (x.meta!.bytes || 0), 0)
  for (const d of live) {
    if (total <= max) break
    if (o.keep.has(d.dir)) continue
    try {
      removeTree(d.dir)
      removed.push(d.dir)
      total -= d.meta!.bytes || 0
    } catch {
      // left for next time
    }
  }
  return removed
}

// Without git (a plain folder): the files' names, sizes and times, so any edit gives a new one.
export function folderFingerprint(dir: string, maxFiles = 5000): string {
  const hash = crypto.createHash('sha256')
  const skip = new Set(['node_modules', '.git', 'dist', 'build', '.vite', '.next', '.astro', '.cache'])
  const files: string[] = []
  const walk = (d: string, rel: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (files.length >= maxFiles) return
      if (skip.has(e.name) || e.isSymbolicLink()) continue
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(d, e.name), r)
      else if (e.isFile()) {
        try {
          const st = fs.statSync(path.join(d, e.name))
          files.push(`${r}:${st.size}:${Math.round(st.mtimeMs)}`)
        } catch {
          // gone
        }
      }
    }
  }
  walk(dir, '')
  for (const f of files.sort()) hash.update(`${f}\n`)
  return `f:${hash.digest('hex').slice(0, 24)}`
}
