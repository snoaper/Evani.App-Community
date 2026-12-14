// Visual review's packet (docs/qqloop.md): what the helper hands in is checked here before anything goes to a
// reviewer. A packet that fails isn't a round: it goes back to the helper with the reason. Everything usable is
// copied into the round's folder under .vibedeck/qqloop, because .evani/shots clears after a day and the next round
// compares with these pictures. Electron-free: tested with real files (tests/qqVisualPacket.test.mjs).

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { IMAGE_FILE } from '../shared/qqLoop'
import { QQ_VISUAL_MAX_BYTES, QQ_VISUAL_MAX_EDGE, type QQNumbers, type QQPacketResult, type QQVisualPacket, type QQVisualPart, type QQVisualView } from '../shared/qqVisual'
import { lastOwnChange, type QQOwnSteps } from './qqOwnChangesCore'
import { qqCaptureMethodOf, type QQCaptureMethod } from '../shared/qqCaptureHelp'
import type { QQWantedView } from '../shared/qqVisualViews'

const MANIFEST = /(^|[\\/])visual-review[^\\/]*\.json$/i
const PICTURE = /\.(png|jpe?g|webp)$/i
const NEW_BY_MS = 2000 // a file system's clock may round
const isText = (v: unknown): v is string => typeof v === 'string' && !!v.trim()

// The width and height of a PNG, and whether it holds more than one flat colour. Unknown (a broken file): null.
// Blank means every row's raw bytes use only a handful of values: a solid frame compresses to almost nothing and
// has a filter byte plus its colour, or zeroes after the first row. Any real picture has far more.
export function pngFacts(data: Buffer): { width: number; height: number; blank: boolean } | null {
  if (data.length < 33 || data.readUInt32BE(0) !== 0x89504e47 || data.toString('latin1', 12, 16) !== 'IHDR') return null
  const width = data.readUInt32BE(16), height = data.readUInt32BE(20)
  const idat: Buffer[] = []
  for (let at = 8; at + 8 <= data.length; ) {
    const len = data.readUInt32BE(at)
    const type = data.toString('latin1', at + 4, at + 8)
    if (type === 'IDAT') idat.push(data.subarray(at + 8, at + 8 + len))
    if (type === 'IEND') break
    at += 12 + len
  }
  if (!idat.length) return null
  try {
    const raw = zlib.inflateSync(Buffer.concat(idat))
    const seen = new Set<number>()
    const step = Math.max(1, Math.floor(raw.length / 200_000))
    for (let i = 0; i < raw.length && seen.size <= 8; i += step) seen.add(raw[i])
    return { width, height, blank: seen.size <= 8 }
  } catch {
    return null
  }
}

// What Evani.App works out from the files itself (qqEarlierRound below): whether a picture is byte for byte the same as
// last round's, which file that was, and its hash. A helper never has to give these; when it does, its words are
// dropped, so a missing or odd value is never a refusal (Evani.Dev's distance-fog review, 11 Nov 2026: refused four
// times for "bytes_same_as_earlier_round" / "earlier_round_file" "has no value" on views with no earlier round).
const WORKED_OUT = /(?:^|_)(?:earlier|last|previous|prior)_round(?:_|$)|^(?:bytes_same\w*|same_bytes\w*|sha_?256|sha1|md5|hash|file_hash|png_bytes|file_bytes)$/
export const qqWorkedOutField = (label: string): boolean => WORKED_OUT.test(label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''))

// A helper's numbers, as the reviewer reads them. Any value is taken: a number as it is, text trimmed, yes/no for a
// true/false, "none" for an empty or null value, and a list or object as short text. Nothing here refuses a packet
// (before 11 Nov: booleans, nulls and empty text were refused one at a time as "has no value").
function numbersOf(v: unknown): QQNumbers {
  if (v === undefined || v === null) return {}
  const one = (x: unknown): string | number =>
    typeof x === 'number' ? (Number.isFinite(x) ? x : String(x))
      : typeof x === 'boolean' ? (x ? 'yes' : 'no')
        : isText(x) ? x.trim().slice(0, 4000)
          : x === null || x === undefined || typeof x === 'string' ? 'none'
            : (() => { try { return JSON.stringify(x).slice(0, 400) } catch { return 'none' } })()
  if (typeof v !== 'object' || Array.isArray(v)) return { measured: one(v) }
  const numbers: QQNumbers = {}
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (!k.trim() || qqWorkedOutField(k)) continue
    numbers[k.trim()] = one(x)
  }
  return numbers
}

