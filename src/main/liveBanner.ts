// The Live Stream banner's Electron side (the parts without Electron: liveBannerCore.ts and
// liveBannerDataCore.ts; the format: src/shared/liveBanner.ts):
//
//   - the stream's banner: a hidden, muted window (never shown, no mouse, no focus, its sound off)
//     runs the banner page, which draws each frame with Evani.Motion's curves and hands back the
//     pixels; they go into the helper's RGBA relay, and ffmpeg lays them over the stream. If the
//     page crashes or stops answering, the window is started again; the stream keeps the last frame
//     meanwhile and never waits for it;
//   - the tab's preview: the same page in an iframe, so what the tab shows is what the stream shows;
//   - renderBannerPreview: one PNG of a template at a moment, for the AI's preview-and-approve
//     loop (part 2);
//   - the live numbers: YouTube (through liveStream.ts's sign-in, never a token here) and the Evani
//     Center's totals (the owner's own PC only), about every 5 minutes and once on going live.

import { app, BrowserWindow, session as sessions } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import drawMjs from '../shared/liveBannerDraw.mjs?raw'
import pageMjs from './live-banner/page.mjs?raw'
import brainMjs from './live-banner/brain.mjs?raw'
import sandboxFrameJs from './live-banner/sandbox-frame.js?raw'
import sandboxWorkerJs from './live-banner/sandbox-worker.js?raw'
import chatFilterMjs from '../shared/chatFilter.mjs?raw'
import evaniStripJson from './live-banner/evani-strip.json?raw'
import { MIME, createBannerServer, createRelayWriter, createTemplateStore, pictureKind, pictureProblem, type BannerServer, type BannerSession, type LoadedTemplate, type TemplateStore } from './liveBannerCore'
import { createBannerData, type BannerData, type EvaniCounts, type SourceAnswer } from './liveBannerDataCore'
import { bannerOptionValues, checkBannerTemplate, resolveBannerTexts, type BannerIssue, type BannerTemplate, type BannerValue } from '../shared/liveBanner'
import { channelSubscribers, keyCantRead, liveViewers, YtError, type YtClient } from './youtubeLiveCore'
import { premiumState } from './entitlement'
import { getClient } from './evaniPlatform'
import { PlatformError } from './evaniPlatformCore'

const log = (line: string) => console.log(`[live banner] ${line}`)

// ---- One store, one server ----

let store: TemplateStore | null = null
export function bannerStore(): TemplateStore {
  if (!store) store = createTemplateStore({ 'evani-strip': { template: JSON.parse(evaniStripJson) } })
  return store
}

let server: BannerServer | null = null
// One server for the drawing pages and the interactive banners' brains (liveBannerBrain.ts).
export function theServer(): BannerServer {
  if (!server) server = createBannerServer({ draw: drawMjs, page: pageMjs, brain: { brain: brainMjs, frame: sandboxFrameJs, worker: sandboxWorkerJs, filter: chatFilterMjs } })
  return server
}

const timers = { now: () => Date.now(), setTimer: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimer: (t: unknown) => clearTimeout(t as NodeJS.Timeout) }

// ---- The hidden, muted window ----

function hiddenPage(url: string, onGone: () => void): BrowserWindow {
  const part = sessions.fromPartition('live-banner') // in memory only
  part.setPermissionRequestHandler((_wc, _p, reply) => reply(false))
  part.setPermissionCheckHandler(() => false)
  const w = new BrowserWindow({
    show: false,
    focusable: false,
    skipTaskbar: true,
    width: 480,
    height: 270,
    webPreferences: { session: part, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false, autoplayPolicy: 'document-user-activation-required' }
  })
  w.setIgnoreMouseEvents(true)
  w.webContents.setAudioMuted(true)
  w.webContents.setBackgroundThrottling(false)
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  w.webContents.on('will-navigate', (e, to) => {
    if (to !== url) e.preventDefault()
  })
  // the drawing page has no frames of its own: none may load anything
  w.webContents.on('will-frame-navigate', (e) => {
    if (!(e.isMainFrame && e.url === url)) e.preventDefault()
  })
  w.webContents.on('will-redirect', (e) => e.preventDefault())
  w.webContents.on('render-process-gone', () => onGone())
  w.on('closed', () => undefined)
  void w.loadURL(url).catch((e) => log(`the banner page didn’t load: ${e instanceof Error ? e.message : e}`))
  return w
}

// ---- The stream's banner ----

export interface StreamBanner {
  show(loaded: LoadedTemplate, options: Record<string, string | number>, o?: { crossfade?: boolean }): void
  setTexts(texts: Record<string, string>): void
  setNotice(text: string): void // words an interactive banner couldn't post, shown on it for a few seconds
  setOn(on: boolean): void
  stats(): { frames: number; written: number; dropped: number; restarts: number }
  stop(): void
}

