// The Live Stream banner's engine room, without Electron (src/main/liveBanner.ts adds the hidden
// window; tests/liveBannerCore.test.mjs and scripts/live-banner-check.mjs run it for real):
//
//   - the template store: built-in templates (src/main/live-banner/) and the project's own, one
//     folder each under <project>/live/banners/<id>/ (banner.json and its pictures), every file
//     checked before use (checkBannerTemplate, then the pictures: real PNG/JPEG/WebP/SVG, size caps,
//     no script in an SVG);
//   - the page server, on 127.0.0.1 only, a random token per page: the banner page and its drawing
//     code, the templates' pictures, and the page's two calls (what to draw next, the drawn pixels);
//   - a session per page: the templates on show (with a cross-fade when one is switched), the
//     binding words, and the pace (bannerFrameDelay): frames while something moves, none while it is
//     still; a page that stops answering is reported so it can be started again, and the stream
//     keeps the last frame meanwhile (the relay repeats it);
//   - the relay writer: frames into the helper's RGBA relay, dropped (never queued up) when the
//     pipe is busy, so a slow banner can't hold anything up.
//
// Our own code.

import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { writeFileAtomicSync } from './atomicWriteCore'
import { ASSET_FILE_RE, BANNER_CAPS, bannerFrameDelay, checkBannerTemplate, mentionsChatGame, parseBannerTemplate, type BannerIssue, type BannerTemplate } from '../shared/liveBanner'
import { newBrainTokens, type BrainCode, type BrainSession } from './liveBannerBrainCore'

// ---- The template store ----

export const BANNERS_DIR = path.join('live', 'banners') // inside the project
export const TEMPLATE_FILE = 'banner.json'

export interface BannerTemplateEntry {
  key: string // "builtin:<id>" or "project:<id>"
  id: string
  name: string
  description: string
  source: 'builtin' | 'project'
  canvas: { width: number; height: number; dock?: string }
  ok: boolean
  problems: string[] // plain words: why it can't be used, or what the check advises
  interactive?: { say: boolean } // it plays with live chat
  chatHint?: boolean // data only, but it talks about chat or a game
}

export interface LoadedTemplate {
  key: string
  template: BannerTemplate
  dir: string | null // its folder (null: built in, pictures in memory)
  hash: string // changes when the template or a picture changes
  warnings: BannerIssue[]
}

export interface BuiltinTemplate {
  template: unknown
  assets?: Record<string, Uint8Array> // file name -> bytes
}

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex').slice(0, 16)
const TEMPLATE_ID = /^[a-z0-9][a-z0-9-]{1,39}$/

// What a picture file really is, from its first bytes.
export function pictureKind(b: Uint8Array): 'png' | 'jpeg' | 'webp' | 'svg' | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg'
  if (b.length >= 12 && String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP') return 'webp'
  const head = Buffer.from(b.subarray(0, 2048)).toString('utf8').replace(/^﻿/, '').trimStart()
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'svg'
  return null
}

const EXT_KIND: Record<string, string> = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp', svg: 'svg' }
export const MIME: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml' }

