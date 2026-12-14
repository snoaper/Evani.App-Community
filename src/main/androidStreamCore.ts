// The phones' pictures and input, between each phone's control endpoint
// (emulatorGrpc.ts) and the review's frames in the window. Runs in the phones'
// own process (androidStreamProcess.ts), so the main process never touches a
// picture; pure apart from the calls passed in, so the tests drive it with fakes.
//
// Pictures: one stream per visible frame, at the frame's size on screen (never
// bigger than the phone's screen), at most 30 a second, and at most two on
// their way to the window at once: a slow window gets the newest picture, not a
// queue of old ones. A hidden frame has no stream at all.
//
// Input: touches, keys and typed text go down one long-lived input stream per
// phone (falling back to one call each if that stream isn't there). The mouse
// wheel becomes a slow finger drag that stops before lifting, so the page moves
// exactly as far as the wheel turned, with no fling.

import { MAX_FPS, PHONE_SCREEN, type PhoneInput, type PhoneSide, type StreamToWindow, type WindowToStream } from '../shared/androidPreview'
import { IMAGE_FORMAT, KEY_EVENT, type EmulatorClient, type EmulatorImage, type InputStream, type KeyInput, type ScreenStream, type TouchPoint } from './emulatorGrpc'

export interface StreamDeps {
  connect(endpoint: { port: number; token?: string }): EmulatorClient
  post(message: StreamToWindow): void
  now(): number
  later(fn: () => void, ms: number): { cancel(): void }
  log?(line: string): void
}

export const EVDEV = { BACK: 158, HOME: 172 } as const
const IN_FLIGHT = 2
const RESTART_DEBOUNCE_MS = 120
const WHEEL_STEP_MS = 16
const WHEEL_IDLE_MS = 140
// Each wheel press first travels past Android's touch slop (8 dp, about 14 phone
// pixels here), which Android uses up before it scrolls: so a small wheel turn is
// never taken for a tap on whatever is under the pointer, and the page still
// moves by the amount asked for.
export const WHEEL_SLOP_PX = 24
const WHEEL_TOUCH_ID = 9
const RETRY_MAX_MS = 5000

interface Wheel {
  x: number
  y: number // where the finger is now
  owed: number // pixels still to scroll
  last: number // the last wheel turn
  timer: { cancel(): void } | null
}

interface Side {
  endpoint: { port: number; token?: string } | null
  client: EmulatorClient | null
  view: { width: number; height: number; visible: boolean } | null
  stream: ScreenStream | null
  streamSize: string // "WxH" it was started at
  restart: { cancel(): void } | null
  pending: EmulatorImage | null
  inFlight: number
  lastSent: number
  sendTimer: { cancel(): void } | null
  input: InputStream | null
  wheel: Wheel | null
  retry: { cancel(): void } | null
  failures: number // streams in a row that ended without a picture
  gen: number
}

export interface PhoneStreams {
  setPhone(side: PhoneSide, endpoint: { port: number; token?: string } | null): void
  fromWindow(message: WindowToStream): void
  windowGone(): void
  stopAll(): void
  // For the tests: what each side is doing.
  state(side: PhoneSide): { streaming: boolean; size: string; inFlight: number; pending: boolean }
}

export function requestSize(view: { width: number; height: number }, screen: { width: number; height: number } = PHONE_SCREEN): { width: number; height: number } {
  const k = Math.min(1, view.width / screen.width, view.height / screen.height)
  const width = Math.max(2, Math.round(screen.width * k))
  return { width, height: Math.max(2, Math.round((width * screen.height) / screen.width)) }
}

