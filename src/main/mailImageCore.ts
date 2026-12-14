// Showing an email's pictures without telling the sender who you are.
//
// Every picture from the internet (and every CSS url()) in an email is pointed
// at our own address, mailimg://, which the main process answers: it fetches the
// picture itself with no cookies, no referrer and a generic browser name, keeps
// a copy on disk (size-capped), and serves pictures that travel inside the email
// (cid:) from the email itself. The sender sees one plain request from this
// computer, never your mail program's details. Tiny tracking pictures are not
// fetched at all, and tracking tags are cut from links.
//
// The lists below are written for this app (no copied block lists).
// No Electron here: tests run it in Node (tests/mail-image.test.mjs).

import crypto from 'node:crypto'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'

export const MAILIMG_SCHEME = 'mailimg'
export const MAILIMG_BASE = `${MAILIMG_SCHEME}://`

// ---- Links ----

const TRACKING_PARAM = new RegExp(
  '^(utm_[a-z0-9_]+|fbclid|gclid|gclsrc|dclid|gbraid|wbraid|msclkid|yclid|twclid|ttclid|li_fat_id|mc_eid|mc_cid|_hsenc|_hsmi|__hstc|__hssc|__hsfp|hsctatracking|mkt_tok|igshid|igsh|mibextid|vero_id|vero_conv|oly_enc_id|oly_anon_id|_ga|_gl|trk|trkid|trkemail|ss_source|ss_campaign_id|sc_cid|elqtrack|elqtrackid|elq|elqaid|elqat|cmpid|spm|s_kwcid|ef_id|rb_clickid|_bta_tid|_bta_c|pk_campaign|pk_kwd|piwik_campaign|piwik_kwd|mtm_campaign|mtm_source|mtm_medium|ck_subscriber_id|bbeml|nr_email_referer|sg_uid|__s|ns_source|ns_mchannel|ns_campaign|ns_linkname|ns_fee)$',
  'i'
)

// A link with its tracking tags cut ("?utm_source=news&id=7" -> "?id=7"). Other addresses are left as they were.
export function cleanTrackingParams(url: string): string {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return url
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return url
  if (!u.search) return url
  const keep: string[] = []
  let removed = 0
  for (const pair of u.search.slice(1).split('&')) {
    if (!pair) continue
    const key = decodeURIComponentSafe(pair.split('=')[0])
    if (TRACKING_PARAM.test(key)) removed++
    else keep.push(pair)
  }
  if (!removed) return url
  u.search = keep.length ? '?' + keep.join('&') : ''
  return u.toString()
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '))
  } catch {
    return s
  }
}

// ---- Tracking pictures ----

// Hosts that exist to count opens and visits (our own short list).
const TRACKER_HOSTS = [
  'doubleclick.net', 'google-analytics.com', 'googletagmanager.com', 'scorecardresearch.com', 'mixpanel.com', 'segment.io', 'hs-analytics.net', 'mailtrack.io',
  'yesware.com', 'bananatag.com', 'getnotify.com', 'readnotify.com', 'mailtracker.io', 'pixel.watch', 'emltrk.com', 'mailfoogae.appspot.com', 'trk.email', 'mandrillapp.com'
]
const TRACKER_HOST_LABEL = /^(track|tracking|trk|trck|pixel|pixels|beacon|beacons|open|opens|emailopen|openrate|ping)\d*$/i
// A path made of counter words (open, track, pixel ...), or a picture whose own name says so.
const TRACKER_PATH = /(^|\/)(open|opens|track|tracking|trk|trace|pixel|pixels|beacon|wf\/open|impression|email-open|emailopen)(\/|\.|\?|-|_|$)|[/_.-](pixel|beacon|tracker|tracking)[._-]/i
const TRACKER_QUERY = /(^|[?&])(open|opened|track|pixel|beacon|trk)=/i

const dimension = (v: string | undefined): number | null => {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(px)?\s*$/i.exec(v ?? '')
  return m ? Number(m[1]) : null
}