// Several problems are said all at once, numbered, so one retake fixes them all; one is said as it is.
export function qqProblemsText(problems: readonly string[]): string {
  if (problems.length <= 1) return problems[0] ?? ''
  return `${problems.length} things to fix, all listed so one retake fixes them all: ${problems.map((p, i) => `${i + 1}) ${p}`).join('; ')}`
}

export interface CollectPacketInput {
  sources: readonly string[] // what the helper listed under captures and files, and what it changed
  root: string // relative paths in a call are relative to here
  changed: readonly string[] // the work's own files: a picture older than the helper's own last change to one isn't of this work
  edited?: readonly string[] // of those, the ones Evani.App saw the helper edit (its hook record)
  own?: QQOwnSteps // the helper's own steps (qqOwnChangesCore.ts); without them each file's save time stands for its last change
  endedAt?: number // the helper's run is over (not running now): a save after it is never its change (qqOwnChangesCore.ts)
  others?: readonly string[] // files other helpers edited while it ran: their saves are never its change (qqOwnChangesCore.ts)
  roots?: readonly string[] // its own work folders: a save in one of its steps counts only inside them (qqOwnChangesCore.ts)
  outDir: string // the round's folder
  // Frames Evani.App took itself from a video, by frameKey (qqVideoFramesCore.ts takeVideoFrames): a view or part that
  // names a "video" and an "at" (seconds) gets its picture from here, the video as it is now (QQ-15). Absent: none taken.
  frames?: ReadonlyMap<string, { file: string; at: number } | { why: string }>
  // The review's fixed views from earlier rounds (qqWantedViews). One the newest visual-review.json lacks is looked for
  // in every other one listed, and in the one it was handed in with before; it counts only if each of its pictures is
  // newer than the helper's last change. Absent or empty (the first round): every usable view of every listed one counts.
  want?: readonly QQWantedView[]
}

const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 8)
const normName = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const samePath = (a: string, b: string) => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase()
const OTHER_MANIFESTS_MAX = 30 // other visual-review.json files looked at in one round, newest first

// The newest visual-review.json listed that exists (and every one listed): the packet. The video-frame pre-pass
// (qqVideoFramesCore.ts) reads the same one.
export function newestManifest(sources: readonly string[], root: string): { listed: string[]; file?: string; at?: number } {
  const resolve = (f: string) => (path.isAbsolute(f) ? path.normalize(f) : path.resolve(root, f))
  const listed = [...new Set(sources.map(resolve))].filter((f) => MANIFEST.test(f))
  const found = listed.flatMap((f) => { try { return [{ f, at: fs.statSync(f).mtimeMs }] } catch { return [] } }).sort((a, b) => b.at - a.at)
  return { listed, ...(found.length ? { file: found[0].f, at: found[0].at } : {}) }
}

// A frame of a video at a moment (seconds), as Evani.App keeps the ones it takes.
export const frameKey = (video: string, at: number): string => `${path.normalize(video).toLowerCase()}#${Math.round(at * 1000)}`

type Shot = { where: string; at: number; role: QQVisualPart['role'] }
// One entry of a visual-review.json's "views", read and checked: its view (when it has a name), every problem with it,
// and its pictures with their save times.
interface ReadView { name?: string; view?: QQVisualView; problems: string[]; shots: Shot[]; numbers: boolean; method?: { view: string; method: QQCaptureMethod } }

