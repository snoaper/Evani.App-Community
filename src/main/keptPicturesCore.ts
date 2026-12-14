// Files a helper showed in the chat, kept with the conversation. First pictures (owner, 2026-11-02: "it's not good that
// these don't open and have already been removed when they were added here"), then every file chip: pages, notes,
// documents and videos (owner, 2026-11-03: "I keep coming across things that I'm told that I can open, and then when I
// try to open, they either don't work, or the file isn't there anymore. And I would suspect that that file should stay
// there for at least 24 hours."), then every picture as it appears in a helper's thread (the Evani Bible, REPO-17).
//
// The "Handed out a task" row lists the files a helper made (artifactsControl.ts reads them from its saved transcript).
// A helper often makes them in its own temporary copy of the project (a git worktree beside it) or a scratch folder, and
// tidies those away once its work is merged, so a button that only points at the file goes dead. So Evani.App keeps a
// COPY of each in its own data folder (never a project folder), one folder per helper thread:
//
//   <userData>/thread-pictures/<projectId>/<workerId>/      (the folder kept its first name: old copies stay found)
//     <10 hex of the original path>-<file name>             a chip's picture, note, document or video (by its path)
//     <10 hex>-<file name>.page/<...>/<page>.html           a web page with the styles, code, pictures and data it
//                                                           loads (its own folder's web files, and what it names)
//     <10 hex>.json                                         what is known of it: where it came from, when it was kept
//                                                           and last shown, or why there is no copy
//     c/<32 hex of its bytes>.<ext>                         a picture captured the moment a transcript entry named it
//                                                           (capturePicture): stored by content, so a later file with
//                                                           the same name never replaces an earlier entry's picture
//     c/<16 hex of entry + path>.json                       which content that entry's picture is (CaptureRecord)
//
// Copy only: the original is never moved, changed or deleted. A chip's Open shows the original while it is there (the
// latest version) and the copy once it is gone; a thread's picture shows its own entry's capture first.
//
// How long they stay is decided in ONE place, keptCopyExpired (below), for every copy here: while the job runs, never;
// once its job is committed, after KEPT_FOR_MS (24 hours) since it was kept or last shown; a job that is never committed
// (stopped, abandoned, waiting for review, or its conversation gone), after UNCOMMITTED_KEEP_MS (7 days). sweepKept
// applies it and only ever deletes inside this store. Files over KEPT_FILE_MAX_BYTES are not copied, and nothing is
// copied once the store holds KEPT_TOTAL_MAX_BYTES; the chip says so. Electron-free: tests/keptPictures.test.mjs,
// tests/keptFiles.test.mjs and tests/pictureRetention.test.mjs run it against real folders.
//
// THE HOLD (keptHoldCore.ts keptHoldReason): a file a thread shows that the store has NO copy of (too big, the store full,
// the thread past its count, a copy that failed) opens only while the file itself is there, so every clean-up asks
// the hold before it removes anything, and leaves it. Every look that ends without a copy leaves a note saying so,
// with the real file it means; the hold reads those notes, hears of a new one the moment it is written, and holds
// everything while any note can't be read (unknown is never "nothing held"). tests/keptHold.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { ARTIFACT_MESSAGES, artifactKindOf, type Artifact, type ArtifactKind } from '../shared/artifacts'
import { planOpen } from './artifactsCore'
import { servedMime } from './artifactServe'
import { checkPlainRel } from './assetGuard'
import { KEPT_CAPTURE_DIR, holdForgets, holdHears, holdWritten, keptSafeId, realPlace } from './keptHoldCore'
import { inside } from './projectFilesCore'
import { createYielder } from './lookupCacheCore'

export const KEPT_DIR_NAME = 'thread-pictures'
export const KEPT_FILE_MAX_BYTES = 200 * 1024 * 1024 // one file (or one page with all it loads): over this, no copy
export const KEPT_MAX_BYTES = KEPT_FILE_MAX_BYTES // the earlier name
export const KEPT_TOTAL_MAX_BYTES = 2 * 1024 * 1024 * 1024 // the whole store: past this, new copies wait for room
export const KEPT_MAX_PER_THREAD = 120 // a helper that makes hundreds of proofs keeps its first 120
export const KEPT_FOR_MS = 24 * 60 * 60_000 // kept at least this long after it was kept or last shown (a committed job's copies: this long)
export const UNCOMMITTED_KEEP_MS = 7 * 24 * 60 * 60_000 // a job that is never committed (stopped, abandoned): this long
export const KEPT_PAGE_MAX_FILES = 300 // a page and the files it loads
// How long after a helper ends its background keeper still looks (its last renders and merge).
export const KEPT_REFRESH_AFTER_END_MS = 15 * 60_000
const SHOWN_WRITE_EVERY_MS = 15 * 60_000 // "last shown" is written at most this often per file
const PAGE_RECOPY_MS = 5 * 60_000 // while its helper works, a page's files are copied again at most this often
const PART_STALE_MS = 10 * 60_000 // a half-copy older than this was left by a crash
const TEXT_SCAN_BYTES = 4 * 1024 * 1024 // a page, style or script file is read this far for what it loads

const PICTURE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i
const HASH_OF = /^([0-9a-f]{10})(?:-|\.json$)/

export const isKeepablePicture = (file: string): boolean => PICTURE.test(file)
// What has a chip and so may be kept: pictures, videos, pages, notes and documents (src/shared/artifacts.ts).
export const keptKindOf = (file: string): Exclude<ArtifactKind, 'url'> | null => artifactKindOf(file.replace(/\\/g, '/'))
export const isKeepable = (file: string): boolean => !!keptKindOf(file)
const safeId = keptSafeId

// The same original, however it was written (C:\a\b.png, C:/a/b.png, /c/a/b.png, other case).
export function originalKey(full: string): string {
  let s = full.trim().replace(/\\/g, '/')
  const gitBash = /^\/([a-z])(\/.*)?$/i.exec(s)
  if (gitBash) s = `${gitBash[1]}:${gitBash[2] ?? '/'}`
  return s.toLowerCase()
}

export function threadDir(base: string, projectId: string, workerId: string): string | null {
  if (!safeId(projectId) || !safeId(workerId)) return null
  return path.join(base, projectId, workerId)
}