export function createPhoneStreams(d: StreamDeps): PhoneStreams {
  const sides: Record<PhoneSide, Side> = { before: blank(), after: blank() }
  function blank(): Side {
    return { endpoint: null, client: null, view: null, stream: null, streamSize: '', restart: null, pending: null, inFlight: 0, lastSent: 0, sendTimer: null, input: null, wheel: null, retry: null, failures: 0, gen: 0 }
  }

  function clientOf(side: PhoneSide): EmulatorClient | null {
    const s = sides[side]
    if (!s.endpoint) return null
    if (!s.client || s.client.closed) {
      s.client = d.connect(s.endpoint)
      s.input = null
    }
    return s.client
  }

  function stopStream(side: PhoneSide): void {
    const s = sides[side]
    s.restart?.cancel()
    s.restart = null
    s.retry?.cancel()
    s.retry = null
    s.sendTimer?.cancel()
    s.sendTimer = null
    if (s.stream) {
      s.gen++
      s.stream.cancel()
      s.stream = null
      s.streamSize = ''
      d.post({ type: 'stream', side, on: false })
    }
    s.pending = null
  }

  function startStream(side: PhoneSide): void {
    const s = sides[side]
    const c = clientOf(side)
    if (!c || !s.view?.visible) return
    const size = requestSize(s.view)
    const key = `${size.width}x${size.height}`
    if (s.stream && s.streamSize === key) return
    if (s.stream) {
      s.gen++
      s.stream.cancel()
    }
    const gen = ++s.gen
    s.streamSize = key
    s.inFlight = 0
    let first = true
    s.stream = c.streamScreen(
      { width: size.width, height: size.height, format: IMAGE_FORMAT.RGBA8888 },
      (img) => {
        if (s.gen !== gen || !img.width || !img.height || img.pixels.length < img.width * img.height * 4) return
        if (first) {
          first = false
          s.failures = 0
          d.post({ type: 'stream', side, on: true })
        }
        s.pending = img
        pump(side)
      },
      (error) => {
        if (s.gen !== gen) return
        s.stream = null
        s.streamSize = ''
        if (!first || !s.failures) d.post({ type: 'stream', side, on: false, ...(error ? { error: error.message } : {}) })
        // The phone may be restarting, or the connection dropped: look again, less and less often.
        if (s.endpoint && s.view?.visible) {
          s.failures++
          if (s.client?.closed || s.failures > 1) {
            s.client?.close()
            s.client = null
            s.input = null
          }
          s.retry?.cancel()
          s.retry = d.later(
            () => {
              s.retry = null
              startStream(side)
            },
            Math.min(RETRY_MAX_MS, 500 * 2 ** Math.min(4, s.failures))
          )
        }
      }
    )
  }

  function pump(side: PhoneSide): void {
    const s = sides[side]
    if (!s.pending || s.sendTimer) return
    if (s.inFlight >= IN_FLIGHT) return // sent when the window says it drew one
    const gap = 1000 / MAX_FPS - (d.now() - s.lastSent)
    if (gap > 1) {
      s.sendTimer = d.later(() => {
        s.sendTimer = null
        pump(side)
      }, gap)
      return
    }
    const img = s.pending
    s.pending = null
    s.inFlight++
    s.lastSent = d.now()
    // A copy of just this picture (the received message's buffer may be much bigger).
    d.post({ type: 'frame', side, width: img.width, height: img.height, seq: img.seq, pixels: img.pixels.slice(0, img.width * img.height * 4) })
  }

  // ---- Input ----

  function sendEvent(side: PhoneSide, e: { touches?: TouchPoint[]; key?: KeyInput }): void {
    const s = sides[side]
    const c = clientOf(side)
    if (!c) return
    if (!s.input) s.input = c.inputStream((error) => {
      if (error) d.log?.(`input stream for ${side}: ${error.message}`)
      s.input = null
    })
    if (s.input.send(e)) return
    s.input = null
    // The stream closed: one call each instead.
    if (e.touches) void c.touch(e.touches).catch(() => {})
    else if (e.key) void c.key(e.key).catch(() => {})
  }

  function input(side: PhoneSide, i: PhoneInput): void {
    switch (i.type) {
      case 'touch':
        return sendEvent(side, { touches: [{ x: i.x, y: i.y, id: i.id ?? 0, pressure: i.down ? 1 : 0 }] })
      case 'key':
        return sendEvent(side, { key: { eventType: KEY_EVENT.press, key: i.key } })
      case 'text':
        return sendEvent(side, { key: { eventType: KEY_EVENT.press, text: i.text } })
      case 'back':
        return sendEvent(side, { key: { eventType: KEY_EVENT.press, evdev: EVDEV.BACK } })
      case 'home':
        return sendEvent(side, { key: { eventType: KEY_EVENT.press, evdev: EVDEV.HOME } })
      case 'wheel':
        return wheel(side, i)
    }
  }

  function wheel(side: PhoneSide, i: Extract<PhoneInput, { type: 'wheel' }>): void {
    const s = sides[side]
    if (!i.dy) return
    if (!s.wheel) {
      s.wheel = { x: i.x, y: i.y, owed: Math.sign(i.dy) * WHEEL_SLOP_PX, last: d.now(), timer: null }
      sendEvent(side, { touches: [{ x: i.x, y: i.y, id: WHEEL_TOUCH_ID, pressure: 1 }] })
    }
    s.wheel.owed += i.dy
    s.wheel.last = d.now()
    if (!s.wheel.timer) s.wheel.timer = d.later(() => wheelStep(side), WHEEL_STEP_MS)
  }

  function wheelStep(side: PhoneSide): void {
    const s = sides[side]
    const w = s.wheel
    if (!w) return
    w.timer = null
    if (Math.abs(w.owed) >= 1) {
      // A third of what's owed each step (at least a little): smooth, and caught up within a few frames.
      const step = Math.sign(w.owed) * Math.min(Math.abs(w.owed), Math.max(12, Math.abs(w.owed) / 3))
      let y = w.y - step // scrolling down the page = the finger moves up
      const margin = Math.round(PHONE_SCREEN.height * 0.12)
      if (y < margin || y > PHONE_SCREEN.height - margin) {
        // The finger reached the edge: lift (after a still moment, so no fling) and start again in the middle.
        sendEvent(side, { touches: [{ x: w.x, y: w.y, id: WHEEL_TOUCH_ID, pressure: 0 }] })
        w.y = Math.round(PHONE_SCREEN.height / 2)
        sendEvent(side, { touches: [{ x: w.x, y: w.y, id: WHEEL_TOUCH_ID, pressure: 1 }] })
        w.owed += Math.sign(step) * WHEEL_SLOP_PX // the new press travels past the slop too
        y = w.y - step
      }
      w.y = y
      w.owed -= step
      sendEvent(side, { touches: [{ x: w.x, y: Math.round(w.y), id: WHEEL_TOUCH_ID, pressure: 1 }] })
      w.timer = d.later(() => wheelStep(side), WHEEL_STEP_MS)
      return
    }
    if (d.now() - w.last < WHEEL_IDLE_MS) {
      // Hold still a moment before lifting: no fling.
      w.timer = d.later(() => wheelStep(side), WHEEL_STEP_MS * 2)
      return
    }
    sendEvent(side, { touches: [{ x: w.x, y: Math.round(w.y), id: WHEEL_TOUCH_ID, pressure: 0 }] })
    s.wheel = null
  }

  function dropPhone(side: PhoneSide): void {
    const s = sides[side]
    stopStream(side)
    s.wheel?.timer?.cancel()
    s.wheel = null
    s.input?.close()
    s.input = null
    s.client?.close()
    s.client = null
    s.inFlight = 0
    s.failures = 0
  }

  return {
    setPhone(side, endpoint) {
      const s = sides[side]
      const same = s.endpoint && endpoint && s.endpoint.port === endpoint.port && s.endpoint.token === endpoint.token
      if (same) return startStream(side)
      dropPhone(side)
      s.endpoint = endpoint
      if (endpoint) startStream(side)
    },
    fromWindow(m) {
      const s = sides[m.side]
      if (m.type === 'drawn') {
        s.inFlight = Math.max(0, s.inFlight - 1)
        pump(m.side)
        return
      }
      if (m.type === 'input') {
        if (s.endpoint) input(m.side, m.input)
        return
      }
      // view: the frame's size on screen, and whether it shows
      s.view = { width: m.width, height: m.height, visible: m.visible }
      if (!m.visible) return stopStream(m.side)
      if (!s.stream) return startStream(m.side)
      // A new size: restart the stream once the frame stops changing size.
      s.restart?.cancel()
      s.restart = d.later(() => {
        s.restart = null
        startStream(m.side)
      }, RESTART_DEBOUNCE_MS)
    },
    windowGone() {
      for (const side of ['before', 'after'] as PhoneSide[]) {
        stopStream(side)
        sides[side].view = null
        sides[side].inFlight = 0
      }
    },
    stopAll() {
      for (const side of ['before', 'after'] as PhoneSide[]) {
        dropPhone(side)
        sides[side].endpoint = null
      }
    },
    state: (side) => {
      const s = sides[side]
      return { streaming: !!s.stream, size: s.streamSize, inFlight: s.inFlight, pending: !!s.pending }
    }
  }
}