// Reads one visual-review.json's views. Nothing here refuses: the caller decides what a problem means.
function readViews(json: any, file: string, o: CollectPacketInput): ReadView[] {
  const base = path.dirname(file)
  const resolve = (f: string) => (path.isAbsolute(f) ? path.normalize(f) : path.resolve(base, f))
  const names = new Set<string>()
  const out: ReadView[] = []
  for (const [vi, raw] of (json.views as any[]).entries()) {
    if (!isText(raw?.name)) { out.push({ problems: [`view ${vi + 1} has no name: give it a "name"`], shots: [], numbers: false }); continue }
    const name = raw.name.trim()
    if (names.has(name.toLowerCase())) { out.push({ problems: [`two views are called "${name}": give each view its own name`], shots: [], numbers: false }); continue }
    names.add(name.toLowerCase())
    const problems: string[] = []
    const shots: Shot[] = []
    let numbers = false
    // A view that is a moment of a video names the video and the moment ("video", "at" in seconds): Evani.App takes it.
    const parts = Array.isArray(raw.parts) && raw.parts.length ? raw.parts
      : isText(raw.picture) || isText(raw.video) ? [{ label: name, role: 'ours', picture: raw.picture, video: raw.video, at: raw.at, numbers: raw.numbers }] : null
    // How Evani.App can take this view again itself, if the helper says (qqVisualViews.ts): a page and its width.
    const url = isText(raw.url) && /^(https?|file):\/\//i.test(raw.url.trim()) ? raw.url.trim() : undefined
    const width = typeof raw.width === 'number' && raw.width >= 200 && raw.width <= 4000 ? Math.round(raw.width) : undefined
    const method = { view: name, method: qqCaptureMethodOf({ ...(url ? { url } : {}), video: !!parts?.some((p: any) => isText(p?.video)), files: (parts ?? []).map((p: any) => p?.picture).filter(isText) }) }
    if (!parts) { out.push({ name, problems: [`the view "${name}" has no picture: give it a "picture" (a PNG file), "parts", or a "video" and "at"`], shots, numbers, method }); continue }
    const pictures: QQVisualPart[] = []
    for (const p of parts) {
      const video = isText(p?.video) ? resolve(p.video) : undefined
      const moment = typeof p?.at === 'number' && Number.isFinite(p.at) && p.at >= 0 ? p.at : undefined
      if (video && moment === undefined) { problems.push(`a frame in the view "${name}" names the video ${path.basename(video)} but no "at": add the moment, in seconds`); continue }
      if (!video && !isText(p?.picture)) { problems.push(`a picture in the view "${name}" has no file: give it a "picture" (a PNG file)`); continue }
      const label = isText(p.label) ? p.label.trim() : video ? `${path.basename(video)} at ${moment} s` : path.basename(p.picture)
      const where = `${name} · ${label}`
      let pic: string
      let taken: { at: number } | undefined
      if (video) {
        // Taken by Evani.App from the video as it is now: as old as the video, never older (QQ-15).
        const got = o.frames?.get(frameKey(video, moment!))
        if (!got) { problems.push(`Evani.App couldn't take the frame at ${moment} s from ${path.basename(video)}: video frames can't be taken here, so save that frame as a PNG and list it as the "picture"`); continue }
        if ('why' in got) { problems.push(`Evani.App couldn't take the frame at ${moment} s from ${path.basename(video)}: ${got.why}; check the video's path and the moment`); continue }
        pic = got.file
        taken = { at: got.at }
      } else pic = resolve(p.picture)
      if (!PICTURE.test(pic)) { problems.push(`"${where}" is ${path.extname(pic) || 'not a picture'}: use a PNG (a moving picture: give the view "video" and "at" so Evani.App takes the frame, or one sheet of stills)`); continue }
      let st: fs.Stats
      try { st = fs.statSync(pic) } catch { problems.push(`the picture for "${where}" wasn't found: it failed to save, or the render failed; save it again and check its path (a plain name is looked for beside visual-review.json)`); continue }
      if (!st.isFile() || st.size < 100) { problems.push(`the picture for "${where}" is empty: the render failed, so take it again`); continue }
      if (st.size > QQ_VISUAL_MAX_BYTES) { problems.push(`the picture for "${where}" is ${(st.size / 1_000_000).toFixed(1)} MB; it must be under ${(QQ_VISUAL_MAX_BYTES / 1_000_000).toFixed(1)} MB, so save it smaller`); continue }
      const role = p.role === 'reference' ? 'reference' as const : 'ours' as const
      if (/\.png$/i.test(pic)) {
        const facts = pngFacts(fs.readFileSync(pic))
        if (!facts) { problems.push(`the picture for "${where}" isn't a readable PNG: save it again as a PNG`); continue }
        if (Math.max(facts.width, facts.height) > QQ_VISUAL_MAX_EDGE) { problems.push(`the picture for "${where}" is ${facts.width}×${facts.height}; keep the long edge to about 2,500 px`); continue }
        if (facts.blank) { problems.push(`the picture for "${where}" is blank: the render failed, so take it again once it draws`); continue }
      }
      shots.push({ where, at: taken ? taken.at : st.mtimeMs, role })
      const nums = numbersOf(p.numbers)
      if (Object.keys(nums).length) numbers = true
      pictures.push({ label, role, file: pic, numbers: nums, source: video ? `${video}#${moment}` : pic, ...(video ? { by: 'evani' as const } : {}) })
    }
    out.push({ name, view: { name, parts: pictures, ...(url ? { url } : {}), ...(width ? { width } : {}), manifest: file }, problems, shots, numbers, method })
  }
  return out
}