const hashOf = (original: string): string => crypto.createHash('sha1').update(originalKey(original)).digest('hex').slice(0, 10)
const safeName = (original: string): string => path.basename(original.replace(/\\/g, '/')).replace(/[^A-Za-z0-9_.()\- ]/g, '_').slice(-80)

// Where the copy of `original` for this thread lives (whether or not it is there yet): the file itself, or a page's
// folder (its page is inside: keptEntry).
export function keptFileFor(base: string, projectId: string, workerId: string, original: string): string | null {
  const dir = threadDir(base, projectId, workerId)
  const kind = keptKindOf(original)
  if (!dir || !kind) return null
  const name = `${hashOf(original)}-${safeName(original)}`
  return path.join(dir, kind === 'page' ? `${name}.page` : name)
}

export function metaFileFor(base: string, projectId: string, workerId: string, original: string): string | null {
  const dir = threadDir(base, projectId, workerId)
  if (!dir || !isKeepable(original)) return null
  return path.join(dir, `${hashOf(original)}.json`)
}

// ---- What is known of one kept file ----

// Why there is no copy: over KEPT_FILE_MAX_BYTES; the store is full; the thread already has KEPT_MAX_PER_THREAD kept
// files (CAPTURE_MAX_PER_THREAD pictures); or the copy could not be made. Any of them holds the original (the hold).
export type KeptSkip = 'too-big' | 'full' | 'many' | 'failed'

export interface KeptMeta {
  original: string // as the helper wrote it
  name: string
  kind: Exclude<ArtifactKind, 'url'>
  keptAt?: number // when the copy was (last) made
  shownAt?: number // when its chip was last shown
  bytes?: number // the copy's size (a page: with all it loads)
  srcSize?: number // the original's (a page: its page file) when copied
  srcMtimeMs?: number
  entry?: string // a page: its file inside the page's folder ("a/index.html")
  files?: number // a page: how many files were copied
  skipped?: KeptSkip // no copy, and why
  full?: string // with `skipped`: the real file it means (its long, real path when the copy was skipped): what the hold keeps
  expiredAt?: number // its copy was removed after its 24 hours
}

export function readMeta(file: string | null): KeptMeta | null {
  if (!file) return null
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'))
    return m && typeof m === 'object' && typeof m.original === 'string' ? (m as KeptMeta) : null
  } catch {
    return null
  }
}

