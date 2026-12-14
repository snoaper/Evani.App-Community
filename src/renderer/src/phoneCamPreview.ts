// The Camera panel's live picture (LiveStreamPanel.tsx): the phone's own compressed video, sent by
// src/main/phoneCam.ts over a socket on this computer only, decoded by the window's WebCodecs
// decoder (on the graphics card) and drawn as it is, with no colour work. A webcam's preview
// arrives as small JPEG pictures instead. Test clips come over the same socket.
//
// The H.264 set-up is adapted from Tango / ya-webadb's WebCodecs decoder
// (@yume-chan/scrcpy-decoder-webcodecs and @yume-chan/media-codec),
// https://github.com/yume-chan/ya-webadb, MIT licence, Copyright (c) 2020-2026 Simon Chan
// (THIRD_PARTY_NOTICES.md): the codec name from the SPS's profile, constraint and level bytes
// (RFC 6381, as their toCodecString), and the stream's set-up handed in with the first key frame
// (Annex B, as their H26xTransformStream). The rest is Evani.App's own.

import { frameGate } from '../../shared/liveStagePreview'

export interface PreviewStats {
  decoded: number
  dropped: number // pictures decoded but replaced before the screen drew them
  late: number // packets skipped because the decoder fell behind (it then waits for a whole picture)
  width: number
  height: number
  hardware: boolean | null
}

type Header = { codec: 'h264' | 'h265'; width: number; height: number; fps: number }

// The Annex B NAL units in a buffer (start codes 00 00 01 or 00 00 00 01).
function* nalUnits(b: Uint8Array): Generator<Uint8Array> {
  let start = -1
  for (let i = 0; i + 2 < b.length; i++) {
    if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) {
      if (start >= 0) {
        let end = i
        if (end > start && b[end - 1] === 0) end--
        yield b.subarray(start, end)
      }
      start = i + 3
      i += 2
    }
  }
  if (start >= 0 && start < b.length) yield b.subarray(start)
}

const hex2 = (n: number) => n.toString(16).padStart(2, '0')

// "avc1.PPCCLL" from the stream's sequence parameter set.
export function h264CodecString(config: Uint8Array): string | null {
  for (const nal of nalUnits(config)) {
    if ((nal[0] & 0x1f) === 7 && nal.length >= 4) return `avc1.${hex2(nal[1])}${hex2(nal[2])}${hex2(nal[3])}`
  }
  return null
}

export interface PreviewHandle {
  close: () => void
  fetchClip: (id: string) => Promise<Blob>
}

// The panel's plain words when the picture can't be shown; the details go to the app's log (sent over
// the socket: src/main/phoneCam.ts writes them as "[phone camera] preview: …").
export const CANT_SHOW = 'Can’t show the picture from this phone. Try another camera or quality.'
export const CANT_CONNECT = 'Can’t reach the camera’s picture on this PC.'
const NO_PICTURE_MS = 6000 // video arriving this long with no picture coming out counts as a failure
const CONNECT_TRIES = 3 // socket attempts (1.5 s apart) before saying it can't connect

const errText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e))

