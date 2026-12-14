// Talking to one Motion stage page (an iframe on its own 127.0.0.1 origin) over postMessage:
// seek, capture, code sounds and sound files, each a request with an id and a timeout. The page's
// own messages (ready, error, console lines) become MotionStageReports. Protocol: the runtime,
// src/main/motion-runtime/runtime.js, and .evani/tmp/motion/DESIGN.md.

import { isStageMessage, type MotionStageMeta, type MotionStageReport } from '../../../shared/motion'
import type { Pcm } from '../../../shared/motionAudio'

export interface StageClient {
  readonly version: number
  readonly ready: Promise<MotionStageMeta>
  seek(t: number): Promise<void>
  capture(t: number, width?: number, height?: number): Promise<ImageBitmap>
  sound(name: string, sampleRate: number, duration: number): Promise<Pcm>
  decode(src: string, sampleRate: number): Promise<Pcm>
  // An Evani.motion Audio song module's JSON (checked by the caller with parseSong).
  song(src: string): Promise<unknown>
  // A file's bytes: a sound in the motion folder ({ src }) or a sample-pack recording ({ pack }).
  bytes(which: { src: string } | { pack: string }): Promise<Uint8Array>
  dispose(): void
}

// The error every request gets once the page is closed (a mix made then is never kept).
export const STAGE_CLOSED = 'The scene was closed.'

const READY_TIMEOUT_MS = 20_000
const REQUEST_TIMEOUT_MS = 30_000
const CAPTURE_TIMEOUT_MS = 60_000

// What each request does, in plain words, for the "didn't load" message.
const VERB: Record<string, string> = { seek: 'show that moment', capture: 'take a picture', sound: 'make that sound', decode: 'open that sound file', song: 'build the song', bytes: 'read that file' }

interface Pending {
  type: string
  resolve: (d: Record<string, unknown>) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

let clients = 0 // so ids differ between clients on the same iframe too

const textOf = (x: unknown, fallback: string): string => (typeof x === 'string' && x.trim() ? x : fallback)

function toPcm(d: Record<string, unknown>): Pcm {
  const sampleRate = typeof d.sampleRate === 'number' && d.sampleRate > 0 ? d.sampleRate : 48_000
  const raw = Array.isArray(d.channels) ? d.channels : []
  const channels = raw.filter((c): c is Float32Array => c instanceof Float32Array).slice(0, 2)
  if (!channels.length) throw new Error('The scene sent a sound with no samples.')
  return { sampleRate, channels }
}

export function connectStage(
  iframe: HTMLIFrameElement,
  o: { version: number; onReport?: (r: MotionStageReport) => void; timeoutMs?: number }
): StageClient {
  const version = o.version
  const prefix = `s${++clients}-`
  let seq = 0
  let disposed = false
  const pending = new Map<string, Pending>()

  let readySettled = false
  let resolveReady!: (m: MotionStageMeta) => void
  let rejectReady!: (e: Error) => void
  const ready = new Promise<MotionStageMeta>((ok, no) => {
    resolveReady = ok
    rejectReady = no
  })
  // Nobody may be waiting on ready (a client used only for logs); that's not an error.
  ready.catch(() => {})
  const readyTimer = setTimeout(() => settleReady(new Error('The scene didn’t finish loading in time.')), READY_TIMEOUT_MS)

  function settleReady(r: MotionStageMeta | Error): void {
    if (readySettled) return
    readySettled = true
    clearTimeout(readyTimer)
    if (r instanceof Error) rejectReady(r)
    else resolveReady(r)
  }

  // A page that says which version it is but isn't ours (an older load still talking) is ignored.
  const otherVersion = (d: Record<string, unknown>): boolean => {
    const v = Number(d.version)
    return version > 0 && d.version !== undefined && d.version !== null && Number.isFinite(v) && v > 0 && v !== version
  }

  function onMessage(e: MessageEvent): void {
    if (disposed || !iframe.contentWindow || e.source !== iframe.contentWindow) return
    const d = e.data
    if (!isStageMessage(d)) return
    const type = d.type
    if (type === 'ready') {
      if (otherVersion(d)) return
      const meta = d.meta as MotionStageMeta
      o.onReport?.({ version, type: 'ready', meta })
      settleReady(meta)
      return
    }
    if (type === 'error') {
      if (otherVersion(d)) return
      const message = textOf(d.message, 'The scene stopped with an error.')
      const where = typeof d.where === 'string' ? d.where : 'load'
      o.onReport?.({ version, type: 'error', where, message })
      // Only a load error means the page never got ready; a later seek error is just reported.
      if (where === 'load') settleReady(new Error(message))
      return
    }
    if (type === 'log') {
      const level = d.level === 'warn' || d.level === 'error' ? d.level : 'log'
      o.onReport?.({ version, type: 'log', level, text: String(d.text ?? '') })
      return
    }
    const id = typeof d.id === 'string' ? d.id : ''
    const p = pending.get(id)
    if (!p) {
      // A late answer to a request that timed out: free the picture it carries.
      if (type === 'frame' && d.bitmap instanceof ImageBitmap) d.bitmap.close()
      return
    }
    pending.delete(id)
    clearTimeout(p.timer)
    if (type === 'failed') p.reject(new Error(textOf(d.message, 'The scene couldn’t do that.')))
    else p.resolve(d)
  }
  window.addEventListener('message', onMessage)

  async function request(type: string, body: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (disposed) throw new Error(STAGE_CLOSED)
    // Wait for the page: a message posted before it loads would reach the blank page it replaces.
    try {
      await ready
    } catch (e) {
      throw new Error(`The scene didn’t load, so it can’t ${VERB[type] ?? 'do that'}: ${(e as Error).message}`)
    }
    if (disposed) throw new Error(STAGE_CLOSED)
    const win = iframe.contentWindow
    if (!win) throw new Error(STAGE_CLOSED)
    const id = prefix + ++seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        // Named, so an export can tell a page that died or hung (segments.ts isNoAnswer) from the scene's own error.
        const e = new Error('The scene didn’t answer in time.')
        e.name = 'StageNoAnswer'
        reject(e)
      }, timeoutMs)
      pending.set(id, { type, resolve, reject, timer })
      try {
        win.postMessage({ motion: 1, type, id, ...body }, '*')
      } catch (e) {
        pending.delete(id)
        clearTimeout(timer)
        reject(new Error('The scene couldn’t be reached.'))
      }
    })
  }

  const reqTimeout = o.timeoutMs && o.timeoutMs > 0 ? o.timeoutMs : REQUEST_TIMEOUT_MS
  const capTimeout = o.timeoutMs && o.timeoutMs > 0 ? Math.max(o.timeoutMs, CAPTURE_TIMEOUT_MS) : CAPTURE_TIMEOUT_MS

  return {
    version,
    ready,
    async seek(t) {
      await request('seek', { t }, reqTimeout)
    },
    async capture(t, width, height) {
      const body: Record<string, unknown> = { t }
      if (width !== undefined) body.width = width
      if (height !== undefined) body.height = height
      const d = await request('capture', body, capTimeout)
      if (!(d.bitmap instanceof ImageBitmap)) throw new Error('The scene sent no picture.')
      return d.bitmap
    },
    async sound(name, sampleRate, duration) {
      return toPcm(await request('sound', { name, sampleRate, duration }, reqTimeout))
    },
    async decode(src, sampleRate) {
      return toPcm(await request('decode', { src, sampleRate }, reqTimeout))
    },
    async song(src) {
      return (await request('song', { src }, reqTimeout)).json
    },
    async bytes(which) {
      const d = await request('bytes', which, reqTimeout)
      if (!(d.buf instanceof ArrayBuffer)) throw new Error('The scene sent no file.')
      return new Uint8Array(d.buf)
    },
    dispose() {
      if (disposed) return
      disposed = true
      window.removeEventListener('message', onMessage)
      settleReady(new Error(STAGE_CLOSED))
      for (const p of pending.values()) {
        clearTimeout(p.timer)
        p.reject(new Error(STAGE_CLOSED))
      }
      pending.clear()
    }
  }
}

