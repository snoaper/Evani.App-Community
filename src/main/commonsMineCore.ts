// Evani.commons "My items (unofficial)": the store, without Electron (the rules and words: src/shared/commonsMine.ts;
// wired in commons.ts and commonsCore.ts; docs/evani-commons.md section 5.6).
//
//   <Evani.App data folder>/commons-global/my-items.json      { v: 1, items: { <id>: MyItem } }, one list for the PC
//   <Evani.App data folder>/commons-global/my-items/<id>/<style>/reference-<sha12>.<ext>   each item's own pictures
//
// Every project reads the same list, so an item added in one project shows in all of them. When an item is used in a
// project (added there, or picked in a column, from the owner's click), its reference picture is copied into that
// project at .evani/commons/mine/<id>/<style>/reference-<sha12>.<ext>, never over another file: the tab, its author and
// its reviewer read it there like any other reference.
//
// Nothing here talks to a network. shareBlock is the backend's refusal: a package that names a My item, comes from the
// My items folder or carries one of their reference pictures is never offered or uploaded (commonsCore.ts share,
// answer; any automatic upload calls it too).

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { PACKAGE_FILES, PROMPT_MAX, PROMPT_MIN, STYLE_RE, SHA256_HEX_RE, referencePromptProblem } from '../../platform/protocol/commons'
import type { ZipFile } from '../../platform/protocol/strictZip'
import { atomicRenameSync } from './atomicRenameCore'
import {
  MY_ITEMS_DIR,
  MY_ITEMS_FILE,
  MY_ITEMS_LABEL,
  MY_ITEMS_MAX,
  MY_ITEMS_STAY_NOTE,
  MY_ITEMS_TIER,
  MY_ITEM_ID_RE,
  MY_ITEM_PICTURE_MAX_BYTES,
  MY_ITEM_PICTURE_TYPES,
  OWN_BLOCK_PREFIX,
  extOf,
  isMyItemKey,
  myItemKey,
  myItemNameProblem,
  myItemProjectPath,
  myItemShareWords,
  myItemSlug,
  pictureFacts,
  tidyName,
  type MyItem,
  type MyItemAddResult,
  type MyItemDraftResult,
  type MyItemLibrary,
  type MyItemPictureType,
  type MyItemReplaceResult,
  type MyItemRef,
  type MyItemUseResult,
  type MyItemView,
  type MyItemsFile,
  type MyItemsListResult
} from '../shared/commonsMine'

export interface MyItemsDeps {
  dir: string // <Evani.App data folder>/commons-global
  now(): number
  log?(line: string): void
  // Delete (tab 1.5.206): moves an item's picture folder to the Recycle Bin (trashCore.ts moveToTrash). Without it,
  // Delete refuses: an item's pictures are never deleted for good from here.
  trash?(paths: string[]): Promise<{ ok: boolean; why?: string }>
}

type Obj = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const sha256Hex = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex')
const GENERATOR_UPLOAD = 'Your own picture'
const GENERATOR_CHATGPT = 'OpenAI (ChatGPT image)'
const plain = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300)

