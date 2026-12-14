// Evani Remote's phone page (docs/remote.md): eight full-screen panes you swipe
// between, left and right, like a phone's own pager. The pure rules, so they can
// be tested without a phone: which panes, which way a swipe goes, where it
// settles (by distance and speed), the rubber band at the ends, which panes are
// drawn, and the pane remembered between visits. RemoteApp.tsx does the touch.

export const REMOTE_PANES = [
  { id: 'projects', label: 'Projects' },
  { id: 'chat', label: 'Chat' },
  { id: 'threads', label: 'Threads' },
  { id: 'mail', label: 'Evani.Mail' },
  { id: 'evani', label: 'Evani.app' },
  { id: 'nextsteps', label: 'Next steps' },
  { id: 'deck', label: 'Stream deck' }, // Evani.Live's buttons (docs/phone-stream-deck.md)
  { id: 'cleanup', label: 'Clean Up' } // the PC's Disk Clean Up, started from the phone (src/shared/phoneCleanup.ts)
] as const

export type PaneId = (typeof REMOTE_PANES)[number]['id']

export const PANE_COUNT: number = REMOTE_PANES.length
export const DEFAULT_PANE: PaneId = 'chat'

export const SWIPE = Object.freeze({
  lockPx: 8, // the finger moves this far before the page decides: sideways (pager) or up and down (scroll)
  axisRatio: 1.2, // sideways only when clearly more sideways than up and down
  flingSpeed: 0.35, // px per ms: a flick this fast turns the page, however short
  distanceShare: 0.35, // or a drag past this share of the screen's width
  edgeResist: 0.3, // past the first or last pane the page follows the finger this much
  edgeMaxShare: 0.22, // and at most this share of the width
  velocityWindowMs: 100 // the speed is measured over the finger's last this-many ms
})

export const paneIndex = (id: unknown): number => REMOTE_PANES.findIndex((p) => p.id === id)
export const clampIndex = (i: number, count = PANE_COUNT): number => (Number.isFinite(i) ? Math.min(count - 1, Math.max(0, Math.round(i))) : 0)
export const paneAt = (i: number): PaneId => REMOTE_PANES[clampIndex(i)].id

// The pane remembered from last time (sessionStorage), else Chat.
export function savedPane(raw: unknown): number {
  const i = paneIndex(raw)
  return i >= 0 ? i : paneIndex(DEFAULT_PANE)
}

// Which way the finger is going, once it has moved far enough to tell: 'x' the
// pager takes it, 'y' the pane scrolls and the pager leaves it alone.
export function swipeAxis(dx: number, dy: number, lockPx = SWIPE.lockPx): 'x' | 'y' | null {
  const ax = Math.abs(dx)
  const ay = Math.abs(dy)
  if (Math.max(ax, ay) < lockPx) return null
  return ax > ay * SWIPE.axisRatio ? 'x' : 'y'
}

// Where the page is drawn while the finger drags: 1:1 in the middle, a rubber
// band past the first and last panes.
export function dragOffset(dx: number, index: number, width: number, count = PANE_COUNT): number {
  const pastStart = index <= 0 && dx > 0
  const pastEnd = index >= count - 1 && dx < 0
  if (!pastStart && !pastEnd) return dx
  const max = Math.max(0, width) * SWIPE.edgeMaxShare
  const pulled = Math.min(Math.abs(dx) * SWIPE.edgeResist, max)
  return Math.sign(dx) * pulled
}

export interface TouchSample {
  t: number // ms
  x: number // px
}

// The finger's speed (px per ms; negative: moving left) over its last moments.
export function velocityOf(samples: TouchSample[], windowMs = SWIPE.velocityWindowMs): number {
  if (samples.length < 2) return 0
  const last = samples[samples.length - 1]
  let first = samples[samples.length - 2]
  for (let i = samples.length - 2; i >= 0; i--) {
    if (last.t - samples[i].t > windowMs) break
    first = samples[i]
  }
  const dt = last.t - first.t
  return dt > 0 ? (last.x - first.x) / dt : 0
}

export interface SettleInput {
  index: number // the pane the swipe started on
  dx: number // how far the finger went (px; negative: to the left, towards the next pane)
  vx: number // its speed as it let go (px per ms)
  width: number // the screen's width (px)
  count?: number
}

// Where the page settles when the finger lets go: one pane at most. A quick
// flick turns it; so does a slow drag past about a third of the width; anything
// else springs back. A flick against the drag (changed its mind) stays put.
export function settlePane({ index, dx, vx, width, count = PANE_COUNT }: SettleInput): number {
  const from = clampIndex(index, count)
  let step = 0
  if (Math.abs(vx) >= SWIPE.flingSpeed) {
    if (dx === 0 || Math.sign(vx) === Math.sign(dx)) step = vx < 0 ? 1 : -1
  } else if (width > 0 && Math.abs(dx) >= width * SWIPE.distanceShare) step = dx < 0 ? 1 : -1
  return clampIndex(from + step, count)
}

// How long the page takes to settle: faster after a quick flick, never jarring.
export function settleMs(remainingPx: number, vx: number): number {
  const speed = Math.max(Math.abs(vx), 1.1)
  return Math.round(Math.min(380, Math.max(160, Math.abs(remainingPx) / speed)))
}

// Draw a pane once it has been visited, or when it's next to the one shown (so a
// swipe never lands on a blank screen); the others wait until they're needed.
export function shouldMount(i: number, current: number, visited: ReadonlySet<number>): boolean {
  return visited.has(i) || Math.abs(i - current) <= 1
}