// The visible preview's pages, by their address without the capture flag. Main checks every new
// version in a hidden page of its own (MotionHost.tsx check); while the preview already loads that
// same version, the check waits for the preview's answer instead of loading the whole film a second
// time (a large motion's pictures and canvases twice over: the owner, 2026-11-01).
const previews = new Map<string, StageClient>()
const previewKey = (url: string): string => url.replace(/[?&]capture=1(?=&|#|$)/, '')

const previewWaiters = new Set<() => void>()

export function sharePreview(url: string, client: StageClient): () => void {
  const k = previewKey(url)
  previews.set(k, client)
  for (const fn of [...previewWaiters]) fn()
  return () => {
    if (previews.get(k) === client) previews.delete(k)
  }
}

// The preview page loading or showing this address (with or without the capture flag), if any.
export function previewOf(url: string): StageClient | null {
  return previews.get(previewKey(url)) ?? null
}

// The same, waiting up to ms for the preview to start it: main asks for the check as the new
// version's view goes out, so the panel's page usually starts a moment after the request.
export function previewSoon(url: string, ms: number): Promise<StageClient | null> {
  const now = previewOf(url)
  if (now || ms <= 0) return Promise.resolve(now)
  return new Promise((resolve) => {
    const check = () => {
      const c = previewOf(url)
      if (!c) return
      finish(c)
    }
    const finish = (c: StageClient | null) => {
      clearTimeout(timer)
      previewWaiters.delete(check)
      resolve(c)
    }
    const timer = setTimeout(() => finish(null), ms)
    previewWaiters.add(check)
  })
}

// A stage page nobody sees, at its full page size, for checks, pictures and exports. Off every
// screen, see-through and out of the tab order; close() removes it.
export function openHiddenStage(
  url: string,
  o: { width: number; height: number; version: number; onReport?: (r: MotionStageReport) => void }
): { client: StageClient; iframe: HTMLIFrameElement; close(): void } {
  const iframe = document.createElement('iframe')
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin')
  // Nothing here may make a sound: the visible panel plays the mix itself.
  iframe.setAttribute('allow', "autoplay 'none'")
  iframe.setAttribute('aria-hidden', 'true')
  iframe.tabIndex = -1
  iframe.title = 'Motion stage (hidden)'
  const s = iframe.style
  s.position = 'fixed'
  s.left = '-30000px'
  s.top = '0'
  s.width = `${Math.max(1, Math.round(o.width))}px`
  s.height = `${Math.max(1, Math.round(o.height))}px`
  s.border = '0'
  s.opacity = '0'
  s.pointerEvents = 'none'
  // Listen before the page can post its ready.
  const client = connectStage(iframe, { version: o.version, onReport: o.onReport })
  iframe.src = url
  document.body.appendChild(iframe)
  let closed = false
  return {
    client,
    iframe,
    close() {
      if (closed) return
      closed = true
      client.dispose()
      iframe.remove()
    }
  }
}
