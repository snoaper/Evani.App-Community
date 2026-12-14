// Evani.Live: receive another PC's screen through Evani.Link, wired into the Live tab
// (src/main/liveStream.ts calls this; the parts without Electron are in liveLinkCore.ts;
// docs/evani-link-receive.md).
//
//   - the list: this PC's Evani.Link agent asked while a Live tab is on screen or a source is in use;
//   - one watch per picked source, shared by the stream's capture and the Layout preview;
//   - the stream's capture: the pictures down a named pipe into a small ffmpeg that fits them into the
//     stream's relay, restarted only when a watch starts again (a reconnect), never the stream to
//     YouTube; a lost source shows the holding card, and its return puts the pictures back;
//   - the Layout panel's moving picture from the same watch.
// Pictures go from Evani.Link's stream straight into the pipe: never through this process's JSON or
// the window. On Windows they go through the picture lane, a thread of its own (linkLaneCore.ts), so a held-up main
// thread doesn't hold them up; the full-screen view's and "Look at it"'s pages are served from there too
// (linkPageServer).

import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { MessageChannel, Worker } from 'node:worker_threads'
import { createLinkHost, holdPictures, linkCaptureArgs, linkConfigDir, linkFeedArgs, makeLinkApi, readLinkEndpoint, type LinkConsumer, type LinkEndpoint, type LinkHost, type LinkStarted, type PictureFeed } from './liveLinkCore'
import { startLane, type LinkLane } from './linkLaneCore'
import { createViewPageServer, type ViewPageServer } from './linkViewCore'
import type { CaptureLayer } from './liveStreamCore'
import { EMPTY_LINK_VIEW, linkDeviceOf, linkLinkWords, linkNameOf, linkSourceId, type LinkView } from '../shared/liveLink'
import type { LinkSpeed } from '../shared/linkDevice'

interface Deps {
  headless: boolean
  changed(): void
  log(line: string): void
  track(p: ChildProcess): ChildProcess
}

let deps: Deps | null = null
let host: LinkHost | null = null
let looking = false

export function initLiveLink(d: Deps): void {
  deps = d
}

// This PC's agent's endpoint (hidden test instances: only a stand-in agent named for them, EVANI_LINK_CONFIG_DIR).
function endpointOf(d: Deps): LinkEndpoint | null {
  if (d.headless && !process.env.EVANI_LINK_CONFIG_DIR) return null
  return readLinkEndpoint(linkConfigDir(), (f) => fs.readFileSync(f, 'utf8'))
}

// The picture lane (Windows: a Mac's agent socket is checked on the main thread before each connection). The built
// app has it as its own file next to main's (electron.vite.config.ts: linkLane.js); without it, it runs on this thread.
// The host and the view's pages must agree on it (a laned host never hands pictures to `picture`), so it depends on the
// platform only, never on whether initLiveLink ran yet.
let lane: LinkLane | null = null
const laneLog = (l: string) => deps?.log(l)
function laneOf(): LinkLane | null {
  if (process.platform !== 'win32') return null
  if (lane) return lane
  const file = typeof __dirname === 'string' ? path.join(__dirname, 'linkLane.js') : ''
  lane = startLane({ workerFile: file && fs.existsSync(file) ? file : null, makeWorker: (f) => new Worker(f), channel: () => new MessageChannel(), log: laneLog })
  lane.onPageStats((s, label) => laneLog(`[link-screen] ${label} page: ${s.codec} ${s.size}, ${s.fps} pictures a second drawn, decode ${s.decodeMs} ms (worst ${s.decodeMaxMs}), longest wait between pictures ${s.gapMaxMs} ms, decoder backlog ${s.queueMax}, graphics-card decoder offered: ${s.hw}, drawn by ${s.gpu || '?'}`))
  return lane
}

// The page server for the full-screen view or "Look at it" (linkView.ts): the lane's when the pictures go through it.
export function linkPageServer(o: { html: string; log: (line: string) => void; embed?: string[]; label: string }): ViewPageServer {
  const l = laneOf()
  return l ? l.page(o) : createViewPageServer(o)
}

function hostOf(): LinkHost | null {
  if (!deps) return null
  if (host) return host
  const d = deps
  host = createLinkHost({
    lane: laneOf(),
    endpoint: () => endpointOf(d),
    changed: () => {
      d.changed()
      for (const l of [...speedListeners]) l()
    },
    log: (l) => d.log(l),
    api: () => {
      const ep = endpointOf(d)
      return ep ? makeLinkApi(ep) : null
    }
  })
  return host
}

// ---- The picker ----

