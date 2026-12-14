// Evani.Link's full-screen view of another PC, and its on-screen notices: the part without Electron (src/main/
// linkView.ts wires it in; the rules and words: src/shared/linkView.ts; docs/evani-link-built-in.md, "The full-screen
// view"; tests/linkView.test.mjs).
//
//   - The follower: this PC's agent's `input` state (its events, and GET /v1/input when they (re)start). While its
//     `remote_view` is set, the window covers the monitor it names and shows that PC's pictures; when it is null, or
//     the agent stops answering, the window goes. Only for Evani.App's own agent (another copy's tray draws its own
//     view: never two). Evani.App never listens for a hotkey and never sends input: the agent owns both.
//   - The pictures come from Evani.Live's watch of that PC (liveLinkCore.ts createLinkHost: one watch per PC, which
//     tries again by itself after a drop), asked with the view's own wish (Evani.Link's `remote_view.stream`).
//   - The page server: the window's page and its pictures, on 127.0.0.1 only, under one random key per run, GET
//     only, for the window's own address (Host); the pictures go from the watch straight to the page, never through
//     JSON or the main window. Nothing else is served.

import { randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import readline from 'node:readline'
import type { Readable } from 'node:stream'
import type { LinkApi, LinkConsumer, LinkPicture, LinkStarted } from './liveLinkCore'
import { alertOf, noticeOf, noticeToast, plainText, viewGaveUp, viewHint, viewTargetOf, type LinkViewMonitor, type LinkViewTarget, type ViewPeerFacts } from '../shared/linkView'

// ---- The records the page reads (our own small format) ----
//   [4-byte big-endian length][kind][body]: kind 1 JSON (target, started, link, none); kind 2 a picture: [1: key][data]

export function jsonRecord(msg: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  const head = Buffer.alloc(5)
  head.writeUInt32BE(body.length + 1, 0)
  head[4] = 1
  return Buffer.concat([head, body])
}

export function pictureRecord(p: { key: boolean; data: Buffer }): Buffer {
  const head = Buffer.alloc(6)
  head.writeUInt32BE(p.data.length + 2, 0)
  head[4] = 2
  head[5] = p.key ? 1 : 0
  return Buffer.concat([head, p.data])
}

// ---- The page server ----

const BEHIND_BYTES = 6 << 20 // a page this far behind skips to the next key picture instead of lagging

export interface ViewPageServer {
  url(): string // the window's one address ('' before open)
  open(): Promise<void>
  send(rec: Buffer, o?: { key?: boolean; picture?: boolean }): void
  onPage(fn: () => void): void // a page (re)connected to the pictures
  onKey(fn: () => void): void // the page asks for a key picture (it can't start without one)
  onSkip?(fn: () => void): void // a picture skipped (the page was behind): for the diagnostic log
  onStats?(fn: (s: PageStats) => void): void // the page's own numbers (decoding, drawing), for the diagnostic log
  // The picture lane's page server (linkLaneCore.ts): the pictures and the stream's start go to the page from the lane,
  // for the PC attached here; the follower sends only its own records (target, link, none).
  attach?(deviceId: string | null): void
  pages(): number
  close(): void
}

// What the page says of itself every few seconds (GET stats?…, numbers and short words only): pictures drawn a second,
// decode time (average, worst), the longest wait between two drawn pictures, the decoder's backlog, whether the browser
// says it can decode on the graphics card, and which graphics card draws the page.
export interface PageStats {
  codec: string
  fps: number
  decodeMs: number
  decodeMaxMs: number
  gapMaxMs: number
  queueMax: number
  hw: string // 'yes', 'no', or '?'
  gpu: string
  size: string
}

const statNum = (v: string | null, max: number): number => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(0, Math.min(max, Math.round(n * 10) / 10)) : 0
}
const statWord = (v: string | null, max: number): string => String(v ?? '').replace(/[^\w .,()+/-]/g, '').slice(0, max)
export function pageStatsOf(q: URLSearchParams): PageStats {
  return {
    codec: statWord(q.get('codec'), 8),
    fps: statNum(q.get('fps'), 1000),
    decodeMs: statNum(q.get('dec'), 60_000),
    decodeMaxMs: statNum(q.get('decmax'), 60_000),
    gapMaxMs: statNum(q.get('gap'), 600_000),
    queueMax: statNum(q.get('q'), 1000),
    hw: ['yes', 'no'].includes(String(q.get('hw'))) ? String(q.get('hw')) : '?',
    gpu: statWord(q.get('gpu'), 120),
    size: statWord(q.get('size'), 24)
  }
}

