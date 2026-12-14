// Unhide a project's hidden test browser (src/main/reveal.ts, revealCore.ts):
// a test browser another project's script started out of sight gets an
// "Unhide browser" button in the PC button's list and in the Browser tab's
// header. What it does depends on how the browser is hidden:
//
//   window  it has a real window that is hidden or off every screen: Unhide
//           shows that window on your main screen without taking focus; Hide
//           puts it back exactly where and how it was
//   live    it has no window at all (headless) but a debugging port: Unhide
//           opens a watch-only live view of its page in a watch panel; Hide
//           (or closing the panel) stops it
//   none    headless with no port (Playwright's usual pipe): nothing can be
//           shown, so Unhide asks whoever runs it to run it visible
//           (src/shared/unhideAsk.ts); greyed out only when nobody can be asked
//
// Shared by the main process and the window (types and words, no Electron).

export type RevealHow = 'window' | 'live' | 'none'

export interface RevealInfo {
  pid: number
  how: RevealHow
  shown: boolean // its window is out now, or its live view is open
  label: string // "Test browser (Chrome)"
  message: string // what the button does, or why it can't
}

export type RevealResult = { ok: true } | { ok: false; message: string }

// A frame of a live view (a JPEG, base64), that it's waiting for the test to
// open a page (its page closed, the browser still runs), or that it ended.
export interface RevealFrame {
  pid: number
  data?: string
  title?: string
  waiting?: boolean
  bad?: boolean // a frame came that isn't a picture (it's never shown)
  ended?: boolean
}

export const REVEAL_WORDS = {
  unhide: 'Unhide browser',
  hide: 'Hide browser',
  windowTip: 'Show this test browser on your screen while its test keeps running. It won’t take focus, and nothing is clicked or typed into it.',
  liveTip: 'This browser has no window, so this opens a watch-only live view of its page. The test keeps running and nothing is clicked or typed into it.',
  hideTip: 'Hide it again, back exactly where it was',
  hideLiveTip: 'Stop the live view (the test keeps running)',
  noWindow: 'This browser runs with no window at all, so Unhide asks whoever is running it to run it visible.',
  noWindowTip: 'This browser has no window at all. This asks whoever is running it to run it again with a visible window, so you can watch.',
  noWindowNow: "This browser runs with no window at all, so there's nothing to show.",
  gone: 'That browser has closed.',
  notAllowed: 'Evani.App only shows test browsers its projects started.',
  failed: "Couldn't show it.",
  waitingFrame: 'Waiting for the first picture…',
  waitingPage: 'Waiting for the test to open a page…',
  cantShow: 'This browser can’t be shown right now.'
}

// A live frame the window may show: base64 that starts like a JPEG ("/9j/" is
// FF D8 FF) and is a sensible size. Anything else is never put in a picture.
export const MAX_FRAME_CHARS = 16_000_000
export function isJpegBase64(data: unknown): data is string {
  return (
    typeof data === 'string' &&
    data.length >= 100 &&
    data.length <= MAX_FRAME_CHARS &&
    data.startsWith('/9j/') &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(data.slice(-64))
  )
}

// How big a live view's pictures should be: about what the panel shows, in real
// screen pixels (its size times the screen's pixel ratio), so they stay sharp
// without being needlessly big. Rounded up to a step so sizing the panel doesn't
// restart the view at every pixel, and kept between a floor and a ceiling.
export const LIVE_BOX_MIN = { width: 320, height: 200 }
export const LIVE_BOX_MAX = { width: 1920, height: 1200 }
const LIVE_BOX_STEP = 64
export interface LiveBox {
  width: number
  height: number
}
export function liveFrameBox(panelWidth: unknown, panelHeight: unknown, ratio: unknown): LiveBox | null {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const w = num(panelWidth)
  const h = num(panelHeight)
  if (w < 1 || h < 1) return null
  const dpr = Math.min(3, Math.max(1, num(ratio) || 1))
  const fit = (px: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.ceil((px * dpr) / LIVE_BOX_STEP) * LIVE_BOX_STEP))
  return { width: fit(w, LIVE_BOX_MIN.width, LIVE_BOX_MAX.width), height: fit(h, LIVE_BOX_MIN.height, LIVE_BOX_MAX.height) }
}
// A size from the window, checked again in the main process (anything else: not a size).
export function sanitizeLiveBox(v: unknown): LiveBox | null {
  const b = v as Partial<LiveBox> | null
  const w = Number(b?.width)
  const h = Number(b?.height)
  if (!Number.isFinite(w) || !Number.isFinite(h)) return null
  const c = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)))
  return { width: c(w, LIVE_BOX_MIN.width, LIVE_BOX_MAX.width), height: c(h, LIVE_BOX_MIN.height, LIVE_BOX_MAX.height) }
}

// What the live view says instead of a picture (never a broken picture): when
// its pictures can't be shown, while the test has no page open, or before the
// first good picture. Empty while a picture is showing.
export function liveNote(s: { hasFrame: boolean; bad: boolean; waitingPage: boolean }): string {
  if (s.hasFrame && !s.waitingPage) return ''
  if (s.bad) return REVEAL_WORDS.cantShow
  return s.waitingPage ? REVEAL_WORDS.waitingPage : REVEAL_WORDS.waitingFrame
}
