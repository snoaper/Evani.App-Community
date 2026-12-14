// Evani.Link's picture lane: the other PC's pictures on a thread of their own. This file is the lane's logic (`runLane`,
// run by the thread src/main/linkLane.ts) and the main side's client (`createLaneClient`), without Electron
// (tests/linkLane.test.mjs runs both, in one thread and in a real worker thread).
//
// Why (21 Nov 2026, the owner: "when this machine is watching the other machine, it's jumpy ... this machine seems
// to have lag on live stream"): the pictures of a watched PC used to pass through Evani.App's main thread, and on a
// busy PC that thread is held up for seconds at a time (the health log's `lag` lines: 2 to 4.4 s, about a third of
// the time on the owner's main PC; each "sending again" in the 20 Nov stream came right after one). Every hold-up
// stopped the picture. The agent itself delivered 60 a second with nothing dropped all along.
//
// The lane owns the picture stream from this PC's agent, the pictures since the last key one, and where they go:
// Evani.Live's picture pipes (PictureFeed, read by ffmpeg) and the full-screen view's and "Look at it"'s page servers.
// Main keeps every decision (what to watch, when a watch is lost, the readout, the words): it gets the stream's JSON
// records and a short count of the pictures, never the pictures. A main thread that is held up no longer holds them up.

import type { MessagePort } from 'node:worker_threads'
import { LinkRecordReader, makeLinkApi, openPictureFeed, shortCatchUp, type LinkApiError, type LinkCodec, type LinkEndpoint, type LinkInput, type PictureFeed } from './liveLinkCore'
import { createViewPageServer, jsonRecord, pictureRecord, type PageStats, type ViewPageServer } from './linkViewCore'

// What both ends need of a port (a worker's parentPort, a Worker, a MessagePort).
export interface LanePort {
  postMessage(value: unknown): void
  on(event: 'message', fn: (value: any) => void): unknown
  close?(): void
}

interface Pic {
  key: boolean
  width: number
  height: number
  data: Buffer
}

interface Started {
  codec: LinkCodec
  width: number
  height: number
}

const MAX_GOP_BYTES = 16 << 20
export const LANE_META_MS = 200 // the pictures' count goes to main at most this often (the first one at once)
export const LANE_STATS_MS = 5000 // what the lane saw, for the diagnostic log

// Gaps between pictures, for the diagnostic log: how many came and the longest wait between two.
interface Gaps {
  n: number
  last: number
  maxGap: number
  skipped: number
}
const newGaps = (): Gaps => ({ n: 0, last: 0, maxGap: 0, skipped: 0 })
const noteGap = (g: Gaps, t: number) => {
  if (g.last) g.maxGap = Math.max(g.maxGap, t - g.last)
  g.last = t
  g.n++
}
const takeGaps = (g: Gaps) => {
  const out = { n: g.n, maxGapMs: Math.round(g.maxGap), skipped: g.skipped }
  g.n = 0
  g.maxGap = 0
  g.skipped = 0
  return out
}

export interface LaneStats {
  received: { n: number; maxGapMs: number }
  feeds: { n: number; maxGapMs: number; readers: number }[]
  pages: { n: number; maxGapMs: number; skipped: number; pages: number }[]
}

// ---- The lane (its own thread) ----

