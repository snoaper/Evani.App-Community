// Which files a card asks you to look at ("What to check", src/shared/cardFiles.ts),
// and the path guard for opening them. No Electron here, so the tests run it in
// Node against real folders (tests/cardFiles.test.mjs).
//
// Chosen in this order:
//   1. files the report or the card names (by path, or by name in a folder it names),
//      that are something to look at or listen to (video, audio, pictures, models,
//      web pages, PDFs, documents)
//   2. the same kinds of file the thread made or changed: its Write/Edit calls and
//      shell commands that write, plus media files its commands name that changed
//      while it ran (renders and exports are often made by a script, and are often
//      gitignored: git isn't asked, the files themselves are)
//   3. notes, subtitles and logs the report names
//   4. only when there's nothing else: code or config the report names
// Only files that exist, inside the project folder (no "..", no links out of it),
// outside .git and node_modules.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {
  CARD_FILES_KEPT,
  CARD_FILES_SHOWN,
  KIND_ORDER,
  canOpenFile,
  cardFileKind,
  commonFolder,
  extOfName,
  isPrimaryKind,
  type CardFile,
  type CardFiles
} from '../shared/cardFiles'
import { ASSET_KINDS } from '../shared/viewer'
import { GuardError, checkPlainRel } from './assetGuard'
import { fromGitBash, inside, pathKey as keyOf, realInside } from './projectFilesCore'

export interface PathAt {
  path: string // full path
  time: number // when (ms), 0 if unknown
}

const SKIPPED_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.next', '.cache'])
const MAX_TOKENS = 400

const caseless = process.platform === 'win32' || process.platform === 'darwin'
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// The path relative to the project folder (forward slashes), or null if it's
// outside it, the folder itself, or in .git / node_modules and the like.
export function relInside(root: string, full: string): string | null {
  const rel = path.relative(path.resolve(root), path.resolve(full))
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  const parts = rel.split(path.sep)
  if (parts.some((p) => SKIPPED_DIRS.has(p.toLowerCase()))) return null
  return parts.join('/')
}

// ---- What the words name ----

// The text with the project folder written as "." (it often has spaces in it,
// "C:\VibeArea\Mia Asong\output", which would break the path apart).
function withRootShort(text: string, root: string): string {
  const r = path.resolve(root)
  const forms = new Set([r, r.split(path.sep).join('/'), r.split(path.sep).join('\\')])
  const m = r.match(/^([A-Za-z]):[\\/](.*)$/)
  if (m) forms.add(`/${m[1].toLowerCase()}/${m[2].split(/[\\/]/).join('/')}`)
  let out = text
  // Only the folder itself: "C:\Work\Game-copy" next to "C:\Work\Game" is another folder.
  for (const f of [...forms].sort((a, b) => b.length - a.length)) out = out.replace(new RegExp(`${escapeRe(f)}(?![\\w-]|\\.[\\w-])`, caseless ? 'gi' : 'g'), '.')
  return out
}