// A Live tab is on screen: ask for the shared screens (stops when none is, unless one is in use).
export function linkVisible(on: boolean): void {
  looking = on
  const h = hostOf()
  if (!h) return
  if (on) h.find(true)
  else if (!streamCap && !preview) h.find(false)
}

export function linkViewFor(pickedId: string | null): LinkView {
  const h = hostOf()
  return h ? h.view(pickedId) : EMPTY_LINK_VIEW
}

export const linkReady = (): boolean => hostOf()?.agent() === 'ready'

// Evani.Link's full-screen view (linkView.ts) watches the other PC through the same watch as Evani.Live, so a drop is
// mended once, by the watch, for both.
export function linkWatchScreen(deviceId: string, name: string, c: LinkConsumer): { stop(): void; needKey(): void } | null {
  return hostOf()?.watch(linkSourceId(deviceId, name), c) ?? null
}

// The link's speed and response to one PC, for the sidebar's Evani.Link box (linkAgent.ts): what Evani.Link reports
// while that PC's screen is received here (Evani.Live, or the full-screen view); null otherwise. Never starts a watch.
export function linkSpeedFor(deviceId: string): LinkSpeed | null {
  return host?.speed(deviceId) ?? null
}
// Called whenever a watch changes or its once-a-second summary may have (the host's own tick, only while a watch runs).
const speedListeners = new Set<() => void>()
export function onLinkSpeed(cb: () => void): () => void {
  speedListeners.add(cb)
  return () => speedListeners.delete(cb)
}

export function linkHasSource(id: string): boolean {
  return !!host?.has(id)
}

// The picture asked of the other PC: full HD at 60 (off), or sharper, up to 1440p (on). One setting for the
// whole Evani.Link on this PC (linkSharpCore.ts), given whenever it changes or a capture or preview starts.
export function linkSharp(on: boolean): void {
  hostOf()?.setSharp(on)
}

// The picker's actions: look again.
export function linkAction(action: unknown): { ok: true } | { ok: false; error: string } {
  const h = hostOf()
  if (action === 'retry') void h?.look()
  else return { ok: false, error: 'Unknown.' }
  deps?.changed()
  return { ok: true }
}

// ---- The stream's capture ----

let streamCap: { sourceId: string; stop(): void; lost(): void } | null = null

export interface LinkCaptureOptions {
  sourceId: string
  ffmpeg: string
  width: number
  height: number
  output: string // the relay's in pipe
  layer: CaptureLayer | null
  sharp: boolean // the project asks for the sharper picture (LiveSettings.linkSharp)
  raise(pid: number | undefined): void
  onProc(p: ChildProcess | null): void // the capture ffmpeg now running (to stop it with the stream)
  onLost(): void // show the holding card (liveStream.ts sourceLost)
  onBack(): void // the holding card goes; pictures are on their way
}

// Starts receiving the source into the stream. Returns its stop, or null when Evani.Link isn't ready.
export function startLinkCapture(o: LinkCaptureOptions): { stop(): void } | null {
  const h = hostOf()
  if (!h || !deps) return null
  streamCap?.stop()
  h.setSharp(o.sharp)
  const d = deps
  let feed: PictureFeed | null = null
  // the pictures that come while the pipe is still opening (from the watch's first key picture)
  let held: ReturnType<typeof holdPictures> | null = null
  let proc: ChildProcess | null = null
  let stopped = false
  let gen = 0
  let w: ReturnType<LinkHost['watch']> = null
  const killAll = () => {
    const p = proc
    proc = null
    o.onProc(null)
    try {
      p?.kill()
    } catch {
      // gone
    }
    feed?.close()
    feed = null
    held = null
  }
  const run = async (s: LinkStarted) => {
    const mine = ++gen
    killAll()
    const mineHeld = (held = holdPictures(s.codec))
    let f: PictureFeed
    try {
      // (key pictures only on request: a reader that has to wait for one asks the other PC)
      f = await h.openFeed(s, o.sourceId, () => w?.needKey())
    } catch (e) {
      d.log(`Evani.Link capture: no pipe (${(e as Error).message})`)
      return
    }
    if (stopped || mine !== gen) return f.close()
    for (const pic of mineHeld.take()) f.write(pic)
    held = null
    feed = f
    const p = d.track(spawn(o.ffmpeg, linkCaptureArgs({ input: f.input, width: o.width, height: o.height, output: o.output, layer: o.layer }), { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }))
    proc = p
    o.onProc(p)
    o.raise(p.pid)
    let err = ''
    p.stderr?.on('data', (c) => (err = (err + c).slice(-2000)))
    p.on('exit', (code) => {
      if (proc !== p || stopped) return
      d.log(`Evani.Link capture ended (${code ?? 'signal'}): ${err.trim().slice(-300)}`)
      killAll() // the watch's next start (it reconnects by itself) starts a new one
    })
  }
  w = h.watch(o.sourceId, {
    started: (s) => void run(s),
    picture: (pic) => (feed ? feed.write(pic) : held?.add(pic)),
    link: (s) => {
      if (stopped) return
      if (s === 'lost') {
        killAll() // the relay is free for the holding card
        o.onLost()
      } else if (s === 'reconnected') o.onBack()
    }
  })
  if (!w) return null
  const watching = w
  h.find(true)
  const cap = {
    sourceId: o.sourceId,
    lost: () => o.onLost(),
    stop: () => {
      if (stopped) return
      stopped = true
      watching.stop()
      killAll()
      if (streamCap === cap) streamCap = null
      if (!looking && !preview) h.find(false)
    }
  }
  streamCap = cap
  return { stop: cap.stop }
}