export async function startStreamBanner(o: {
  projectDir: string
  loaded: LoadedTemplate
  options: Record<string, string | number>
  texts: Record<string, string>
  width: number
  height: number
  dock: string
  fps: number
  relayIn: string // the helper's RGBA relay
  onNote?: (words: string) => void
}): Promise<StreamBanner> {
  const srv = theServer()
  await srv.open()
  const relay = createRelayWriter(o.relayIn, o.width * o.height * 4, { onError: (why) => log(`relay: ${why}`) })
  let win: BrowserWindow | null = null
  let restarts = 0
  let stopped = false
  let restartTimer: NodeJS.Timeout | null = null
  const restart = (why: string) => {
    if (stopped || restartTimer) return
    restarts++
    log(`the banner page ${why}; starting it again`)
    if (restarts === 3) o.onNote?.('The banner had trouble drawing and was restarted; the stream itself carried on.')
    const old = win
    win = null
    try {
      old?.destroy()
    } catch {
      // gone already
    }
    restartTimer = setTimeout(() => {
      restartTimer = null
      if (!stopped) win = hiddenPage(srv.url(s, 'stream'), () => restart('crashed'))
    }, Math.min(15_000, 500 * 2 ** Math.min(5, restarts)))
  }
  const s: BannerSession = srv.add({
    ...timers,
    store: bannerStore(),
    projectDir: () => o.projectDir,
    onFrame: (b) => void relay.write(b),
    onStuck: () => restart('stopped answering'),
    onReport: (kind, detail) => kind === 'error' && log(`page: ${detail}`)
  })
  s.configure({ width: o.width, height: o.height, dock: o.dock, fps: Math.min(30, o.fps) })
  s.setTexts(o.texts)
  s.show({ loaded: o.loaded, options: o.options }, { crossfade: false })
  s.pace(true)
  win = hiddenPage(srv.url(s, 'stream'), () => restart('crashed'))
  return {
    show: (loaded, options, so) => s.show({ loaded, options }, so),
    setTexts: (t) => s.setTexts(t),
    setNotice: (text) => s.setNotice(text),
    setOn: (on) => s.pace(on),
    stats: () => ({ frames: s.frames(), ...relay.stats(), restarts }),
    stop: () => {
      stopped = true
      if (restartTimer) clearTimeout(restartTimer)
      srv.remove(s)
      relay.close()
      try {
        win?.destroy()
      } catch {
        // gone already
      }
      win = null
    }
  }
}

// ---- The tab's preview: the same page in an iframe ----

const views = new Map<string, BannerSession>()

let openPort = 0
let opening: Promise<number> | null = null
// The server is started on first use; until it listens, previews have no address yet (the tab is
// told again once it does).
function serverReady(): boolean {
  if (openPort) return true
  if (!opening)
    opening = theServer()
      .open()
      .then(
        (p) => {
          openPort = p
          changed()
          return p
        },
        (e) => {
          log(`the banner server didn’t start: ${e instanceof Error ? e.message : e}`)
          opening = null
          return 0
        }
      )
  return false
}

// The preview page's address for a project, showing this template with these words (null: none,
// or not ready yet).
export function bannerViewUrl(projectId: string, projectDir: string, shown: { loaded: LoadedTemplate; options: Record<string, string | number>; texts: Record<string, string>; dock: string } | null): string | null {
  const srv = theServer()
  let s = views.get(projectId)
  if (!shown) {
    if (s) {
      srv.remove(s)
      views.delete(projectId)
    }
    return null
  }
  if (!serverReady()) return null
  if (!s) {
    s = srv.add({ ...timers, store: bannerStore(), projectDir: () => projectDir })
    views.set(projectId, s)
  }
  s.configure({ width: 1920, height: 140, dock: shown.dock, fps: 30 })
  s.setTexts(shown.texts)
  s.show({ loaded: shown.loaded, options: shown.options })
  return srv.url(s, 'view')
}

// Words on a project's preview for a few seconds (an interactive banner's say() that wasn't posted).
export function bannerViewNotice(projectId: string, text: string): void {
  views.get(projectId)?.setNotice(text)
}

// ---- A still picture of a template (the AI's preview loop, part 2) ----

export interface BannerPreview {
  ok: boolean
  png: Buffer | null // the picture, width x height, see-through where the banner is
  errors: BannerIssue[] // why it can't be used (nothing drawn)
  warnings: BannerIssue[] // the lint: hard-to-read text, text that won't fit, layers off the edge
  overflows: unknown[] // text the page measured as not fitting
}

