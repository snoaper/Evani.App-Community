// Evani.commons' live library, without Electron (docs/evani-commons.md section 5.7; the server's side:
// GET /v1/public/commons/catalogue in platform/server/src/commonsCatalogue.ts; Bible REPO-19).
//
// Everything the tab shows about the library comes from the evani.app server, with a copy kept on this PC for offline
// use: the library lists (procedural assets, materials, looks, styles: what data.js baked in), the reference pictures
// and their records (refs.js), the reference classes (classes.js), and the Official items with their kinds, published
// versions and star ratings. The tab asks evani.commons.catalogue(): the copy on this PC answers at once, and a refresh
// runs in the background (If-None-Match, so an unchanged library costs one small answer). When the library changed,
// the tab hears { type: "catalogue", version } on its commons channel and asks again. With no copy yet and no network,
// the answer says from: "shipped" and the tab keeps the snapshot it was shipped with.
//
// On disk: <dir>/catalogue.json ({ etag, version, fetchedAt, checkedAt, body }) and <dir>/pictures/<sha256>.<ext>, each
// picture fetched by its SHA-256 address and checked before it is kept. The server's text is data, never code: it is
// read as JSON, its shapes and sizes checked, and handed to the tab as data.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { withTriangleBudget } from '../shared/commons'

export const CATALOGUE_FORMAT = 'evani-commons-catalogue/1'
export const CATALOGUE_PATH = '/v1/public/commons/catalogue'
export const REFRESH_AFTER_MS = 60_000 // a call refreshes in the background when the copy was checked longer ago
export const POLL_MS = 5 * 60_000 // and while a tab used it in the last half hour, every five minutes
const LISTEN_MS = 30 * 60_000
const MAX_BODY = 4 * 1024 * 1024
const MAX_PICTURE = 2 * 1024 * 1024
const MAX_PICTURES_BYTES = 12 * 1024 * 1024 // handed to the tab as data: URLs at most this much in all
const TIMEOUT_MS = 20_000

export interface CatalogueDeps {
  dir: string // <userData>/commons-global/live
  server(): string | null
  fetch: typeof fetch
  now(): number
  // To each tab copy that asked recently: the library changed.
  emit(projectId: string, tabId: string, event: { channel: 'commons'; eventId: string; type: 'catalogue'; version: string }): void
  newId(): string
  later?(fn: () => void, ms: number): void
  log?(line: string): void
}

interface Stored {
  etag: string | null
  version: string
  fetchedAt: number
  checkedAt: number
  body: Record<string, any>
}

const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex')
const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === 'object' && !Array.isArray(x)
const SHA_RE = /^[0-9a-f]{64}$/
const EXT_OF: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }
const TYPE_OF: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }

