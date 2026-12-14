// Long jobs in the window (a Motion export) keep the main page at full speed while the window is
// minimised or covered, and only while they run: counted holds. Background throttling is off while
// any hold is open and back on when the last one ends, so an idle hidden window stays
// power-friendly. The window side is Electron's webContents.setBackgroundThrottling; in the Rust
// shell, window.cjs sends it on to keep_running.rs (rust-shell/shell/src), which keeps the page's
// processes out of Windows' Efficiency mode (or, on a Mac, out of App Nap). Electron-free.

export interface KeepRunning {
  // Opens a hold; the function it returns closes it (a second call does nothing).
  hold(reason: string): () => void
  // The open holds' reasons, oldest first.
  holders(): string[]
}

export function createKeepRunning(apply: (keep: boolean) => void, log: (line: string) => void = () => {}): KeepRunning {
  const open = new Map<number, string>()
  let next = 0
  let applied = false
  const sync = () => {
    const want = open.size > 0
    if (want === applied) return
    applied = want
    try {
      apply(want)
      log(want ? `keep running: on (${[...open.values()].join(', ')})` : 'keep running: off')
    } catch (e) {
      // A window that's gone has nothing to keep running; the next hold tries again.
      applied = false
      log(`keep running: couldn't ${want ? 'start' : 'stop'}: ${(e as Error)?.message ?? e}`)
    }
  }
  return {
    hold(reason) {
      const id = ++next
      open.set(id, reason)
      sync()
      return () => {
        if (!open.delete(id)) return
        sync()
      }
    },
    holders: () => [...open.values()]
  }
}