// A picture the tab sent: a data: URL (or plain base64) of a PNG, JPEG or WebP. Its bytes, or why not.
export function readPictureData(data: unknown): Buffer | string {
  if (typeof data !== 'string' || !data) return 'Choose a picture (PNG, JPEG or WebP).'
  const m = /^data:image\/(?:png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(data) ?? (/^[A-Za-z0-9+/=\s]+$/.test(data) ? [data, data] : null)
  if (!m) return 'The picture must be a PNG, JPEG or WebP.'
  const b64 = m[1].replace(/\s+/g, '')
  if (b64.length > Math.ceil((MY_ITEM_PICTURE_MAX_BYTES * 4) / 3) + 8) return `A picture can be up to ${MY_ITEM_PICTURE_MAX_BYTES / 1024 / 1024} MB.`
  const bytes = Buffer.from(b64, 'base64')
  if (!bytes.length) return 'That picture is empty.'
  if (bytes.length > MY_ITEM_PICTURE_MAX_BYTES) return `A picture can be up to ${MY_ITEM_PICTURE_MAX_BYTES / 1024 / 1024} MB.`
  if (!pictureFacts(bytes)) return 'That file isn’t a PNG, JPEG or WebP picture.'
  return bytes
}

// A file inside the project (its real path too: no link out), or why not.
export function fileInProject(projectDir: string, rel: unknown): { abs: string; rel: string } | string {
  if (typeof rel !== 'string' || !rel.trim() || rel.length > 300 || path.isAbsolute(rel) || /^[a-z]:/i.test(rel)) return 'Give the picture as a path inside this project.'
  const clean = rel.replace(/\\/g, '/').replace(/^(\.\/)+/, '')
  if (clean.split('/').some((s) => s === '..' || s === '')) return 'Give the picture as a path inside this project.'
  let real: string
  let root: string
  try {
    real = fs.realpathSync(path.resolve(projectDir, clean))
    root = fs.realpathSync(projectDir)
  } catch {
    return `There is no picture “${clean}” in this project.`
  }
  const r = path.relative(root, real)
  if (!r || r.startsWith('..') || path.isAbsolute(r)) return 'That picture isn’t inside this project.'
  if (!fs.statSync(real).isFile()) return `“${clean}” isn’t a file.`
  return { abs: real, rel: clean }
}

// One stored item, checked field by field (a hand-edited or damaged entry is left out, never "fixed" on disk).
function readItem(id: string, raw: unknown): MyItem | null {
  if (!MY_ITEM_ID_RE.test(id) || !isObj(raw) || raw.id !== id || typeof raw.name !== 'string' || myItemNameProblem(raw.name) || typeof raw.style !== 'string' || !STYLE_RE.test(raw.style)) return null
  const refs: Record<string, MyItemRef> = {}
  for (const [style, r] of Object.entries(isObj(raw.refs) ? raw.refs : {})) {
    const ok = readRef(id, style, r)
    if (ok) refs[style] = ok
  }
  if (!refs[raw.style]) return null // an item always has the reference it was added with
  const backups = (Array.isArray(raw.backups) ? raw.backups : []).flatMap((b: unknown) => (isObj(b) && typeof b.style === 'string' ? [readRef(id, b.style, b)] : [])).filter((b: MyItemRef | null): b is MyItemRef => !!b)
  const at = Number.isFinite(raw.at) ? raw.at : 0
  const library: Record<string, MyItemLibrary> = {}
  for (const [style, l] of Object.entries(isObj(raw.library) ? raw.library : {})) {
    const ok = readLibrary(id, at, style, l)
    if (ok) library[style] = ok
  }
  return { id, key: myItemKey(id), tier: MY_ITEMS_TIER, name: tidyName(raw.name), style: raw.style, refs, ...(backups.length ? { backups } : {}), ...(Object.keys(library).length ? { library } : {}), at }
}

// 5.77: an own item's library block id, worked out from the item (never typed): own-<id>-<6 hex>@<style>. The 6 hex digits
// are the SHA-256 of its id and the moment it was added, so two PCs' items of one name are two items on Evani.app.
export function ownBlockOf(it: { id: string; at: number }, style: string): string {
  return `${OWN_BLOCK_PREFIX}${it.id}-${sha256Hex(Buffer.from(`${it.id}\n${it.at}`, 'utf8')).slice(0, 6)}@${style}`
}

// One stored lock (Create draft's), checked field by field: its block must be the one the item works out, and its prompt
// must still keep the package's rule and hash to what it says. Anything else is left out (never "fixed" on disk).
function readLibrary(id: string, at: number, style: string, l: unknown): MyItemLibrary | null {
  if (!STYLE_RE.test(style) || !isObj(l) || l.block !== ownBlockOf({ id, at }, style) || typeof l.prompt !== 'string' || referencePromptProblem(l.prompt) !== null) return null
  if (typeof l.reference_sha256 !== 'string' || !SHA256_HEX_RE.test(l.reference_sha256) || l.prompt_sha256 !== sha256Hex(Buffer.from(l.prompt, 'utf8'))) return null
  return { block: l.block, prompt: l.prompt, prompt_sha256: l.prompt_sha256, reference_sha256: l.reference_sha256, generator: typeof l.generator === 'string' && l.generator ? l.generator.slice(0, 80) : GENERATOR_UPLOAD, at: Number.isFinite(l.at) ? l.at : 0 }
}


// One stored reference picture, checked field by field, or null.
function readRef(id: string, style: string, r: unknown): MyItemRef | null {
  if (!STYLE_RE.test(style) || !isObj(r) || typeof r.sha256 !== 'string' || !SHA256_HEX_RE.test(r.sha256) || !MY_ITEM_PICTURE_TYPES.includes(r.mime)) return null
  const mime = r.mime as MyItemPictureType
  return {
    style,
    file: `${style}/reference-${r.sha256.slice(0, 12)}.${extOf(mime)}`,
    path: myItemProjectPath(id, style, r.sha256, mime),
    sha256: r.sha256,
    bytes: Number.isFinite(r.bytes) ? Math.max(0, Math.floor(r.bytes)) : 0,
    mime,
    ...(Number.isFinite(r.width) && r.width > 0 ? { width: Math.floor(r.width) } : {}),
    ...(Number.isFinite(r.height) && r.height > 0 ? { height: Math.floor(r.height) } : {}),
    source: r.source === 'chatgpt' ? 'chatgpt' : 'upload',
    generator: typeof r.generator === 'string' && r.generator ? r.generator.slice(0, 80) : r.source === 'chatgpt' ? GENERATOR_CHATGPT : GENERATOR_UPLOAD,
    ...(typeof r.prompt === 'string' && r.prompt ? { prompt: r.prompt.slice(0, 1500) } : {}),
    at: Number.isFinite(r.at) ? r.at : 0
  }
}

export function createMyItems(d: MyItemsDeps) {
  const listFile = path.join(d.dir, MY_ITEMS_FILE)
  const home = path.join(d.dir, MY_ITEMS_DIR)
  const pictureFile = (it: MyItem, ref: MyItemRef) => path.join(home, it.id, ...ref.file.split('/'))

  // The list as saved. A list that exists but can't be read is never written over: { broken } and add refuses.
  function read(): { data: MyItemsFile; broken?: string } {
    let text: string
    try {
      text = fs.readFileSync(listFile, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { data: { v: 1, items: {} } }
      return { data: { v: 1, items: {} }, broken: plain(e) }
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (e) {
      return { data: { v: 1, items: {} }, broken: `it isn’t valid JSON (${plain(e)})` }
    }
    if (!isObj(raw) || raw.v !== 1 || !isObj(raw.items)) return { data: { v: 1, items: {} }, broken: 'it isn’t a My items list' }
    const items: Record<string, MyItem> = {}
    for (const [id, it] of Object.entries(raw.items)) {
      const ok = readItem(id, it)
      if (ok) items[id] = ok
    }
    return { data: { v: 1, items } }
  }

  function write(data: MyItemsFile): void {
    fs.mkdirSync(d.dir, { recursive: true })
    const tmp = `${listFile}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1))
    atomicRenameSync(tmp, listFile)
  }

  // Does this project already have the reference's copy (the same size; use() checks the bytes)?
  const here = (projectDir: string | null, ref: MyItemRef): boolean => {
    if (!projectDir) return false
    try {
      return fs.statSync(path.join(projectDir, ...ref.path.split('/'))).size === ref.bytes
    } catch {
      return false
    }
  }
  const view = (it: MyItem, projectDir: string | null): MyItemView => ({ ...it, refs: Object.fromEntries(Object.entries(it.refs).map(([s, r]) => [s, { ...r, here: here(projectDir, r), block: it.library?.[s]?.block ?? ownBlockOf(it, s) }])) })

  function list(projectDir: string | null = null): MyItemsListResult & { broken?: string } {
    const r = read()
    const items = Object.values(r.data.items)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.at - b.at)
      .map((it) => view(it, projectDir))
    return { items, tier: MY_ITEMS_TIER, label: MY_ITEMS_LABEL, note: MY_ITEMS_STAY_NOTE, ...(r.broken ? { broken: `Your My items list couldn’t be read: ${r.broken}. Nothing is written over it.` } : {}) }
  }

  // An item's reference picture for the tab to show (tab 1.5.144, Bible REPO-44: everything in Evani.commons shows its
  // reference and its latest result). Read only: it copies nothing and writes nothing. The bytes must still be the ones
  // the list names (their SHA-256), so a picture changed on disk is never shown as the item's reference.
  function picture(id: unknown, style: unknown): { dataUrl: string; sha256: string; style: string } | { problem: string } {
    const r = read()
    const it = typeof id === 'string' ? r.data.items[id] : undefined
    if (!it) return { problem: 'That item isn’t in My items any more.' }
    const ref = typeof style === 'string' && it.refs[style] ? it.refs[style] : it.refs[it.style] ?? Object.values(it.refs)[0]
    if (!ref) return { problem: `“${it.name}” has no reference picture yet.` }
    let body: Buffer
    try {
      body = fs.readFileSync(pictureFile(it, ref))
    } catch {
      return { problem: `The reference picture of “${it.name}” is missing from Evani.App’s My items folder.` }
    }
    if (sha256Hex(body) !== ref.sha256) return { problem: `The reference picture of “${it.name}” changed on disk, so it isn’t shown.` }
    return { dataUrl: `data:${ref.mime};base64,${body.toString('base64')}`, sha256: ref.sha256, style: ref.style }
  }

  // Copies an item's reference into the project (never over another file). Its path, or why not.
  function use(id: unknown, style: unknown, projectDir: string): MyItemUseResult | { problem: string } {
    const r = read()
    const it = typeof id === 'string' ? r.data.items[id] : undefined
    if (!it) return { problem: 'That item isn’t in My items any more.' }
    const ref = typeof style === 'string' ? it.refs[style] : it.refs[it.style]
    if (!ref) return { problem: `“${it.name}” has no reference picture for that style yet.` }
    let body: Buffer
    try {
      body = fs.readFileSync(pictureFile(it, ref))
    } catch {
      return { problem: `The reference picture of “${it.name}” is missing from Evani.App’s My items folder.` }
    }
    if (sha256Hex(body) !== ref.sha256) return { problem: `The reference picture of “${it.name}” changed on disk, so it wasn’t used.` }
    const dst = path.join(projectDir, ...ref.path.split('/'))
    if (fs.existsSync(dst)) {
      let same = false
      try {
        same = sha256Hex(fs.readFileSync(dst)) === ref.sha256
      } catch {
        same = false
      }
      if (same) return { ...ref, here: true, copied: false }
      return { problem: `${ref.path} is already in this project with another picture, so nothing was written. Move it first.` }
    }
    const tmp = `${dst}.part-${crypto.randomBytes(4).toString('hex')}`
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.writeFileSync(tmp, body, { flag: 'wx' })
      if (fs.existsSync(dst)) throw new Error('another copy appeared meanwhile')
      fs.renameSync(tmp, dst)
    } catch (e) {
      fs.rmSync(tmp, { force: true })
      return { problem: `The reference picture couldn’t be put in this project: ${plain(e)}` }
    }
    d.log?.(`[commons] My item “${it.name}” (${it.id}, ${ref.style}): reference copied into the project at ${ref.path}`)
    return { ...ref, here: true, copied: true }
  }

  // The picture a call carries: the owner's upload (`picture`, a data: URL), or a ChatGPT picture the tab made in this
  // project (`from`, a project path under generated-images/). Its bytes, facts and source, or why not.
  type Taken = { body: Buffer; facts: NonNullable<ReturnType<typeof pictureFacts>>; source: MyItemRef['source'] }
  function takePicture(input: { picture?: unknown; from?: unknown; projectDir: string }): Taken | { problem: string } {
    let body: Buffer
    let source: MyItemRef['source']
    if (input.picture != null) {
      const b = readPictureData(input.picture)
      if (typeof b === 'string') return { problem: b }
      body = b
      source = 'upload'
    } else if (input.from != null) {
      const f = fileInProject(input.projectDir, input.from)
      if (typeof f === 'string') return { problem: f }
      if (!/^generated-images\//.test(f.rel)) return { problem: 'A ChatGPT picture comes from this project’s generated-images folder.' }
      if (fs.statSync(f.abs).size > MY_ITEM_PICTURE_MAX_BYTES) return { problem: `A picture can be up to ${MY_ITEM_PICTURE_MAX_BYTES / 1024 / 1024} MB.` }
      body = fs.readFileSync(f.abs)
      if (!pictureFacts(body)) return { problem: 'That file isn’t a PNG, JPEG or WebP picture.' }
      source = 'chatgpt'
    } else return { problem: 'Add a reference picture: upload one, or have ChatGPT make one.' }
    return { body, facts: pictureFacts(body)!, source }
  }
  function newRef(id: string, style: string, got: Taken, prompt: unknown, at: number): MyItemRef {
    const sha = sha256Hex(got.body)
    const { facts, source } = got
    return {
      style,
      file: `${style}/reference-${sha.slice(0, 12)}.${extOf(facts.mime)}`,
      path: myItemProjectPath(id, style, sha, facts.mime),
      sha256: sha,
      bytes: got.body.length,
      mime: facts.mime,
      ...(facts.width ? { width: facts.width } : {}),
      ...(facts.height ? { height: facts.height } : {}),
      source,
      generator: source === 'chatgpt' ? GENERATOR_CHATGPT : GENERATOR_UPLOAD,
      ...(source === 'chatgpt' && typeof prompt === 'string' && prompt.trim() ? { prompt: prompt.trim().slice(0, 1500) } : {}),
      at
    }
  }

  // A new reference picture for an item that is already there (the owner's "Make new reference"): for one style, the
  // picture the tab sent. The old picture is kept as a backup (its file stays in the store); the new one is put in this
  // project. Saved on this PC only, like everything here: nothing goes to a server.
  function replace(input: { id: unknown; style: unknown; picture?: unknown; from?: unknown; prompt?: unknown; projectDir: string }): MyItemReplaceResult | { problem: string } {
    const r = read()
    if (r.broken) return { problem: `Your My items list couldn’t be read (${r.broken}), so nothing was changed. Nothing is written over it.` }
    const it = typeof input.id === 'string' ? r.data.items[input.id] : undefined
    if (!it) return { problem: 'That item isn’t in My items any more.' }
    const style = typeof input.style === 'string' && STYLE_RE.test(input.style) ? input.style : it.style
    // 5.77: once Create draft locked this style's picture, it stays: it is the locked reference its Workshop rounds are scored against.
    if (it.library?.[style]) return { problem: `The picture of “${it.name}” is locked: its Workshop rounds are scored against it since you pressed Create draft, so its reference picture stays as it is. Nothing was changed.` }
    const was = it.refs[style]
    const got = takePicture(input)
    if ('problem' in got) return got
    const ref = newRef(it.id, style, got, input.prompt, d.now())
    if (was && was.sha256 === ref.sha256) return { problem: `That is already the reference picture of “${it.name}”.` }
    const pic = pictureFile(it, ref)
    try {
      fs.mkdirSync(path.dirname(pic), { recursive: true })
      if (!fs.existsSync(pic)) fs.writeFileSync(pic, got.body, { flag: 'wx' })
      else if (sha256Hex(fs.readFileSync(pic)) !== ref.sha256) return { problem: 'An older picture with the same name is in the store; nothing was changed.' }
      const next: MyItem = { ...it, refs: { ...it.refs, [style]: ref }, ...(was ? { backups: [was, ...(it.backups ?? [])].slice(0, 50) } : it.backups ? { backups: it.backups } : {}) }
      write({ v: 1, items: { ...r.data.items, [it.id]: next } })
      d.log?.(`[commons] My item “${it.name}” (${it.id}, ${style}): new reference ${ref.source} ${got.body.length} bytes; the old one is kept as a backup`)
      const used = use(it.id, style, input.projectDir)
      return { item: view(next, input.projectDir), ref: { ...ref, here: !('problem' in used) }, was: was ?? ref }
    } catch (e) {
      return { problem: `The new picture couldn’t be saved: ${plain(e)}` }
    }
  }

  // A new item: its name, style and reference picture (the owner's upload, or a ChatGPT picture the tab made in this
  // project: `from`, a project path). Saved for the whole PC; then its picture is put in this project.
  function add(input: { name: unknown; style: unknown; picture?: unknown; from?: unknown; prompt?: unknown; projectDir: string }): MyItemAddResult | { problem: string } {
    const nameWhy = myItemNameProblem(input.name)
    if (nameWhy) return { problem: nameWhy }
    const name = tidyName(input.name as string)
    if (typeof input.style !== 'string' || !STYLE_RE.test(input.style)) return { problem: 'Pick an art style for your item.' }
    const style = input.style
    const r = read()
    if (r.broken) return { problem: `Your My items list couldn’t be read (${r.broken}), so nothing was added. Nothing is written over it.` }
    const all = Object.values(r.data.items)
    if (all.length >= MY_ITEMS_MAX) return { problem: `My items holds up to ${MY_ITEMS_MAX} items.` }
    if (all.some((x) => x.name.toLowerCase() === name.toLowerCase())) return { problem: `You already have an item called “${name}”. Pick another name.` }
    const got = takePicture(input)
    if ('problem' in got) return got
    let id = myItemSlug(name)
    for (let n = 2; r.data.items[id] || fs.existsSync(path.join(home, id)); n++) id = `${myItemSlug(name).slice(0, 40)}-${n}`
    const now = d.now()
    const { body } = got
    const ref = newRef(id, style, got, input.prompt, now)
    const source = ref.source
    const item: MyItem = { id, key: myItemKey(id), tier: MY_ITEMS_TIER, name, style, refs: { [style]: ref }, at: now }
    const pic = pictureFile(item, ref)
    try {
      fs.mkdirSync(path.dirname(pic), { recursive: true })
      fs.writeFileSync(pic, body, { flag: 'wx' })
      write({ v: 1, items: { ...r.data.items, [id]: item } })
    } catch (e) {
      return { problem: `Your item couldn’t be saved: ${plain(e)}` }
    }
    d.log?.(`[commons] My item added: “${name}” (${id}, ${style}, ${source}, ${body.length} bytes)`)
    const used = use(id, style, input.projectDir)
    return { item: view(item, input.projectDir), ref: { ...ref, here: !('problem' in used) } }
  }

  // Create draft's lock (5.77, tab 1.5.207; the owner's card answer, 9 Dec 2026: "Yes, as a new job"; REPO-22): the owner's
  // click gives the item, for one style, a Workshop block of its own (it stays on this PC, never sent). Its reference picture for that style (by
  // SHA-256) and its reference prompt become the item's locked reference and reference prompt version 1, under its block
  // id (ownBlockOf). The prompt is the ChatGPT prompt that made the picture, else the owner's own words (`prompt`), and
  // must keep the package's rule (40 to 1,500 characters of plain text). Once locked, nothing here changes them: a second
  // Create draft answers the same lock (`already`), and Make new reference for that style is refused. Nothing is sent and
  // nothing starts: the tab then asks for the draft column (draft.add) exactly as Work on this does.
  function draft(input: { id: unknown; style?: unknown; prompt?: unknown }): MyItemDraftResult | { problem: string } {
    const r = read()
    if (r.broken) return { problem: `Your My items list couldn’t be read (${r.broken}), so nothing was changed. Nothing is written over it.` }
    const it = typeof input.id === 'string' && MY_ITEM_ID_RE.test(input.id) ? r.data.items[input.id] : undefined
    if (!it) return { problem: 'That item isn’t in My items any more. Nothing was changed.' }
    if (input.style !== undefined && (typeof input.style !== 'string' || !it.refs[input.style])) return { problem: `“${it.name}” has no reference picture in that style. Nothing was changed.` }
    const style = typeof input.style === 'string' ? input.style : it.style
    const had = it.library?.[style]
    if (had) return { item: view(it, null), block: had.block, library: had, already: true, words: `“${it.name}” already has its Workshop block: its picture and description were locked when you first pressed Create draft, and they stay as they are.` }
    const ref = it.refs[style]
    let body: Buffer
    try {
      body = fs.readFileSync(pictureFile(it, ref))
    } catch {
      return { problem: `The reference picture of “${it.name}” is missing from Evani.App’s My items folder, so nothing was locked.` }
    }
    if (sha256Hex(body) !== ref.sha256) return { problem: `The reference picture of “${it.name}” changed on disk, so nothing was locked.` }
    const given = typeof input.prompt === 'string' ? input.prompt.replace(/\s+/g, ' ').trim() : ''
    const prompt = given !== '' ? given : (ref.prompt ?? '').trim()
    if (prompt === '') return { problem: `Describe “${it.name}” in a sentence or two first (${PROMPT_MIN} to ${PROMPT_MAX.toLocaleString('en-GB')} characters): your words become its locked reference prompt. Nothing was changed.` }
    const rule = referencePromptProblem(prompt)
    if (rule !== null) return { problem: `Its description must be plain text of ${PROMPT_MIN} to ${PROMPT_MAX.toLocaleString('en-GB')} characters (this one is ${prompt.length.toLocaleString('en-GB')}). Nothing was changed.` }
    const library: MyItemLibrary = { block: ownBlockOf(it, style), prompt, prompt_sha256: sha256Hex(Buffer.from(prompt, 'utf8')), reference_sha256: ref.sha256, generator: ref.generator, at: d.now() }
    const next: MyItem = { ...it, library: { ...(it.library ?? {}), [style]: library } }
    try {
      write({ v: 1, items: { ...r.data.items, [it.id]: next } })
    } catch (e) {
      return { problem: `“${it.name}” couldn’t be locked: ${plain(e)}` }
    }
    d.log?.(`[commons] My item “${it.name}” (${it.id}, ${style}) locked as Evani.commons block ${library.block}: picture ${library.reference_sha256.slice(0, 12)}, prompt ${library.prompt_sha256.slice(0, 12)}`)
    return { item: view(next, null), block: library.block, library, already: false, words: `“${it.name}” has its draft column: its picture and description are locked. Pick its models on the draft, then Confirm and Go. It stays on this computer.` }
  }

  // The lock of an own item's block (5.77), for the Workshop's first online check (commons/ownItems.ts): the locked picture's
  // bytes (they must still be the locked SHA-256), its prompt and who made it. null when no own item has that block.
  function lockFor(block: unknown): { id: string; name: string; style: string; picture: Buffer; ext: 'png' | 'jpg' | 'webp'; prompt: string; generator: string; made: string } | null {
    if (typeof block !== 'string' || !block.startsWith(OWN_BLOCK_PREFIX)) return null
    for (const it of Object.values(read().data.items)) {
      for (const [style, l] of Object.entries(it.library ?? {})) {
        if (l.block !== block) continue
        const ref = [it.refs[style], ...(it.backups ?? [])].find((x) => x && x.style === style && x.sha256 === l.reference_sha256)
        if (!ref) return null
        let body: Buffer
        try {
          body = fs.readFileSync(pictureFile(it, ref))
        } catch {
          return null
        }
        if (sha256Hex(body) !== l.reference_sha256) return null
        return { id: it.id, name: it.name, style, picture: body, ext: extOf(ref.mime), prompt: l.prompt, generator: l.generator, made: new Date(l.at || it.at || 0).toISOString() }
      }
    }
    return null
  }

  // Is there a link anywhere in (or at) this folder? Read with lstat only: nothing is followed.
  function holdsLink(dir: string): boolean {
    const st = fs.lstatSync(dir)
    if (st.isSymbolicLink()) return true
    if (!st.isDirectory()) return false
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) return true
      if (e.isDirectory() && holdsLink(path.join(dir, e.name))) return true
    }
    return false
  }

  // Delete (tab 1.5.206; the owner, 9 Dec 2026, on My items: "I would like to see a button here that allows you to
  // delete…"): takes the item off the list for the whole PC and moves its own picture folder (<home>/<id>: every
  // reference and backup it has) to the Recycle Bin, so it can still be got back. Nothing else is touched: no other
  // item, no project's copy, nothing online (a My item is never on Evani.commons). Never a recursive delete: the
  // folder is moved whole by the system's own Recycle Bin, and a folder that is, or holds, a link is refused (SAFE-48).
  async function remove(id: unknown): Promise<{ removed: { id: string; name: string }; pictures: 'recycled' | 'none' | 'kept'; words: string } | { problem: string }> {
    const r = read()
    if (r.broken) return { problem: `Your My items list couldn’t be read (${r.broken}), so nothing was removed. Nothing is written over it.` }
    const it = typeof id === 'string' && MY_ITEM_ID_RE.test(id) ? r.data.items[id] : undefined
    if (!it) return { problem: 'That item isn’t in My items any more. Nothing was removed.' }
    const folder = path.join(home, it.id)
    let has = false
    try {
      fs.lstatSync(folder) // lstat: a dangling link counts as there (and is refused below)
      has = true
    } catch {
      has = false
    }
    if (has) {
      if (!d.trash) return { problem: `“${it.name}” wasn’t removed: this Evani.App can’t move its pictures to the Recycle Bin, and they are never deleted for good from here.` }
      try {
        const real = fs.realpathSync(folder)
        const root = fs.realpathSync(home)
        const rel = path.relative(root, real)
        if (holdsLink(folder) || !rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) return { problem: `“${it.name}” wasn’t removed: its picture folder is, or holds, a link to somewhere else, so nothing was touched.` }
      } catch (e) {
        return { problem: `“${it.name}” wasn’t removed: its picture folder couldn’t be checked (${plain(e)}).` }
      }
    }
    const rest = { ...r.data.items }
    delete rest[it.id]
    try {
      write({ v: 1, items: rest })
    } catch (e) {
      return { problem: `“${it.name}” wasn’t removed: the list couldn’t be saved (${plain(e)}).` }
    }
    const online = 'Nothing on Evani.commons was touched.'
    if (!has) {
      d.log?.(`[commons] My item removed: “${it.name}” (${it.id}); it had no picture folder`)
      return { removed: { id: it.id, name: it.name }, pictures: 'none', words: `“${it.name}” was removed from My items. ${online}` }
    }
    const t = await d.trash!([folder]).catch((e: unknown) => ({ ok: false, why: plain(e) }))
    d.log?.(`[commons] My item removed: “${it.name}” (${it.id}); its pictures ${t.ok ? 'went to the Recycle Bin' : `stayed in the store (${t.why ?? 'no reason given'})`}`)
    if (!t.ok) return { removed: { id: it.id, name: it.name }, pictures: 'kept', words: `“${it.name}” was removed from My items. Its pictures couldn’t go to the Recycle Bin (${(t.why ?? 'no reason given').slice(0, 160)}), so they are still kept in Evani.App’s own folder. ${online}` }
    return { removed: { id: it.id, name: it.name }, pictures: 'recycled', words: `“${it.name}” was removed from My items. Its pictures are in the Recycle Bin, so you can still get them back. ${online}` }
  }

  // The backend's refusal: is this package (its files, and the folder it came from) one of the owner's own items?
  // Its plain reason, or null. Called before the Share card, again before the upload, and by any automatic upload.
  function shareBlock(files: readonly ZipFile[], folder?: string): string | null {
    const items = Object.values(read().data.items)
    if (typeof folder === 'string' && /(^|\/)\.evani\/commons\/mine(\/|$)/.test(folder.replace(/\\/g, '/'))) return myItemShareWords()
    const manifest = files.find((f) => f.path === PACKAGE_FILES.manifest)
    let m: Obj | null = null
    try {
      const v = manifest ? JSON.parse(Buffer.from(manifest.body).toString('utf8')) : null
      m = isObj(v) ? v : null
    } catch {
      m = null
    }
    const key = m && isObj(m.asset) ? m.asset.key : null
    if (isMyItemKey(key) || m?.tier === MY_ITEMS_TIER || m?.area === MY_ITEMS_TIER) {
      const it = items.find((x) => x.key === key)
      return myItemShareWords(it?.name)
    }
    if (!items.length) return null
    const mine = new Map<string, MyItem>()
    for (const it of items) for (const r of [...Object.values(it.refs), ...(it.backups ?? [])]) mine.set(r.sha256, it)
    const named = m && isObj(m.reference) ? [m.reference.sha256, m.reference.original_sha256] : []
    for (const s of named) if (typeof s === 'string' && mine.has(s)) return myItemShareWords(mine.get(s)!.name)
    for (const f of files) {
      if (f.path !== PACKAGE_FILES.reference && f.path !== PACKAGE_FILES.referenceOriginal && !f.path.startsWith('rounds/')) continue
      const hit = mine.get(sha256Hex(f.body))
      if (hit) return myItemShareWords(hit.name)
    }
    return null
  }

  return { listFile, home, list, picture, add, replace, use, remove, draft, lockFor, shareBlock, isMine: isMyItemKey }
}

export type MyItems = ReturnType<typeof createMyItems>