// A note is written whole or not at all, and is on the disk before it takes its name (a power cut never leaves a
// note cut short under its real name). The hold hears of it first: what it says is held from this moment.
async function writeMeta(file: string, meta: KeptMeta | CaptureRecord): Promise<void> {
  // (Its folder first, so the hold knows which store the note is in; then the hold, before anything is written.)
  const failed = await fs.promises.mkdir(path.dirname(file), { recursive: true }).then(() => null, (e: Error) => e)
  const held = holdHears(file, meta)
  if (failed) throw failed
  const part = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.part`
  try {
    const handle = await fs.promises.open(part, 'w')
    try {
      await handle.writeFile(JSON.stringify(meta))
      await handle.sync().catch(() => undefined)
    } finally {
      await handle.close()
    }
    await fs.promises.rename(part, file)
  } catch (e) {
    await fs.promises.rm(part, { force: true }).catch(() => undefined)
    throw e
  }
  holdWritten(file, held)
}

// The kept copy to show, if there is one: the file, and the folder it may be served from (a page's own folder).
export function keptEntry(base: string, projectId: string, workerId: string, original: string): { file: string; root: string } | null {
  const target = keptFileFor(base, projectId, workerId, original)
  if (!target) return null
  try {
    if (keptKindOf(original) === 'page') {
      const meta = readMeta(metaFileFor(base, projectId, workerId, original))
      if (!meta?.entry || !fs.statSync(target).isDirectory()) return null
      const file = path.join(target, ...meta.entry.split('/'))
      return inside(target, file) && fs.statSync(file).isFile() ? { file, root: target } : null
    }
    return fs.statSync(target).isFile() ? { file: target, root: path.dirname(target) } : null
  } catch {
    return null
  }
}

// The copy (a page: its page file), if there is one.
export function findKept(base: string, projectId: string, workerId: string, original: string): string | null {
  return keptEntry(base, projectId, workerId, original)?.file ?? null
}

// ---- The store's size (counted now and then, kept up to date in between) ----

const usage = new Map<string, { bytes: number; at: number }>()
const USAGE_RECOUNT_MS = 10 * 60_000

async function treeBytes(dir: string): Promise<number> {
  let n = 0
  const stack = [dir]
  while (stack.length) {
    const d = stack.pop()!
    const list = await fs.promises.readdir(d, { withFileTypes: true }).catch(() => [])
    const files: string[] = []
    for (const e of list) {
      const full = path.join(d, e.name)
      if (e.isDirectory()) stack.push(full)
      else if (e.isFile()) files.push(full)
    }
    // A folder's files looked at together (a few dozen at a time), not one after another: a picture being captured
    // waits on this count, and on a busy app each separate wait adds up (owner, 2026-12-04: chat pictures too slow).
    for (let i = 0; i < files.length; i += 64) {
      const sizes = await Promise.all(files.slice(i, i + 64).map((f) => fs.promises.stat(f).then((s) => s.size, () => 0)))
      for (const s of sizes) n += s
    }
  }
  return n
}

// One count at a time per store: callers that come while it runs share it (each picture of a thread opening at once
// used to start its own walk of the whole store).
const counting = new Map<string, Promise<number>>()

export async function storeBytes(base: string, now = Date.now()): Promise<number> {
  const known = usage.get(base)
  if (known && now - known.at < USAGE_RECOUNT_MS) return known.bytes
  // An older count (kept up to date by every capture since, noteBytes) answers now while the fresh one runs: only the
  // very first count of a run is waited for.
  if (known) {
    if (!counting.has(base)) void recount(base, now).catch(() => undefined)
    return known.bytes
  }
  return recount(base, now)
}

function recount(base: string, now: number): Promise<number> {
  let walk = counting.get(base)
  if (!walk) {
    const mine: Promise<number> = treeBytes(base)
      .then((bytes) => {
        if (counting.get(base) === mine) usage.set(base, { bytes, at: now })
        return bytes
      })
      .finally(() => {
        if (counting.get(base) === mine) counting.delete(base)
      })
    counting.set(base, mine)
    walk = mine
  }
  return walk
}
const noteBytes = (base: string, delta: number) => {
  const known = usage.get(base)
  if (known) known.bytes = Math.max(0, known.bytes + delta)
}
export const forgetStoreBytes = (base: string): void => {
  usage.delete(base)
  counting.delete(base)
}
// The count as if just made (tests: a store that is nearly full without writing 2 GB).
export const primeStoreBytes = (base: string, bytes: number, at = Date.now()): void => void usage.set(base, { bytes, at })

// ---- A page and the files it loads ----

const SCHEME = /^[a-z][a-z0-9+.-]*:/i
const HTML_REFS = [/\b(?:src|href|poster|data)\s*=\s*(["'])(.*?)\1/gi]
const SRCSET = /\bsrcset\s*=\s*(["'])(.*?)\1/gi
const CSS_REFS = [/url\(\s*(["']?)([^"')]+?)\1\s*\)/gi, /@import\s+(["'])(.*?)\1/gi]
// Modules: only "./" and "../" names are files ("three", "react" are packages).
const JS_IMPORTS = [/\bimport\s*(?:[\w*{}\s,$]*?\bfrom\s*)?(["'])([^"'\n]+)\1/g, /\bimport\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g]
// Data and files a script loads by name ("data.json" is beside it).
const JS_URLS = [/\bnew\s+URL\(\s*(["'])([^"'\n]+)\1/g, /\bfetch\(\s*(["'])([^"'\n]+)\1/g]

// The local files a page, style or script names (relative ones only: never an address, a data: or blob: URL, or a
// path from the top of the drive).
export function referencesIn(text: string, ext: string): string[] {
  const out: string[] = []
  const take = (ref: string, script: boolean) => {
    let r = ref.trim().split('#')[0].split('?')[0]
    if (!r || r.length > 300 || SCHEME.test(r) || r.startsWith('/') || r.startsWith('\\') || r.includes('${') || r.includes('{{')) return
    if (script && !/^\.\.?\//.test(r)) return // "three", "react": a package, not a file beside it
    try {
      r = decodeURI(r)
    } catch {
      return
    }
    out.push(r)
  }
  const run = (res: RegExp[], script: boolean) => {
    for (const re of res) for (const m of text.matchAll(new RegExp(re.source, re.flags))) take(m[2], script)
  }
  if (ext === 'html' || ext === 'htm' || ext === 'svg') {
    run(HTML_REFS, false)
    for (const m of text.matchAll(new RegExp(SRCSET.source, SRCSET.flags))) for (const part of m[2].split(',')) take(part.trim().split(/\s+/)[0] ?? '', false)
    run(CSS_REFS, false)
    run(JS_IMPORTS, true)
    run(JS_URLS, false)
  } else if (ext === 'css') run(CSS_REFS, false)
  else if (ext === 'js' || ext === 'mjs') {
    run(JS_IMPORTS, true)
    run(JS_URLS, false)
  }
  return [...new Set(out)]
}

const extOf = (f: string) => path.extname(f).slice(1).toLowerCase()
const isFsRoot = (p: string) => path.parse(p).root === p || path.dirname(p) === p

function plainFull(full: string): boolean {
  const { root } = path.parse(full)
  try {
    checkPlainRel(full.slice(root.length).split(path.sep).filter(Boolean).join('/'))
    return true
  } catch {
    return false
  }
}

async function underAny(file: string, folders: readonly string[]): Promise<boolean> {
  for (const f of folders) {
    if (!f) continue
    const named = path.resolve(f)
    const real = await fs.promises.realpath(named).catch(() => named)
    if (inside(named, file, true) || inside(real, file, true)) return true
  }
  return false
}

export interface PagePlan {
  root: string // the folder the copy is made of (the page's own, or up to 3 above it for "../" files)
  entry: string // the page inside it ("a/index.html")
  files: { full: string; rel: string; size: number }[]
  bytes: number
  tooBig: boolean
}

// What to copy for a page: the page, the web files in its own folder (a page often fetches its data), and every file
// it, its styles and its scripts name, followed a few steps. Only web files a page server would send (artifactServe.ts
// servedMime), never from the API keys folder, never by an unsafe name.
export async function planPage(pageFull: string, keysFolders: readonly string[]): Promise<PagePlan> {
  const page = await fs.promises.realpath(pageFull)
  const pageDir = path.dirname(page)
  // The folders a copy may be rooted at: the page's own, and up to three above it (never a drive's top).
  const roots: string[] = []
  for (let d = pageDir, i = 0; i < 4 && !isFsRoot(d); i++, d = path.dirname(d)) roots.push(d)
  if (!roots.length) roots.push(pageDir)
  let level = 0
  const files = new Map<string, number>()
  let bytes = 0
  let tooBig = false
  const pageSize = (await fs.promises.stat(page)).size
  files.set(page, pageSize)
  bytes += pageSize
  if (pageSize > KEPT_FILE_MAX_BYTES) tooBig = true

  const accept = async (candidate: string): Promise<string | null> => {
    if (files.size >= KEPT_PAGE_MAX_FILES || tooBig) return null
    if (!servedMime(candidate) || !plainFull(candidate)) return null
    const real = await fs.promises.realpath(candidate).catch(() => null)
    if (!real || files.has(real) || !servedMime(real) || !plainFull(real)) return null
    if ((await underAny(candidate, keysFolders)) || (await underAny(real, keysFolders))) return null
    const at = roots.findIndex((r) => inside(r, real))
    if (at < 0) return null
    const st = await fs.promises.stat(real).catch(() => null)
    if (!st?.isFile()) return null
    if (bytes + st.size > KEPT_FILE_MAX_BYTES) return null // the rest of the page still comes
    level = Math.max(level, at)
    files.set(real, st.size)
    bytes += st.size
    return real
  }

  // What the page names, followed (styles name fonts and pictures, scripts name modules and data).
  const queue: { file: string; depth: number }[] = [{ file: page, depth: 0 }]
  while (queue.length && !tooBig) {
    const { file, depth } = queue.shift()!
    const ext = extOf(file)
    if (!['html', 'htm', 'svg', 'css', 'js', 'mjs'].includes(ext) || depth > 4) continue
    const handle = await fs.promises.open(file, 'r').catch(() => null)
    if (!handle) continue
    let text = ''
    try {
      const buf = Buffer.alloc(Math.min(TEXT_SCAN_BYTES, files.get(file) ?? TEXT_SCAN_BYTES))
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
      text = buf.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close()
    }
    for (const ref of referencesIn(text, ext)) {
      const got = await accept(path.resolve(path.dirname(file), ...ref.split('/')))
      if (got) queue.push({ file: got, depth: depth + 1 })
    }
  }
  // The web files beside it (data a script fetches by a name it builds, a second page it links to by script).
  const beside = await fs.promises.readdir(pageDir, { withFileTypes: true }).catch(() => [])
  for (const e of beside.sort((a, b) => a.name.localeCompare(b.name))) if (e.isFile()) await accept(path.join(pageDir, e.name))

  const root = roots[level]
  const rel = (f: string) => path.relative(root, f).split(path.sep).join('/')
  return { root, entry: rel(page), files: [...files].map(([full, size]) => ({ full, rel: rel(full), size })), bytes, tooBig }
}

async function copyPage(plan: PagePlan, target: string): Promise<void> {
  const part = `${target}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.part`
  try {
    for (const f of plan.files) {
      const to = path.join(part, ...f.rel.split('/'))
      if (!inside(part, to)) continue
      await fs.promises.mkdir(path.dirname(to), { recursive: true })
      await fs.promises.copyFile(f.full, to)
    }
    await fs.promises.rm(target, { recursive: true, force: true })
    await fs.promises.rename(part, target)
  } catch (e) {
    await fs.promises.rm(part, { recursive: true, force: true }).catch(() => undefined)
    throw e
  }
}

// ---- Keeping one ----

export interface KeepOne {
  original: string // as the helper wrote it (the copy is named by it)
  full: string // the real file it means now, already checked (artifactsCore.ts planOpen)
  keysFolders?: readonly string[] // a page's other files are never taken from here
}

export type KeepOutcome = 'copied' | 'refreshed' | 'kept' | 'missing' | 'too-big' | 'full' | 'refused'

async function countItems(dir: string): Promise<number> {
  const list = await fs.promises.readdir(dir).catch(() => [] as string[])
  return list.filter((n) => !n.endsWith('.part') && !n.endsWith('.json')).length
}

// Copy one file in (or refresh its copy from a newer original). Never touches the original. `refresh`: a page's files
// are copied again now and then even when the page itself didn't change (its helper may still be changing them).
export async function keepOne(base: string, projectId: string, workerId: string, one: KeepOne, refresh: boolean, now = Date.now()): Promise<KeepOutcome> {
  const target = keptFileFor(base, projectId, workerId, one.original)
  const metaFile = metaFileFor(base, projectId, workerId, one.original)
  const kind = keptKindOf(one.original)
  if (!target || !metaFile || !kind || keptKindOf(one.full) !== kind) return 'refused'
  const src = await fs.promises.stat(one.full).catch(() => null)
  if (!src || !src.isFile()) return 'missing'
  const meta = readMeta(metaFile)
  // A note that is there but can't be read (cut short, damaged) is written again by this look, whatever it finds.
  const noteLost = !meta && fs.existsSync(metaFile)
  const have = await fs.promises.stat(target).catch(() => null)
  const haveCopy = kind === 'page' ? !!have?.isDirectory() && !!meta?.entry : !!have?.isFile()
  const sameSrc = (m: KeptMeta | null) => !!m && m.srcSize === src.size && m.srcMtimeMs === src.mtimeMs
  const base0: KeptMeta = { original: one.original, name: path.basename(one.original.replace(/\\/g, '/')), kind }
  // No (new) copy, and why: the note says so and names the real file, so the hold keeps it (keptHoldReason). An older
  // copy already kept stays as it was. `many` answers 'full' as the count always did; `failed` rethrows its error.
  const realFull = realPlace(one.full) ?? path.resolve(one.full)
  const skip = async (why: KeptSkip): Promise<KeepOutcome> => {
    const keep: KeptMeta = haveCopy && meta ? meta : { ...base0, ...(meta?.shownAt ? { shownAt: meta.shownAt } : {}) }
    // (A failed copy isn't measured as "unchanged since": the next look tries again.)
    const measured = why === 'failed' ? { srcSize: undefined, srcMtimeMs: undefined } : { srcSize: src.size, srcMtimeMs: src.mtimeMs }
    if (meta?.skipped !== why || (why !== 'failed' && !sameSrc(meta)) || meta.full !== realFull) await writeMeta(metaFile, { ...keep, expiredAt: undefined, skipped: why, full: realFull, ...measured })
    return why === 'too-big' ? 'too-big' : 'full'
  }
  if (haveCopy) {
    // Already kept: a newer original replaces it (a picture with no record yet: by its size and time, as before).
    const unchanged = meta ? sameSrc(meta) : have!.size === src.size && src.mtimeMs <= have!.mtimeMs
    const pageDue = kind === 'page' && refresh && now - (meta?.keptAt ?? 0) > PAGE_RECOPY_MS
    if ((!refresh || (unchanged && !pageDue)) && !noteLost) return 'kept'
  } else if (meta?.skipped === 'too-big' && sameSrc(meta) && meta.full === realFull) return 'too-big' // measured already: unchanged since
  else if ((await countItems(path.dirname(target))) >= KEPT_MAX_PER_THREAD) return skip('many')

  let plan: PagePlan | null = null
  let size = src.size
  const before = haveCopy ? (meta?.bytes ?? (kind === 'page' ? 0 : have!.size)) : 0
  try {
    if (kind === 'page') {
      plan = await planPage(one.full, one.keysFolders ?? [])
      if (plan.tooBig) return await skip('too-big')
      size = plan.bytes
    } else if (size > KEPT_FILE_MAX_BYTES) return await skip('too-big')
    if ((await storeBytes(base, now)) - before + size > KEPT_TOTAL_MAX_BYTES) return await skip('full')

    await fs.promises.mkdir(path.dirname(target), { recursive: true })
    if (plan) await copyPage(plan, target)
    else {
      // Whole or not at all: a half-written copy is never left under the real name.
      const part = `${target}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.part`
      try {
        await fs.promises.copyFile(one.full, part)
        await fs.promises.rename(part, target)
      } catch (e) {
        await fs.promises.rm(part, { force: true }).catch(() => undefined)
        throw e
      }
    }
  } catch (e) {
    // The copy couldn't be made (the file is locked, the disk is full, a page can't be read): its thread still shows
    // the file itself, so the note says there is no copy and the hold keeps it.
    await skip('failed').catch(() => undefined)
    throw e
  }
  noteBytes(base, size - before)
  await writeMeta(metaFile, {
    ...base0,
    keptAt: now,
    ...(meta?.shownAt ? { shownAt: meta.shownAt } : {}),
    bytes: size,
    srcSize: src.size,
    srcMtimeMs: src.mtimeMs,
    ...(plan ? { entry: plan.entry, files: plan.files.length } : {})
  })
  return haveCopy ? 'refreshed' : 'copied'
}

// Its chip was shown: the 24 hours start again (written at most every SHOWN_WRITE_EVERY_MS).
export async function noteShown(base: string, projectId: string, workerId: string, original: string, now = Date.now()): Promise<void> {
  const metaFile = metaFileFor(base, projectId, workerId, original)
  const meta = readMeta(metaFile)
  if (!metaFile || !meta || meta.expiredAt) return
  if (meta.shownAt && now - meta.shownAt < SHOWN_WRITE_EVERY_MS) return
  await writeMeta(metaFile, { ...meta, shownAt: now })
}

// Should the background keeper still look at a helper's files? While it runs and shortly after it ends.
export function mayRefresh(run: { endedAt?: number } | null | undefined, now: number): boolean {
  if (!run) return false
  return !run.endedAt || now - run.endedAt < KEPT_REFRESH_AFTER_END_MS
}

// ---- A helper's row: keep its files, and say which are kept or gone ----

export interface MarkCtx {
  base: string // <userData>/thread-pictures
  project: { id: string; path: string }
  workerId: string
  keysFolders: readonly string[]
  refresh: boolean // mayRefresh(run): its helper may still be changing a page's files
  shown?: boolean // the row is on screen: the copies' 24 hours start again
  now?: number
  gone?(original: string): void // a file that is gone (no file, no copy): the caller logs it
  log?(line: string): void
}

// Each file the helper made: copied in when its file is there (the same checks as Open: artifactsCore.ts planOpen,
// never from the API keys folder or a network share, never anything that could run), then marked kept (a copy is
// there) or gone (nothing is), with why there is no copy when there isn't.
export async function keepAndMark(artifacts: Artifact[], c: MarkCtx): Promise<Artifact[]> {
  const out: Artifact[] = []
  const now = c.now ?? Date.now()
  for (const a of artifacts) {
    if (a.kind === 'url' || !a.path || !isKeepable(a.path)) {
      out.push(a)
      continue
    }
    let there = false
    const plan = await planOpen(c.project.path, a.path, { anywhere: true, keysFolders: c.keysFolders }).catch(() => null)
    if (plan && (plan.how === 'project' || plan.how === 'system' || plan.how === 'page') && keptKindOf(plan.full) === keptKindOf(a.path)) {
      there = true
      await keepOne(c.base, c.project.id, c.workerId, { original: a.path, full: plan.full, keysFolders: c.keysFolders }, c.refresh || a.kind !== 'page', now).catch((e) => {
        c.log?.(`kept files: couldn't copy ${a.path}: ${(e as Error).message}`)
      })
    }
    const kept = !!findKept(c.base, c.project.id, c.workerId, a.path)
    if (kept && c.shown) await noteShown(c.base, c.project.id, c.workerId, a.path, now).catch(() => undefined)
    const meta = kept ? null : readMeta(metaFileFor(c.base, c.project.id, c.workerId, a.path))
    const gone = !kept && !there && plan?.how === 'error' && plan.message === ARTIFACT_MESSAGES.missing
    if (gone) c.gone?.(a.path)
    out.push({
      ...a,
      worker: c.workerId,
      ...(kept ? { kept: true } : {}),
      ...(gone ? { gone: true } : {}),
      // Gone, and Evani.App never had a copy: it "wasn't captured", not "no longer available".
      ...(gone && !meta?.keptAt && !meta?.expiredAt && !meta?.skipped && !everKept(c.base, c.project.id, [c.workerId], a.path) ? { uncaptured: true } : {}),
      ...(meta?.skipped ? { keptSkip: meta.skipped } : {}),
      ...(gone && meta?.expiredAt ? { expiredAt: meta.expiredAt } : {})
    })
  }
  return out
}

