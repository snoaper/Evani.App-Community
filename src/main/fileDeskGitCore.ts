// Git and hashing for the shared file record (Stage 5b C0, docs/refactor/stage5b-file-coordination.md 2, 3.8, 8):
// a runner that never takes git's optional locks (so a look never holds up an agent's own git), the parsers for
// what the record reads (status, ls-files, raw diffs, hunks), and the content hash: git's blob id. For a
// repository with no line-ending or filter rules the blob id is worked out in-process from the bytes (exactly what
// git gives); where git converts files (core.autocrlf, .gitattributes text/eol/filter rules) git itself hashes them
// (`git hash-object --stdin-paths`, filters applied), so the record's hashes always equal git's. A plain folder
// uses SHA-256 of the bytes. Electron-free. Tests: tests/fileDesk.test.mjs.

import { createHash } from 'node:crypto'
import { offThreadExec } from './offThreadExecCore'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { interfacesOf, namesUsed } from '../shared/fileDesk'

export interface GitResult { code: number; stdout: string; stderr: string }
export type GitRunner = (cwd: string, args: string[], o?: { input?: string; timeoutMs?: number }) => Promise<GitResult>

// git with --no-optional-locks (a status never writes the index), quoting off, hidden window, bounded. Started from a
// worker thread (offThreadExecCore.ts): a helper step's git calls used to hold the main thread in CreateProcess. Paths
// past Windows' old 260-character limit are read (core.longpaths): without it a task copy moved aside before removal
// showed its deepest files as deleted and was put back (diskCopiesCore.ts runGit).
export function nodeGit(): GitRunner {
  return (cwd, args, o = {}) => offThreadExec('git', ['--no-optional-locks', '-c', 'core.quotePath=false', '-c', 'core.longpaths=true', ...args], { cwd, input: o.input, timeoutMs: o.timeoutMs ?? 30_000, maxBuffer: 256 * 1024 * 1024 })
}

// ---- Hashes ----

export function blobId(bytes: Buffer): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}
export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export interface DiskState { hash: string | null; stamp: string | null; deleted: boolean; mtimeMs: number; text: string | null }

// "size:mtime": unchanged files aren't hashed again (git's index does the same).
export const stampOf = (st: fs.Stats): string => `${st.size}:${Math.floor(st.mtimeMs)}`

export const TEXT_MAX = 2 * 1024 * 1024 // a file's text is kept for the interfaces only when it is this small
// Bigger files aren't read to hash in-process (a plain folder of videos or game assets): their size and time stand in
// for the hash, so any change to either counts as a change. Git still hashes its own big files (git hash-object streams).
export const BIG_FILE = 256 * 1024 * 1024
// The most file text one look holds in memory at once (crash reports 1d4a6c50 and 1853a107, 21 Nov 2026: the laptop's
// main process closed three times, each at the file record's look at a full-size worktree). A look used to keep the text
// of EVERY new or changed file it found (up to 2 MB each) all at once, and to read files of up to 256 MB whole, 32 at a
// time, to hash them, all in the main process, whose JavaScript memory is capped near 4 GB. Past this budget a file is
// still recorded (its hash), only without its text (no interface names, no kept copy for files_diff).
export const TEXT_BUDGET = 48 * 1024 * 1024
// Files bigger than this are hashed as a stream (64 KB at a time), never read whole: one look's reads in flight stay
// under CHUNK × STREAM_OVER, whatever the files hold.
export const STREAM_OVER = TEXT_MAX

// Text or binary: a NUL among a file's first BINARY_PROBE bytes means binary (git's own rule and size).
export const BINARY_PROBE = 8000
export const looksBinary = (bytes: Uint8Array): boolean => bytes.subarray(0, BINARY_PROBE).includes(0)
// Whether a file starts like text, from its first BINARY_PROBE bytes only.
export async function startsLikeText(abs: string): Promise<boolean> {
  const fh = await fs.promises.open(abs, 'r')
  try {
    const head = Buffer.alloc(BINARY_PROBE)
    const { bytesRead } = await fh.read(head, 0, BINARY_PROBE, 0)
    return !looksBinary(head.subarray(0, bytesRead))
  } finally {
    await fh.close()
  }
}