// The server's answer, checked: the format, and each part the right shape (anything else is dropped, never trusted).
export function readCatalogue(raw: unknown): Record<string, any> | null {
  if (!isObj(raw) || raw.format !== CATALOGUE_FORMAT || typeof raw.version !== 'string' || !/^[0-9a-f]{8,64}$/.test(raw.version)) return null
  const lib = isObj(raw.library) && Array.isArray(raw.library.procedural) && Array.isArray(raw.library.materials) && Array.isArray(raw.library.looks) ? raw.library : null
  const refs: Record<string, any> = {}
  for (const [k, v] of Object.entries(isObj(raw.refs) ? raw.refs : {})) {
    if (!/^[a-z0-9][a-z0-9._-]{0,120}$/.test(k) || !isObj(v)) continue
    refs[k] = {
      path: typeof v.path === 'string' ? v.path.slice(0, 300) : null,
      score: typeof v.score === 'number' && Number.isFinite(v.score) ? v.score : null,
      ...(typeof v.sha256 === 'string' && SHA_RE.test(v.sha256) ? { sha256: v.sha256 } : {}),
      ...(typeof v.type === 'string' && EXT_OF[v.type] ? { type: v.type } : {}),
      ...(typeof v.url === 'string' && /^https:\/\//.test(v.url) ? { url: v.url.slice(0, 500) } : {}),
      ...(typeof v.route === 'string' && v.route.startsWith('/v1/public/commons/catalogue/') ? { route: v.route.slice(0, 300) } : {})
    }
  }
  return {
    format: CATALOGUE_FORMAT,
    version: raw.version,
    rev: Number.isInteger(raw.rev) ? raw.rev : 0,
    built: typeof raw.built === 'string' ? raw.built.slice(0, 40) : null,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at.slice(0, 40) : null,
    library: lib ? { procedural: lib.procedural, materials: lib.materials, looks: lib.looks, styles: Array.isArray(lib.styles) ? lib.styles : [] } : null,
    refs,
    classes: isObj(raw.classes) && isObj(raw.classes.classes) ? raw.classes : null,
    official: Array.isArray(raw.official) ? raw.official.filter(isObj).slice(0, 2000) : []
  }
}

export function createCommonsCatalogue(deps: CatalogueDeps) {
  const file = path.join(deps.dir, 'catalogue.json')
  const picDir = path.join(deps.dir, 'pictures')
  const log = (line: string) => deps.log?.(`[commons-live] ${line}`)
  const later = deps.later ?? ((fn, ms) => void setTimeout(fn, ms).unref?.())
  const listeners = new Map<string, { projectId: string; tabId: string; at: number }>()
  let stored: Stored | null | undefined
  let refreshing: Promise<boolean> | null = null
  let polling = false

  function read(): Stored | null {
    if (stored !== undefined) return stored
    try {
      const o = JSON.parse(fs.readFileSync(file, 'utf8'))
      const body = readCatalogue(o?.body)
      stored = body ? { etag: typeof o.etag === 'string' ? o.etag : null, version: body.version, fetchedAt: Number(o.fetchedAt) || 0, checkedAt: Number(o.checkedAt) || 0, body } : null
    } catch {
      stored = null
    }
    return stored
  }
  function write(s: Stored): void {
    stored = s
    try {
      fs.mkdirSync(deps.dir, { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(s))
      fs.renameSync(tmp, file)
    } catch (e) {
      log(`couldn't keep the library copy: ${(e as Error).message}`)
    }
  }

  const picFile = (sha: string, type: string) => path.join(picDir, `${sha}.${EXT_OF[type] ?? 'png'}`)
  function havePicture(sha: string): { file: string; type: string } | null {
    for (const ext of Object.keys(TYPE_OF)) {
      const f = path.join(picDir, `${sha}.${ext}`)
      if (fs.existsSync(f)) return { file: f, type: TYPE_OF[ext] }
    }
    return null
  }

  async function get(url: string, headers: Record<string, string> = {}): Promise<Response> {
    return deps.fetch(url, { headers, cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) } as RequestInit)
  }

  // Each reference picture the library names, by its SHA-256: from the file host, else the API's route; kept only if it matches.
  async function fetchPictures(body: Record<string, any>, server: string): Promise<number> {
    let n = 0
    for (const r of Object.values(body.refs as Record<string, any>)) {
      if (!r.sha256 || havePicture(r.sha256)) continue
      for (const url of [r.url, r.route ? `${server}${r.route}` : null].filter(Boolean) as string[]) {
        try {
          const res = await get(url)
          const type = (res.headers.get('content-type') ?? '').split(';')[0].trim()
          if (!res.ok || !EXT_OF[type]) continue
          const buf = Buffer.from(await res.arrayBuffer())
          if (buf.length > MAX_PICTURE || sha256(buf) !== r.sha256) continue
          fs.mkdirSync(picDir, { recursive: true })
          const out = picFile(r.sha256, type)
          fs.writeFileSync(`${out}.tmp`, buf)
          fs.renameSync(`${out}.tmp`, out)
          n++
          break
        } catch {
          // the next address, or the next refresh
        }
      }
    }
    return n
  }

  // One refresh (one at a time). True when the library changed.
  function refresh(): Promise<boolean> {
    if (refreshing) return refreshing
    refreshing = refreshNow().finally(() => (refreshing = null))
    return refreshing
  }
  async function refreshNow(): Promise<boolean> {
    const server = deps.server()
    if (!server) return false
    const cur = read()
    let res: Response
    try {
      res = await get(`${server}${CATALOGUE_PATH}`, cur?.etag ? { 'if-none-match': cur.etag } : {})
    } catch (e) {
      log(`couldn't reach the server: ${(e as Error).message}`)
      return false
    }
    if (res.status === 304 && cur) {
      write({ ...cur, checkedAt: deps.now() })
      if (Object.values(cur.body.refs as Record<string, any>).some((r) => r.sha256 && !havePicture(r.sha256))) await fetchPictures(cur.body, server)
      return false
    }
    if (!res.ok) {
      log(`the server answered ${res.status}`)
      return false
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > MAX_BODY) return false
    let body: Record<string, any> | null = null
    try {
      body = readCatalogue(JSON.parse(buf.toString('utf8')))
    } catch {
      body = null
    }
    if (!body) {
      log('the server’s library isn’t in the expected format; the copy on this PC stays')
      return false
    }
    await fetchPictures(body, server)
    const changed = body.version !== cur?.version
    write({ etag: res.headers.get('etag'), version: body.version, fetchedAt: deps.now(), checkedAt: deps.now(), body })
    // The first copy needs no event: the answer that fetched it waited for it.
    if (changed && cur) {
      log(`the library changed: ${cur?.version ?? 'none'} -> ${body.version}`)
      for (const l of listeners.values()) {
        if (deps.now() - l.at > LISTEN_MS) continue
        try {
          deps.emit(l.projectId, l.tabId, { channel: 'commons', eventId: `cl-${deps.newId()}`, type: 'catalogue', version: body.version })
        } catch {
          // that copy is gone
        }
      }
    }
    return changed
  }

  // While a tab used it lately, the library is checked every POLL_MS (the server's change shows without a restart).
  function poll(): void {
    if (polling) return
    polling = true
    later(async () => {
      polling = false
      const recent = [...listeners.values()].some((l) => deps.now() - l.at <= LISTEN_MS)
      if (!recent) return
      await refresh().catch(() => false)
      poll()
    }, POLL_MS)
  }

  // The tab's evani.commons.catalogue(): the copy on this PC at once (refresh: true waits for the server first).
  async function answer(ctx: { projectId: string; tabId: string }, o: { refresh?: boolean } = {}): Promise<Record<string, unknown>> {
    listeners.set(`${ctx.projectId}|${ctx.tabId}`, { projectId: ctx.projectId, tabId: ctx.tabId, at: deps.now() })
    poll()
    const cur = read()
    if (o.refresh || !cur) await refresh().catch(() => false)
    else if (deps.now() - cur.checkedAt > REFRESH_AFTER_MS) void refresh().catch(() => false)
    const s = read()
    if (!s) return { from: 'shipped', version: null, library: null, refs: {}, classes: null, official: [] }
    // Each reference record as data.js gave it ({ path, score, img }), the picture as a data: URL from the copy here.
    let budget = MAX_PICTURES_BYTES
    const refs: Record<string, unknown> = {}
    for (const [k, r] of Object.entries(s.body.refs as Record<string, any>)) {
      let img: string | null = null
      const have = r.sha256 ? havePicture(r.sha256) : null
      if (have) {
        try {
          const b = fs.readFileSync(have.file)
          if (b.length <= budget && sha256(b) === r.sha256) {
            budget -= b.length
            img = `data:${have.type};base64,${b.toString('base64')}`
          }
        } catch {
          img = null
        }
      }
      refs[k] = { path: r.path, score: r.score, img, ...(r.sha256 ? { sha256: r.sha256 } : {}) }
    }
    return {
      from: deps.now() - s.checkedAt <= REFRESH_AFTER_MS * 2 ? 'live' : 'cache',
      version: s.version,
      rev: s.body.rev,
      built: s.body.built,
      updated_at: s.body.updated_at,
      checked_at: new Date(s.checkedAt).toISOString(),
      library: s.body.library,
      refs,
      classes: s.body.classes,
      official: Array.isArray(s.body.official) ? s.body.official.map(withTriangleBudget) : s.body.official
    }
  }

  return { answer, refresh, current: () => read()?.body ?? null }
}

export type CommonsCatalogue = ReturnType<typeof createCommonsCatalogue>