// Why a chip's file can't be opened from a copy, as kept (for the Open click's answer).
export function keptState(base: string, projectId: string, workerId: string, original: string): { skipped?: KeptSkip; expiredAt?: number } {
  const meta = readMeta(metaFileFor(base, projectId, workerId, original))
  return { ...(meta?.skipped ? { skipped: meta.skipped } : {}), ...(meta?.expiredAt ? { expiredAt: meta.expiredAt } : {}) }
}

// ---- Pictures captured as they appear in a helper's thread ----

// A transcript entry's picture is copied in the moment the entry is seen (artifactsControl.ts: the background keeper
// shortly after the helper's transcript changes, and the thread view when it is shown), stored by its bytes. Each entry
// keeps pointing at its own copy: a later best.png, or the same file written again, is a new capture and never
// replaces an earlier entry's.
export const CAPTURE_DIR = KEPT_CAPTURE_DIR
export const CAPTURE_MAX_PER_THREAD = 2000 // records (entries' pictures); entries with the same bytes share one file
const CAPTURE_PICTURE = /\.(png|jpe?g|webp)$/i // what the thread view shows from outside the project (threadMediaCore.ts)

export interface CaptureRecord {
  v: 1
  original: string // the path as the entry named it
  entry: string // the transcript entry's id
  sha?: string // its content (32 hex of SHA-256); absent when skipped
  ext?: string
  bytes?: number
  at: number // when it was captured
  shownAt?: number // when the thread last showed it
  skipped?: KeptSkip // no copy, and why
  full?: string // with `skipped`: the real file it means, when it was to be captured from a file (what the hold keeps)
  expiredAt?: number // its copy was removed by the retention rule (keptCopyExpired)
}

