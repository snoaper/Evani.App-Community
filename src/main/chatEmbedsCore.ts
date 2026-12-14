// What the orchestrator shows inside its chat (show_in_chat, the Evani Bible ORCH-35; src/shared/chatEmbeds.ts), the
// main-process side without Electron: where a named file really is (the same rules as every Open button), Evani.App's
// own copy of it, what the window gets to show, and the chat embeds' retention hold.
//
// The store, in Evani.App's data folder (never a project folder):
//
//   <userData>/chat-embeds/<projectId>/<embedId>/embed.json       the embed as the chat shows it (title, items, when)
//   <userData>/chat-embeds/<projectId>/<embedId>/<key>.json       one item: its original, what was copied, or why not
//   <userData>/chat-embeds/<projectId>/<embedId>/<key>/<...>      the copy: the file (a page, a .gltf or an .obj with the
//                                                                files it loads, kept in their folders)
//
// Copy only: the original is never moved, changed or deleted. The window is shown the copy (what was shown in the chat
// stays what it was); with no copy (the file is over EMBED_FILE_MAX_BYTES, or the store is full) the original, while it
// is there.
//
// The hold (owner's card answer, 2026-11-15: "As long as the chat is kept"): a chat embed's copy stays for as long as its
// chat is kept, which is as long as its project is in Evani.App. sweepChatEmbeds is the only thing that removes anything
// here, and only a removed project's folder. chatEmbedHoldReason is the hold every clean-up must ask before it removes a
// file (Disk clean-up's deleteItems asks it, and the one removal gate will): non-null for anything in this store, and for
// an original a held embed could not copy. Tests: tests/chatEmbeds.test.mjs (real folders).

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { MAX_EMBED_ITEMS, EMBED_WORDS, embedKindOfFile, embedUrlOf, isEmbedId, isItemKey, isLocalEmbedUrl, parseEmbed, type ChatEmbed, type ChatEmbedItem, type EmbedKind, type EmbedOpen, type EmbedPlaceInfo, type EmbedRevealResult } from '../shared/chatEmbeds'
import { ARTIFACT_MESSAGES } from '../shared/artifacts'
import { extOfFile } from '../shared/fileKinds'
import { checkPlainRel, GuardError } from './assetGuard'
import { isSafeForSystem } from './artifactsCore'
import { planPage } from './keptPicturesCore'
import { fromGitBash, inside } from './projectFilesCore'
import { runNow, runPaced, type Paced } from './pacedCore'

export const CHAT_EMBEDS_DIR = 'chat-embeds'
export const EMBED_FILE_MAX_BYTES = 200 * 1024 * 1024 // one item (with what it loads): over this, no copy
export const EMBED_STORE_MAX_BYTES = 6 * 1024 * 1024 * 1024 // the whole store: past this, new items aren't copied
export const EMBED_TEXT_MAX_BYTES = 1024 * 1024 // a note or text file is shown up to this much
const SET_MAX_FILES = 300
const PART_STALE_MS = 10 * 60_000
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/

export const CHAT_HOLD_WHY = 'Shown in the orchestrator’s chat: Evani.App keeps it for as long as the chat is kept'
export const CHAT_HOLD_UNKNOWN_WHY = 'Evani.App’s chat may be showing it, and that can’t be checked just now, so it stays'

export const newEmbedId = (): string => `e${crypto.randomBytes(6).toString('hex')}`

const caseless = process.platform === 'win32' || process.platform === 'darwin'
const norm = (p: string): string => {
  const r = path.resolve(p)
  return caseless ? r.toLowerCase() : r
}

export function embedDir(base: string, projectId: string, embedId: string): string | null {
  if (!SAFE_ID.test(projectId) || !isEmbedId(embedId)) return null
  return path.join(base, projectId, embedId)
}

// ---- Where a named file really is ----

export type EmbedPlace = { ok: true; full: string; name: string; kind: EmbedKind; rel?: string } | { ok: false; message: string }

async function underAny(file: string, folders: readonly string[]): Promise<boolean> {
  for (const f of folders) {
    if (!f) continue
    const named = path.resolve(f)
    const real = await fs.promises.realpath(named).catch(() => named)
    if (inside(named, file, true) || inside(real, file, true)) return true
  }
  return false
}

// No streams, device names, trailing dots or .git anywhere in it.
function plainName(full: string): boolean {
  const { root } = path.parse(full)
  try {
    checkPlainRel(full.slice(root.length).split(path.sep).filter(Boolean).join('/'))
    return true
  } catch {
    return false
  }
}