// embed: the pages that may show it in a frame (the "Look at it" view inside Evani.App's own window: its own origins
// only); left out, no page may (the full-screen window opens it on its own).
export function createViewPageServer(o: { html: string; log?: (line: string) => void; embed?: string[] }): ViewPageServer {
  const key = randomBytes(32).toString('hex')
  const base = `/link-view/${key}/`
  let server: http.Server | null = null
  let port = 0
  let page: http.ServerResponse | null = null
  let skipping = false // behind: waiting for a key picture
  let pageFn = () => {}
  let keyFn = () => {}
  let skipFn = () => {}
  let statsFn: (s: PageStats) => void = () => {}
  const head = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }
  const csp = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors ${o.embed?.length ? o.embed.join(' ') : "'none'"}`
  const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const fail = (code: number) => {
      res.writeHead(code, head)
      res.end()
    }
    // Only GET, only for the window's own address (a page elsewhere can't reach it by another name), only our key.
    if (req.method !== 'GET' || req.headers.host !== `127.0.0.1:${port}` || !req.url?.startsWith(base)) return fail(404)
    const rest = req.url.slice(base.length).split('?')[0]
    if (rest === '') {
      res.writeHead(200, { ...head, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp })
      return res.end(o.html)
    }
    if (rest === 'key') {
      keyFn()
      return fail(204)
    }
    if (rest === 'stats') {
      statsFn(pageStatsOf(new URL(req.url, 'http://127.0.0.1').searchParams))
      return fail(204)
    }
    if (rest !== 'pictures') return fail(404)
    // One page at a time: a new one (the page started again) takes over.
    if (page) page.end()
    page = res
    skipping = false
    res.writeHead(200, { ...head, 'Content-Type': 'application/octet-stream' })
    res.socket?.setNoDelay(true)
    const mine = res
    res.on('close', () => {
      if (page === mine) page = null
    })
    pageFn()
  }
  return {
    url: () => (port ? `http://127.0.0.1:${port}${base}` : ''),
    open: () =>
      server
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            const s = http.createServer(handle)
            s.on('error', reject)
            s.listen(0, '127.0.0.1', () => {
              port = (s.address() as AddressInfo).port
              server = s
              resolve()
            })
          }),
    send(rec, so = {}) {
      const p = page
      if (!p || p.destroyed) return
      if (so.picture) {
        if (skipping && !so.key) return
        if (!so.key && p.writableLength > BEHIND_BYTES) {
          skipping = true
          skipFn()
          keyFn()
          return
        }
        skipping = false
      }
      p.write(rec)
    },
    onPage: (fn) => void (pageFn = fn),
    onKey: (fn) => void (keyFn = fn),
    onSkip: (fn) => void (skipFn = fn),
    onStats: (fn) => void (statsFn = fn),
    pages: () => (page && !page.destroyed ? 1 : 0),
    close() {
      page?.end()
      page = null
      server?.close()
      server = null
      port = 0
    }
  }
}

// ---- The follower ----

export interface ViewWindow {
  show(target: LinkViewTarget, url: string): void // on target.monitor (null: the main one), the page at url
  hide(): void
}

export interface LinkViewDeps {
  api(): LinkApi | null
  // The agent answering is Evani.App's own (the built-in one, running): only then is anything shown.
  ours(): boolean
  // Evani.Live's watch of that PC's screen (liveLink.ts linkWatchScreen), with the view's own wish (query).
  watch(deviceId: string, name: string, c: LinkConsumer): { stop(): void; needKey(): void } | null
  server: ViewPageServer
  window: ViewWindow
  notify(text: string): void // the agent's on-screen notice (a Windows notification: never takes the focus)
  changed(): void // the notice line changed
  log(line: string): void
  retryMs?: number
  // What Evani.App knows of a paired PC by name (linkAgent.ts: linked now, another Evani.Link version), for the plain
  // words when its hotkey can't open it (noticeToast). Left out: only what the agent's input state says.
  facts?(name: string): ViewPeerFacts | null
}

const MAX_GOP_BYTES = 16 << 20