export function runLane(port: LanePort, o: { now?: () => number } = {}): void {
  const now = o.now ?? Date.now
  interface Lane {
    gen: number
    conn: { close(): void } | null
    started: Started | null
    gop: Pic[]
    gopBytes: number
    meta: { n: number; at: number; width: number; height: number; key: boolean } | null
    metaTimer: ReturnType<typeof setTimeout> | null
    gaps: Gaps
  }
  interface Feed {
    dev: string
    f: PictureFeed | null
    gaps: Gaps
    closed: boolean
  }
  interface Page {
    s: ViewPageServer
    dev: string | null
    gaps: Gaps
    n: number
  }
  const lanes = new Map<string, Lane>()
  const feeds = new Map<number, Feed>()
  const pages = new Map<number, Page>()
  const post = (m: unknown) => port.postMessage(m)
  const laneOf = (dev: string): Lane => {
    let l = lanes.get(dev)
    if (!l) {
      l = { gen: 0, conn: null, started: null, gop: [], gopBytes: 0, meta: null, metaTimer: null, gaps: newGaps() }
      lanes.set(dev, l)
    }
    return l
  }
  const needKey = (dev: string) => post({ ev: 'needKey', dev })

  const flush = (dev: string, l: Lane) => {
    if (l.metaTimer) clearTimeout(l.metaTimer)
    l.metaTimer = null
    if (l.meta) post({ ev: 'pics', dev, gen: l.gen, ...l.meta })
    l.meta = null
  }

  // A page joins the pictures of `dev` (attached, or connected again): the stream's start and the pictures since the
  // last key one, or a key picture is asked for.
  const replay = (p: Page) => {
    const l = p.dev ? lanes.get(p.dev) : null
    if (!l?.started || !p.dev) return
    p.s.send(jsonRecord({ type: 'started', codec: l.started.codec, width: l.started.width, height: l.started.height }))
    if (l.gop.length) for (const pic of l.gop) p.s.send(pictureRecord(pic), { picture: true, key: pic.key || l.started.codec === 'jpeg' })
    else needKey(p.dev)
  }

  const onPicture = (dev: string, l: Lane, pic: Pic) => {
    const t = now()
    noteGap(l.gaps, t)
    const whole = pic.key || l.started?.codec === 'jpeg'
    if (whole) {
      l.gop = []
      l.gopBytes = 0
    }
    if (l.gop.length || whole) {
      l.gop.push(pic)
      l.gopBytes += pic.data.length
      if (l.gopBytes > MAX_GOP_BYTES) {
        l.gop = []
        l.gopBytes = 0
      }
    }
    for (const f of feeds.values()) {
      if (f.dev !== dev || !f.f) continue
      noteGap(f.gaps, t)
      f.f.write(pic)
    }
    let rec: Buffer | null = null
    for (const p of pages.values()) {
      if (p.dev !== dev) continue
      noteGap(p.gaps, t)
      rec ??= pictureRecord(pic)
      p.s.send(rec, { picture: true, key: !!whole })
    }
    const first = !l.meta && !l.metaTimer
    l.meta = { n: (l.meta?.n ?? 0) + 1, at: t, width: pic.width, height: pic.height, key: (l.meta?.key ?? false) || pic.key }
    if (first) flush(dev, l)
    // the next count waits a moment (main needs it for the rate and "lost", not for every picture)
    if (!l.metaTimer) {
      l.metaTimer = setTimeout(() => flush(dev, l), LANE_META_MS)
      l.metaTimer.unref?.()
    }
  }

  const open = (dev: string, gen: number, ep: LinkEndpoint, route: string) => {
    const l = laneOf(dev)
    l.conn?.close()
    l.gen = gen
    l.started = null
    l.gop = []
    l.gopBytes = 0
    l.meta = null
    if (l.metaTimer) clearTimeout(l.metaTimer)
    l.metaTimer = null
    const reader = new LinkRecordReader()
    const mine = () => lanes.get(dev) === l && l.gen === gen
    let ended = false
    const end = (err: LinkApiError | null) => {
      if (ended || !mine()) return
      ended = true
      flush(dev, l)
      l.conn?.close()
      l.conn = null
      post({ ev: 'end', dev, gen, err })
    }
    l.conn = makeLinkApi(ep).stream(
      route,
      (chunk) => {
        if (!mine() || ended) return
        let recs
        try {
          recs = reader.push(chunk)
        } catch (e) {
          return end({ status: 0, code: 'bad_record', message: (e as Error).message })
        }
        for (const r of recs) {
          if (r.type === 'json') {
            const m = r.msg
            if (m?.type === 'started') {
              flush(dev, l)
              l.started = { codec: m.codec === 'jpeg' ? 'jpeg' : 'h264', width: Number(m.width) || 0, height: Number(m.height) || 0 }
              l.gop = []
              l.gopBytes = 0
              post({ ev: 'json', dev, gen, msg: m, at: now() })
              for (const p of pages.values()) if (p.dev === dev) p.s.send(jsonRecord({ type: 'started', codec: l.started.codec, width: l.started.width, height: l.started.height }))
            } else {
              if (m?.type === 'ended' || m?.type === 'resumed') flush(dev, l)
              post({ ev: 'json', dev, gen, msg: m, at: now() })
            }
          } else if (l.started) onPicture(dev, l, { key: r.key, width: r.width, height: r.height, data: r.data })
        }
      },
      end
    )
  }

  const close = (dev: string) => {
    const l = lanes.get(dev)
    if (!l) return
    l.gen = -1
    l.conn?.close()
    l.conn = null
    l.started = null
    l.gop = []
    l.gopBytes = 0
    l.meta = null
    if (l.metaTimer) clearTimeout(l.metaTimer)
    l.metaTimer = null
  }

  // the page count every second; what the lane saw every LANE_STATS_MS
  const statsEvery = Math.max(1, Math.round(LANE_STATS_MS / 1000))
  let statTick = 0
  const stats = setInterval(() => {
    if (++statTick % statsEvery === 0) for (const [dev, l] of lanes) {
      const fs = [...feeds.values()].filter((f) => f.dev === dev && f.f)
      const ps = [...pages.values()].filter((p) => p.dev === dev)
      if (!l.conn && !fs.length && !ps.length) continue
      const g = takeGaps(l.gaps)
      const out: LaneStats = {
        received: { n: g.n, maxGapMs: g.maxGapMs },
        feeds: fs.map((f) => {
          const { n, maxGapMs } = takeGaps(f.gaps)
          return { n, maxGapMs, readers: f.f?.readers() ?? 0 }
        }),
        pages: ps.map((p) => ({ ...takeGaps(p.gaps), pages: p.s.pages() }))
      }
      post({ ev: 'stats', dev, stats: out })
    }
    // a page that went away (the look's idle check reads this)
    for (const [sink, p] of pages) {
      const n = p.s.pages()
      if (n !== p.n) {
        p.n = n
        post({ ev: 'pages', sink, n })
      }
    }
  }, 1000)
  stats.unref?.()

  port.on('message', (m: any) => {
    switch (m?.op) {
      case 'open':
        return open(String(m.dev), Number(m.gen), m.ep as LinkEndpoint, String(m.route))
      case 'close':
        return close(String(m.dev))
      case 'feed': {
        const sink = Number(m.sink)
        const dev = String(m.dev)
        const f: Feed = { dev, f: null, gaps: newGaps(), closed: false }
        feeds.set(sink, f)
        void openPictureFeed(m.codec === 'jpeg' ? 'jpeg' : 'h264', undefined, undefined, m.canKey ? { needKey: () => needKey(dev) } : {}).then(
          (pf) => {
            if (f.closed) return pf.close()
            // it starts from the watch's pictures since the last key one (as the old held pictures did)
            const l = lanes.get(dev)
            if (l?.started) for (const pic of l.gop) pf.write(pic)
            f.f = pf
            post({ ev: 'feed', sink, input: pf.input })
          },
          (e) => {
            feeds.delete(sink)
            post({ ev: 'feedFail', sink, message: (e as Error).message })
          }
        )
        return
      }
      case 'unfeed': {
        const f = feeds.get(Number(m.sink))
        if (!f) return
        f.closed = true
        f.f?.close()
        feeds.delete(Number(m.sink))
        return
      }
      case 'page': {
        const sink = Number(m.sink)
        const s = createViewPageServer({ html: String(m.html), embed: Array.isArray(m.embed) ? m.embed.map(String) : undefined })
        const p: Page = { s, dev: null, gaps: newGaps(), n: 0 }
        pages.set(sink, p)
        s.onPage(() => {
          post({ ev: 'pageOn', sink })
          replay(p)
          p.n = s.pages()
          post({ ev: 'pages', sink, n: p.n })
        })
        s.onKey(() => {
          if (p.dev) needKey(p.dev)
        })
        s.onSkip?.(() => p.gaps.skipped++)
        s.onStats?.((st: PageStats) => post({ ev: 'pageStats', sink, stats: st }))
        s.open().then(
          () => post({ ev: 'page', sink, url: s.url() }),
          (e) => post({ ev: 'pageFail', sink, message: (e as Error).message })
        )
        return
      }
      case 'pageSend': {
        const p = pages.get(Number(m.sink))
        if (p && m.rec) p.s.send(Buffer.from(m.rec as Uint8Array))
        return
      }
      case 'pageAttach': {
        const p = pages.get(Number(m.sink))
        if (!p) return
        const dev = m.dev ? String(m.dev) : null
        if (p.dev === dev) return
        p.dev = dev
        replay(p)
        return
      }
      case 'pageClose': {
        const p = pages.get(Number(m.sink))
        if (!p) return
        p.s.close()
        pages.delete(Number(m.sink))
        return
      }
      case 'stop': {
        for (const dev of [...lanes.keys()]) close(dev)
        for (const f of feeds.values()) f.f?.close()
        feeds.clear()
        for (const p of pages.values()) p.s.close()
        pages.clear()
        clearInterval(stats)
        // the lane's end of the channel (on the main thread: the channel itself; a worker ends with its thread)
        port.close?.()
        return
      }
    }
  })
}