function styleDimension(style: string, prop: 'width' | 'height'): number | null {
  const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*(\\d+(?:\\.\\d+)?)\\s*(?:px)?\\s*(?:!important)?\\s*(?:;|$)`, 'i').exec(style)
  return m ? Number(m[1]) : null
}

export interface PictureVerdict {
  tracker: boolean
  why?: 'size' | 'host' | 'path'
}

// A picture tag's attributes + address: is it there to count you?
export function trackerVerdict(attrs: [string, string][], src: string): PictureVerdict {
  const get = (n: string) => attrs.find((a) => a[0] === n)?.[1]
  const style = get('style') ?? ''
  const w = dimension(get('width')) ?? styleDimension(style, 'width')
  const h = dimension(get('height')) ?? styleDimension(style, 'height')
  if ((w !== null && w <= 2) || (h !== null && h <= 2)) return { tracker: true, why: 'size' }
  if (/(^|;)\s*display\s*:\s*none/i.test(style)) return { tracker: true, why: 'size' }
  let u: URL | undefined
  try {
    u = new URL(src)
  } catch {
    return { tracker: false }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { tracker: false }
  const host = u.hostname.toLowerCase()
  if (TRACKER_HOSTS.some((t) => host === t || host.endsWith('.' + t))) return { tracker: true, why: 'host' }
  if (TRACKER_HOST_LABEL.test(host.split('.')[0]) && !/\.(png|jpe?g|gif|webp)$/i.test(u.pathname.split('/').pop() ?? '')) return { tracker: true, why: 'host' }
  if (TRACKER_PATH.test(u.pathname) || TRACKER_QUERY.test(u.search)) {
    // A plain picture file name on an "open" path is still a picture; ones with no picture ending are counters.
    const leaf = u.pathname.split('/').pop() ?? ''
    const counterName = /^(open|opens|pixel|pixels|beacon|track|tracker|tracking|trk|trace|impression|emailopen|email-open)\d*\.\w+$/i.test(leaf) || /[_.-](pixel|beacon|tracker|tracking)[._-]/i.test(leaf)
    const looksLikePicture = /\.(png|jpe?g|webp|svg|bmp|gif)$/i.test(leaf) && !counterName
    if (!looksLikePicture || TRACKER_QUERY.test(u.search)) return { tracker: true, why: 'path' }
  }
  return { tracker: false }
}

// A transparent 1x1 picture, put where a tracker was so the layout stays put.
export const BLANK_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

// ---- The picture proxy ----

export interface ProxyResponse {
  status: number
  type: string
  body: Buffer
}

export interface ProxyDeps {
  fetch: (url: string, init?: Record<string, unknown>) => Promise<any>
  cacheDir: string
  allowPrivate?: boolean // test copy only
  lookup?: (host: string) => Promise<string[]> // addresses a name points at
  maxImageBytes?: number
  cacheMaxBytes?: number
  ttlMs?: number
  now?: () => number
  timeoutMs?: number
}

const GENERIC_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

export function sniffImageType(b: Buffer): string | undefined {
  if (b.length >= 8 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && /^GIF8[79]a/.test(b.toString('latin1', 0, 6))) return 'image/gif'
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp'
  if (b.length >= 4 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return 'image/x-icon'
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp' && /avif|avis/.test(b.toString('latin1', 8, 12))) return 'image/avif'
  return undefined
}

export function isPrivateAddress(addr: string): boolean {
  const h = addr.replace(/^\[|\]$/g, '').toLowerCase()
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h === '::1' || h === '::' || h === '0.0.0.0') return true
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h)
  if (mapped) return isPrivateAddress(mapped[1])
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
  if (!m) return h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80') || h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb')
  const [a, b] = [Number(m[1]), Number(m[2])]
  return a === 10 || a === 127 || a === 0 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0)
}

const b64u = (s: string): string => Buffer.from(s, 'utf8').toString('base64url')

export interface CidImage {
  type: string
  data: Buffer
}

export function createImageProxy(deps: ProxyDeps) {
  const now = deps.now ?? Date.now
  const maxImage = deps.maxImageBytes ?? 8 * 1024 * 1024
  const cacheMax = deps.cacheMaxBytes ?? 150 * 1024 * 1024
  const ttl = deps.ttlMs ?? 7 * 24 * 3600_000
  const lookup =
    deps.lookup ??
    (async (host: string) => {
      const all = await dns.promises.lookup(host, { all: true })
      return all.map((a) => a.address)
    })
  const messages = new Map<string, Map<string, CidImage>>() // a few opened emails' own pictures, newest last
  const pending = new Map<string, Promise<ProxyResponse>>()
  let swept = 0

  const remember = (token: string, images: Map<string, CidImage>) => {
    messages.set(token, images)
    while (messages.size > 40) messages.delete(messages.keys().next().value!)
  }

  async function allowedHost(host: string): Promise<boolean> {
    if (deps.allowPrivate) return true
    const h = host.replace(/^\[|\]$/g, '')
    if (isPrivateAddress(h)) return false
    if (/^[\d.]+$/.test(h) || h.includes(':')) return true
    try {
      const addrs = await lookup(h)
      return addrs.length > 0 && !addrs.some(isPrivateAddress)
    } catch {
      return false
    }
  }

  const cachePath = (url: string) => path.join(deps.cacheDir, crypto.createHash('sha256').update(url).digest('hex'))

  function sweep(): void {
    // Keep the folder under its cap: oldest copies go first. Checked now and then, not on every picture.
    if (now() - swept < 60_000) return
    swept = now()
    try {
      const files = fs
        .readdirSync(deps.cacheDir)
        .filter((n) => /^[0-9a-f]{64}$/.test(n))
        .map((n) => ({ n, st: fs.statSync(path.join(deps.cacheDir, n)) }))
      let total = files.reduce((s, f) => s + f.st.size, 0)
      for (const f of files.sort((a, b) => a.st.mtimeMs - b.st.mtimeMs)) {
        if (total <= cacheMax && now() - f.st.mtimeMs < ttl) continue
        fs.rmSync(path.join(deps.cacheDir, f.n), { force: true })
        total -= f.st.size
      }
    } catch {
      // nothing cached yet
    }
  }

  async function fetchRemote(url: string): Promise<ProxyResponse> {
    let current = url
    for (let hop = 0; hop < 5; hop++) {
      let u: URL
      try {
        u = new URL(current)
      } catch {
        return miss()
      }
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return miss()
      if (!(await allowedHost(u.hostname))) return miss(403)
      const res = await deps.fetch(current, {
        redirect: 'manual',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal: AbortSignal.timeout(deps.timeoutMs ?? 10_000),
        headers: { 'User-Agent': GENERIC_AGENT, Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.5' }
      })
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        if (!loc) return miss()
        current = new URL(loc, current).toString()
        continue
      }
      if (!res.ok) return miss(res.status === 404 ? 404 : 502)
      const declared = Number(res.headers.get('content-length') ?? 0)
      if (declared > maxImage) return miss(413)
      const body = Buffer.from(await res.arrayBuffer())
      if (body.length > maxImage || body.length === 0) return miss(413)
      const type = sniffImageType(body)
      if (!type) return miss(415)
      return { status: 200, type, body }
    }
    return miss()
  }

  const miss = (status = 404): ProxyResponse => ({ status, type: 'text/plain', body: Buffer.alloc(0) })

  async function remote(url: string): Promise<ProxyResponse> {
    const file = cachePath(url)
    try {
      const st = fs.statSync(file)
      if (now() - st.mtimeMs < ttl) {
        const body = fs.readFileSync(file)
        const type = sniffImageType(body)
        if (type) return { status: 200, type, body }
      }
    } catch {
      // not cached
    }
    const inflight = pending.get(url)
    if (inflight) return inflight
    const job = fetchRemote(url)
      .then((r) => {
        if (r.status === 200) {
          try {
            fs.mkdirSync(deps.cacheDir, { recursive: true })
            fs.writeFileSync(file, r.body)
            sweep()
          } catch {
            // served without keeping a copy
          }
        }
        return r
      })
      .catch(() => miss(502))
      .finally(() => pending.delete(url))
    pending.set(url, job)
    return job
  }

  return {
    // The address that stands for a picture on the internet.
    urlFor(remoteUrl: string): string {
      return `${MAILIMG_BASE}p/${b64u(remoteUrl)}`
    },
    // Register an email's own pictures (cid:) and get a function that gives each one's address.
    addMessage(images: Map<string, CidImage>): (cid: string) => string | undefined {
      const token = crypto.randomBytes(9).toString('base64url')
      const byIndex = new Map<string, CidImage>()
      const index = new Map<string, string>()
      let i = 0
      for (const [cid, img] of images) {
        byIndex.set(String(i), img)
        index.set(cid, String(i))
        i++
      }
      remember(token, byIndex)
      return (cid: string) => {
        const n = index.get(cid)
        return n === undefined ? undefined : `${MAILIMG_BASE}c/${token}/${n}`
      }
    },
    // Answer one request for a mailimg:// address.
    async serve(requestUrl: string): Promise<ProxyResponse> {
      let u: URL
      try {
        u = new URL(requestUrl)
      } catch {
        return miss(400)
      }
      if (u.protocol !== `${MAILIMG_SCHEME}:`) return miss(400)
      const parts = u.pathname.split('/').filter(Boolean)
      if (u.hostname === 'c' && parts.length === 2) {
        const img = messages.get(parts[0])?.get(parts[1])
        return img ? { status: 200, type: img.type, body: img.data } : miss()
      }
      if (u.hostname === 'p' && parts.length === 1) {
        let target = ''
        try {
          target = Buffer.from(parts[0], 'base64url').toString('utf8')
        } catch {
          return miss(400)
        }
        return remote(target)
      }
      return miss(400)
    }
  }
}

export type ImageProxy = ReturnType<typeof createImageProxy>
