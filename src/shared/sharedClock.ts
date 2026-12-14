// One clock for every live time on screen (the Threads rows' elapsed times): ONE interval,
// however many rows show a time, running only while something listens and the window is shown.
// Each listener re-draws only its own small label, never the whole list (renderer/src/liveClock.tsx).
// Plain logic with its timer passed in (tests/threadRowModel.test.mjs).

export interface ClockDeps {
  now(): number
  every(ms: number, fn: () => void): unknown // returns a handle for stop
  stop(handle: unknown): void
  hidden?(): boolean // the window is hidden or minimised: no ticks (it catches up when shown)
}

export function createSharedClock(d: ClockDeps, ms = 1000) {
  const listeners = new Set<() => void>()
  let handle: unknown = null
  let current = d.now()
  const tick = () => {
    if (d.hidden?.()) return
    current = d.now()
    for (const fn of [...listeners]) fn()
  }
  return {
    subscribe(fn: () => void): () => void {
      listeners.add(fn)
      if (handle === null) {
        current = d.now()
        handle = d.every(ms, tick)
      }
      return () => {
        listeners.delete(fn)
        if (!listeners.size && handle !== null) {
          d.stop(handle)
          handle = null
        }
      }
    },
    now: () => current,
    tick, // also on "shown again"
    running: () => handle !== null,
    listeners: () => listeners.size
  }
}