// Every other visual-review.json to look in, newest first: the others listed, and (with fixed views) the ones those
// views were handed in with before, or beside their earlier pictures. Only ones that exist; the packet's own left out.
function otherManifests(listed: readonly string[], file: string, want: readonly QQWantedView[] | undefined): { file: string; at: number }[] {
  const candidates = new Set<string>(listed.filter((f) => !samePath(f, file)))
  for (const w of want ?? []) {
    if (w.manifest) candidates.add(path.normalize(w.manifest))
    for (const dir of new Set((w.sources ?? []).filter((s) => !s.includes('#')).map((s) => path.dirname(s)))) {
      try { for (const f of fs.readdirSync(dir)) if (MANIFEST.test(f)) candidates.add(path.join(dir, f)) } catch { /* gone: nothing there */ }
    }
  }
  const seen = new Set<string>()
  return [...candidates]
    .filter((f) => { const k = path.normalize(f).toLowerCase(); if (seen.has(k) || samePath(f, file)) return false; seen.add(k); return true })
    .flatMap((f) => { try { const st = fs.statSync(f); return st.isFile() ? [{ file: f, at: st.mtimeMs }] : [] } catch { return [] } })
    .sort((a, b) => b.at - a.at)
    .slice(0, OTHER_MANIFESTS_MAX)
}