// A path the orchestrator wrote (relative to the project, absolute, or Git Bash's /c/...), to the real file: the
// rules of every Open button on Evani.App's own window (artifactsCore.ts planOpen): never a network or device path,
// never the API keys folder, a link judged by where it really leads. `rel`: its place inside the project, when it is.
export async function placeEmbedFile(root: string, given: unknown, keysFolders: readonly string[]): Promise<EmbedPlace> {
  if (typeof given !== 'string' || !given.trim() || given.length > 1000 || given.includes('\0')) return { ok: false, message: ARTIFACT_MESSAGES.missing }
  const text = fromGitBash(given.trim())
  if (/^[\\/]{2}/.test(text)) return { ok: false, message: ARTIFACT_MESSAGES.network }
  const base = path.resolve(root)
  const full = path.resolve(base, text)
  if (await underAny(full, keysFolders)) return { ok: false, message: ARTIFACT_MESSAGES.keys }
  if (!plainName(full)) return { ok: false, message: ARTIFACT_MESSAGES.notAllowed }
  const real = await fs.promises.realpath(full).catch(() => null)
  const st = real ? await fs.promises.stat(real).catch(() => null) : null
  if (!real || !st || !st.isFile()) return { ok: false, message: ARTIFACT_MESSAGES.missing }
  if (await underAny(real, keysFolders)) return { ok: false, message: ARTIFACT_MESSAGES.keys }
  if (!plainName(real)) return { ok: false, message: ARTIFACT_MESSAGES.notAllowed }
  const kind = embedKindOfFile(full)
  // A link named like one thing that leads to another is shown as a plain file.
  const shown: EmbedKind = embedKindOfFile(real) === kind ? kind : 'file'
  const realBase = await fs.promises.realpath(base).catch(() => base)
  const rel = inside(base, full) && inside(realBase, real) ? path.relative(realBase, real).split(path.sep).join('/') : undefined
  return { ok: true, full: real, name: path.basename(full), kind: shown, ...(rel ? { rel } : {}) }
}

// ---- What a copy of one item holds ----

interface SetPlan {
  root: string // the folder the copy is made of
  entry: string // the item's own file inside it
  files: { full: string; rel: string; size: number }[]
  bytes: number
  tooBig: boolean
}

const isFsRoot = (d: string): boolean => path.dirname(d) === d

// The files a model loads by name: a .gltf's buffers and pictures, an .obj's .mtl and the pictures it names.
export function modelReferences(text: string, ext: string): string[] {
  const out: string[] = []
  const add = (u: unknown) => {
    if (typeof u !== 'string' || !u || /^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith('/') || u.includes('\0')) return
    let d = u
    try {
      d = decodeURIComponent(u)
    } catch {
      /* as written */
    }
    if (!out.includes(d)) out.push(d)
  }
  if (ext === 'gltf') {
    try {
      const j = JSON.parse(text) as { buffers?: { uri?: unknown }[]; images?: { uri?: unknown }[] }
      for (const b of j.buffers ?? []) add(b?.uri)
      for (const i of j.images ?? []) add(i?.uri)
    } catch {
      /* not JSON: nothing more */
    }
  } else if (ext === 'obj') {
    for (const m of text.matchAll(/^mtllib\s+(.+?)\s*$/gm)) add(m[1])
  } else if (ext === 'mtl') {
    for (const m of text.matchAll(/^\s*(?:map_\w+|bump|disp|decal|refl|norm)\s+(?:-\S+\s+\S+\s+)*(\S+)\s*$/gim)) add(m[1])
  }
  return out
}

async function planModelSet(full: string, keysFolders: readonly string[]): Promise<SetPlan> {
  const dir = path.dirname(full)
  const roots: string[] = []
  for (let d = dir, i = 0; i < 3 && !isFsRoot(d); i++, d = path.dirname(d)) roots.push(d)
  if (!roots.length) roots.push(dir)
  const size = (await fs.promises.stat(full)).size
  const files = new Map<string, number>([[full, size]])
  let bytes = size
  let level = 0
  let tooBig = size > EMBED_FILE_MAX_BYTES
  const queue = [full]
  while (queue.length && !tooBig && files.size < SET_MAX_FILES) {
    const file = queue.shift()!
    const ext = extOfFile(file)
    if (!['gltf', 'obj', 'mtl'].includes(ext)) continue
    const text = await fs.promises.readFile(file, 'utf8').catch(() => '')
    for (const ref of modelReferences(text.slice(0, 8 * 1024 * 1024), ext)) {
      const cand = path.resolve(path.dirname(file), ...ref.split(/[\\/]/))
      const real = await fs.promises.realpath(cand).catch(() => null)
      if (!real || files.has(real) || !plainName(real) || (await underAny(real, keysFolders))) continue
      const at = roots.findIndex((r) => inside(r, real))
      if (at < 0) continue
      const st = await fs.promises.stat(real).catch(() => null)
      if (!st?.isFile()) continue
      if (bytes + st.size > EMBED_FILE_MAX_BYTES) {
        tooBig = true
        break
      }
      level = Math.max(level, at)
      files.set(real, st.size)
      bytes += st.size
      queue.push(real)
    }
  }
  const root = roots[level]
  const rel = (f: string) => path.relative(root, f).split(path.sep).join('/')
  return { root, entry: rel(full), files: [...files].map(([f, s]) => ({ full: f, rel: rel(f), size: s })), bytes, tooBig }
}