export function createLinkViewFollower(d: LinkViewDeps) {
  const retryMs = d.retryMs ?? 3000
  let events: { close(): void } | null = null
  let retry: ReturnType<typeof setTimeout> | null = null
  let running = false
  let target: LinkViewTarget | null = null
  let watching: { stop(): void; needKey(): void } | null = null
  let started: LinkStarted | null = null
  let gop: LinkPicture[] = []
  let gopBytes = 0
  let seen: number | null = null
  let notice = ''

  const record = (msg: unknown) => d.server.send(jsonRecord(msg))
  const targetMsg = (t: LinkViewTarget) => ({ type: 'target', name: t.name, place: t.place, hint: viewHint(t) })

  // A page (re)connected: what it needs to start at once (the target, the stream's start, the pictures since the
  // last key one); without a key picture, one is asked for.
  d.server.onPage(() => {
    if (!target) return record({ type: 'none' })
    record(targetMsg(target))
    if (d.server.attach) return // the picture lane sends the stream's start and its pictures itself
    if (!started) return
    record({ type: 'started', codec: started.codec, width: started.width, height: started.height })
    if (gop.length) for (const p of gop) d.server.send(pictureRecord(p), { picture: true, key: p.key })
    else watching?.needKey()
  })
  d.server.onKey(() => watching?.needKey())

  const stopWatch = () => {
    d.server.attach?.(null)
    watching?.stop()
    watching = null
    started = null
    gop = []
    gopBytes = 0
  }

  const setTarget = (t: LinkViewTarget | null) => {
    if ((t?.key ?? null) === (target?.key ?? null)) {
      if (t && target && t.name !== target.name) target = t
      return
    }
    const before = target
    target = t
    if (!t) {
      stopWatch()
      record({ type: 'none' })
      d.window.hide()
      if (before) d.log(`[evani-link] the full-screen view of ${before.name} closed`)
      return
    }
    // Another PC, another monitor or another wish: the pictures start again.
    stopWatch()
    const consumer: LinkConsumer = {
      query: t.query,
      started(s) {
        started = s
        gop = []
        gopBytes = 0
        if (!d.server.attach) record({ type: 'started', codec: s.codec, width: s.width, height: s.height })
      },
      picture(p) {
        if (p.key || started?.codec === 'jpeg') {
          gop = []
          gopBytes = 0
        }
        if (gop.length || p.key || started?.codec === 'jpeg') {
          gop.push(p)
          gopBytes += p.data.length
          if (gopBytes > MAX_GOP_BYTES) {
            gop = []
            gopBytes = 0
          }
        }
        d.server.send(pictureRecord(p), { picture: true, key: p.key || started?.codec === 'jpeg' })
      },
      link(state) {
        record({ type: 'link', state })
      }
    }
    watching = d.watch(t.id, t.name, consumer)
    if (watching) d.server.attach?.(t.id)
    record(targetMsg(t))
    d.window.show(t, d.server.url())
    d.log(`[evani-link] the full-screen view of ${t.name} opened${t.place ? ` (${t.place})` : ''}`)
  }

  // One `input` state from the agent.
  const apply = (input: any) => {
    if (!running) return
    if (!d.ours()) return setTarget(null)
    const first = seen === null // the first look: what was there before is old, not shown
    const a = alertOf(input, seen)
    seen = a.seen
    if (a.show) d.notify(a.show)
    const n = noticeOf(input)
    if (n !== notice) {
      notice = n
      d.changed()
      // A hotkey that couldn't open the other PC, or a drag's result: said at once, in plain words (noticeToast).
      const t = first ? null : noticeToast(n, factsOf(input))
      if (t) d.notify(t)
    }
    setTarget(viewTargetOf(input))
  }

  // A paired PC's facts by name: Evani.App's own (linked, version) when it has them, else the agent's input state.
  const factsOf =
    (input: any) =>
    (name: string): ViewPeerFacts | null => {
      const ip = Array.isArray(input?.peers) ? input.peers.find((p: any) => plainText(p?.name, 120) === name) : null
      const ext = d.facts?.(name) ?? null
      if (!ip && !ext) return null
      return { linked: ext ? ext.linked : ip?.linked === true, mismatch: ext?.mismatch === true }
    }

  const lost = () => {
    events = null
    // The agent stopped answering: no view is left up on its own.
    setTarget(null)
    if (running && !retry) {
      retry = setTimeout(() => {
        retry = null
        follow()
      }, retryMs)
      retry.unref?.()
    }
  }

  function follow(): void {
    if (!running || events) return
    const api = d.api()
    if (!api || !d.ours()) return lost()
    events = api.events(
      (e) => {
        if (e?.type === 'input' && e.input) apply(e.input)
      },
      () => lost()
    )
    // The state as it is now (events only say what changes).
    api.get('/v1/input').then(apply, () => undefined)
  }

  return {
    // Evani.App's own agent is running: follow it (again). Safe to call often.
    start(): void {
      if (running) return
      running = true
      void d.server.open().then(follow, (e) => d.log(`[evani-link] the view's page server couldn't start: ${(e as Error).message}`))
    },
    // Switched off, another copy, or Quit: nothing is shown, nothing is followed.
    stop(): void {
      running = false
      if (retry) clearTimeout(retry)
      retry = null
      events?.close()
      events = null
      setTarget(null)
      seen = null
      if (notice) {
        notice = ''
        d.changed()
      }
    },
    apply,
    // The window can't be shown: close the view in the agent too (0.5.3's DELETE /v1/input/view: this PC's mouse and
    // keyboard come back, the other PC lets go of every key), and say so. Only while a view is wanted.
    giveUp(why: string): void {
      const t = target
      if (!t) return
      d.log(`[evani-link] the full-screen view of ${t.name} ${why}: closing it in Evani.Link`)
      d.api()
        ?.delete('/v1/input/view')
        .then(() => d.notify(viewGaveUp(t.name)), (e) => d.log(`[evani-link] closing the view failed: ${String(e?.message ?? e).slice(0, 200)}`))
    },
    notice: () => notice,
    target: () => target,
    running: () => running
  }
}

