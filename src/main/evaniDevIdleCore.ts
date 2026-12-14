// The Evani.dev engine runs only while someone needs it (Chris, 2026-10-21: "it should only run when
// i tell it too or a worker needs it, else its using computer resources unnecessarily").
//
//   - Nothing starts it by itself: not opening a project (the old auto-open of Evani.Dev game
//     projects is gone), not Evani.App starting. It starts when you open the Evani.dev tab, or when a
//     worker asks for it (evani_dev_tab_status with start: true, evaniDevStatusCore.ts).
//   - While the tab is on screen it never stops.
//   - Once nobody uses it (the tab left the screen, no worker lease, no live change seen) for
//     IDLE_STOP_MS, evaniDev.ts puts it away: the page goes blank and the live server Evani.App
//     started stops (its own process tree, by PID; a server someone else started is left alone).
//     The next caller starts it again on demand, so nothing that needs it breaks.
//
// No Electron here (tests/evaniDevIdle.test.mjs drives it with a fake clock).

export const IDLE_STOP_MS = 10 * 60_000 // unused this long after the tab left the screen: stop
export const WORKER_LEASE_MS = 15 * 60_000 // a worker's start (or look) keeps it at least this long

// How long until it stops by itself (ms, 0 = now), or null: not running, or the tab is on screen.
export function idleDue(o: { running: boolean; onScreen: boolean; lastUse: number; leaseUntil: number; idleMs: number; now: number }): number | null {
  if (!o.running || o.onScreen) return null
  return Math.max(0, Math.max(o.lastUse + o.idleMs, o.leaseUntil) - o.now)
}

export interface IdleStop {
  running(on: boolean): void // the engine (Evani.App's page or live server) is up or starting
  onScreen(on: boolean): void // the Evani.dev tab is on screen: it never stops then
  use(): void // someone used it (a live change, a message from the strip, a worker's look)
  lease(ms?: number): void // a worker needs it: keep it at least this long from now
  readonly due: number | null
  readonly isRunning: boolean
  dispose(): void
}

export function createIdleStop(d: {
  onIdle: () => void
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  idleMs?: number
  leaseMs?: number
}): IdleStop {
  const idleMs = d.idleMs ?? IDLE_STOP_MS
  const leaseMs = d.leaseMs ?? WORKER_LEASE_MS
  let running = false
  let onScreen = false
  let lastUse = 0
  let leaseUntil = 0
  let timer: unknown = null
  const due = () => idleDue({ running, onScreen, lastUse, leaseUntil, idleMs, now: d.now() })
  const arm = () => {
    if (timer !== null) d.clearTimer(timer)
    timer = null
    const ms = due()
    if (ms === null) return
    timer = d.setTimer(fire, Math.max(ms, 1000))
  }
  const fire = () => {
    timer = null
    const ms = due()
    if (ms === null) return
    if (ms > 0) return arm() // used again meanwhile
    running = false
    d.onIdle()
  }
  return {
    running(on) {
      if (on === running) return
      running = on
      if (on) lastUse = d.now() // a fresh start counts as a use
      arm()
    },
    onScreen(on) {
      if (on === onScreen) return
      onScreen = on
      lastUse = d.now() // the idle time starts when the tab leaves the screen
      arm()
    },
    use() {
      lastUse = d.now()
      if (running) arm()
    },
    lease(ms = leaseMs) {
      leaseUntil = Math.max(leaseUntil, d.now() + ms)
      lastUse = d.now()
      if (running) arm()
    },
    get due() {
      return due()
    },
    get isRunning() {
      return running
    },
    dispose() {
      if (timer !== null) d.clearTimer(timer)
      timer = null
    }
  }
}