async function planSet(full: string, kind: EmbedKind, keysFolders: readonly string[]): Promise<SetPlan> {
  if (kind === 'page') {
    const p = await planPage(full, keysFolders)
    return { root: p.root, entry: p.entry, files: p.files, bytes: p.bytes, tooBig: p.tooBig }
  }
  if (kind === 'model' && ['gltf', 'obj'].includes(extOfFile(full))) return planModelSet(full, keysFolders)
  const size = (await fs.promises.stat(full)).size
  const name = path.basename(full)
  return { root: path.dirname(full), entry: name, files: [{ full, rel: name, size }], bytes: size, tooBig: size > EMBED_FILE_MAX_BYTES }
}

// ---- The store's size (counted now and then, kept up to date in between) ----

const usage = new Map<string, { bytes: number; at: number }>()

async function treeBytes(dir: string): Promise<number> {
  let n = 0
  const stack = [dir]
  while (stack.length) {
    const d = stack.pop()!
    for (const e of await fs.promises.readdir(d, { withFileTypes: true }).catch(() => [])) {
      const f = path.join(d, e.name)
      if (e.isDirectory()) stack.push(f)
      else if (e.isFile()) n += (await fs.promises.stat(f).catch(() => null))?.size ?? 0
    }
  }
  return n
}

export async function embedStoreBytes(base: string, now = Date.now()): Promise<number> {
  const u = usage.get(base)
  if (u && now - u.at < 10 * 60_000) return u.bytes
  const bytes = await treeBytes(base)
  usage.set(base, { bytes, at: now })
  return bytes
}

// ---- Keeping one embed ----

export interface ItemMeta {
  key: string
  original: string // the real file it was made from
  name: string
  kind: EmbedKind
  keptAt?: number
  bytes?: number
  entry?: string // its file inside <key>/
  noCopy?: 'too-big' | 'full'
}

const metaFile = (dir: string, key: string) => path.join(dir, `${key}.json`)

export function readItemMeta(dir: string, key: string): ItemMeta | null {
  if (!isItemKey(key)) return null
  try {
    const m = JSON.parse(fs.readFileSync(metaFile(dir, key), 'utf8')) as ItemMeta
    return m && typeof m.original === 'string' && m.key === key ? m : null
  } catch {
    return null
  }
}