// ---- The main side ----

export interface LaneStreamHandlers {
  json(msg: any, at: number): void
  // `n` pictures came since the last count, the newest at `at` (the lane's clock: Date.now)
  pictures(m: { n: number; at: number; width: number; height: number; key: boolean }): void
  end(err: LinkApiError | null): void
}

export interface LanePageServer extends ViewPageServer {
  // The pictures of that PC (its Evani.Link device id) go to this page from the lane; null: none.
  attach(deviceId: string | null): void
}

export interface LinkLane {
  inThread: boolean // true: the lane runs on the main thread (no worker could be started): it works, without the gain
  stream(deviceId: string, ep: LinkEndpoint, route: string, h: LaneStreamHandlers): { close(): void }
  // Evani.Live's picture pipe for that PC's pictures (written by the lane; `write` here does nothing).
  feed(deviceId: string, codec: LinkCodec, canKey: boolean): Promise<PictureFeed>
  page(o: { html: string; embed?: string[]; log?: (line: string) => void; label?: string }): LanePageServer
  onNeedKey(fn: (deviceId: string) => void): void
  onStats(fn: (deviceId: string, s: LaneStats) => void): void
  onPageStats(fn: (s: PageStats, label: string) => void): void
  close(): void
}

export function createLaneClient(port: LanePort, o: { inThread?: boolean; terminate?: () => void } = {}): LinkLane {
  let gen = 0
  let sink = 0
  const streams = new Map<string, { gen: number; h: LaneStreamHandlers }>()
  const feedWaits = new Map<number, { resolve(f: PictureFeed): void; reject(e: Error): void; feed: PictureFeed | null }>()
  const pageSinks = new Map<number, { url: string; n: number; label: string; opened: { resolve(): void; reject(e: Error): void } | null; pageFn(): void; keyFn(): void }>()
  let needKeyFn: (dev: string) => void = () => {}
  let statsFn: (dev: string, s: LaneStats) => void = () => {}
  let pageStatsFn: (s: PageStats, label: string) => void = () => {}
  const post = (m: unknown) => {
    try {
      port.postMessage(m)
    } catch {
      // the lane is gone
    }
  }
  port.on('message', (m: any) => {
    switch (m?.ev) {
      case 'json':
      case 'pics':
      case 'end': {
        const s = streams.get(String(m.dev))
        if (!s || s.gen !== m.gen) return
        if (m.ev === 'json') s.h.json(m.msg, Number(m.at) || Date.now())
        else if (m.ev === 'pics') s.h.pictures({ n: Number(m.n) || 0, at: Number(m.at) || Date.now(), width: Number(m.width) || 0, height: Number(m.height) || 0, key: !!m.key })
        else {
          streams.delete(String(m.dev))
          s.h.end(m.err ?? null)
        }
        return
      }
      case 'needKey':
        return needKeyFn(String(m.dev))
      case 'stats':
        return statsFn(String(m.dev), m.stats as LaneStats)
      case 'pageStats':
        return pageStatsFn(m.stats as PageStats, pageSinks.get(Number(m.sink))?.label ?? 'view')
      case 'feed': {
        const w = feedWaits.get(Number(m.sink))
        if (!w?.feed) return
        ;(w.feed as { input: LinkInput }).input = m.input as LinkInput
        w.resolve(w.feed)
        return
      }
      case 'feedFail': {
        const w = feedWaits.get(Number(m.sink))
        feedWaits.delete(Number(m.sink))
        w?.reject(new Error(String(m.message ?? 'no pipe')))
        return
      }
      case 'page':
      case 'pageFail': {
        const p = pageSinks.get(Number(m.sink))
        if (!p?.opened) return
        const o2 = p.opened
        p.opened = null
        if (m.ev === 'page') {
          p.url = String(m.url ?? '')
          o2.resolve()
        } else o2.reject(new Error(String(m.message ?? 'no page server')))
        return
      }
      case 'pageOn':
        return pageSinks.get(Number(m.sink))?.pageFn()
      case 'pages': {
        const p = pageSinks.get(Number(m.sink))
        if (p) p.n = Number(m.n) || 0
        return
      }
    }
  })
  return {
    inThread: !!o.inThread,
    stream(deviceId, ep, route, h) {
      const dev = deviceId.toLowerCase()
      const g = ++gen
      streams.set(dev, { gen: g, h })
      post({ op: 'open', dev, gen: g, ep, route })
      return {
        close: () => {
          if (streams.get(dev)?.gen !== g) return
          streams.delete(dev)
          post({ op: 'close', dev })
        }
      }
    },
    feed(deviceId, codec, canKey) {
      const id = ++sink
      return new Promise<PictureFeed>((resolve, reject) => {
        const feed: PictureFeed = {
          input: { pipe: '', codec },
          write: () => undefined, // the lane writes the pictures
          readers: () => 0,
          close: () => {
            feedWaits.delete(id)
            post({ op: 'unfeed', sink: id })
          }
        }
        feedWaits.set(id, { resolve, reject, feed })
        post({ op: 'feed', sink: id, dev: deviceId.toLowerCase(), codec, canKey })
      })
    },
    page(po) {
      const id = ++sink
      const st = { url: '', n: 0, label: po.label ?? 'view', opened: null as { resolve(): void; reject(e: Error): void } | null, pageFn: () => {}, keyFn: () => {} }
      pageSinks.set(id, st)
      let asked = false
      let opening: Promise<void> | null = null
      return {
        url: () => st.url,
        open() {
          if (opening) return opening
          if (!asked) {
            asked = true
            post({ op: 'page', sink: id, html: po.html, embed: po.embed })
          }
          opening = new Promise<void>((resolve, reject) => (st.opened = { resolve, reject })).catch((e) => {
            opening = null
            asked = false
            po.log?.(`[evani-link] the picture lane's page couldn't start: ${(e as Error).message}`)
            throw e
          })
          return opening
        },
        // JSON records only: the lane sends the pictures (and the stream's `started`) itself
        send(rec, so = {}) {
          if (so.picture) return
          post({ op: 'pageSend', sink: id, rec: new Uint8Array(rec) })
        },
        onPage: (fn) => void (st.pageFn = fn),
        onKey: (fn) => void (st.keyFn = fn),
        pages: () => st.n,
        attach: (deviceId) => post({ op: 'pageAttach', sink: id, dev: deviceId ? deviceId.toLowerCase() : null }),
        close() {
          post({ op: 'pageClose', sink: id })
          pageSinks.delete(id)
          st.url = ''
          st.n = 0
          asked = false
          opening = null
        }
      }
    },
    onNeedKey: (fn) => void (needKeyFn = fn),
    onStats: (fn) => void (statsFn = fn),
    onPageStats: (fn) => void (pageStatsFn = fn),
    close() {
      post({ op: 'stop' })
      streams.clear()
      o.terminate?.()
    }
  }
}