// Draw a template (checked first) at moment t (default: after it has arrived) with sample values
// for every binding, or with `values`. `projectDir`: where its pictures are (its folder under
// live/banners), or a folder of its own (`dir`).
export async function renderBannerPreview(o: { template: unknown; projectDir?: string | null; dir?: string | null; width?: number; height?: number; t?: number; options?: Record<string, unknown>; values?: Record<string, BannerValue>; sample?: boolean }): Promise<BannerPreview> {
  const c = checkBannerTemplate(o.template)
  if (!c.ok) return { ok: false, png: null, errors: c.errors, warnings: c.warnings, overflows: [] }
  const t: BannerTemplate = c.template
  const srv = theServer()
  await srv.open()
  const width = Math.max(16, Math.round(o.width ?? t.canvas.width))
  const height = Math.max(16, Math.round(o.height ?? t.canvas.height))
  const loaded: LoadedTemplate = { key: o.dir ? `preview:${t.id}` : `project:${t.id}`, template: t, dir: o.dir ?? null, hash: `${Date.now().toString(36)}`, warnings: c.warnings }
  const previewStore: TemplateStore = o.dir
    ? { ...bannerStore(), asset: (_p, _k, file) => readPreviewAsset(o.dir as string, t, file) }
    : bannerStore()
  const s = srv.add({ ...timers, store: previewStore, projectDir: () => o.projectDir ?? null })
  const options = bannerOptionValues(t, o.options)
  s.configure({ width, height, dock: t.canvas.dock ?? 'free', fps: 30 })
  s.setTexts(resolveBannerTexts(t, o.values ?? {}, { options, optIn: { subscribers: true, viewers: true }, sample: o.sample !== false }))
  s.show({ loaded, options }, { crossfade: false })
  let win: BrowserWindow | null = null
  try {
    win = hiddenPage(srv.url(s, 'stream'), () => undefined)
    const at = o.t ?? 30
    const r = await Promise.race([s.png(at), new Promise<{ png: null; overflows: [] }>((ok) => setTimeout(() => ok({ png: null, overflows: [] }), 20_000))])
    return { ok: !!r.png, png: r.png, errors: r.png ? [] : [{ level: 'error', path: '', message: 'The preview couldn’t be drawn.' }], warnings: c.warnings, overflows: r.overflows }
  } finally {
    srv.remove(s)
    try {
      win?.destroy()
    } catch {
      // gone already
    }
  }
}

function readPreviewAsset(dir: string, t: BannerTemplate, file: string): { bytes: Uint8Array; mime: string } | null {
  if (!Object.values(t.assets ?? {}).some((a) => a.file === file)) return null
  try {
    const b = fs.readFileSync(path.join(dir, file))
    if (pictureProblem(file, b)) return null
    const k = pictureKind(b)
    return k ? { bytes: b, mime: MIME[k] } : null
  } catch {
    return null
  }
}

// ---- The live numbers ----

let data: BannerData | null = null
let ytClient: (() => YtClient | null) | null = null
let ytKeyClient: (() => YtClient | null) | null = null
let ytChannelId: (() => string | null) | null = null
let changed: () => void = () => undefined

// `ytKey`: the owner's Google API key (quick connect), read first: it spends its own project's
// allowance. A count it can't give (a private broadcast) is asked of the sign-in, when there is one.
export function initBannerData(o: { yt: () => YtClient | null; ytKey?: () => YtClient | null; channelId?: () => string | null; onChange: () => void }): BannerData {
  ytClient = o.yt
  ytKeyClient = o.ytKey ?? null
  ytChannelId = o.channelId ?? null
  changed = o.onChange
  if (!data)
    data = createBannerData({
      ...timers,
      onChange: () => changed(),
      youtubeSubscribers: async () => {
        const c = ytClient?.()
        const k = ytKeyClient?.()
        const id = ytChannelId?.() ?? null
        if (k && id) {
          try {
            return { ok: true, value: await channelSubscribers(k, id) }
          } catch (e) {
            if (!c || !keyCantRead(e)) return { ok: false, why: e instanceof Error ? e.message : String(e) }
          }
        }
        if (!c) return { ok: false, why: k ? 'Sign in with Google once, so the API key knows which channel is yours.' : 'Not signed in to YouTube.', offline: true }
        try {
          return { ok: true, value: await channelSubscribers(c) }
        } catch (e) {
          return { ok: false, why: e instanceof Error ? e.message : String(e), offline: e instanceof YtError && e.status === 401 }
        }
      },
      youtubeViewers: async (id) => {
        const c = ytClient?.()
        const k = ytKeyClient?.()
        if (k) {
          try {
            const n = await liveViewers(k, id)
            // A private broadcast's count isn't public: the sign-in asks, when there is one.
            if (n !== null || !c) return { ok: true, value: n }
          } catch (e) {
            if (!c || !keyCantRead(e)) return { ok: false, why: e instanceof Error ? e.message : String(e) }
          }
        }
        if (!c) return { ok: false, why: 'Not signed in to YouTube.', offline: true }
        try {
          return { ok: true, value: await liveViewers(c, id) }
        } catch (e) {
          return { ok: false, why: e instanceof Error ? e.message : String(e) }
        }
      },
      evaniCounts
    })
  return data
}

// The Evani Center's totals, through the app's own Evani sign-in, on the owner's own PC only (the
// server answers the owner account only). The last 30 days for the period counts.
async function evaniCounts(): Promise<SourceAnswer<EvaniCounts>> {
  return { ok: false, why: 'Operator metrics are unavailable in Community.', offline: true }
}

export const appVersion = (): string => app.getVersion()

export function stopBanners(): void {
  data?.stop()
  for (const s of views.values()) server?.remove(s)
  views.clear()
  server?.close()
  server = null
}