// Whole or not at all, and on the disk before it takes its name (a power cut never leaves a note cut short under its
// real name: the hold reads these notes).
async function writeJson(file: string, value: unknown): Promise<void> {
  const part = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.part`
  const handle = await fs.promises.open(part, 'w')
  try {
    await handle.writeFile(JSON.stringify(value, null, 1))
    await handle.sync().catch(() => undefined)
  } finally {
    await handle.close()
  }
  await fs.promises.rename(part, file)
}

// Copy one item in. Whole or not at all: a half-made copy is never left under the real name.
async function keepItem(base: string, dir: string, key: string, place: Extract<EmbedPlace, { ok: true }>, keysFolders: readonly string[], now: number): Promise<ItemMeta> {
  const meta: ItemMeta = { key, original: place.full, name: place.name, kind: place.kind }
  const plan = await planSet(place.full, place.kind, keysFolders).catch(() => null)
  if (!plan || plan.tooBig) {
    meta.noCopy = 'too-big'
  } else if ((await embedStoreBytes(base, now)) + plan.bytes > EMBED_STORE_MAX_BYTES) {
    meta.noCopy = 'full'
  } else {
    const target = path.join(dir, key)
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
    const u = usage.get(base)
    if (u) usage.set(base, { bytes: u.bytes + plan.bytes, at: u.at })
    meta.keptAt = now
    meta.bytes = plan.bytes
    meta.entry = plan.entry
  }
  // (The hold first: an original with no copy is held from the moment that is known, before its note is written.)
  if (meta.noCopy) holdIndexAdd(base, meta.original)
  await writeJson(metaFile(dir, key), meta)
  return meta
}

export interface EmbedRequestItem {
  path?: unknown
  url?: unknown
  title?: unknown
}

export type EmbedMade = { ok: true; embed: ChatEmbed; notes: string[] } | { ok: false; message: string }

const titleOf = (t: unknown): string => (typeof t === 'string' ? t.replace(/\s+/g, ' ').trim().slice(0, 120) : '')

// show_in_chat's work: each item checked and kept; the embed written down. Any item that can't be shown stops the call
// with plain words for the orchestrator (nothing half-shown).
export async function makeEmbed(
  base: string,
  project: { id: string; path: string },
  req: { title?: unknown; items: EmbedRequestItem[] },
  o: { keysFolders: readonly string[]; now?: number; id?: string }
): Promise<EmbedMade> {
  const now = o.now ?? Date.now()
  const asked = req.items.filter(Boolean).slice(0, MAX_EMBED_ITEMS + 1)
  if (!asked.length) return { ok: false, message: 'Give a path (a file) or a url (a web address) to show.' }
  if (asked.length > MAX_EMBED_ITEMS) return { ok: false, message: `At most ${MAX_EMBED_ITEMS} things side by side.` }
  const id = o.id && isEmbedId(o.id) ? o.id : newEmbedId()
  const dir = embedDir(base, project.id, id)
  if (!dir) return { ok: false, message: 'This project can’t keep things shown in its chat.' }
  const places: ({ url: string; title: string } | { place: Extract<EmbedPlace, { ok: true }>; given: string; title: string })[] = []
  for (const it of asked) {
    const hasPath = typeof it.path === 'string' && it.path.trim() !== ''
    const hasUrl = typeof it.url === 'string' && it.url.trim() !== ''
    if (hasPath === hasUrl) return { ok: false, message: 'Each thing needs exactly one of path (a file) or url (a web address).' }
    if (hasUrl) {
      const url = embedUrlOf(it.url)
      if (!url) return { ok: false, message: `The chat shows https pages, and http pages only on this computer (localhost, 127.0.0.1): ${String(it.url).slice(0, 120)}` }
      places.push({ url, title: titleOf(it.title) })
      continue
    }
    const place = await placeEmbedFile(project.path, it.path, o.keysFolders)
    if (!place.ok) return { ok: false, message: `${String(it.path).slice(0, 200)}: ${place.message}` }
    places.push({ place, given: String(it.path).trim(), title: titleOf(it.title) })
  }
  await fs.promises.mkdir(dir, { recursive: true })
  const items: ChatEmbedItem[] = []
  const notes: string[] = []
  for (let i = 0; i < places.length; i++) {
    const key = `i${i}`
    const p = places[i]
    if ('url' in p) {
      let host = p.url
      try {
        const u = new URL(p.url)
        host = u.host + (u.pathname === '/' ? '' : u.pathname)
      } catch {
        /* as written */
      }
      items.push({ key, kind: 'page', title: p.title || host, url: p.url })
      continue
    }
    const meta = await keepItem(base, dir, key, p.place, o.keysFolders, now)
    if (meta.noCopy) notes.push(`${p.place.name}: ${meta.noCopy === 'too-big' ? `over ${EMBED_FILE_MAX_BYTES / 1024 / 1024} MB, so no copy is kept: it shows while its file is there` : 'the store of kept copies is full, so no copy is kept: it shows while its file is there'}.`)
    items.push({
      key,
      kind: p.place.kind,
      title: p.title || p.place.name,
      path: p.given,
      ...(meta.bytes !== undefined ? { bytes: meta.bytes } : {}),
      ...(meta.noCopy ? { noCopy: meta.noCopy } : {})
    })
  }
  const embed: ChatEmbed = { id, title: titleOf(req.title) || items[0].title, items, at: now }
  await writeJson(path.join(dir, 'embed.json'), embed)
  return { ok: true, embed, notes }
}

export function readEmbed(base: string, projectId: string, embedId: string): ChatEmbed | null {
  const dir = embedDir(base, projectId, embedId)
  if (!dir) return null
  try {
    return parseEmbed(JSON.parse(fs.readFileSync(path.join(dir, 'embed.json'), 'utf8')))
  } catch {
    return null
  }
}

// ---- What the window may load (the asset protocol's /ce/ route) ----

// One file of an item, by its path inside the item (URL path segments, still encoded): inside its copy, or, for an
// item with no copy, inside its original's folder (its own file and what it loads). Null: not one of its files.
export function embedFileOf(base: string, projectId: string, embedId: string, key: string, segments: string[], keysFolders: readonly string[] = []): string | null {
  const dir = embedDir(base, projectId, embedId)
  if (!dir || !isItemKey(key) || !segments.length || segments.length > 12) return null
  let rel: string
  try {
    rel = checkPlainRel(segments.map((s) => decodeURIComponent(s)).join('/'))
  } catch {
    return null
  }
  const meta = readItemMeta(dir, key)
  if (!meta) return null
  const root = meta.noCopy ? path.dirname(meta.original) : path.join(dir, key)
  const full = path.resolve(root, ...rel.split('/'))
  if (!inside(root, full)) return null
  try {
    const real = fs.realpathSync(full)
    const realRoot = fs.realpathSync(root)
    if (!inside(realRoot, real) || !fs.statSync(real).isFile()) return null
    if (meta.noCopy) {
      // The original's own folder: only a plain name, never the keys folder.
      if (!plainName(real)) return null
      for (const f of keysFolders) if (f && inside(path.resolve(f), real, true)) return null
    }
    return real
  } catch {
    return null
  }
}

// ---- What the window gets when one opens ----

export interface OpenEmbedDeps {
  assetBase: string // vibedeck-asset://<token>
  keysFolders: readonly string[]
  servePage(full: string, root: string): Promise<string> // a page's address on this computer
  probeUrl?(url: string): Promise<'ok' | 'down' | 'refuses'> // an address: does it answer, and may it be framed
}

// Does a page's answer refuse to be shown inside another app? X-Frame-Options, or a frame-ancestors rule that doesn't
// let any page frame it.
export function framingRefused(get: (name: string) => string | null): boolean {
  const xfo = (get('x-frame-options') ?? '').trim().toLowerCase()
  if (xfo === 'deny' || xfo === 'sameorigin' || xfo.startsWith('allow-from')) return true
  const csp = get('content-security-policy') ?? ''
  const fa = /(?:^|;)\s*frame-ancestors\s+([^;]*)/i.exec(csp)?.[1]?.trim().toLowerCase()
  return fa !== undefined && !fa.split(/\s+/).includes('*')
}

const encodeRel = (rel: string): string => rel.split('/').map(encodeURIComponent).join('/')

function goneWords(meta: ItemMeta | null, item: ChatEmbedItem): string {
  const why = meta?.noCopy ?? item.noCopy
  return why === 'too-big' ? EMBED_WORDS.goneNoCopy : why === 'full' ? EMBED_WORDS.goneFull : EMBED_WORDS.gone
}

async function readText(file: string): Promise<{ text: string; clipped: boolean }> {
  const handle = await fs.promises.open(file, 'r')
  try {
    const buf = Buffer.alloc(EMBED_TEXT_MAX_BYTES + 1)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    return { text: buf.subarray(0, Math.min(bytesRead, EMBED_TEXT_MAX_BYTES)).toString('utf8'), clipped: bytesRead > EMBED_TEXT_MAX_BYTES }
  } finally {
    await handle.close()
  }
}

export async function openEmbedItem(base: string, project: { id: string; path: string }, embedId: string, key: string, d: OpenEmbedDeps): Promise<EmbedOpen> {
  const embed = readEmbed(base, project.id, embedId)
  const item = embed?.items.find((i) => i.key === key)
  if (!embed || !item) return { action: 'gone', message: EMBED_WORDS.gone }
  if (item.url) {
    const reach = d.probeUrl ? await d.probeUrl(item.url).catch(() => undefined) : undefined
    return { action: 'page', url: item.url, name: item.title, local: isLocalEmbedUrl(item.url), ...(reach ? { reach } : {}) }
  }
  const dir = embedDir(base, project.id, embedId)!
  const meta = readItemMeta(dir, key)
  if (!meta) return { action: 'gone', message: EMBED_WORDS.gone }
  // The copy, else (no copy kept) the original while it is there.
  let entryFull: string
  let entryRel: string
  let root: string
  if (!meta.noCopy && meta.entry) {
    root = path.join(dir, key)
    entryRel = meta.entry
    entryFull = path.join(root, ...meta.entry.split('/'))
    if (!fs.existsSync(entryFull)) return { action: 'gone', message: EMBED_WORDS.gone }
  } else {
    const place = await placeEmbedFile(project.path, meta.original, d.keysFolders)
    if (!place.ok) return { action: 'gone', message: goneWords(meta, item) }
    root = path.dirname(place.full)
    entryRel = path.basename(place.full)
    entryFull = place.full
  }
  const name = meta.name
  const ext = extOfFile(name)
  // Its original's place in the project, while it is there (the window's Open in Viewer tab).
  const now = await placeEmbedFile(project.path, meta.original, d.keysFolders).catch(() => null)
  const rel = now?.ok && now.rel ? { rel: now.rel } : {}
  try {
    switch (meta.kind) {
      case 'image':
      case 'video':
      case 'audio':
      case 'model':
      case 'pdf':
        return { action: meta.kind, src: `${d.assetBase}/ce/${project.id}/${embedId}/${key}/${encodeRel(entryRel)}`, name, ext, ...rel }
      case 'markdown':
      case 'text': {
        const t = await readText(entryFull)
        return { action: meta.kind, name, text: t.text, clipped: t.clipped, ext, ...rel }
      }
      case 'page':
        return { action: 'page', url: await d.servePage(entryFull, root), name, local: true }
      default:
        return { action: 'file', name, ...(meta.bytes !== undefined ? { bytes: meta.bytes } : {}), canOpen: isSafeForSystem(name) }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { action: 'gone', message: goneWords(meta, item) }
    return { action: 'error', message: e instanceof GuardError ? e.message : EMBED_WORDS.failed }
  }
}

// A model or picture the chat keeps, as the Viewer tab reads it when the project's folder doesn't hold it
// (viewerPinsCore.ts): its address after the asset base ("/ce/..."), its real file and its name, found exactly as the
// chat's own viewer finds it (the kept copy, else the original while it is there). null: not a model or picture, or gone.
export async function keptFileOf(base: string, project: { id: string; path: string }, embedId: string, key: string, keysFolders: readonly string[]): Promise<{ src: string; full: string; name: string } | null> {
  const r = await openEmbedItem(base, project, embedId, key, {
    assetBase: '',
    keysFolders,
    servePage: async () => {
      throw new Error('Not a page')
    }
  })
  if (r.action !== 'model' && r.action !== 'image') return null
  const head = `/ce/${project.id}/${embedId}/${key}/`
  if (!r.src.startsWith(head) || r.src.length === head.length) return null
  const full = embedFileOf(base, project.id, embedId, key, r.src.slice(head.length).split('/'), keysFolders)
  return full ? { src: r.src, full, name: r.name } : null
}

// The file the computer's own app gets, or File Explorer shows: the original while it is there, else the copy.
export async function embedFileForSystem(base: string, project: { id: string; path: string }, embedId: string, key: string, keysFolders: readonly string[]): Promise<{ full: string; name: string; safe: boolean } | null> {
  const dir = embedDir(base, project.id, embedId)
  const meta = dir ? readItemMeta(dir, key) : null
  if (!dir || !meta) return null
  const place = await placeEmbedFile(project.path, meta.original, keysFolders)
  if (place.ok) return { full: place.full, name: meta.name, safe: isSafeForSystem(meta.name) && isSafeForSystem(place.full) }
  if (!meta.noCopy && meta.entry) {
    const full = path.join(dir, key, ...meta.entry.split('/'))
    if (fs.existsSync(full)) return { full, name: meta.name, safe: isSafeForSystem(meta.name) }
  }
  return null
}

// "Copy path" / "Copy link" for one item of an embed: the full path of the file it was made from (what the viewer shows),
// or the address of a url item. Only an item of this embed; nothing is read from the disk but its own record.
export function embedPlaceOf(base: string, project: { id: string; path: string }, embedId: string, key: string): EmbedPlaceInfo {
  const embed = readEmbed(base, project.id, embedId)
  const item = embed?.items.find((i) => i.key === key)
  if (!embed || !item) return { ok: false, message: EMBED_WORDS.gone }
  if (item.url && !item.path) return { ok: true, url: item.url }
  const dir = embedDir(base, project.id, embedId)
  const original = (dir ? readItemMeta(dir, key)?.original : undefined) ?? item.path
  if (!original) return { ok: false, message: EMBED_WORDS.gone }
  return { ok: true, path: path.resolve(project.path, fromGitBash(original)) }
}

// "Open folder": Explorer with the file selected, via the one safe call (showItemInFolder takes a path, never a command
// line). The original while it is there; else Evani.App's kept copy, said plainly; else the plain words why not. Never
// throws and never fails silently.
export async function revealEmbedItem(
  base: string,
  project: { id: string; path: string },
  embedId: string,
  key: string,
  keysFolders: readonly string[],
  d: { showItemInFolder(full: string): void }
): Promise<EmbedRevealResult> {
  try {
    const dir = embedDir(base, project.id, embedId)
    const meta = dir ? readItemMeta(dir, key) : null
    if (!dir || !meta) return { ok: false, message: EMBED_WORDS.gone }
    const place = await placeEmbedFile(project.path, meta.original, keysFolders)
    if (place.ok) {
      d.showItemInFolder(place.full)
      return { ok: true, shown: 'original' }
    }
    if (!meta.noCopy && meta.entry) {
      const kept = path.join(dir, key, ...meta.entry.split('/'))
      if (fs.existsSync(kept)) {
        d.showItemInFolder(kept)
        return { ok: true, shown: 'kept', message: EMBED_WORDS.revealKept }
      }
    }
    if (place.message !== ARTIFACT_MESSAGES.missing) return { ok: false, message: place.message }
    return { ok: false, message: meta.noCopy === 'too-big' ? EMBED_WORDS.revealGoneNoCopy : meta.noCopy === 'full' ? EMBED_WORDS.revealGoneFull : EMBED_WORDS.revealGone }
  } catch {
    return { ok: false, message: 'That didn’t open. Try again in a moment.' }
  }
}

// ---- The hold ----

// Originals a held embed could not copy (too big, store full), by their real path: they stay while the chat is kept.
// Unknown is never "nothing held": a part of the store that can't be listed, or an item's note that can't be read
// when the embed's own record can't say what it held, holds everything until it reads again.
interface HoldIndex {
  disk: Set<string> // read from the store
  added: Set<string> // what this program kept without a copy since it started (held from that moment)
  unknown: string | null // the first thing that couldn't be read
  at: number
}
const holdIndex = new Map<string, HoldIndex>()
const HOLD_RETRY_MS = 2_000 // a store that couldn't be read is read again after this (it may have been mended)
const ITEM_NOTE = /^(i\d+)\.json$/
const errCode = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? ''
const realOr = (p: string): string => {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return p
  }
}
// A path that says where it is on this computer (never one that only starts at "the current drive").
const placed = (p: string): boolean => (process.platform === 'win32' ? /^[a-zA-Z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/?.]/.test(p) : path.isAbsolute(p))

// What one item's note holds: the original it could not copy, nothing (null), or it can't be told (undefined).
function heldByItem(dir: string, key: string): string | null | undefined {
  const file = metaFile(dir, key)
  let note: unknown
  try {
    note = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    if (errCode(e) === 'ENOENT') return null
    note = undefined
  }
  if (note && typeof note === 'object' && !Array.isArray(note)) {
    const m = note as Partial<ItemMeta>
    if (!m.noCopy) return null
    if (typeof m.original === 'string' && placed(m.original)) return m.original
  }
  // The note can't be read (cut short, damaged), or says "no copy" without saying of what. The embed's own record
  // (embed.json, written after its notes) says the same in other words: whether this item has a copy, and the path it
  // was shown by. A record older than the note, or one that can't be read either, can't say.
  try {
    const record = path.join(dir, 'embed.json')
    if (fs.statSync(record).mtimeMs < fs.statSync(file).mtimeMs) return undefined
    const raw = JSON.parse(fs.readFileSync(record, 'utf8')) as { items?: unknown }
    const item = (Array.isArray(raw?.items) ? raw.items : []).find((i) => !!i && typeof i === 'object' && (i as { key?: unknown }).key === key) as { noCopy?: unknown; path?: unknown; url?: unknown } | undefined
    if (!item) return undefined
    if (!item.noCopy) return null
    const given = typeof item.path === 'string' ? fromGitBash(item.path.trim()) : ''
    return placed(given) ? path.resolve(given) : undefined
  } catch {
    return undefined
  }
}

// Every original a "no copy" note names, read a step at a time (pacedCore.ts): straight through for an ask that can't
// wait, or handing the main process back between notes (chatEmbedHoldReasonLater, Disk clean-up's checks).
function* readHoldsSteps(base: string): Paced<{ disk: Set<string>; unknown: string | null }> {
  const disk = new Set<string>()
  let unknown: string | null = null
  const list = (dir: string): fs.Dirent[] => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      if (errCode(e) !== 'ENOENT') unknown ??= dir
      return []
    }
  }
  const isDir = (e: fs.Dirent, full: string): boolean => {
    if (e.isDirectory()) return true
    if (!e.isSymbolicLink()) return false
    try {
      return fs.statSync(full).isDirectory()
    } catch (err) {
      if (errCode(err) !== 'ENOENT') unknown ??= full
      return false
    }
  }
  for (const p of list(base)) {
    const pdir = path.join(base, p.name)
    if (!isDir(p, pdir)) continue
    for (const e of list(pdir)) {
      yield
      const edir = path.join(pdir, e.name)
      if (!isEmbedId(e.name) || !isDir(e, edir)) continue
      for (const k of list(edir)) {
        const key = ITEM_NOTE.exec(k.name)?.[1]
        if (!key) continue
        yield
        const original = heldByItem(edir, key)
        if (original === undefined) unknown ??= path.join(edir, k.name)
        else if (original) {
          disk.add(norm(original))
          disk.add(norm(realOr(original)))
        }
      }
    }
  }
  return { disk, unknown }
}

function* loadHoldSteps(base: string, now = Date.now()): Paced<HoldIndex> {
  const known = holdIndex.get(base)
  // (Read once, as before; what this program keeps since is added as it is kept. Only a store that couldn't be read
  // is read again.)
  if (known && (!known.unknown || (now >= known.at && now - known.at < HOLD_RETRY_MS))) return known
  const read = yield* readHoldsSteps(base)
  // (Read in pieces: one read meanwhile, by an ask that couldn't wait, stays, with what it was told since.)
  const cur = holdIndex.get(base)
  if (cur && cur !== known) return cur
  const ix: HoldIndex = { ...read, added: cur?.added ?? new Set<string>(), at: now }
  holdIndex.set(base, ix)
  return ix
}

const loadHoldIndex = (base: string, now = Date.now()): HoldIndex => runNow(loadHoldSteps(base, now))

function holdIndexAdd(base: string, original: string): void {
  const added = (holdIndex.get(base) ?? loadHoldIndex(base)).added
  added.add(norm(original))
  added.add(norm(realOr(original)))
}

// As after a restart: nothing remembered (tests).
export function forgetChatHolds(): void {
  holdIndex.clear()
}

// Set once by the app (chatEmbeds.ts): where the store is, so clean-ups can ask without knowing it.
let storeBase: string | null = null
export function setChatEmbedsBase(base: string): void {
  storeBase = base
}
export const chatEmbedsBase = (): string | null => storeBase

// THE HOLD: may a clean-up remove this file or folder? Non-null (the plain reason) when it must not: it is in the
// chat embeds' store (`base`'s), it is an original a held embed could not copy, or it is a folder that holds one; or
// the store's notes can't all be read, so that can't be told (CHAT_HOLD_UNKNOWN_WHY: unknown is held).
// Every removal path asks this (Disk clean-up's deleteItems; the one removal gate when it lands).
export function chatEmbedHoldReason(abs: string, base: string | null = storeBase): string | null {
  return runNow(chatHoldSteps(abs, base))
}

// The same answer, handing the main process back while the store is read (Disk clean-up's checks).
export function chatEmbedHoldReasonLater(abs: string, base: string | null = storeBase): Promise<string | null> {
  return runPaced(chatHoldSteps(abs, base))
}

export function* chatHoldSteps(abs: string, base: string | null = storeBase): Paced<string | null> {
  if (!base || typeof abs !== 'string' || !abs) return null
  // As written (Git Bash's /c/... too) and where it really is (a short 8.3 name, a link): either way.
  const at = fromGitBash(abs.trim())
  const forms = [...new Set([norm(at), norm(realOr(at))])].map((f) => f.replace(/[\\/]+$/, ''))
  const bases = [...new Set([norm(base), norm(realOr(base))])]
  for (const a of forms) for (const b of bases) if (a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep)) return CHAT_HOLD_WHY
  const ix = yield* loadHoldSteps(base)
  if (ix.unknown) return CHAT_HOLD_UNKNOWN_WHY
  for (const a of forms) for (const set of [ix.disk, ix.added]) for (const o of set) if (o === a || o.startsWith(a + path.sep)) return CHAT_HOLD_WHY
  return null
}

// The store's only removal: the folders of projects that are no longer in Evani.App (their chat is gone), and copies a
// crash left half-made. Nothing else, ever: a project's embeds stay for as long as its chat is kept.
export async function sweepChatEmbeds(base: string, d: { projectExists(projectId: string): boolean; now?: number; log?(line: string): void }): Promise<{ removedProjects: number }> {
  const now = d.now ?? Date.now()
  let removedProjects = 0
  const projects = await fs.promises.readdir(base, { withFileTypes: true }).catch(() => [])
  for (const p of projects) {
    if (!p.isDirectory() || !SAFE_ID.test(p.name)) continue
    const pdir = path.join(base, p.name)
    if (!d.projectExists(p.name)) {
      await fs.promises.rm(pdir, { recursive: true, force: true })
      removedProjects++
      d.log?.(`chat embeds: removed the copies of removed project ${p.name}`)
      continue
    }
    for (const e of await fs.promises.readdir(pdir, { withFileTypes: true }).catch(() => [])) {
      if (!isEmbedId(e.name)) continue
      const edir = path.join(pdir, e.name)
      for (const n of await fs.promises.readdir(edir).catch(() => [] as string[])) {
        if (!n.endsWith('.part')) continue
        const st = await fs.promises.stat(path.join(edir, n)).catch(() => null)
        if (st && now - st.mtimeMs > PART_STALE_MS) await fs.promises.rm(path.join(edir, n), { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }
  if (removedProjects) {
    usage.delete(base)
    holdIndex.delete(base)
  }
  return { removedProjects }
}