export const isCapturable = (file: string): boolean => CAPTURE_PICTURE.test(file.replace(/[?#].*$/, ''))
const captureId = (entry: string, original: string): string => crypto.createHash('sha1').update(`${entry}\n${originalKey(original)}`).digest('hex').slice(0, 16)

export function captureDirOf(base: string, projectId: string, workerId: string): string | null {
  const dir = threadDir(base, projectId, workerId)
  return dir ? path.join(dir, CAPTURE_DIR) : null
}

export function captureRecordFile(base: string, projectId: string, workerId: string, entry: string, original: string): string | null {
  const dir = captureDirOf(base, projectId, workerId)
  if (!dir || !entry || entry.length > 200 || !isCapturable(original)) return null
  return path.join(dir, `${captureId(entry, original)}.json`)
}

export function readCapture(file: string | null): CaptureRecord | null {
  if (!file) return null
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'))
    return r && typeof r === 'object' && r.v === 1 && typeof r.original === 'string' && typeof r.entry === 'string' ? (r as CaptureRecord) : null
  } catch {
    return null
  }
}

// The same, read without blocking (the sweep reads thousands of these in one pass).
async function readCaptureSoon(file: string): Promise<CaptureRecord | null> {
  try {
    const r = JSON.parse(await fs.promises.readFile(file, 'utf8'))
    return r && typeof r === 'object' && r.v === 1 && typeof r.original === 'string' && typeof r.entry === 'string' ? (r as CaptureRecord) : null
  } catch {
    return null
  }
}

async function readMetaSoon(file: string): Promise<KeptMeta | null> {
  try {
    const m = JSON.parse(await fs.promises.readFile(file, 'utf8'))
    return m && typeof m === 'object' && typeof m.original === 'string' ? (m as KeptMeta) : null
  } catch {
    return null
  }
}

async function writeCapture(file: string, rec: CaptureRecord): Promise<void> {
  await writeMeta(file, rec)
}

const contentName = (sha: string, ext: string): string => `${sha}.${ext}`
const extOfPicture = (original: string): string => path.extname(original.replace(/[?#].*$/, '')).slice(1).toLowerCase()

export type CaptureOutcome = 'captured' | 'kept' | 'missing' | 'too-big' | 'full' | 'refused'

// Capture one entry's picture: `bytes` (the picture inside the transcript itself, exactly as the helper saw it) or the
// file `full` as it is now (already checked by the caller: never the API keys folder or Evani.App's private data).
// Once an entry's picture is captured it is never captured again. Never touches the original.
export async function capturePicture(
  base: string,
  projectId: string,
  workerId: string,
  one: { entry: string; original: string; full?: string; bytes?: Buffer },
  now = Date.now()
): Promise<CaptureOutcome> {
  const recFile = captureRecordFile(base, projectId, workerId, one.entry, one.original)
  const dir = captureDirOf(base, projectId, workerId)
  if (!recFile || !dir) return 'refused'
  const known = readCapture(recFile)
  if (known && !known.skipped) return 'kept'
  // No copy of a picture that is a file on this computer: the record says why and names the real file, so the hold
  // keeps it (keptHoldReason). A picture that came inside the transcript itself has no file to keep.
  const realFull = one.full && !one.bytes ? (realPlace(one.full) ?? path.resolve(one.full)) : undefined
  const skip = async (why: KeptSkip): Promise<void> => {
    if (!realFull && why !== 'full') return
    if (known?.skipped === why && known.full === realFull) return
    await writeCapture(recFile, { v: 1, original: one.original, entry: one.entry, at: now, skipped: why, ...(realFull ? { full: realFull } : {}) })
  }
  let data = one.bytes ?? null
  if (!data) {
    if (!one.full || !isCapturable(one.full)) return 'refused'
    const st = await fs.promises.stat(one.full).catch(() => null)
    if (!st?.isFile() || st.size === 0) return 'missing'
    if (st.size > KEPT_FILE_MAX_BYTES) {
      await skip('too-big')
      return 'too-big'
    }
    data = await fs.promises.readFile(one.full).catch(() => null)
    if (!data) {
      // It is there and can't be read just now (still being written, locked): no copy, so it is held.
      await skip('failed').catch(() => undefined)
      return 'missing'
    }
  }
  if (!data?.length) return 'missing'
  if (data.length > KEPT_FILE_MAX_BYTES) return 'too-big'
  if (!known || known.skipped === 'many') {
    const count = (await fs.promises.readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.json') && n !== path.basename(recFile)).length
    if (count >= CAPTURE_MAX_PER_THREAD) {
      await skip('many')
      return 'full'
    }
  }
  const sha = crypto.createHash('sha256').update(data).digest('hex').slice(0, 32)
  const ext = extOfPicture(one.original) || 'png'
  const target = path.join(dir, contentName(sha, ext))
  await fs.promises.mkdir(dir, { recursive: true })
  const have = await fs.promises.stat(target).catch(() => null)
  if (!have?.isFile()) {
    if ((await storeBytes(base, now)) + data.length > KEPT_TOTAL_MAX_BYTES) {
      await skip('full')
      return 'full'
    }
    const part = `${target}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.part`
    try {
      await fs.promises.writeFile(part, data)
      await fs.promises.rename(part, target)
    } catch (e) {
      await fs.promises.rm(part, { force: true }).catch(() => undefined)
      // Another capture of the same bytes won the race: that copy is the same picture.
      if (!(await fs.promises.stat(target).catch(() => null))?.isFile()) {
        await skip('failed').catch(() => undefined)
        throw e
      }
    }
    noteBytes(base, data.length)
  } else {
    // Bytes kept already: touched, so the sweep never takes them as left over while this record is being written.
    await fs.promises.utimes(target, new Date(now), new Date(now)).catch(() => undefined)
  }
  await writeCapture(recFile, { v: 1, original: one.original, entry: one.entry, sha, ext, bytes: data.length, at: now })
  return 'captured'
}

// An entry's own captured picture: its file while the copy is there (file null: the record says why there is none).
export function findCapture(base: string, projectId: string, workerId: string, entry: string, original: string): { file: string | null; record: CaptureRecord } | null {
  const recFile = captureRecordFile(base, projectId, workerId, entry, original)
  const record = readCapture(recFile)
  if (!recFile || !record) return null
  if (!record.sha || !record.ext || record.expiredAt || record.skipped) return { file: null, record }
  const file = path.join(path.dirname(recFile), contentName(record.sha, record.ext))
  try {
    return { file: fs.statSync(file).isFile() ? file : null, record }
  } catch {
    return { file: null, record }
  }
}

// The thread showed it: noted (at most every SHOWN_WRITE_EVERY_MS), so its clock starts again (keptCopyExpired).
export async function noteCaptureShown(base: string, projectId: string, workerId: string, entry: string, original: string, now = Date.now()): Promise<void> {
  const recFile = captureRecordFile(base, projectId, workerId, entry, original)
  const record = readCapture(recFile)
  if (!recFile || !record || record.expiredAt || record.skipped) return
  if (record.shownAt && now - record.shownAt < SHOWN_WRITE_EVERY_MS) return
  await writeCapture(recFile, { ...record, shownAt: now })
}

// Did this thread ever hold a copy of `original` (any entry's capture, or a chip's kept copy)? Says whether a picture
// that can't be shown is "no longer available" (there was a copy once) or "wasn't captured" (Evani.App never had it).
export function everKept(base: string, projectId: string, workerIds: readonly string[], original: string): { expiredAt?: number } | null {
  const want = originalKey(original)
  for (const w of workerIds) {
    const meta = readMeta(metaFileFor(base, projectId, w, original))
    if (meta && (meta.keptAt || meta.expiredAt)) return meta.expiredAt ? { expiredAt: meta.expiredAt } : {}
    const dir = captureDirOf(base, projectId, w)
    if (!dir) continue
    let names: string[] = []
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'))
    } catch {
      continue
    }
    for (const n of names.slice(0, CAPTURE_MAX_PER_THREAD)) {
      const r = readCapture(path.join(dir, n))
      if (r && r.sha && originalKey(r.original) === want) return r.expiredAt ? { expiredAt: r.expiredAt } : {}
    }
  }
  return null
}

// ---- Retention: THE one rule for how long a kept copy stays ----

// Where the job a thread belongs to stands (artifactsControl.ts keptJobState works it out):
//   running    still working (or another worker of its thread is)
//   committed  its changes are committed (the Committed section)
//   ended      finished or stopped, not committed: ready for review, verified, failed, stopped, abandoned, resolved
//   gone       its conversation (or its project) is gone
// null: can't tell now (kept).
export type JobKeepState = 'running' | 'committed' | 'ended' | 'gone'

// Owner, 2026-11-04: a copy is kept until its job is committed AND it is at least 24 hours old; a job that never gets
// committed (stopped or abandoned) keeps its copies for 7 days. `clock`: when the copy was kept or last shown, whichever
// is later. Nothing is ever removed younger than 24 hours, and nothing while its job runs. Every copy in this store
// (captured pictures, chips' pictures, pages, notes, documents, videos, review rounds' pictures) goes by this rule.
export function keptCopyExpired(state: JobKeepState | null, clock: number, now: number): boolean {
  if (state === null || state === 'running') return false
  const age = now - clock
  if (!(age >= KEPT_FOR_MS)) return false
  return state === 'committed' || age >= UNCOMMITTED_KEEP_MS
}

export interface SweepDeps {
  projectExists(projectId: string): boolean
  // Where the thread's job stands (keptCopyExpired).
  jobState?(projectId: string, workerId: string): JobKeepState | null
  // Older callers: is the record the row is drawn from still there? false counts as 'gone'; true or null: can't tell
  // (kept).
  threadAlive?(projectId: string, workerId: string): boolean | null
  now?: number
  log?(line: string): void
}

export interface SweepResult {
  removedThreads: number // whole thread folders (their conversation is gone and every copy in them expired)
  removedProjects: number
  expired: number // copies removed by the rule (their record stays, so the picture or chip can say when)
}

const STATE_WORDS: Record<JobKeepState, string> = {
  running: 'still running',
  committed: 'its job was committed and it was over 24 hours old',
  ended: 'its job was never committed and it was over 7 days old',
  gone: 'its conversation was gone and it was over 7 days old'
}

// Files (or thread folders) handled between two turns of the event loop for everything else, in a sweep.
export const SWEEP_BATCH = 25

// One thread folder. Returns whether the folder is now empty.
async function sweepThread(dir: string, state: JobKeepState | null, now: number, r: SweepResult, log?: (line: string) => void): Promise<boolean> {
  const names = await fs.promises.readdir(dir).catch(() => [] as string[])
  const groups = new Map<string, string[]>()
  let left = 0
  const breather = createYielder(SWEEP_BATCH)
  for (const n of names) {
    await breather()
    if (n.endsWith('.part')) {
      const st = await fs.promises.stat(path.join(dir, n)).catch(() => null)
      if (!st || now - st.mtimeMs > PART_STALE_MS) await fs.promises.rm(path.join(dir, n), { recursive: true, force: true }).catch(() => undefined)
      continue
    }
    if (n === CAPTURE_DIR) {
      if (!(await sweepCaptures(path.join(dir, n), state, now, r, log))) left++
      continue
    }
    const h = HASH_OF.exec(n)?.[1]
    if (!h) continue
    groups.set(h, [...(groups.get(h) ?? []), n])
  }
  for (const [h, list] of groups) {
    await breather()
    const metaName = `${h}.json`
    const metaFile = path.join(dir, metaName)
    const metaThere = list.includes(metaName)
    const meta = metaThere ? await readMetaSoon(metaFile) : null
    const copies = list.filter((n) => n !== metaName)
    let clock = Math.max(meta?.keptAt ?? 0, meta?.shownAt ?? 0, meta?.expiredAt ?? 0)
    if (!meta?.keptAt) for (const n of copies) clock = Math.max(clock, (await fs.promises.stat(path.join(dir, n)).catch(() => null))?.mtimeMs ?? 0)
    // A note that is there but can't be read (cut short, damaged): when its copy was kept or last shown isn't known.
    // Each of those moments is a write of the note, so the note's own file time is the latest of them: the copy is
    // never taken sooner than that allows (never by the copy's own file time alone, which is its picture's age). The
    // same floor for a note that says there is no copy: it counts from when it was written, not from nothing.
    if (metaThere && !meta?.keptAt) clock = Math.max(clock, (await fs.promises.stat(metaFile).catch(() => null))?.mtimeMs ?? now)
    if (!keptCopyExpired(state, clock, now)) {
      left++
      continue
    }
    if (state === 'gone') {
      // Nobody can open the conversation any more: its copies go with their records.
      for (const n of list) await fs.promises.rm(path.join(dir, n), { recursive: true, force: true })
      if (metaThere) holdForgets(metaFile)
      continue
    }
    left++
    if (!copies.length) continue
    // The copy goes; its record stays and says when.
    for (const n of copies) await fs.promises.rm(path.join(dir, n), { recursive: true, force: true })
    if (meta) await writeMeta(metaFile, { ...meta, expiredAt: now, keptAt: undefined, bytes: undefined, entry: undefined })
    r.expired++
    log?.(`kept files: removed the copy of ${meta?.original ?? copies.join(', ')} (${STATE_WORDS[state!]})`)
  }
  return left === 0
}

// A thread's captured pictures: each record by the rule; a content file goes once no live record uses it.
// Read with async calls, with a turn for everything else every SWEEP_BATCH files: a folder of readable records needs no
// other file call, so the blocking reads ran back to back and held the main thread 0.3 to 3 s each pass (health.log,
// 9 Dec 2026: sweepCaptures in every sample of those stalls).
async function sweepCaptures(dir: string, state: JobKeepState | null, now: number, r: SweepResult, log?: (line: string) => void): Promise<boolean> {
  const names = await fs.promises.readdir(dir).catch(() => [] as string[])
  const live = new Set<string>()
  let left = 0
  let unread = false // a record that can't be read may be the one that uses any of the bytes here
  const breather = createYielder(SWEEP_BATCH)
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    await breather()
    const file = path.join(dir, n)
    const rec = await readCaptureSoon(file)
    if (!rec) {
      // Can't be read (cut short, damaged): which bytes it uses, and since when, isn't known. Each of its moments
      // (captured, last shown) is a write of it, so its own file time is the latest of them: by the one rule, nothing
      // it may use goes sooner than that allows, and never while its job runs.
      const at = (await fs.promises.stat(file).catch(() => null))?.mtimeMs ?? now
      if (!keptCopyExpired(state, at, now)) {
        left++
        unread = true
      } else if (state === 'gone') {
        await fs.promises.rm(file, { force: true })
        holdForgets(file)
      } else left++
      continue
    }
    const clock = Math.max(rec.at ?? 0, rec.shownAt ?? 0, rec.expiredAt ?? 0)
    if (!keptCopyExpired(state, clock, now)) {
      left++
      if (rec.sha && rec.ext && !rec.expiredAt && !rec.skipped) live.add(contentName(rec.sha, rec.ext))
      continue
    }
    if (state === 'gone') {
      await fs.promises.rm(file, { force: true })
      holdForgets(file)
      continue
    }
    left++
    if (rec.expiredAt || rec.skipped || !rec.sha) continue
    await writeCapture(file, { ...rec, expiredAt: now })
    r.expired++
    log?.(`kept files: removed the captured copy of ${rec.original} (${STATE_WORDS[state!]})`)
  }
  for (const n of names) {
    if (n.endsWith('.json')) continue
    await breather()
    const full = path.join(dir, n)
    if (live.has(n) || unread) {
      left++
      continue
    }
    // Bytes no live record uses (or a half-write left by a crash): removed once they are not brand new (a capture
    // writes its bytes a moment before its record).
    const st = await fs.promises.stat(full).catch(() => null)
    if (st && now - st.mtimeMs <= PART_STALE_MS) {
      left++
      continue
    }
    await fs.promises.rm(full, { recursive: true, force: true }).catch(() => undefined)
  }
  if (left === 0) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  return left === 0
}

export async function sweepKept(base: string, d: SweepDeps): Promise<SweepResult> {
  const now = d.now ?? Date.now()
  const r: SweepResult = { removedThreads: 0, removedProjects: 0, expired: 0 }
  const projects = await fs.promises.readdir(base, { withFileTypes: true }).catch(() => [])
  for (const p of projects) {
    if (!p.isDirectory() || !safeId(p.name)) continue
    const pdir = path.join(base, p.name)
    const projectGone = !d.projectExists(p.name)
    const threads = await fs.promises.readdir(pdir, { withFileTypes: true }).catch(() => [])
    let left = 0
    const breather = createYielder(SWEEP_BATCH)
    for (const t of threads) {
      await breather()
      if (!t.isDirectory() || !safeId(t.name)) {
        left++
        continue
      }
      const tdir = path.join(pdir, t.name)
      let state: JobKeepState | null
      if (projectGone) state = 'gone'
      else if (d.jobState) state = d.jobState(p.name, t.name)
      else state = d.threadAlive?.(p.name, t.name) === false ? 'gone' : null
      const empty = await sweepThread(tdir, state, now, r, d.log)
      if (state === 'gone' && empty) {
        await fs.promises.rm(tdir, { recursive: true, force: true })
        if (!projectGone) {
          r.removedThreads++
          d.log?.(`kept files: removed the copies of ${p.name}/${t.name}: its conversation is gone`)
        }
      } else left++
    }
    if (projectGone && left === 0) {
      await fs.promises.rm(pdir, { recursive: true, force: true })
      r.removedProjects++
      d.log?.(`kept files: removed the copies of removed project ${p.name}`)
    }
  }
  if (r.expired || r.removedThreads || r.removedProjects) forgetStoreBytes(base)
  return r
}