// A picture's own problem, in plain words (null: fine). An SVG may not carry script or point at
// anything outside itself (a picture in a page can't run them anyway; this keeps files honest).
export function pictureProblem(file: string, b: Uint8Array): string | null {
  if (b.length > BANNER_CAPS.assetBytes) return `${file} is too big (${Math.round(b.length / 1024)} KB; at most ${BANNER_CAPS.assetBytes / 1024 / 1024} MB).`
  const kind = pictureKind(b)
  const want = EXT_KIND[path.extname(file).slice(1).toLowerCase()]
  if (!kind) return `${file} isn’t a PNG, JPEG, WebP or SVG picture.`
  if (kind !== want) return `${file} is really a ${kind.toUpperCase()} file; name it .${kind === 'jpeg' ? 'jpg' : kind}.`
  if (kind === 'svg') {
    const t = Buffer.from(b).toString('utf8')
    if (/<script|<foreignObject|\son[a-z]+\s*=|javascript:/i.test(t)) return `${file} has script in it; a banner picture can’t.`
    if (/(href|src)\s*=\s*["']\s*(https?:|\/\/|file:)/i.test(t) || /url\(\s*["']?\s*(https?:|\/\/|file:)/i.test(t)) return `${file} points at something outside itself; put everything in the one file.`
  }
  return null
}

export function templateDir(projectDir: string, id: string): string {
  if (!TEMPLATE_ID.test(id)) throw new Error('That isn’t a template name.')
  return path.join(projectDir, BANNERS_DIR, id)
}

// A template from its folder: checked, with its pictures checked too.
export function loadTemplateDir(dir: string, key: string): { ok: true; loaded: LoadedTemplate } | { ok: false; problems: string[] } {
  let text: string
  try {
    const st = fs.statSync(path.join(dir, TEMPLATE_FILE))
    if (st.size > BANNER_CAPS.jsonBytes) return { ok: false, problems: [`${TEMPLATE_FILE} is too big (at most ${BANNER_CAPS.jsonBytes / 1024} KB).`] }
    text = fs.readFileSync(path.join(dir, TEMPLATE_FILE), 'utf8')
  } catch {
    return { ok: false, problems: [`There is no ${TEMPLATE_FILE} in the template’s folder.`] }
  }
  const c = parseBannerTemplate(text)
  if (!c.ok) return { ok: false, problems: c.errors.map((e) => e.message) }
  if (c.template.id !== path.basename(dir)) return { ok: false, problems: [`Its id (“${c.template.id}”) must be its folder’s name (“${path.basename(dir)}”).`] }
  const h = createHash('sha256').update(text)
  const problems: string[] = []
  let total = 0
  for (const a of Object.values(c.template.assets ?? {})) {
    let b: Uint8Array
    try {
      b = fs.readFileSync(path.join(dir, a.file))
    } catch {
      problems.push(`The picture ${a.file} isn’t in the template’s folder.`)
      continue
    }
    total += b.length
    const p = pictureProblem(a.file, b)
    if (p) problems.push(p)
    h.update(a.file).update(b)
  }
  if (total > BANNER_CAPS.assetsBytes) problems.push(`The pictures add up to ${Math.round(total / 1024 / 1024)} MB; at most ${BANNER_CAPS.assetsBytes / 1024 / 1024} MB.`)
  if (problems.length) return { ok: false, problems }
  return { ok: true, loaded: { key, template: c.template, dir, hash: h.digest('hex').slice(0, 16), warnings: c.warnings } }
}

// The list's chat badges: an interactive banner reads chat (and may ask to post); a data-only one that
// talks about chat or a game can be turned into a playing copy.
const chatInfo = (t: BannerTemplate): Pick<BannerTemplateEntry, 'interactive' | 'chatHint'> =>
  t.interactive ? { interactive: { say: !!t.interactive.say } } : mentionsChatGame(t) ? { chatHint: true } : {}

export function createTemplateStore(builtins: Record<string, BuiltinTemplate>) {
  const built = new Map<string, LoadedTemplate & { assets: Record<string, Uint8Array> }>()
  for (const [id, b] of Object.entries(builtins)) {
    const c = checkBannerTemplate(b.template)
    if (!c.ok || c.template.id !== id) throw new Error(`The built-in banner ${id} doesn’t pass its own check: ${c.ok ? 'wrong id' : c.errors[0]?.message}`)
    const h = createHash('sha256').update(JSON.stringify(b.template))
    for (const [f, bytes] of Object.entries(b.assets ?? {})) h.update(f).update(bytes)
    built.set(id, { key: `builtin:${id}`, template: c.template, dir: null, hash: h.digest('hex').slice(0, 16), warnings: c.warnings, assets: b.assets ?? {} })
  }

  const projectIds = (projectDir: string): string[] => {
    try {
      return fs
        .readdirSync(path.join(projectDir, BANNERS_DIR), { withFileTypes: true })
        .filter((e) => e.isDirectory() && TEMPLATE_ID.test(e.name))
        .map((e) => e.name)
        .sort()
    } catch {
      return []
    }
  }

  // Read again only when a file changed (its time or size): the tab asks often.
  const cache = new Map<string, { sig: string; r: ReturnType<typeof loadTemplateDir> }>()
  const signature = (dir: string, files: string[]): string =>
    files
      .map((f) => {
        try {
          const st = fs.statSync(path.join(dir, f))
          return `${f}:${st.mtimeMs}:${st.size}`
        } catch {
          return `${f}:-`
        }
      })
      .join('|')
  function loadCached(dir: string, key: string): ReturnType<typeof loadTemplateDir> {
    const hit = cache.get(dir)
    const assetFiles = hit && hit.r.ok ? Object.values(hit.r.loaded.template.assets ?? {}).map((a) => a.file) : []
    if (hit && hit.sig === signature(dir, [TEMPLATE_FILE, ...assetFiles])) return hit.r
    const r = loadTemplateDir(dir, key)
    const files = r.ok ? Object.values(r.loaded.template.assets ?? {}).map((a) => a.file) : []
    if (cache.size > 64) cache.clear()
    cache.set(dir, { sig: signature(dir, [TEMPLATE_FILE, ...files]), r })
    return r
  }

  // A project's own template wins over a built-in one with the same id (an edited copy).
  function load(projectDir: string | null, id: string): { ok: true; loaded: LoadedTemplate } | { ok: false; problems: string[] } {
    if (!TEMPLATE_ID.test(String(id ?? ''))) return { ok: false, problems: ['That isn’t a template name.'] }
    if (projectDir && fs.existsSync(path.join(projectDir, BANNERS_DIR, id, TEMPLATE_FILE))) return loadCached(path.join(projectDir, BANNERS_DIR, id), `project:${id}`)
    const b = built.get(id)
    if (b) return { ok: true, loaded: b }
    return { ok: false, problems: [`There is no banner template called “${id}”.`] }
  }

  function list(projectDir: string | null): BannerTemplateEntry[] {
    const out: BannerTemplateEntry[] = []
    const own = projectDir ? projectIds(projectDir) : []
    for (const id of own.slice(0, 64)) {
      const r = load(projectDir, id)
      out.push(
        r.ok
          ? { key: r.loaded.key, id, name: r.loaded.template.name, description: r.loaded.template.description ?? '', source: 'project', canvas: r.loaded.template.canvas, ok: true, problems: r.loaded.warnings.map((w) => w.message), ...chatInfo(r.loaded.template) }
          : { key: `project:${id}`, id, name: id, description: '', source: 'project', canvas: { width: 1920, height: 140 }, ok: false, problems: r.problems.slice(0, 6) }
      )
    }
    for (const [id, b] of built) if (!own.includes(id)) out.push({ key: b.key, id, name: b.template.name, description: b.template.description ?? '', source: 'builtin', canvas: b.template.canvas, ok: true, problems: [], ...chatInfo(b.template) })
    return out
  }

  // A picture of a template, for the page.
  function asset(projectDir: string | null, key: string, file: string): { bytes: Uint8Array; mime: string } | null {
    if (!ASSET_FILE_RE.test(file)) return null
    const [src, id] = key.split(':')
    if (!TEMPLATE_ID.test(id ?? '')) return null
    let bytes: Uint8Array | undefined
    if (src === 'builtin') bytes = built.get(id)?.assets[file]
    else if (src === 'project' && projectDir) {
      const r = load(projectDir, id)
      if (!r.ok || !Object.values(r.loaded.template.assets ?? {}).some((a) => a.file === file)) return null
      try {
        bytes = fs.readFileSync(path.join(templateDir(projectDir, id), file))
      } catch {
        return null
      }
    }
    if (!bytes) return null
    const kind = pictureKind(bytes)
    return kind ? { bytes, mime: MIME[kind] } : null
  }

  // Save a template into the project: checked first, its pictures copied from `from` (a folder) or
  // given as bytes. Never writes anything that doesn't pass.
  function save(projectDir: string, raw: unknown, pictures: { from?: string; files?: Record<string, Uint8Array> } = {}): { ok: true; id: string; warnings: BannerIssue[] } | { ok: false; problems: string[] } {
    const c = checkBannerTemplate(raw)
    if (!c.ok) return { ok: false, problems: c.errors.map((e) => e.message) }
    const t = c.template
    const dir = templateDir(projectDir, t.id)
    const files: Record<string, Uint8Array> = {}
    const problems: string[] = []
    let total = 0
    for (const a of Object.values(t.assets ?? {})) {
      let b = pictures.files?.[a.file]
      if (!b && pictures.from) {
        try {
          b = fs.readFileSync(path.join(pictures.from, a.file))
        } catch {
          // checked below
        }
      }
      if (!b && fs.existsSync(path.join(dir, a.file))) b = fs.readFileSync(path.join(dir, a.file))
      if (!b) {
        problems.push(`The picture ${a.file} wasn’t found.`)
        continue
      }
      const p = pictureProblem(a.file, b)
      if (p) problems.push(p)
      total += b.length
      files[a.file] = b
    }
    if (total > BANNER_CAPS.assetsBytes) problems.push(`The pictures add up to more than ${BANNER_CAPS.assetsBytes / 1024 / 1024} MB.`)
    if (problems.length) return { ok: false, problems }
    fs.mkdirSync(dir, { recursive: true })
    for (const [f, b] of Object.entries(files)) if (!fs.existsSync(path.join(dir, f)) || sha(fs.readFileSync(path.join(dir, f))) !== sha(b)) writeFileAtomicSync(path.join(dir, f), b)
    writeFileAtomicSync(path.join(dir, TEMPLATE_FILE), `${JSON.stringify(t, null, 2)}\n`)
    // A save is read again at once: a file's time and size can be the same for two saves close together (Undo right after a change).
    cache.delete(dir)
    return { ok: true, id: t.id, warnings: c.warnings }
  }

  // A template file picked by the owner (banner.json, its pictures next to it), into the project.
  function importFile(projectDir: string, file: string): ReturnType<typeof save> {
    let text: string
    try {
      if (fs.statSync(file).size > BANNER_CAPS.jsonBytes) return { ok: false, problems: [`The file is too big (at most ${BANNER_CAPS.jsonBytes / 1024} KB).`] }
      text = fs.readFileSync(file, 'utf8')
    } catch {
      return { ok: false, problems: ['That file couldn’t be read.'] }
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return { ok: false, problems: ['That file isn’t a banner template (it isn’t JSON).'] }
    }
    return save(projectDir, raw, { from: path.dirname(file) })
  }

  return { list, load, asset, save, importFile, builtinIds: () => [...built.keys()] }
}
export type TemplateStore = ReturnType<typeof createTemplateStore>

// ---- A session: one page drawing one banner ----

export const CROSSFADE_S = 0.35
export const NOTICE_MS = 6000
const LONG_POLL_MS = 20_000
const STUCK_MS = 4000

export interface ShownTemplate {
  loaded: LoadedTemplate
  options: Record<string, string | number>
}

export interface SessionDeps {
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(t: unknown): void
  onFrame?(bytes: Buffer): void // a stream frame, RGBA width x height
  onStuck?(): void // the page stopped answering (reload it)
  onReport?(kind: string, detail: string): void
  projectDir(): string | null
  store: TemplateStore
}

type Waiter = { res: http.ServerResponse; timer: unknown }

export function createBannerSession(token: string, d: SessionDeps) {
  let rev = 0
  let size = { width: 1920, height: 140 }
  let dock = 'bottom'
  let fps = 30
  let texts: Record<string, string> = {}
  let cur: { shown: ShownTemplate; at: number } | null = null
  let prev: { shown: ShownTemplate; at: number } | null = null // leaving since `at`
  let pacing = false // stream frames wanted
  let seq = 0
  let inflight: { seq: number; at: number; kind: 'frame' | 'png'; done?: (b: Buffer | null, extra: Record<string, string>) => void } | null = null
  let jobWaiter: Waiter | null = null
  const stateWaiters: Waiter[] = []
  let timer: unknown = null
  let watchdog: unknown = null
  let dirty = true
  let frames = 0
  let lastJobAt = 0 // when the last stream frame was asked for: the pace counts from there
  let drawn = false // a page has drawn a stream frame yet (its arrival moves start then)
  // The moment the last stream frame showed, and its crossfade then: a frame that went out mid-move (late frames on a
  // busy PC) is followed by one more, so the stream ends on the settled picture, never one just short of it.
  let lastFrame: { t: number; leaving: number | null } | null = null
  const pngs: { t: number; done: (b: Buffer | null, extra: Record<string, string>) => void }[] = []
  // Words an interactive banner couldn't post in chat, shown on it for a few seconds.
  let notice: { text: string; until: number } | null = null
  let noticeTimer: unknown = null
  const noticeNow = () => (notice && d.now() < notice.until ? notice : null)

  const stateJson = () => {
    const now = d.now()
    const n = noticeNow()
    const templates = [cur, prev].filter(Boolean).map((x) => ({ key: x!.shown.loaded.key, hash: x!.shown.loaded.hash, template: x!.shown.loaded.template, options: x!.shown.options }))
    return {
      rev,
      templates,
      cur: cur?.shown.loaded.key ?? null,
      curAge: cur ? (now - cur.at) / 1000 : 0,
      prev: prev?.shown.loaded.key ?? null,
      prevAge: prev ? (now - prev.at) / 1000 : 0,
      fadeS: CROSSFADE_S,
      texts,
      dock,
      notice: n ? { text: n.text, left: (n.until - now) / 1000 } : null
    }
  }

  const send = (res: http.ServerResponse, body: unknown) => {
    if (res.writableEnded) return
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }

  function changed(): void {
    rev++
    dirty = true
    for (const w of stateWaiters.splice(0)) {
      d.clearTimer(w.timer)
      send(w.res, stateJson())
    }
    pump()
  }

  const curT = () => (cur ? (d.now() - cur.at) / 1000 : 0)
  const leaving = () => (prev ? (d.now() - prev.at) / 1000 : null)

  function jobFor(kind: 'frame' | 'png', t?: number, measure = false) {
    const now = d.now()
    if (prev && (now - prev.at) / 1000 >= CROSSFADE_S + 0.05) prev = null
    const out = leaving()
    return {
      seq: ++seq,
      kind,
      rev,
      width: size.width,
      height: size.height,
      dock,
      texts,
      measure,
      notice: noticeNow()?.text ?? null,
      cur: cur ? { key: cur.shown.loaded.key, t: t ?? curT(), alpha: 1 } : null,
      prev: prev && out !== null ? { key: prev.shown.loaded.key, t: 99, outT: out, alpha: Math.max(0, 1 - out / CROSSFADE_S) } : null
    }
  }

  // Hand the page its next job, if it is waiting and one is due.
  function pump(): void {
    if (inflight || !jobWaiter) return
    if (timer) {
      d.clearTimer(timer)
      timer = null
    }
    const png = pngs.shift()
    if (png) {
      const job = jobFor('png', png.t, true)
      inflight = { seq: job.seq, at: d.now(), kind: 'png', done: png.done }
      return give(job)
    }
    if (!pacing || !cur) return
    let delay: number | null
    if (dirty) delay = 0
    else delay = bannerFrameDelay(cur.shown.loaded.template, curT(), fps, leaving())
    // still: nothing to draw until something changes, once the last frame drawn was the settled one
    if (delay === null && lastFrame && bannerFrameDelay(cur.shown.loaded.template, lastFrame.t, fps, lastFrame.leaving) !== null) delay = 0
    if (delay === null) return
    // Windows' timers fire up to ~15 ms late: a frame may go up to 8 ms early instead
    const wait = Math.max(0, lastJobAt + delay - d.now())
    if (wait > 8) {
      timer = d.setTimer(() => {
        timer = null
        pump()
      }, wait - 8)
      return
    }
    dirty = false
    // the first frame a page draws: the template arrives now, not when it was picked (a page that
    // took a while to start would miss its arrival)
    if (!drawn && cur) {
      cur = { shown: cur.shown, at: d.now() }
      prev = null
    }
    lastJobAt = d.now()
    const job = jobFor('frame')
    lastFrame = job.cur ? { t: job.cur.t, leaving: leaving() } : null
    inflight = { seq: job.seq, at: d.now(), kind: 'frame' }
    give(job)
  }

  function give(job: ReturnType<typeof jobFor>): void {
    const w = jobWaiter!
    jobWaiter = null
    d.clearTimer(w.timer)
    send(w.res, job)
    if (watchdog) d.clearTimer(watchdog)
    const mine = job.seq
    watchdog = d.setTimer(() => {
      if (inflight?.seq !== mine) return
      const done = inflight.done
      inflight = null
      dirty = true
      done?.(null, {})
      d.onStuck?.()
    }, STUCK_MS)
  }

  function frameIn(q: URLSearchParams, body: Buffer): void {
    const n = Number(q.get('seq'))
    if (!inflight || inflight.seq !== n) return
    const f = inflight
    inflight = null
    if (watchdog) d.clearTimer(watchdog)
    watchdog = null
    const failed = q.get('failed') === '1'
    if (f.kind === 'png') f.done?.(failed || !body.length ? null : body, { overflows: q.get('overflows') ?? '[]' })
    else if (!failed && body.length === size.width * size.height * 4) {
      frames++
      drawn = true
      d.onFrame?.(body)
    } else if (!failed) d.onReport?.('error', `A banner frame had the wrong size (${body.length} bytes).`)
    pump()
  }

  return {
    token,
    // The banner's size on the stream (pixels), its edge and the stream's rate.
    configure(o: { width: number; height: number; dock: string; fps: number }): void {
      const next = { width: Math.max(2, Math.round(o.width / 2) * 2), height: Math.max(2, Math.round(o.height / 2) * 2) }
      if (next.width === size.width && next.height === size.height && dock === o.dock && fps === o.fps) return
      size = next
      dock = o.dock
      fps = o.fps
      changed()
    },
    // Show a template: the one on show leaves (its "out" moves and a fade) as this one arrives.
    show(next: ShownTemplate | null, o: { crossfade?: boolean } = {}): void {
      const now = d.now()
      if (cur && next && cur.shown.loaded.key === next.loaded.key && cur.shown.loaded.hash === next.loaded.hash) {
        if (JSON.stringify(cur.shown.options) === JSON.stringify(next.options)) return // nothing new
        // the same template, new option values: no new arrival
        cur = { shown: next, at: cur.at }
      } else {
        prev = o.crossfade !== false && cur ? { shown: cur.shown, at: now } : null
        cur = next ? { shown: next, at: now } : null
      }
      changed()
    },
    setTexts(next: Record<string, string>): void {
      if (JSON.stringify(next) === JSON.stringify(texts)) return
      texts = { ...next }
      changed()
    },
    // Words on the banner for `ms` (the newest replaces the last); drawn by the page, never by banner code.
    setNotice(text: string, ms = NOTICE_MS): void {
      const words = String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 160)
      if (noticeTimer) d.clearTimer(noticeTimer)
      noticeTimer = null
      notice = words ? { text: words, until: d.now() + ms } : null
      if (notice)
        noticeTimer = d.setTimer(() => {
          noticeTimer = null
          notice = null
          changed()
        }, ms + 20)
      changed()
    },
    // Stream frames on or off (the tab's preview page needs none).
    pace(on: boolean): void {
      pacing = on
      dirty = true
      pump()
    },
    // One still picture (PNG) of the moment t, for a preview; null if the page couldn't draw it.
    png(t: number): Promise<{ png: Buffer | null; overflows: unknown[] }> {
      return new Promise((ok) => {
        pngs.push({
          t,
          done: (b, extra) => {
            let overflows: unknown[] = []
            try {
              overflows = JSON.parse(extra.overflows ?? '[]')
            } catch {
              overflows = []
            }
            ok({ png: b, overflows })
          }
        })
        pump()
      })
    },
    current: () => cur?.shown.loaded.key ?? null,
    frames: () => frames,
    // The page's calls (the server has checked the token).
    handle(req: http.IncomingMessage, res: http.ServerResponse, route: string, q: URLSearchParams, body: Buffer | null): boolean {
      if (route === 'state' && req.method === 'GET') {
        const since = q.get('since')
        if (since !== null && Number(since) === rev) {
          const w: Waiter = { res, timer: null }
          w.timer = d.setTimer(() => {
            const i = stateWaiters.indexOf(w)
            if (i >= 0) stateWaiters.splice(i, 1)
            send(res, { wait: true, rev })
          }, LONG_POLL_MS)
          stateWaiters.push(w)
          res.on('close', () => {
            const i = stateWaiters.indexOf(w)
            if (i >= 0) {
              stateWaiters.splice(i, 1)
              d.clearTimer(w.timer)
            }
          })
        } else send(res, stateJson())
        return true
      }
      // the next job: asked for on its own, or as the answer to the frame just sent (one round trip
      // a frame instead of two)
      const waitForJob = () => {
        if (jobWaiter) {
          d.clearTimer(jobWaiter.timer)
          send(jobWaiter.res, { idle: true, seq })
        }
        const w: Waiter = { res, timer: null }
        w.timer = d.setTimer(() => {
          if (jobWaiter === w) jobWaiter = null
          send(res, { idle: true, seq })
        }, LONG_POLL_MS)
        jobWaiter = w
        res.on('close', () => {
          if (jobWaiter === w) {
            jobWaiter = null
            d.clearTimer(w.timer)
          }
        })
      }
      if (route === 'job' && req.method === 'GET') {
        waitForJob()
        pump()
        return true
      }
      if (route === 'frame' && req.method === 'POST') {
        waitForJob()
        frameIn(q, body ?? Buffer.alloc(0))
        return true
      }
      if (route === 'report' && req.method === 'POST') {
        try {
          const r = JSON.parse(String(body ?? '{}'))
          d.onReport?.(String(r.kind ?? '').slice(0, 20), String(r.detail ?? '').slice(0, 2000))
        } catch {
          // a garbled report is dropped
        }
        res.writeHead(204).end()
        return true
      }
      if (route.startsWith('asset/') && req.method === 'GET') {
        const [, key, file] = route.split('/').map((s) => decodeURIComponent(s))
        const shown = [cur, prev].some((x) => x?.shown.loaded.key === key)
        const a = shown ? d.store.asset(d.projectDir(), key, file) : null
        if (!a) {
          res.writeHead(404).end()
          return true
        }
        res.writeHead(200, { 'content-type': a.mime, 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'x-content-type-options': 'nosniff' })
        res.end(Buffer.from(a.bytes))
        return true
      }
      return false
    },
    close(): void {
      pacing = false
      if (timer) d.clearTimer(timer)
      if (watchdog) d.clearTimer(watchdog)
      if (noticeTimer) d.clearTimer(noticeTimer)
      for (const w of stateWaiters.splice(0)) send(w.res, { wait: true, rev })
      if (jobWaiter) send(jobWaiter.res, { idle: true, seq })
      jobWaiter = null
      const f = inflight
      inflight = null
      f?.done?.(null, {})
      for (const p of pngs.splice(0)) p.done(null, {})
    }
  }
}
export type BannerSession = ReturnType<typeof createBannerSession>

// ---- The server ----

const PAGE_CSP = "default-src 'none'; script-src 'self'; img-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
const MAX_BODY = 64 * 1024 * 1024

export const bannerPageHtml = (title = 'Evani.App banner'): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}"><style>html,body{margin:0;background:transparent;overflow:hidden}</style><script type="module" src="page.mjs"></script></head><body></body></html>`