const TRAIL = /[.,;:!?*_)\]}'"’”»…]+$/
const LEAD = /^[(*_\['"‘“«]+/

// Path-like words in the text, in order: anything with a file extension, or a
// slash (a folder). Not web addresses. `code spans` and "quoted names" may have spaces.
export function namedPaths(text: string | undefined, root: string): string[] {
  if (!text) return []
  const t = withRootShort(String(text), root)
  const out: string[] = []
  const add = (raw: string) => {
    let w = raw.trim().replace(LEAD, '').replace(TRAIL, '').replace(LEAD, '')
    if (!w || /:\/\//.test(w) || w.length > 260) return
    w = fromGitBash(w)
    const looksLikeFile = /\.[A-Za-z0-9]{1,8}$/.test(w) && !/^\d+(\.\d+)+$/.test(w)
    if (looksLikeFile || /[\\/]/.test(w)) out.push(w)
  }
  // `code` and "quoted" spans first, whole (they may have spaces).
  for (const m of t.matchAll(/`([^`\n]+)`|"([^"\n]{1,200})"/g)) add(m[1] ?? m[2])
  for (const word of t.replace(/`[^`\n]+`/g, ' ').split(/[\s<>|`]+/)) {
    if (out.length >= MAX_TOKENS) break
    add(word.replace(/^"|"$/g, ''))
  }
  return out
}

// ---- What its commands name ----

const tokens = (segment: string) => [...segment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3])

// Media and documents named in a shell command (inputs or outputs: which ones
// changed while the thread ran is checked later), followed through `cd`.
export function commandPaths(command: string, startCwd: string): string[] {
  const out = new Set<string>()
  let cwd = startCwd
  let heredoc: string | null = null
  for (const line of String(command || '').split(/\r?\n/)) {
    if (heredoc !== null) {
      if (line.trim() === heredoc) heredoc = null
      continue
    }
    const start = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/)
    for (const segment of line.split(/&&|\|\||;|\|/)) {
      const words = tokens(segment)
      if (!words.length) continue
      const verb = words[0].toLowerCase()
      if (verb === 'cd' || verb === 'set-location' || verb === 'pushd') {
        const target = words.slice(1).find((a) => !a.startsWith('-'))
        if (target && !/[$*?]/.test(target)) cwd = path.resolve(cwd, fromGitBash(target))
        continue
      }
      for (const raw of words) {
        // --out=file.mp4, -o file.mp4, >file.mp4
        const w = raw.replace(/^-{1,2}[A-Za-z][\w-]*=/, '').replace(/^\d?>>?/, '')
        if (!w || /[$*?{}<>|`]/.test(w) || /:\/\//.test(w)) continue
        if (!isPrimaryKind(cardFileKind(w))) continue
        out.add(path.resolve(cwd, fromGitBash(w)))
      }
    }
    if (start) heredoc = start[1]
  }
  return [...out]
}

// Every media file or document a worker's commands (and Write calls) name.
export function toolNamedPaths(tools: { name: string; input: string; time: number; isError?: boolean }[], cwd: string): PathAt[] {
  const out: PathAt[] = []
  for (const t of tools) {
    if (t.name !== 'Bash' && t.name !== 'PowerShell' && t.name !== 'Write') continue
    let input: any
    try {
      input = JSON.parse(t.input)
    } catch {
      continue
    }
    if (t.name === 'Write') {
      if (typeof input?.file_path === 'string' && !t.isError) out.push({ path: path.resolve(cwd, input.file_path), time: t.time })
    } else if (typeof input?.command === 'string') {
      for (const p of commandPaths(input.command, cwd)) out.push({ path: p, time: t.time })
    }
  }
  return out
}

// ---- Choosing ----

export interface GatherInput {
  root: string // the project folder
  // The card's words and the agent's (report, question, context), in order of weight.
  texts: (string | undefined)[]
  writes?: PathAt[] // files the thread wrote (Write/Edit, shell writes)
  named?: PathAt[] // media its commands name: count when changed at or after `since`
  since?: number // when the thread started (ms)
  // Files the thread made count, not only the ones the words name (off: only named ones).
  attribution?: boolean
  // Code or config the words name, when there's nothing else (ready cards).
  codeFallback?: boolean
  probe?: (full: string) => Promise<number | undefined> // a media file's length (seconds)
  ignored?: (rels: string[]) => Promise<Set<string>> // which are gitignored (the Viewer doesn't list those)
}

interface Candidate {
  rel: string
  full: string
  size: number
  mtimeMs: number
  mention?: number // the order it's named in
  made?: boolean // the thread made or changed it
}

type Stat = { isFile: boolean; isDir: boolean; size: number; mtimeMs: number } | null
async function statOf(full: string): Promise<Stat> {
  const st = await fs.promises.stat(full).catch(() => null)
  return st ? { isFile: st.isFile(), isDir: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs } : null
}

const MTIME_SLACK = 5000

// Keep the first few of each name: "song.mp3" then its "song.wav" twin later.
const AUDIO_PREF = ['mp3', 'm4a', 'ogg', 'opus', 'flac', 'wav']
const VIDEO_PREF = ['mp4', 'webm', 'mov', 'mkv']
const extRank = (rel: string) => {
  const e = extOfName(rel)
  const i = Math.max(AUDIO_PREF.indexOf(e), VIDEO_PREF.indexOf(e))
  return i < 0 ? 0 : i
}
const stemOf = (rel: string) => rel.toLowerCase().replace(/\.[^./]+$/, '')

export async function gatherCardFiles(input: GatherInput): Promise<CardFiles | null> {
  const root = path.resolve(input.root)
  const found = new Map<string, Candidate>()
  const stats = new Map<string, Stat>()
  const statCached = async (full: string) => {
    const k = keyOf(full)
    if (!stats.has(k)) stats.set(k, await statOf(full))
    return stats.get(k)!
  }

  const add = async (full: string, how: { mention?: number; made?: boolean }) => {
    const rel = relInside(root, full)
    if (!rel) return false
    const st = await statCached(path.join(root, ...rel.split('/')))
    if (!st?.isFile) return false
    const k = keyOf(rel)
    const c = found.get(k) ?? { rel, full: path.join(root, ...rel.split('/')), size: st.size, mtimeMs: st.mtimeMs }
    if (how.mention !== undefined && c.mention === undefined) c.mention = how.mention
    if (how.made) c.made = true
    found.set(k, c)
    return true
  }

  // What the thread made: the files it wrote, and media its commands name that changed since it started.
  const made: PathAt[] = []
  if (input.attribution !== false) {
    for (const w of input.writes ?? []) made.push(w)
    for (const n of input.named ?? []) {
      const st = await statCached(n.path)
      if (st?.isFile && (!input.since || st.mtimeMs >= input.since - MTIME_SLACK)) made.push(n)
    }
  }
  const madeByName = new Map<string, string[]>()
  for (const m of made) {
    const name = keyOf(path.basename(m.path))
    madeByName.set(name, [...(madeByName.get(name) ?? []), m.path])
  }

  // What the words name: folders first (bare names are looked for in them), then files.
  const words = input.texts.flatMap((t) => namedPaths(t, root))
  const dirs: string[] = []
  for (const w of words) {
    const full = path.resolve(root, w)
    if (!relInside(root, full) && keyOf(full) !== keyOf(root)) continue
    const st = await statCached(full)
    if (st?.isDir && !dirs.some((d) => keyOf(d) === keyOf(full))) dirs.push(full)
  }
  let order = 0
  for (const w of words) {
    if (!/\.[A-Za-z0-9]{1,8}$/.test(w)) continue
    const tries = path.isAbsolute(w) ? [w] : [path.resolve(root, w), ...dirs.map((d) => path.resolve(d, w))]
    let ok = false
    for (const full of tries) if (!ok) ok = await add(full, { mention: order })
    // A bare name: a file of that name the thread made.
    if (!ok && !/[\\/]/.test(w)) for (const full of madeByName.get(keyOf(w)) ?? []) if (!ok) ok = await add(full, { mention: order })
    if (ok) order++
  }
  for (const m of made) await add(m.path, { made: true })

  // Tiers (see the top), then kind, then the order named (or newest first).
  const all = [...found.values()]
  const tierOf = (c: Candidate): number => {
    const kind = cardFileKind(c.rel)
    if (isPrimaryKind(kind)) return c.mention !== undefined ? 0 : 1
    if (kind === 'text' && c.mention !== undefined) return 2
    return c.mention !== undefined ? 3 : 4
  }
  let picked = all.filter((c) => tierOf(c) <= 2)
  if (!picked.length && input.codeFallback) picked = all.filter((c) => tierOf(c) === 3)
  if (!picked.length) return null
  const tiers = new Map(picked.map((c) => [c, tierOf(c)]))
  // Files it made but didn't name: those in a folder the words name come first, then
  // those in the folder where most of them are (its output folder, not a working one).
  const dirOf = (rel: string) => keyOf(rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')
  const namedDirs = new Set(dirs.map((d) => keyOf(relInside(root, d) ?? '')))
  const perDir = new Map<string, number>()
  for (const c of picked) if (tiers.get(c) === 1) perDir.set(dirOf(c.rel), (perDir.get(dirOf(c.rel)) ?? 0) + 1)
  const counts = [...perDir].sort((a, b) => b[1] - a[1])
  const busiest = counts.length > 1 && counts[0][1] > counts[1][1] ? counts[0][0] : undefined
  const folderRank = (c: Candidate) => (tiers.get(c) !== 1 ? 0 : namedDirs.has(dirOf(c.rel)) ? 0 : dirOf(c.rel) === busiest ? 1 : 2)
  // The first of each name (song.mp3 / song.wav), by where it's named or how new it is.
  const firstAt = new Map<string, number>()
  const place = (c: Candidate) => (c.mention !== undefined ? c.mention : 1e6 - c.mtimeMs / 1e7)
  for (const c of picked) {
    const k = `${tiers.get(c)}:${stemOf(c.rel)}`
    firstAt.set(k, Math.min(firstAt.get(k) ?? Infinity, place(c)))
  }
  picked.sort(
    (a, b) =>
      tiers.get(a)! - tiers.get(b)! ||
      folderRank(a) - folderRank(b) ||
      KIND_ORDER.indexOf(cardFileKind(a.rel)) - KIND_ORDER.indexOf(cardFileKind(b.rel)) ||
      firstAt.get(`${tiers.get(a)}:${stemOf(a.rel)}`)! - firstAt.get(`${tiers.get(b)}:${stemOf(b.rel)}`)! ||
      extRank(a.rel) - extRank(b.rel) ||
      place(a) - place(b)
  )
  // Twins (the same name in another format) after the rest of their tier.
  const seen = new Set<string>()
  const firsts: Candidate[] = []
  const twins: Candidate[] = []
  let tier = -1
  const ordered: Candidate[] = []
  const flush = () => {
    ordered.push(...firsts, ...twins)
    firsts.length = 0
    twins.length = 0
  }
  for (const c of picked) {
    if (tiers.get(c) !== tier) {
      flush()
      tier = tiers.get(c)!
    }
    const k = `${tier}:${stemOf(c.rel)}`
    ;(seen.has(k) ? twins : firsts).push(c)
    seen.add(k)
  }
  flush()
  const kept = ordered.slice(0, CARD_FILES_KEPT)

  // Pictures and models open in the Viewer tab, which lists what isn't gitignored.
  const viewable = kept.filter((c) => ASSET_KINDS[extOfName(c.rel)] && extOfName(c.rel) !== 'blend').map((c) => c.rel)
  const ignored = viewable.length && input.ignored ? await input.ignored(viewable).catch(() => new Set<string>()) : new Set<string>()
  const files: CardFile[] = await Promise.all(
    kept.map(async (c, i) => {
      const kind = cardFileKind(c.rel)
      const slash = c.rel.lastIndexOf('/')
      const f: CardFile = {
        path: c.rel,
        name: c.rel.slice(slash + 1),
        folder: slash < 0 ? '' : c.rel.slice(0, slash),
        kind,
        size: c.size
      }
      if (c.mention !== undefined) f.mentioned = true
      if (viewable.includes(c.rel) && !ignored.has(c.rel)) f.viewer = true
      if ((kind === 'audio' || kind === 'video') && input.probe && i < CARD_FILES_SHOWN * 2) {
        const d = await input.probe(c.full).catch(() => undefined)
        if (d && Number.isFinite(d) && d > 0) f.duration = Math.round(d * 10) / 10
      }
      return f
    })
  )
  return { files, folder: commonFolder(files.slice(0, CARD_FILES_SHOWN).map((f) => f.path)) }
}

// ---- Opening them (the IPC side checks with these) ----

// A relative path from the window to the real file or folder it names inside the
// project, or a GuardError: no "..", drive letters, device names or .git, no link
// that leads out of the folder, and the right type.
export async function resolveCardTarget(root: string, rel: string, want: 'file' | 'dir'): Promise<string> {
  const clean = checkPlainRel(String(rel ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
  if (want === 'file' && !clean) throw new GuardError('No file named', 400)
  const base = path.resolve(root)
  const full = clean ? path.resolve(base, ...clean.split('/')) : base
  if (!inside(base, full, true)) throw new GuardError('Outside the project', 403)
  const where = await realInside(base, full, true)
  if (!where.ok) throw new GuardError(where.why === 'missing' ? 'Not found' : 'Outside the project', where.why === 'missing' ? 404 : 403)
  const { real } = where
  const st = await fs.promises.stat(real).catch(() => null)
  if (!st || (want === 'file' ? !st.isFile() : !st.isDirectory())) throw new GuardError('Not found', 404)
  return real
}

// Opened with the system's default app only if it's a document or media file.
export async function resolveOpenable(root: string, rel: string): Promise<string> {
  const full = await resolveCardTarget(root, rel, 'file')
  if (!canOpenFile(full)) throw new GuardError('This kind of file is only shown in its folder, never opened', 403)
  return full
}

// ---- Measuring and git (best effort) ----

let ffprobeMissing = false
const durations = new Map<string, number | null>()

// A media file's length with ffprobe, if it's installed (cached by file, size and time).
export async function probeDuration(full: string): Promise<number | undefined> {
  if (ffprobeMissing) return undefined
  const st = await fs.promises.stat(full).catch(() => null)
  if (!st) return undefined
  const key = `${full}\n${st.size}\n${st.mtimeMs}`
  if (durations.has(key)) return durations.get(key) ?? undefined
  const seconds = await new Promise<number | null>((resolve) => {
    let out = ''
    let done = false
    const finish = (v: number | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(v)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', full], { windowsHide: true })
    } catch {
      ffprobeMissing = true
      return finish(null)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(null)
    }, 4000)
    child.stdout?.on('data', (d) => (out += d))
    child.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') ffprobeMissing = true
      finish(null)
    })
    child.on('close', () => {
      const n = parseFloat(out.trim())
      finish(Number.isFinite(n) && n > 0 ? n : null)
    })
  })
  durations.set(key, seconds)
  if (durations.size > 2000) durations.delete(durations.keys().next().value!)
  return seconds ?? undefined
}

// Which of these (relative) paths git ignores. None if it isn't a repository.
export function gitIgnored(root: string, rels: string[]): Promise<Set<string>> {
  return new Promise((resolve) => {
    if (!rels.length) return resolve(new Set())
    let out = ''
    const child = spawn('git', ['check-ignore', '--stdin', '-z'], { cwd: root, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
    const timer = setTimeout(() => child.kill(), 5000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d) => (out += d))
    child.on('error', () => resolve(new Set()))
    child.on('close', () => {
      clearTimeout(timer)
      resolve(new Set(out.split('\0').filter(Boolean).map((p) => p.replace(/\\/g, '/'))))
    })
    // git can exit before reading it all (not a repository): a broken pipe is no crash.
    child.stdin.on('error', () => {})
    child.stdin.end(rels.join('\0') + '\0')
  })
}