export type LinkViewFollower = ReturnType<typeof createLinkViewFollower>

// ---- The window program, kept while it is used ----
//
// evani-strip.exe link-view (rust-shell/strip/src/win/link_view.rs), started by linkView.ts (`start`): made once it is
// first needed, hidden between views, closed after 5 minutes unused. Its watchdog (security review S5,
// .evani/tmp/link-05x-review/FINDINGS.md): a "beat" line every VIEW_BEAT_MS while it runs; a shown view that hears none
// for 5 s (Evani.App stuck, its input still open) hides itself and says "watchdog". Both ways a view can go without
// being asked to (the program stopped, or its watchdog hid it) come back through one way, `again`: shown again while it
// is still wanted, at most 3 times a minute (a window that keeps going is left closed until the next view).

export const VIEW_BEAT_MS = 2000
export const VIEW_IDLE_CLOSE_MS = 5 * 60_000

export interface ViewChild {
  stdin: { write(s: string): unknown; end(): unknown; destroyed?: boolean; on?(ev: 'error', fn: () => void): unknown } | null
  stdout: Readable | null
  stderr?: { on(ev: 'data', fn: (d: unknown) => void): unknown } | null
  exitCode: number | null
  on(ev: 'exit', fn: (code: number | null) => void): unknown
  on(ev: 'error', fn: (e: Error) => void): unknown
}

export interface ViewWindowDeps {
  start(): ViewChild | null // null: the window program isn't in this copy of Evani.App (said in the log)
  monitor(): LinkViewMonitor // the main monitor, when the target names none
  log(line: string): void
  now?(): number
  beatMs?: number
  idleCloseMs?: number
  againAfterMs?: number
  // The window can't be shown (its program is missing, or it keeps going): the view is closed in the agent, so no one
  // types into another PC they can't see (linkViewCore follower.giveUp: DELETE /v1/input/view).
  giveUp?(why: string): void
}