export function createBannerServer(code: { draw: string; page: string; brain?: BrainCode }) {
  const sessions = new Map<string, BannerSession>()
  // Interactive banners' brains (liveBannerBrainCore.ts): their page under /b/<token>/, their sandboxed
  // frame under /s/<its own token>/frame.html.
  const brains = new Map<string, BrainSession>()
  const frames = new Map<string, BrainSession>()
  let server: http.Server | null = null
  let port = 0
  const readBody = (req: http.IncomingMessage, then: (b: Buffer) => void) => {
    const parts: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) req.destroy()
      else parts.push(c)
    })
    req.on('end', () => then(Buffer.concat(parts)))
  }
  function brainRequest(b: BrainSession, req: http.IncomingMessage, res: http.ServerResponse, route: string, url: URL): void {
    if (req.method === 'GET' && (route === 'brain.html' || route === '')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': b.pageCsp(port), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' })
      res.end(b.page())
      return
    }
    if (req.method === 'POST') return readBody(req, (body) => void (b.handle(req, res, route, url.searchParams, body) || res.writeHead(404).end()))
    if (!b.handle(req, res, route, url.searchParams, null)) res.writeHead(404).end()
  }

  function open(): Promise<number> {
    if (server && port) return Promise.resolve(port)
    return new Promise((resolve, reject) => {
      const s = http.createServer((req, res) => {
        // only this server's own address: no other page can reach in through a renamed host
        if (req.headers.host !== `127.0.0.1:${port}`) {
          res.writeHead(403).end()
          return
        }
        const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
        const sf = /^\/s\/([a-f0-9]{32})\/frame\.html$/.exec(url.pathname)
        if (sf) {
          const b = req.method === 'GET' ? frames.get(sf[1]) : undefined
          if (!b) {
            res.writeHead(404).end()
            return
          }
          const f = b.frame(port)
          res.writeHead(200, f.headers)
          res.end(f.html)
          return
        }
        const m = /^\/b\/([a-f0-9]{32})\/(.*)$/.exec(url.pathname)
        const brain = m ? brains.get(m[1]) : undefined
        if (m && brain) return brainRequest(brain, req, res, m[2], url)
        const session = m ? sessions.get(m[1]) : undefined
        if (!m || !session) {
          res.writeHead(404).end()
          return
        }
        const route = m[2]
        const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
        if (req.method === 'GET' && (route === 'page.html' || route === '')) {
          res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_CSP })
          res.end(bannerPageHtml())
          return
        }
        if (req.method === 'GET' && (route === 'page.mjs' || route === 'draw.mjs')) {
          res.writeHead(200, { ...headers, 'content-type': 'text/javascript; charset=utf-8' })
          res.end(route === 'page.mjs' ? code.page : code.draw)
          return
        }
        if (req.method === 'POST') {
          const parts: Buffer[] = []
          let size = 0
          req.on('data', (c: Buffer) => {
            size += c.length
            if (size > MAX_BODY) req.destroy()
            else parts.push(c)
          })
          req.on('end', () => {
            if (!session.handle(req, res, route, url.searchParams, Buffer.concat(parts))) res.writeHead(404).end()
          })
          return
        }
        if (!session.handle(req, res, route, url.searchParams, null)) res.writeHead(404).end()
      })
      s.keepAliveTimeout = 60_000
      s.requestTimeout = 0 // the page's long polls
      s.on('error', reject)
      s.listen(0, '127.0.0.1', () => {
        server = s
        port = (s.address() as net.AddressInfo).port
        resolve(port)
      })
    })
  }

  return {
    open,
    add(deps: SessionDeps): BannerSession {
      const token = randomBytes(16).toString('hex')
      const s = createBannerSession(token, deps)
      sessions.set(token, s)
      return s
    },
    remove(s: BannerSession): void {
      s.close()
      sessions.delete(s.token)
    },
    url: (s: BannerSession, mode: 'stream' | 'view' = 'stream') => `http://127.0.0.1:${port}/b/${s.token}/page.html?mode=${mode}`,
    // ---- Brains (liveBannerBrainCore.ts createBannerGame asks for one) ----
    addBrain(make: (token: string, frameToken: string) => BrainSession): BrainSession {
      if (!code.brain) throw new Error('This banner server has no brain code.')
      const [token, frameToken] = newBrainTokens()
      const b = make(token, frameToken)
      brains.set(token, b)
      frames.set(frameToken, b)
      return b
    },
    removeBrain(b: BrainSession): void {
      b.close()
      brains.delete(b.token)
      frames.delete(b.frameToken)
    },
    brainUrl: (b: BrainSession) => `http://127.0.0.1:${port}/b/${b.token}/brain.html`,
    frameUrl: (b: BrainSession) => `http://127.0.0.1:${port}/s/${b.frameToken}/frame.html`, // the only frame its window may load
    brainCode: (): BrainCode | null => code.brain ?? null,
    port: () => port,
    close(): void {
      for (const s of sessions.values()) s.close()
      sessions.clear()
      for (const b of brains.values()) b.close()
      brains.clear()
      frames.clear()
      server?.close()
      server?.closeAllConnections() // the pages' long polls end now, not when they time out
      server = null
      port = 0
    }
  }
}
export type BannerServer = ReturnType<typeof createBannerServer>

