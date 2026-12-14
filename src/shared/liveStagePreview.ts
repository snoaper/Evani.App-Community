// The Layout panel's moving preview (LiveLayoutPanel.tsx): the stream's picture in small, drawn from
// the same parts the stream uses. The shared screen comes from a small live feed of the same
// capture (src/main/liveStageFeedCore.ts), placed and tilted with the stream's own geometry
// (liveLayout.ts layoutPixels, tiltPlan). The camera spot shows the camera's own decoded video
// (phoneCamPreview.ts), fitted as the stream fits it. The banner is the real banner page.
// Pure: no Electron, no React (tests/liveStagePreview.test.mjs).

// How smooth the preview is: 60 frames a second while setting up, 30 while a stream is going out
// (so the encoder keeps the machine), and nothing at all while the tab is hidden or minimised.
export const STAGE_FPS_IDLE = 60
export const STAGE_FPS_LIVE = 30

export const isStreamingPhase = (phase: string | null | undefined): boolean => phase === 'live' || phase === 'starting' || phase === 'stopping'

export function stageFps(o: { streaming: boolean; tabVisible: boolean; pageVisible: boolean }): number {
  if (!o.tabVisible || !o.pageVisible) return 0
  return o.streaming ? STAGE_FPS_LIVE : STAGE_FPS_IDLE
}

// The screen feed's picture size: the screen's shape inside 1280 x 720 in the Layout box, 1920 x 1080
// (the stream's own size) in the bigger view. 640 x 360 and 1280 x 720 were too small: shown in a
// wide window's box they were stretched 2-4 times and small text was unreadable (2026-11-15).
export function stageFeedSize(aspect: number, big: boolean): { width: number; height: number } {
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9
  const boxW = big ? 1920 : 1280
  const boxH = big ? 1080 : 720
  let w = boxW
  let h = w / a
  if (h > boxH) {
    h = boxH
    w = h * a
  }
  const even = (n: number) => Math.max(16, Math.round(n / 2) * 2)
  return { width: even(w), height: even(h) }
}

// Draw at most `fps` times a second on average. 0: never. Pictures don't come evenly (the capture
// and the decoder each add a few ms either way), so a fixed shortest gap between draws threw good
// pictures away (the window drew ~26 of 30 a second): instead each moment earns a share of a draw,
// up to one and a half, so a late picture lets the next one in a little early while the rate over
// any second stays at `fps` (one early tick of the screen's refresh is allowed: it isn't an exact multiple).
export function frameGate(fps: () => number) {
  let credit = 1
  let last: number | null = null
  return (now: number): boolean => {
    const f = fps()
    if (!(f > 0)) {
      last = null
      credit = 1
      return false
    }
    if (last !== null) credit = Math.min(1.5, credit + (Math.max(0, now - last) * f) / 1000)
    last = now
    if (credit < 0.88) return false
    credit -= 1
    return true
  }
}

// ---- The screen feed's pictures: ffmpeg's multipart JPEG ("mpjpeg") cut into whole pictures ----
//
// "--ffmpeg\r\nContent-type: image/jpeg\r\nContent-length: N\r\n\r\n<N bytes>" over and over.
export function createMjpegSplitter(onJpeg: (jpeg: Uint8Array) => void, maxBytes = 8 << 20) {
  let buf = new Uint8Array(0)
  const dec = new TextDecoder('latin1')
  const findHeadEnd = (b: Uint8Array): number => {
    for (let i = 0; i + 3 < b.length; i++) if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i
    return -1
  }
  return (chunk: Uint8Array): void => {
    const next = new Uint8Array(buf.length + chunk.length)
    next.set(buf, 0)
    next.set(chunk, buf.length)
    buf = next
    for (;;) {
      const headEnd = findHeadEnd(buf)
      if (headEnd < 0) break
      const len = Number(/Content-length:\s*(\d+)/i.exec(dec.decode(buf.subarray(0, headEnd)))?.[1])
      if (!Number.isFinite(len) || len <= 0 || len > maxBytes) {
        buf = buf.subarray(headEnd + 4)
        continue
      }
      if (buf.length < headEnd + 4 + len) break
      onJpeg(buf.slice(headEnd + 4, headEnd + 4 + len))
      buf = buf.subarray(headEnd + 4 + len)
    }
    if (buf.length > maxBytes) buf = new Uint8Array(0)
  }
}