// The newest manifest listed, or the plain reason; with every other visual-review.json listed, and the ones the fixed views
// were handed in with before (`want`), read too (26 Nov 2026, the "Capture the Island" review: only the newest one was
// read, so the 25 views a helper handed in with its other visual-review.json were "missing", it was asked twice for
// pictures it had already listed, and the review ended "No usable pictures"). The newest one decides as before: any problem
// in it refuses the packet. A view of another one joins only when the newest lacks it and every picture of it is usable
// and newer than the helper's last change; a fixed view found there that can't be used is named in `skipped`, with why.
// The reasons are read by the helper, and by the orchestrator when it is asked for help (QQ-15). `sig` says which packet
// it was (the manifests and each picture, by name and save time), so Evani.App's own re-run that finds the very same one
// again counts nothing new; `methods` how each view is taken.
export function collectVisualPacket(o: CollectPacketInput): QQPacketResult {
  const resolve = (f: string, base = o.root) => (path.isAbsolute(f) ? path.normalize(f) : path.resolve(base, f))
  // The work's own files: not its pictures, its packet, or what its measuring left in Evani's own folders.
  const work = (f: string) => !(IMAGE_FILE.test(f) || MANIFEST.test(f) || /[\\/]\.(?:evani|vibedeck)[\\/]/.test(f))
  const m = newestManifest(o.sources, o.root)
  // Nothing listed at all: no pictures were handed in (QQ-12: Evani.App asks the helper itself before anyone else).
  if (!m.file) return m.listed.length ? { ok: false, why: `the file ${path.basename(m.listed[0])} listed under captures doesn't exist`, sig: `missing:${m.listed[0]}` } : { ok: false, why: 'no visual-review.json was listed under captures', noPictures: true }
  const file = m.file
  const shots: Shot[] = [] // every picture, with when it was saved
  const methods: { view: string; method: QQCaptureMethod }[] = []
  const used: { file: string; at: number }[] = [] // the other visual-review.json files a view came from
  const sig = () => [file, Math.round(m.at ?? 0), ...used.flatMap((u) => [u.file, Math.round(u.at)]), ...shots.map((s) => Math.round(s.at))].join('|')
  const fail = (why: string, extra: { retake?: string[]; detail?: string } = {}): QQPacketResult => ({ ok: false, why, sig: sig(), ...(methods.length ? { methods: [...methods] } : {}), ...extra })
  let json: any
  try { json = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) } catch (e) { return fail(`${path.basename(file)} couldn't be read as JSON (${(e as Error).message.slice(0, 120)})`) }
  if (!Array.isArray(json?.views) || !json.views.length) return fail(`${path.basename(file)} lists no views`)

  const views: QQVisualView[] = []
  let anyNumbers = false
  // Every problem found, in order: said all at once (qqProblemsText), never one per retake (11 Nov 2026).
  const problems: string[] = []
  for (const r of readViews(json, file, o)) {
    problems.push(...r.problems)
    shots.push(...r.shots)
    if (r.numbers) anyNumbers = true
    if (r.method) methods.push(r.method)
    if (r.view) views.push(r.view)
  }

  // Older than the helper's own last change: every such picture at once, so it takes them all again in one go.
  const lastFor = (pictures: readonly Shot[]) => lastOwnChange({
    files: o.changed.map((f) => resolve(f)).filter(work),
    ...(o.edited ? { edited: o.edited.map((f) => resolve(f)) } : {}),
    ...(o.own ? { own: o.own } : {}),
    ...(o.endedAt !== undefined ? { endedAt: o.endedAt } : {}),
    ...(o.others?.length ? { others: o.others.map((f) => resolve(f)) } : {}),
    ...(o.roots?.length ? { roots: o.roots.map((f) => resolve(f)) } : {}),
    pictures: pictures.map((s) => s.at),
    savedAt: (f) => { try { return fs.statSync(f).mtimeMs } catch { return undefined } }
  })
  const last = lastFor(shots)
  const stale = last.at ? shots.filter((s) => s.role === 'ours' && s.at + NEW_BY_MS < last.at) : []
  let staleFacts: { retake: string[]; detail: string } | undefined
  if (stale.length) {
    const changedFile = last.file ? (path.relative(o.root, last.file).startsWith('..') ? last.file : path.relative(o.root, last.file)) : 'a file'
    const oldest = Math.min(...stale.map((s) => s.at))
    problems.push(stale.length === 1
      ? `the picture for "${stale[0].where}" is older than your last change, so it doesn't show this work: take it again`
      : `${stale.length} pictures are older than your last change, so they don't show this work: take them again (${stale.map((s) => `"${s.where}"`).join(', ')})`)
    staleFacts = { retake: stale.map((s) => s.where), detail: `Your last change that counts: ${changedFile}, at ${clock(last.at)}; ${stale.length === 1 ? 'the picture was' : 'the oldest of these pictures was'} saved at ${clock(oldest)}.${last.own ? " Only your own changes count (your edits and writes, and files a command of yours saved in your own work folder); a file another helper edited meanwhile, or another program's save, doesn't, nor does a merge, rebase or pull of committed work." : ''}` }
  }

  const shared = numbersOf(json.shared)
  const noNumbersWhy = isText(json.no_numbers_because) ? json.no_numbers_because.trim().slice(0, 400) : undefined
  const numbersFrom = isText(json.numbers_from) ? json.numbers_from.trim().slice(0, 400) : undefined
  if (!anyNumbers && !noNumbersWhy) problems.push('no measured numbers were given: add frame time, frame rate, memory, load time or the task’s own measures, or say why not with no_numbers_because')
  if (anyNumbers && !numbersFrom) problems.push('the numbers don’t say how they were measured: add numbers_from')
  if (!problems.length && !views.some((v) => v.parts.length)) problems.push(`${path.basename(file)} lists no pictures`)
  // A packet with only stale pictures to fix keeps its plain retake request (QQ-12); any other problem joins the list.
  if (problems.length) return fail(qqProblemsText(problems), staleFacts ?? {})

  // The views the newest visual-review.json lacks, from the others (newest first): a fixed view, or (first round) any.
  const want = o.want?.length ? o.want : undefined
  const have = new Set(views.map((v) => normName(v.name)))
  // The fixed view a view of another visual-review.json stands for: by name, or by the picture file it was handed in as.
  // null: the first round (any view counts); undefined: not one this review needs.
  const wantedFor = (r: ReadView): QQWantedView | undefined | null => {
    if (!want) return null
    const n = normName(r.name!)
    return want.find((w) => normName(w.name) === n)
      ?? want.find((w) => !!w.sources?.length && !!r.view?.parts.some((p) => p.source && w.sources!.some((s) => samePath(s, p.source!))))
  }
  const skipped = new Map<string, string>()
  const found: { r: ReadView; from: { file: string; at: number }; wanted: QQWantedView | null }[] = []
  for (const other of otherManifests(m.listed, file, want)) {
    let more: any
    try { more = JSON.parse(fs.readFileSync(other.file, 'utf8').replace(/^﻿/, '')) } catch { continue }
    if (!Array.isArray(more?.views)) continue
    for (const r of readViews(more, other.file, o)) {
      if (!r.name || have.has(normName(r.name))) continue
      const wanted = wantedFor(r)
      if (wanted === undefined) continue
      if (r.problems.length || !r.view?.parts.length) {
        if (wanted && !skipped.has(wanted.name)) skipped.set(wanted.name, r.problems[0] ?? `it has no picture in ${path.basename(other.file)}`)
        continue
      }
      have.add(normName(r.name))
      found.push({ r, from: other, wanted })
    }
  }
  if (found.length) {
    const lastAll = lastFor([...shots, ...found.flatMap((f) => f.r.shots)])
    for (const { r, from, wanted } of found) {
      const old = lastAll.at ? r.shots.filter((x) => x.role === 'ours' && x.at + NEW_BY_MS < lastAll.at) : []
      if (old.length) {
        if (wanted) skipped.set(wanted.name, `its picture in ${path.basename(path.dirname(from.file))}/${path.basename(from.file)} is older than your last change`)
        continue
      }
      views.push(r.view!)
      shots.push(...r.shots)
      if (r.method) methods.push(r.method)
      if (!used.some((u) => samePath(u.file, from.file))) used.push(from)
      if (wanted) skipped.delete(wanted.name)
    }
  }

  // Kept with the round, each under a plain unique name; the reviewer's pictures are these copies.
  const packet: QQVisualPacket = {
    ...(isText(json.title) ? { title: json.title.trim().slice(0, 200) } : {}),
    ...(isText(json.build) ? { build: json.build.trim().slice(0, 60) } : {}),
    shared,
    views,
    ...(numbersFrom ? { numbersFrom } : {}),
    ...(noNumbersWhy ? { noNumbersWhy } : {}),
    ...(skipped.size ? { skipped: [...skipped].map(([view, why]) => ({ view, why })) } : {})
  }
  try {
    fs.mkdirSync(o.outDir, { recursive: true })
    let n = 0
    for (const v of views) for (const p of v.parts) {
      const copy = path.join(o.outDir, `picture-${++n}${path.extname(p.file).toLowerCase()}`)
      fs.copyFileSync(p.file, copy)
      p.file = copy
    }
    fs.writeFileSync(path.join(o.outDir, 'packet.json'), JSON.stringify(packet, null, 2))
  } catch (e) {
    return fail(`the pictures couldn't be kept for the review (${(e as Error).message.slice(0, 120)})`)
  }
  return { ok: true, packet, sig: sig() }
}