export function createViewWindow(d: ViewWindowDeps): ViewWindow & { close(): void } {
  const now = d.now ?? Date.now
  const beatMs = d.beatMs ?? VIEW_BEAT_MS
  let p: ViewChild | null = null
  let ready = false
  let navigated = ''
  let queue: Record<string, unknown>[] = []
  let idle: ReturnType<typeof setTimeout> | null = null
  let beat: ReturnType<typeof setInterval> | null = null
  // What is on screen now: if it goes without being asked to, it is shown again (`again`).
  let want: { t: LinkViewTarget; url: string } | null = null
  let agains: number[] = []
  const write = (v: Record<string, unknown>) => {
    if (!p || p.exitCode !== null || !p.stdin || p.stdin.destroyed) return
    try {
      p.stdin.write(`${JSON.stringify(v)}\n`)
    } catch {
      // gone: its exit is handled
    }
  }
  const send = (v: Record<string, unknown>) => (ready ? write(v) : queue.push(v))
  const stopBeat = () => {
    if (beat) clearInterval(beat)
    beat = null
  }
  // The one way back for a view that went without being asked to (why: for the log).
  const again = (why: string) => {
    if (!want) return
    const t = now()
    agains = agains.filter((x) => t - x < 60_000)
    if (agains.length >= 3) {
      d.log(`[evani-link] the full-screen view ${why} again: left closed until the next view`)
      return d.giveUp?.(why)
    }
    agains.push(t)
    d.log(`[evani-link] the full-screen view ${why}: showing it again`)
    const w = want
    const timer = setTimeout(() => want === w && api.show(w.t, w.url), d.againAfterMs ?? 1000)
    timer.unref?.()
  }
  const ensure = (): boolean => {
    if (p && p.exitCode === null) return true
    const child = d.start()
    if (!child) return false
    ready = false
    navigated = ''
    queue = []
    p = child
    child.stdin?.on?.('error', () => undefined)
    child.on('error', (e) => d.log(`[evani-link] the full-screen view’s window couldn’t start: ${e.message}`))
    child.on('exit', (code) => {
      if (p !== child) return
      p = null
      ready = false
      stopBeat()
      again(`window stopped (${code ?? 'ended'})`)
    })
    stopBeat()
    beat = setInterval(() => ready && write({ op: 'beat' }), beatMs)
    beat.unref?.()
    if (child.stdout)
      readline.createInterface({ input: child.stdout }).on('line', (l) => {
        let e: any = null
        try {
          e = JSON.parse(l)
        } catch {
          return
        }
        if (p !== child) return
        if (e?.event === 'ready') {
          ready = true
          const q = queue
          queue = []
          for (const v of q) write(v)
        } else if (e?.event === 'watchdog') again('hid itself (Evani.App didn’t answer for a few seconds)')
        else if (e?.event === 'error' || e?.event === 'failed') d.log(`[evani-link] the full-screen view: ${String(e.error ?? '').slice(0, 200)}`)
      })
    child.stderr?.on('data', (x) => d.log(`[evani-link] view: ${String(x).slice(0, 200)}`))
    return true
  }
  const stopIdle = () => {
    if (idle) clearTimeout(idle)
    idle = null
  }
  const api = {
    show(t: LinkViewTarget, url: string) {
      want = { t, url }
      stopIdle()
      if (!url) return
      if (!ensure()) return d.giveUp?.('has no window program')
      if (navigated !== url) {
        navigated = url
        send({ op: 'navigate', url })
      }
      const m = t.monitor ?? d.monitor()
      send({ op: 'rect', x: m.x, y: m.y, width: m.w, height: m.h })
      send({ op: 'show' })
    },
    hide() {
      want = null
      if (!p) return
      send({ op: 'hide' })
      stopIdle()
      idle = setTimeout(() => {
        idle = null
        send({ op: 'quit' })
      }, d.idleCloseMs ?? VIEW_IDLE_CLOSE_MS)
      idle.unref?.()
    },
    close() {
      want = null
      stopIdle()
      stopBeat()
      if (p) write({ op: 'quit' })
      try {
        p?.stdin?.end()
      } catch {}
      p = null
    }
  }
  return api
}

// ---- "Look at it": the other PC's screen inside Evani.App's own window ----
//
// The setup card's (and the Live tab's) "Look at it": the screen of a linked PC that shares it, watched as Evani.Live
// watches it (GET /v1/screen/sources/{id}/stream: it needs that PC's "Share this screen" on), shown by the same page as
// the full-screen view, in a frame of Evani.App's own window. Look only: the mouse and keyboard stay where they are (full
// screen with control is that PC's hotkey, which the agent owns). Its own page server (another random key), framed only
// by Evani.App's own origins; one look at a time; it stops when the window closes it, or when no page has read it for
// LOOK_IDLE_MS (the window went), so that PC's capture never runs on for nobody.

export const LOOK_IDLE_MS = 30_000
// Evani.App's own window: the Rust shell's page (Windows; macOS and Linux). Only an unpackaged build (the Electron
// test harness, the dev server) also lets file: pages and the dev server frame it (security review S6): in a packaged
// build any local HTML file or program on that port could otherwise frame the look.
export const LOOK_EMBED = ['http://evani.localhost', 'evani://localhost']
export const LOOK_EMBED_DEV = [...LOOK_EMBED, 'file:', 'http://localhost:5173']
export const lookEmbed = (packaged: boolean): string[] => [...(packaged ? LOOK_EMBED : LOOK_EMBED_DEV)]