// A budget shared by the parts of one look that keep text (diskStates, then the record's own content copies).
export interface TextBudget { left: number }
export const textBudget = (bytes = TEXT_BUDGET): TextBudget => ({ left: bytes })
export function takeText(b: TextBudget | undefined, chars: number): boolean {
  if (!b) return true
  if (chars > b.left) {
    b.left = 0 // once spent, every later file of this look goes without its text (one rule, whatever the order)
    return false
  }
  b.left -= chars
  return true
}

// git's blob id or SHA-256 of a file, read as a stream: memory stays at one 64 KB piece whatever the size.
export function hashFileStream(abs: string, size: number, kind: 'blob' | 'sha256'): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = kind === 'blob' ? createHash('sha1').update(`blob ${size}\0`) : createHash('sha256')
    let read = 0
    const s = fs.createReadStream(abs, { highWaterMark: 64 * 1024 })
    s.on('data', (chunk) => { read += chunk.length; h.update(chunk) })
    s.on('error', reject)
    // A file that grew or shrank while it was read: its blob id would be wrong; it is looked at again next time.
    s.on('end', () => (read === size ? resolve(h.digest('hex')) : reject(new Error('the file changed while it was read'))))
  })
}

// The state of files on disk. `kind`: 'blob' (git, no conversion: in-process blob id), 'git' (git hashes them,
// filters applied), 'sha256' (a plain folder). A missing file is deleted; a folder or unreadable file is skipped.
// `known`: the record's stamp and hash (an unchanged stamp isn't hashed again); with `trust`, a known hash is taken as
// it is whatever the stamp (the import: git says the file is clean, so git's blob id is its hash). `lazy`: an unchanged
// stamp counts as unchanged even with no hash yet (a plain folder is hashed only once a file's stamp moves);
// `statOnly`: stamps only, nothing read (a plain folder's import). `budget`: the text this look may keep (TEXT_BUDGET).
export async function diskStates(root: string, rels: readonly string[], kind: 'blob' | 'git' | 'sha256', git: GitRunner, o: { known?: (rel: string) => { stamp: string | null; hash: string | null } | null; wantText?: (rel: string) => boolean; trust?: boolean; lazy?: boolean; statOnly?: boolean; budget?: TextBudget } = {}): Promise<Map<string, DiskState>> {
  const out = new Map<string, DiskState>()
  const toGit: string[] = []
  const CHUNK = 32
  const budget = o.budget ?? textBudget()
  for (let i = 0; i < rels.length; i += CHUNK) {
    await Promise.all(rels.slice(i, i + CHUNK).map(async (rel) => {
      const abs = path.join(root, rel)
      let st: fs.Stats
      try {
        st = await fs.promises.stat(abs)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR') out.set(rel, { hash: null, stamp: null, deleted: true, mtimeMs: 0, text: null })
        return
      }
      if (!st.isFile()) return
      const stamp = stampOf(st)
      const known = o.known?.(rel)
      const wantText = o.wantText?.(rel) ?? false
      if (known && !wantText && ((known.hash && (known.stamp === stamp || o.trust)) || (o.lazy && known.stamp === stamp))) {
        out.set(rel, { hash: known.hash, stamp, deleted: false, mtimeMs: st.mtimeMs, text: null })
        return
      }
      if (o.statOnly) {
        out.set(rel, { hash: null, stamp, deleted: false, mtimeMs: st.mtimeMs, text: null })
        return
      }
      if (kind !== 'git' && st.size > BIG_FILE) {
        out.set(rel, { hash: `size:${st.size}:${Math.floor(st.mtimeMs)}`, stamp, deleted: false, mtimeMs: st.mtimeMs, text: null })
        return
      }
      if (kind === 'git') {
        toGit.push(rel)
        let text: string | null = null
        // Only a text file's text, as below. The laptop's crash loop (21 Nov 2026): core.autocrlf is on there, so every
        // repository took this path, and a look at a scratch copy with a Rust build (10,074 binary files of up to 2 MB)
        // read each one as UTF-8: about twice its size in replacement characters, 5 GB, past the 4.2 GB limit. With the
        // budget, those binaries still spent all of it, and the copy's 4,814 text files went without their text.
        if (wantText && st.size <= TEXT_MAX && budget.left > 0) try {
          if ((await startsLikeText(abs)) && takeText(budget, st.size)) text = await fs.promises.readFile(abs, 'utf8')
        } catch { /* gone again */ }
        out.set(rel, { hash: null, stamp, deleted: false, mtimeMs: st.mtimeMs, text })
        return
      }
      if (st.size > STREAM_OVER) {
        // Too big for its text to be kept anyway: hashed as a stream, never held whole.
        let hash: string
        try {
          hash = await hashFileStream(abs, st.size, kind === 'blob' ? 'blob' : 'sha256')
        } catch {
          return
        }
        out.set(rel, { hash, stamp, deleted: false, mtimeMs: st.mtimeMs, text: null })
        return
      }
      let bytes: Buffer
      try {
        bytes = await fs.promises.readFile(abs)
      } catch {
        return
      }
      const text = wantText && bytes.length <= TEXT_MAX && !looksBinary(bytes) && takeText(budget, bytes.length) ? bytes.toString('utf8') : null
      out.set(rel, { hash: kind === 'blob' ? blobId(bytes) : sha256(bytes), stamp, deleted: false, mtimeMs: st.mtimeMs, text })
    }))
  }
  if (toGit.length) {
    const safe = toGit.filter((r) => !/[\r\n]/.test(r))
    const r = await git(root, ['hash-object', '--stdin-paths'], { input: safe.join('\n') + '\n' })
    const hashes = r.code === 0 ? r.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : []
    safe.forEach((rel, i) => {
      const s = out.get(rel)
      if (s && hashes[i]) s.hash = hashes[i]
      else out.delete(rel) // couldn't hash it now: looked at again next time
    })
  }
  return out
}