// ---- The Layout panel's moving picture ----

interface Preview {
  sourceId: string
  stop(): void
  feed: PictureFeed | null
  held: ReturnType<typeof holdPictures> | null // the pictures that come while the pipe is still opening
  gen: number
}
let preview: Preview | null = null

// What the stage feed should run for an Evani.Link source (null sourceId: none; its watch stops).
// sharp: the project asks for the sharper picture (LiveSettings.linkSharp).
export function linkStageWant(sourceId: string | null, size: { width: number; height: number }, fps: number, sharp = false): { key: string; args: string[]; note?: string } | null {
  const h = hostOf()
  if (!sourceId) {
    if (preview) {
      preview.stop()
      preview = null
      if (!looking && !streamCap) h?.find(false)
    }
    return null
  }
  const title = linkNameOf(sourceId) || 'the other PC'
  if (!h) return null
  if (h.agent() === 'missing' || h.agent() === 'old') return { key: `link-off:${sourceId}:${h.agent()}`, args: [], note: 'Evani.Link isn’t ready on this PC yet: see Screen share.' }
  h.setSharp(sharp)
  if (!preview || preview.sourceId !== sourceId) {
    preview?.stop()
    const p: Preview = { sourceId, stop: () => undefined, feed: null, held: null, gen: 0 }
    let w: ReturnType<LinkHost['watch']> = null
    w = h.watch(sourceId, {
      started: (s) => {
        const mine = ++p.gen
        p.feed?.close()
        p.feed = null
        const held = (p.held = holdPictures(s.codec))
        // (key pictures only on request: a reader that has to wait for one asks the other PC)
        void h.openFeed(s, sourceId, () => w?.needKey()).then(
          (f) => {
            if (mine !== p.gen || preview !== p) return f.close()
            for (const pic of held.take()) f.write(pic)
            p.held = null
            p.feed = f
            deps?.changed() // the stage feed asks again and gets the new pipe
          },
          () => undefined
        )
      },
      picture: (pic) => (p.feed ? p.feed.write(pic) : p.held?.add(pic))
    })
    p.stop = () => {
      w?.stop()
      p.feed?.close()
      p.feed = null
      p.held = null
      p.gen++
    }
    preview = p
    h.find(true)
  }
  const link = h.view(sourceId).link
  if (link?.state === 'lost') return { key: `link-lost:${sourceId}`, args: [], note: linkLinkWords(link, title, Date.now()) }
  if (!preview.feed || !link || link.state === 'connecting') return { key: `link-wait:${sourceId}`, args: [], note: linkLinkWords(link ?? { sourceId, state: 'connecting', width: 0, height: 0, fps: 0, codec: '', since: Date.now(), message: '' }, title, Date.now()) }
  const args = linkFeedArgs({ input: preview.feed.input, width: size.width, height: size.height, fps })
  return { key: `link:${args.join(' ')}`, args }
}

// A PC was unlinked (linkSetupCore.ts forget, security review S2): the stream's capture of its screen stops at once
// (the holding card shows) and the Layout panel's moving picture of it ends.
export function linkStopDevice(deviceId: string): void {
  const id = String(deviceId ?? '').toLowerCase()
  if (!id) return
  const cap = streamCap
  if (cap && linkDeviceOf(cap.sourceId) === id) {
    cap.stop()
    cap.lost()
    deps?.log('Evani.Link capture stopped: that PC was unlinked')
  }
  if (preview && linkDeviceOf(preview.sourceId) === id) {
    preview.stop()
    preview = null
  }
}

export function stopLiveLink(): void {
  streamCap?.stop()
  preview?.stop()
  preview = null
  host?.close()
  host = null
  // (the lane stays: the full-screen view's and the look's pages live on it; it ends with this process)
}