// Main's lane: on a worker thread when one starts (the built app: linkLane.js next to main's own file), else on the
// main thread through a message channel (still correct, without the gain; the log says which).
export function startLane(o: { workerFile: string | null; makeWorker?: (file: string) => LanePort & { terminate(): unknown; unref?(): void; on(e: string, fn: (...a: any[]) => void): unknown }; channel: () => { port1: MessagePort; port2: MessagePort }; log(line: string): void }): LinkLane {
  if (o.workerFile && o.makeWorker) {
    try {
      const w = o.makeWorker(o.workerFile)
      w.unref?.()
      w.on('error', (e: Error) => o.log(`[link-screen] the picture lane stopped: ${e.message}`))
      o.log('[link-screen] the picture lane runs on its own thread')
      return createLaneClient(w, { terminate: () => void w.terminate() })
    } catch (e) {
      o.log(`[link-screen] the picture lane couldn't get its own thread (${(e as Error).message}); it runs on the main thread`)
    }
  } else o.log('[link-screen] the picture lane runs on the main thread (no lane file in this copy)')
  const { port1, port2 } = o.channel()
  runLane(port1)
  ;(port1 as { unref?(): void }).unref?.()
  ;(port2 as { unref?(): void }).unref?.()
  return createLaneClient(port2, { inThread: true })
}