// ---- Last round's picture of each part, worked out from the files (QQ-17) ----

const sha256Of = (file: string): string | undefined => {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') } catch { return undefined }
}

// For every part of this round's packet: last round's picture of it and whether it is byte for byte the same, by SHA-256.
// The helper never supplies these (its words for them are dropped by numbersOf). Paired by the same "view · label" (under
// a view's earlier name too: `renamed`, earlier name → name now), else by identical bytes, else a view's one picture with
// the same view's one picture last round. A part with nothing to pair is new this round, never a problem. `outDir`: the
// facts are also written there as earlier-round.json, with the field names helpers used to write by hand.
export function qqEarlierRound(packet: QQVisualPacket, previous: readonly { file: string; label: string }[], o: { renamed?: Readonly<Record<string, string>>; outDir?: string; hash?: (file: string) => string | undefined } = {}): void {
  const hash = o.hash ?? sha256Of
  const earlier = previous.map((p) => ({ ...p, sha: hash(p.file) })).filter((p) => !!p.sha)
  const earlierNames = (name: string) => [name, ...Object.entries(o.renamed ?? {}).filter(([, to]) => to === name).map(([from]) => from)]
  const rows: Record<string, unknown>[] = []
  for (const v of packet.views) {
    const names = earlierNames(v.name)
    const ofView = earlier.filter((p) => names.some((n) => p.label.startsWith(`${n} · `)))
    for (const part of v.parts) {
      const sha = hash(part.file)
      if (!sha) continue
      const pair = earlier.find((p) => names.some((n) => p.label === `${n} · ${part.label}`))
        ?? earlier.find((p) => p.sha === sha)
        ?? (v.parts.length === 1 && ofView.length === 1 ? ofView[0] : undefined)
      part.earlier = pair ? { label: pair.label, file: pair.file, same: pair.sha === sha } : { same: false }
      rows.push({ view: v.name, label: part.label, picture: part.file, sha256: sha, bytes_same_as_earlier_round: !!pair && pair.sha === sha, earlier_round_file: pair?.file ?? 'no earlier round', ...(pair ? { earlier_round_sha256: pair.sha } : {}) })
    }
  }
  if (o.outDir && rows.length) {
    try { fs.mkdirSync(o.outDir, { recursive: true }); fs.writeFileSync(path.join(o.outDir, 'earlier-round.json'), JSON.stringify({ worked_out_by: 'Evani.App, from the files (SHA-256)', pictures: rows }, null, 2)) } catch { /* the facts still go to the reviewer */ }
  }
}
