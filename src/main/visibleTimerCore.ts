// A repeating job that only runs while the window can be seen. Hidden or
// minimised, it stops (nobody is looking at what it works out); the moment the
// window is shown again it runs once straight away, so what the window shows is
// fresh, and then carries on at its usual pace. No Electron imports: tests load it.

export interface VisibleTimer {
  setVisible(visible: boolean): void
  readonly running: boolean
  stop(): void
}

export function createVisibleTimer(
  everyMs: number,
  run: () => void,
  timers: {
    setInterval: (fn: () => void, ms: number) => unknown
    clearInterval: (handle: unknown) => void
  } = {
    setInterval: (fn, ms) => {
      const t = setInterval(fn, ms)
      t.unref?.()
      return t
    },
    clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout)
  }
): VisibleTimer {
  let handle: unknown = null
  const stop = () => {
    if (handle != null) timers.clearInterval(handle)
    handle = null
  }
  return {
    setVisible(visible) {
      if (!visible) return stop()
      if (handle != null) return // already running: a second "shown" changes nothing
      run()
      handle = timers.setInterval(run, everyMs)
    },
    get running() {
      return handle != null
    },
    stop
  }
}