// ---- Parsers ----

export interface StatusEntry { path: string; x: string; y: string; untracked: boolean; from?: string }

// `git status --porcelain=v2 -z --untracked-files=all`.
export function parseStatus(out: string): StatusEntry[] {
  const parts = out.split('\0')
  const list: StatusEntry[] = []
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (!p) continue
    const kind = p[0]
    if (kind === '?') list.push({ path: p.slice(2), x: '?', y: '?', untracked: true })
    else if (kind === '1') {
      const f = p.split(' ')
      list.push({ path: f.slice(8).join(' '), x: f[1][0], y: f[1][1], untracked: false })
    } else if (kind === '2') {
      const f = p.split(' ')
      list.push({ path: f.slice(9).join(' '), x: f[1][0], y: f[1][1], untracked: false, from: parts[++i] })
    } else if (kind === 'u') {
      const f = p.split(' ')
      list.push({ path: f.slice(10).join(' '), x: f[1][0], y: f[1][1], untracked: false })
    }
  }
  return list
}

// `git ls-files -s -z` (or `git ls-tree -r -z <commit>`): path → blob id.
export function parseLsFiles(out: string): Map<string, string> {
  const m = new Map<string, string>()
  for (const rec of out.split('\0')) {
    if (!rec) continue
    const tab = rec.indexOf('\t')
    if (tab < 0) continue
    const head = rec.slice(0, tab).split(' ')
    const rel = rec.slice(tab + 1)
    // ls-tree: "<mode> <type> <object>" (blobs only; trees and submodules skipped);
    // ls-files -s: "<mode> <object> <stage>" (stage 0 only; a submodule's 160000 skipped)
    if (head[1] === 'blob' || head[1] === 'tree' || head[1] === 'commit') {
      if (head[1] === 'blob' && head[2]) m.set(rel, head[2])
    } else if (head[2] === '0' && head[0] !== '160000' && head[1]) m.set(rel, head[1])
  }
  return m
}

export interface RawChange { path: string; oldBlob: string | null; newBlob: string | null; status: string }
const ZERO = /^0+$/
// `git diff-tree -r -z --raw --no-renames` output.
export function parseRaw(out: string): RawChange[] {
  const parts = out.split('\0')
  const list: RawChange[] = []
  for (let i = 0; i < parts.length; i++) {
    const meta = parts[i]
    if (!meta.startsWith(':')) continue
    const f = meta.slice(1).split(' ')
    const rel = parts[++i]
    if (rel === undefined) break
    const oldBlob = f[2] && !ZERO.test(f[2]) ? f[2] : null
    const newBlob = f[3] && !ZERO.test(f[3]) ? f[3] : null
    list.push({ path: rel, oldBlob, newBlob, status: f[4] ?? 'M' })
  }
  return list
}