// opts.maxFps: draw at most this often (the Layout panel's preview: 60, or 30 while live; 0 pauses
// drawing). Leave it out to draw every picture.
export function openPreview(url: string, canvas: HTMLCanvasElement, onStats: (s: PreviewStats) => void, onProblem: (words: string) => void, opts: { noPictureMs?: number; maxFps?: () => number } = {}): PreviewHandle {
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true })
  const noPictureMs = opts.noPictureMs ?? NO_PICTURE_MS
  const gate = opts.maxFps ? frameGate(opts.maxFps) : null
  let ws: WebSocket | null = null
  let closed = false
  let decoder: VideoDecoder | null = null
  let config: Uint8Array | null = null
  let codec: string | null = null
  let needKey = true
  let pending: VideoFrame | null = null
  let raf = 0
  const stats: PreviewStats = { decoded: 0, dropped: 0, late: 0, width: 0, height: 0, hardware: null }
  let clip: { parts: BlobPart[]; done: (b: Blob) => void; fail: (e: Error) => void } | null = null
  let retry: ReturnType<typeof setTimeout> | null = null
  // This stream can't be shown (until the next stream: another camera, frame rate or quality).
  let failed = false
  let shown = '' // the plain words on screen now
  let errorsInRow = 0 // decoder errors since the last picture
  let packetsWaiting = 0 // video packets since the last picture
  let waitingSince = 0
  let misses = 0 // socket attempts that never opened

  const say = (words: string) => {
    if (words === shown) return
    shown = words
    onProblem(words)
  }
  // Details for the app's log (and the window's console).
  const tell = (details: string) => {
    console.warn(`[phone camera preview] ${details}`)
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ problem: details }))
  }
  const fail = (details: string) => {
    if (failed) return
    failed = true
    tell(details)
    say(CANT_SHOW)
    resetDecoder()
  }

  // Draw at most once a screen refresh; a newer picture replaces one not drawn yet.
  const draw = (now: number) => {
    raf = 0
    if (gate && pending && !gate(now)) {
      raf = requestAnimationFrame(draw) // not yet: the newest picture waits for its turn
      return
    }
    const f = pending
    pending = null
    if (!f || !ctx) {
      f?.close()
      return
    }
    if (canvas.width !== f.displayWidth || canvas.height !== f.displayHeight) {
      canvas.width = f.displayWidth
      canvas.height = f.displayHeight
    }
    ctx.drawImage(f, 0, 0)
    f.close()
  }
  const show = (f: VideoFrame) => {
    if (pending) {
      pending.close()
      stats.dropped++
    }
    pending = f
    stats.decoded++
    stats.width = f.displayWidth
    stats.height = f.displayHeight
    errorsInRow = 0
    packetsWaiting = 0
    if (shown) say('')
    if (!raf) raf = requestAnimationFrame(draw)
  }

  // Ask the phone for a whole picture now (instead of waiting for the next one, up to 2 s away).
  let askedAt = 0
  const askKey = () => {
    if (Date.now() - askedAt < 1000 || !ws || ws.readyState !== WebSocket.OPEN) return
    askedAt = Date.now()
    ws.send(JSON.stringify({ key: true }))
  }

  const resetDecoder = () => {
    try {
      decoder?.close()
    } catch {
      // Already closed.
    }
    decoder = null
    needKey = true
  }

  const configure = (cfg: Uint8Array): boolean => {
    if (typeof VideoDecoder === 'undefined') {
      fail('this window has no WebCodecs VideoDecoder')
      return false
    }
    codec = h264CodecString(cfg)
    if (!codec) {
      fail(`the stream's set-up (${cfg.length} bytes) has no H.264 sequence parameter set`)
      return false
    }
    const name = codec
    resetDecoder()
    // No description: the packets stay in Annex B form, as the phone made them.
    // The browser picks the graphics card when it has one (WebView2 does), else its own decoder.
    const conf: VideoDecoderConfig = { codec: name, optimizeForLatency: true, hardwareAcceleration: 'no-preference' }
    const d: VideoDecoder = new VideoDecoder({
      output: show,
      error: (e) => {
        if (decoder !== d) return // an older decoder, already replaced
        errorsInRow++
        if (e.name === 'NotSupportedError' || errorsInRow >= 3) return fail(`decoder ${errText(e)} (${name}, ${errorsInRow} error(s) since the last picture)`)
        tell(`decoder ${errText(e)} (${name}); waiting for the next whole picture`)
        resetDecoder()
        askKey()
      }
    })
    decoder = d
    try {
      d.configure(conf)
    } catch (e) {
      fail(`the decoder refused ${name}: ${errText(e)}`)
      return false
    }
    VideoDecoder.isConfigSupported(conf).then(
      (r) => {
        if (!r.supported && decoder === d) fail(`${name} isn’t supported by this window’s decoder`)
      },
      () => undefined
    )
    return true
  }

  const onPacket = (flags: number, ts: number, data: Uint8Array) => {
    if (failed) return
    if (flags & 1) {
      config = data.slice()
      configure(config)
      return
    }
    if (!packetsWaiting++) waitingSince = Date.now()
    if (!decoder || decoder.state !== 'configured') {
      if (config && !configure(config)) return
      if (!decoder) return
    }
    const key = (flags & 2) !== 0
    if (needKey && !key) {
      stats.late++
      askKey()
      return
    }
    // The first key frame carries the stream's set-up in front of it (WebCodecs' Annex B rule).
    let bytes = data
    if (needKey && config) {
      bytes = new Uint8Array(config.length + data.length)
      bytes.set(config, 0)
      bytes.set(data, config.length)
    }
    needKey = false
    // A decoder falling far behind (half a second) skips to a fresh key frame instead of lagging.
    if (decoder.decodeQueueSize > 30) {
      stats.late++
      needKey = true
      askKey()
      return
    }
    decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: ts, data: bytes }))
  }

  const onJpeg = (data: Uint8Array) => {
    const blob = new Blob([data as BlobPart], { type: 'image/jpeg' })
    createImageBitmap(blob).then(
      (bmp) => {
        if (!ctx || closed) return bmp.close()
        if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
          canvas.width = bmp.width
          canvas.height = bmp.height
        }
        ctx.drawImage(bmp, 0, 0)
        stats.decoded++
        stats.width = bmp.width
        stats.height = bmp.height
        bmp.close()
      },
      () => undefined
    )
  }

  const connect = () => {
    if (closed) return
    ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    ws.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return
      const b = new Uint8Array(ev.data)
      const type = b[0]
      if (type === 1) {
        try {
          const h = JSON.parse(new TextDecoder().decode(b.subarray(1))) as Header
          // A new stream (another camera, frame rate or quality): a fresh start.
          resetDecoder()
          config = null
          codec = null
          failed = false
          errorsInRow = 0
          packetsWaiting = 0
          if (h.codec !== 'h264') fail(`the phone sent ${String(h.codec)} video; this preview shows H.264 only`)
        } catch {
          // A broken header: wait for the next.
        }
      } else if (type === 2 && b.length > 10) {
        const flags = b[1]
        const ts = Number(new DataView(b.buffer, b.byteOffset + 2, 8).getBigUint64(0))
        onPacket(flags, ts, b.subarray(10))
      } else if (type === 3) onJpeg(b.subarray(1))
      else if (type === 4 && clip) clip.parts.push(b.slice(1))
      else if (type === 5 && clip) {
        const c = clip
        clip = null
        c.parts.length ? c.done(new Blob(c.parts, { type: 'video/mp4' })) : c.fail(new Error('The test video isn’t there any more.'))
      }
    }
    let opened = false
    ws.onopen = () => {
      opened = true
      misses = 0
      if (shown === CANT_CONNECT) say('')
    }
    ws.onclose = () => {
      ws = null
      // Turned away or nothing listening: say so after a few tries instead of waiting forever.
      if (!opened && ++misses >= CONNECT_TRIES && !closed) say(CANT_CONNECT)
      if (!closed) retry = setTimeout(connect, 1500)
    }
  }
  connect()
  const timer = setInterval(() => {
    onStats({ ...stats })
    // Video keeps arriving but no picture comes out of the decoder.
    if (!failed && packetsWaiting > 0 && Date.now() - waitingSince > noPictureMs) {
      fail(`no picture after ${Math.round((Date.now() - waitingSince) / 1000)} s: ${packetsWaiting} packets, codec ${codec ?? 'none yet'}, decoder ${decoder?.state ?? 'none'}, ${stats.late} skipped`)
    }
  }, 1000)

  return {
    close: () => {
      closed = true
      clearInterval(timer)
      if (retry) clearTimeout(retry)
      if (raf) cancelAnimationFrame(raf)
      pending?.close()
      pending = null
      resetDecoder()
      ws?.close()
    },
    fetchClip: (id: string) =>
      new Promise<Blob>((done, fail) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return fail(new Error('The camera connection isn’t open.'))
        clip = { parts: [], done, fail }
        ws.send(JSON.stringify({ clip: id }))
      })
  }
}

// One test video from the camera's preview socket, without showing a preview (Computer Setup's
// Test recording, LiveSetup.tsx): asks for the clip by its id and gathers its pieces (type 4) until
// the end mark (type 5); every other message on the socket (pictures for a preview) is left alone.
export function fetchTestClip(url: string, id: string, timeoutMs = 30_000): Promise<Blob> {
  return new Promise<Blob>((done, fail) => {
    const parts: BlobPart[] = []
    let settled = false
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    const end = (e: Error | null) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      try {
        ws.close()
      } catch {
        // Closed already.
      }
      if (e) fail(e)
      else done(new Blob(parts, { type: 'video/mp4' }))
    }
    const timer = window.setTimeout(() => end(new Error('The test video took too long to arrive.')), timeoutMs)
    ws.onopen = () => ws.send(JSON.stringify({ clip: id }))
    ws.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return
      const b = new Uint8Array(ev.data)
      if (b[0] === 4) parts.push(b.slice(1))
      else if (b[0] === 5) end(parts.length ? null : new Error('The test video isn’t there any more.'))
    }
    ws.onerror = () => end(new Error(CANT_CONNECT))
    ws.onclose = () => end(parts.length ? null : new Error(CANT_CONNECT))
  })
}