// ---- Frames into the helper's RGBA relay ----

// Writes whole frames into the relay's input pipe, opened for writing like a file (the way the
// capture's ffmpeg writes its pipe; the relay's side only reads). The write runs off the main
// thread; while one is still on its way a new frame is dropped (the relay keeps showing the last
// one), so nothing ever waits on it.
export function createRelayWriter(pipePath: string, frameBytes: number, o: { onError?: (why: string) => void } = {}) {
  let fd: number | null = null
  let opening = false
  let busy = false
  let closed = false
  let dropped = 0
  let written = 0
  let retry: NodeJS.Timeout | null = null
  const open = () => {
    if (closed || opening || fd !== null) return
    opening = true
    fs.open(pipePath, 'w', (err, f) => {
      opening = false
      if (closed) {
        if (!err) fs.close(f, () => undefined)
        return
      }
      if (err) {
        o.onError?.(err.message)
        retry = setTimeout(open, 500)
        return
      }
      fd = f
    })
  }
  const lost = (why: string) => {
    o.onError?.(why)
    const f = fd
    fd = null
    if (f !== null) fs.close(f, () => undefined)
    if (!closed) retry = setTimeout(open, 500)
  }
  open()
  return {
    write(frame: Buffer): boolean {
      if (frame.length !== frameBytes || fd === null || busy) {
        dropped++
        return false
      }
      busy = true
      const f = fd
      const put = (from: number) =>
        fs.write(f, frame, from, frame.length - from, null, (err, n) => {
          if (err) {
            busy = false
            return lost(err.message)
          }
          if (from + n < frame.length) return put(from + n)
          busy = false
          written++
        })
      put(0)
      return true
    },
    stats: () => ({ written, dropped }),
    close(): void {
      closed = true
      if (retry) clearTimeout(retry)
      const f = fd
      fd = null
      if (f !== null) fs.close(f, () => undefined)
    }
  }
}
