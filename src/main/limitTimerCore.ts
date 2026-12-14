// A time limit on a program Evani.App runs that this process's own freeze can't trip by itself.
//
// Why: when this process is held up past a limit (a starved CPU, a long synchronous step), its timers run first when it
// wakes, before it reads that the program already ended. A git that answered in 40 ms was then reported "timed out" (code
// 124), and `codex --version`, run through execFile's own timeout, came back with its output thrown away: the version read
// as unknown, so a Codex worker was refused with "update Codex" on a busy PC (the conformance smoke and CEO-mode S5 went
// red in loaded gates the same way, 8 Dec 2026; .evani/tmp/load-flakes/frozen-*-probe.mjs).
//
// How: a limit that fires on time acts at once. One that fires more than LATE_MS after it was due (this process wasn't
// running) first gives what ended meanwhile SETTLE_MS to be read, then acts; a program that really hangs is still ended,
// SETTLE_MS later. Electron-free (tests/limitTimer.test.mjs).

export const LATE_MS = 1_000
export const SETTLE_MS = 500

/** Calls onLimit `ms` from now (see above). Returns a clear(). The timer never keeps the process alive. */
export function limitTimer(ms: number, onLimit: () => void, { lateMs = LATE_MS, settleMs = SETTLE_MS, now = Date.now } = {}): () => void {
  const due = now() + ms
  let t: ReturnType<typeof setTimeout>
  const arm = (wait: number, fn: () => void) => {
    t = setTimeout(fn, wait)
    t.unref?.()
  }
  arm(ms, () => {
    if (now() - due > lateMs) arm(settleMs, onLimit)
    else onLimit()
  })
  return () => clearTimeout(t)
}