export interface HunkFacts { interfaces: string[]; added: number; removed: number; words?: string[] }
// A unified diff of several files (`git diff -U0`, `git show -U0`): per file, the names its hunks touch and its line counts.
export function splitDiff(out: string): Map<string, HunkFacts> {
  const by = new Map<string, string[]>()
  let current: string | null = null
  let oldName: string | null = null
  for (const line of out.split('\n')) {
    if (line.startsWith('diff --git ')) { current = null; oldName = null; continue }
    if (line.startsWith('--- ')) { oldName = line.slice(4).replace(/^a\//, ''); continue }
    if (line.startsWith('+++ ')) {
      const n = line.slice(4)
      current = n === '/dev/null' ? (oldName && oldName !== '/dev/null' ? oldName : null) : n.replace(/^b\//, '')
      if (current && !by.has(current)) by.set(current, [])
      continue
    }
    if (current) by.get(current)!.push(line)
  }
  const out2 = new Map<string, HunkFacts>()
  for (const [rel, lines] of by) {
    let added = 0
    let removed = 0
    for (const l of lines) {
      if (l.startsWith('+')) added++
      else if (l.startsWith('-')) removed++
    }
    // words: the names its changed lines use (C1's "you use it", a plain word match; kept in memory only, never saved)
    const changed = lines.filter((l) => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---'))
    out2.set(rel, { interfaces: interfacesOf(lines.join('\n')), added, removed, words: namesUsed(changed.join('\n'), 100) })
  }
  return out2
}

// ---- One change's diff without starting git (when git's answer can't differ) ----

// git's lines ("records"): each with its own "\n"; a last line without one is a record of its own.
function records(text: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < text.length) {
    const j = text.indexOf('\n', i)
    if (j < 0) { out.push(text.slice(i)); break }
    out.push(text.slice(i, j + 1))
    i = j + 1
  }
  return out
}

// git's default hunk-header function line (xdiff's def_ff, used when no diff driver names one, as in `git diff
// --no-index a b`): a line starting with a letter, `_` or `$`, cut to 80 bytes, trailing whitespace dropped.
function defaultFuncName(rec: string): string | null {
  if (!/^[A-Za-z_$]/.test(rec)) return null
  let bytes = Buffer.from(rec, 'utf8')
  if (bytes.length > 80) bytes = bytes.subarray(0, 80)
  let len = bytes.length
  while (len > 0 && [0x20, 0x09, 0x0a, 0x0b, 0x0c, 0x0d].includes(bytes[len - 1])) len--
  return bytes.subarray(0, len).toString('utf8')
}

/**
 * The text `git diff --no-index --no-color --no-ext-diff -U0 -- a b` prints for one file's change, worked out here,
 * or null when git's answer could differ from this simple one and git must be asked (the file desk's ownFacts).
 * Exact only for a change that is ONE block: after the lines both versions share at the start and the end, the old
 * block and the new block have no line in common (so every diff algorithm marks all of them, as one hunk), neither
 * block can slide along equal neighbouring lines (git's indent heuristic would choose where), no carriage return (a
 * global core.autocrlf could convert one side), and nothing that looks binary. '' when the versions are the same.
 * Each `git` costs 0.3-10 s on a busy Windows PC; one per edit held the file desk's look for minutes on 10,000 files.
 * Checked against git's own output on hundreds of random pairs (tests/fileDeskQuickDiff.test.mjs).
 */
export function quickDiff(before: string, after: string): string | null {
  if (before === after) return ''
  if (before.includes('\r') || after.includes('\r')) return null
  if (before.slice(0, BINARY_PROBE).includes('\0') || after.slice(0, BINARY_PROBE).includes('\0')) return null
  const a = records(before)
  const b = records(after)
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let s = 0
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const oldMid = a.slice(p, a.length - s)
  const newMid = b.slice(p, b.length - s)
  const oldSet = new Set(oldMid)
  if (newMid.some((r) => oldSet.has(r))) return null
  // Neither block can move: git slides a block up while the line before it equals its last line, down while the line
  // after it equals its first.
  const slides = (x: string[], mid: string[], start: number): boolean => mid.length > 0 && ((start > 0 && x[start - 1] === mid[mid.length - 1]) || (start + mid.length < x.length && x[start + mid.length] === mid[0]))
  if (slides(a, oldMid, p) || slides(b, newMid, p)) return null
  let func = ''
  for (let l = p - 1; l >= 0; l--) {
    const f = defaultFuncName(a[l])
    if (f !== null) { func = f; break }
  }
  const range = (start: number, n: number): string => (n === 1 ? `${start + 1}` : `${n === 0 ? start : start + 1},${n}`)
  const out = ['--- a/a', '+++ b/b', `@@ -${range(p, oldMid.length)} +${range(p, newMid.length)} @@${func ? ` ${func}` : ''}`]
  const line = (sign: string, r: string): void => {
    if (r.endsWith('\n')) out.push(sign + r.slice(0, -1))
    else out.push(sign + r, '\\ No newline at end of file')
  }
  for (const r of oldMid) line('-', r)
  for (const r of newMid) line('+', r)
  return out.join('\n') + '\n'
}

// git's stored copy of a blob read straight from its loose object file (no git started), or null when it isn't stored
// loose here (packed, in an alternate, unreadable): the caller asks `git cat-file` then. A loose object is named by its
// own hash, so what is found there is that blob; its header is checked as well.
export async function looseBlob(root: string, hash: string): Promise<Buffer | null> {
  if (!/^[0-9a-f]{40}$/.test(hash)) return null
  try {
    const objects = objectsDir(root)
    if (!objects) return null
    const raw = zlib.inflateSync(await fs.promises.readFile(path.join(objects, hash.slice(0, 2), hash.slice(2))))
    const nul = raw.indexOf(0)
    const head = nul > 0 ? raw.subarray(0, nul).toString('latin1') : ''
    const m = /^blob (\d+)$/.exec(head)
    if (!m || Number(m[1]) !== raw.length - nul - 1) return null
    return raw.subarray(nul + 1)
  } catch {
    return null
  }
}
const objectsDirs = new Map<string, string | null>()
// `<git common dir>/objects` of a working folder: its `.git` folder, or a worktree's `.git` file ("gitdir: …") and that
// folder's `commondir`.
function objectsDir(root: string): string | null {
  if (objectsDirs.has(root)) return objectsDirs.get(root)!
  let out: string | null = null
  try {
    const dotGit = path.join(root, '.git')
    const st = fs.statSync(dotGit)
    let gitDir: string | null = null
    if (st.isDirectory()) gitDir = dotGit
    else {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'))
      if (m) gitDir = path.resolve(root, m[1])
    }
    if (gitDir) {
      let common = gitDir
      try { common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()) } catch { /* not a worktree */ }
      out = path.join(common, 'objects')
    }
  } catch { out = null }
  if (objectsDirs.size > 200) objectsDirs.clear()
  objectsDirs.set(root, out)
  return out
}

// Repositories where git converts files on the way in hash through git itself.
export async function gitConverts(root: string, git: GitRunner): Promise<boolean> {
  const a = await git(root, ['config', '--get', 'core.autocrlf'])
  const v = a.stdout.trim().toLowerCase()
  if (v === 'true' || v === 'input') return true
  const files = await git(root, ['ls-files', '-z', '--', '.gitattributes', '*/.gitattributes'])
  const list = files.stdout.split('\0').filter(Boolean)
  const gd = await git(root, ['rev-parse', '--git-common-dir'])
  const info = gd.code === 0 ? path.resolve(root, gd.stdout.trim(), 'info', 'attributes') : null
  for (const f of [...list.map((r) => path.join(root, r)), ...(info ? [info] : [])]) {
    try {
      const t = fs.readFileSync(f, 'utf8')
      if (/(^|\s)(-?text|eol=|filter=|ident|working-tree-encoding=)/m.test(t.replace(/#.*$/gm, ''))) return true
    } catch { /* not there */ }
  }
  return false
}