// Not asked of the pause gate: `query()` here is the picture's address query (linkSharpCore.ts), not a
// Claude session; nothing in this file starts one (tests/pauseGate.test.mjs).
export interface LinkLookDeps {
  watch(deviceId: string, name: string, c: LinkConsumer): { stop(): void; needKey(): void } | null
  server: ViewPageServer
  query(): string // the picture asked for: up to 1080p at 60, or the sharper picture (linkSharpCore.ts)
  log(line: string): void
  idleMs?: number
}

export const lookHint = (name: string): string => `Looking at ${name}’s screen. Its mouse and keyboard stay its own.`

export function createLinkLook(d: LinkLookDeps) {
  const idleMs = d.idleMs ?? LOOK_IDLE_MS
  let target: { id: string; name: string } | null = null
  let watching: { stop(): void; needKey(): void } | null = null
  let started: LinkStarted | null = null
  let gop: LinkPicture[] = []
  let gopBytes = 0
  let idle: ReturnType<typeof setInterval> | null = null
  let unread = 0
  const record = (msg: unknown) => d.server.send(jsonRecord(msg))

  d.server.onPage(() => {
    if (!target) return record({ type: 'none' })
    record({ type: 'target', name: target.name, place: 'home', hint: lookHint(target.name) })
    if (d.server.attach) return // the picture lane sends the stream's start and its pictures itself
    if (!started) return
    record({ type: 'started', codec: started.codec, width: started.width, height: started.height })
    if (gop.length) for (const p of gop) d.server.send(pictureRecord(p), { picture: true, key: p.key })
    else watching?.needKey()
  })
  d.server.onKey(() => watching?.needKey())

  const close = (why = 'closed') => {
    if (idle) clearInterval(idle)
    idle = null
    d.server.attach?.(null)
    watching?.stop()
    watching = null
    started = null
    gop = []
    gopBytes = 0
    if (target) d.log(`[evani-link] looking at ${target.name}’s screen: ${why}`)
    target = null
    record({ type: 'none' })
  }

  return {
    // Starts looking at that PC (another one first stops): the page's address for the frame.
    async open(id: string, name: string): Promise<{ ok: true; url: string; name: string } | { ok: false; error: string }> {
      const clean = plainText(name, 80) || 'your other PC'
      if (!/^[0-9a-f]{64}$/.test(id)) return { ok: false, error: 'That PC isn’t linked.' }
      try {
        await d.server.open()
      } catch (e) {
        d.log(`[evani-link] the look page couldn't start: ${(e as Error).message}`)
        return { ok: false, error: 'Evani.Link couldn’t show it here. Try again.' }
      }
      if (target?.id !== id) {
        close('another PC')
        const consumer: LinkConsumer = {
          query: d.query(),
          started(s) {
            started = s
            gop = []
            gopBytes = 0
            if (!d.server.attach) record({ type: 'started', codec: s.codec, width: s.width, height: s.height })
          },
          picture(p) {
            if (p.key || started?.codec === 'jpeg') {
              gop = []
              gopBytes = 0
            }
            if (gop.length || p.key || started?.codec === 'jpeg') {
              gop.push(p)
              gopBytes += p.data.length
              if (gopBytes > MAX_GOP_BYTES) {
                gop = []
                gopBytes = 0
              }
            }
            d.server.send(pictureRecord(p), { picture: true, key: p.key || started?.codec === 'jpeg' })
          },
          link(state) {
            record({ type: 'link', state })
          }
        }
        const w = d.watch(id, clean, consumer)
        if (!w) return { ok: false, error: 'Evani.Link isn’t ready on this PC yet.' }
        watching = w
        d.server.attach?.(id)
        target = { id, name: clean }
        d.log(`[evani-link] looking at ${clean}’s screen`)
      }
      unread = 0
      if (!idle) {
        const tick = Math.max(20, Math.min(5000, Math.floor(idleMs / 3)))
        idle = setInterval(() => {
          unread = d.server.pages() ? 0 : unread + tick
          if (unread >= idleMs) close('no one is looking')
        }, tick)
        idle.unref?.()
      }
      return { ok: true, url: d.server.url(), name: clean }
    },
    close: () => close(),
    looking: () => (target ? { ...target } : null)
  }
}

export type LinkLook = ReturnType<typeof createLinkLook>
