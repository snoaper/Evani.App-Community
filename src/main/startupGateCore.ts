// The start-up gate: nothing that launches an AI session (the orchestrator and web
// chats, resuming paused work, scheduled jobs, the queue, ...) starts until the
// gate is open. At launch it checks, in parallel with the other start-up work,
// whether an update is ready:
//
//   - no update, or the check is slow or fails (STARTUP_CHECK_TIMEOUT_MS): the gate opens at once;
//   - an update: it shows a small "Update now" notice for STARTUP_NOTICE_MS.
//     Clicking it starts the same flow as Restart & update (the gate stays shut, so no
//     session starts); not clicking opens the gate when the time is up.
//
// So the most this ever adds to a launch is the check's timeout plus the notice's 5 seconds.
// It happens once per launch. Test instances, side-by-side copies and a start the
// updater is checking never arm it (health.ts), so they never show it or update.
//
// Electron-free, with the clock passed in, so tests drive it with a fake one
// (tests/startupGate.test.mjs).

import { STARTUP_CHECK_TIMEOUT_MS, STARTUP_NOTICE_MS, type StartupNoticeEnd } from '../shared/startupNotice'

export type GateState = 'open' | 'armed' | 'checking' | 'notice' | 'updating'

export interface GateClock {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  now(): number
}

export interface GateDeps {
  // Is an update ready? Slow, rejected or false all mean "carry on".
  check(): Promise<boolean>
  // Put the notice on screen; false: it can't be shown (no window), so don't wait.
  show(notice: { remainingMs: number; totalMs: number }): boolean
  // The notice is over: 'clicked' (the update is starting), 'timeout' (not clicked), or
  // 'failed' (the update didn't start, so start-up goes on).
  hide(why: StartupNoticeEnd): void
  // Begin the update (pauses safely, builds, installs, reopens). Rejects if it can't start.
  startUpdate(): Promise<void>
  log?(line: string): void
  checkTimeoutMs?: number
  noticeMs?: number
}

// A start that was armed but never began (something failed early) must not hold the app up for good.
const ARMED_FAILSAFE_MS = 15_000
// The update was started but this Evani.App is still here: it didn't take; carry on.
const UPDATING_FALLBACK_MS = 45_000

export function createStartupGate(clock: GateClock) {
  let state: GateState = 'open'
  const waiting: (() => void)[] = []
  let timer: unknown = null
  let deps: GateDeps | null = null
  let endsAt = 0
  let totalMs = 0

  const log = (line: string) => {
    try {
      deps?.log?.(line)
    } catch {
      // Logging never stops start-up.
    }
  }
  const clear = () => {
    if (timer !== null) clock.clearTimeout(timer)
    timer = null
  }

  function open(why: string): void {
    if (state === 'open') return
    clear()
    state = 'open'
    log(`[startup] Gate open (${why}).`)
    for (const fn of waiting.splice(0)) {
      try {
        fn()
      } catch (e) {
        console.error(`[startup] a start-up step failed: ${(e as Error).message}`)
      }
    }
  }

  // Shut the gate. Called once, first thing (health.ts), only for a real launch.
  function arm(): void {
    if (state !== 'open') return
    state = 'armed'
    timer = clock.setTimeout(() => {
      if (state === 'armed') open('the check never began')
    }, ARMED_FAILSAFE_MS)
    ;(timer as { unref?: () => void } | null)?.unref?.()
  }

  // Start the check (in parallel with everything else starting up).
  function begin(d: GateDeps): void {
    if (state !== 'armed') return
    clear()
    deps = d
    state = 'checking'
    const timeoutMs = d.checkTimeoutMs ?? STARTUP_CHECK_TIMEOUT_MS
    let decided = false
    const decide = (available: boolean, why: string) => {
      if (decided || state !== 'checking') return
      decided = true
      clear()
      if (!available) return open(why)
      totalMs = d.noticeMs ?? STARTUP_NOTICE_MS
      endsAt = clock.now() + totalMs
      state = 'notice'
      let shown = false
      try {
        shown = d.show({ remainingMs: totalMs, totalMs })
      } catch (e) {
        log(`[startup] Couldn't show the update notice: ${(e as Error).message}`)
      }
      if (!shown) return open('no notice to show')
      log('[startup] An update is ready: showing "Update now" before any session starts.')
      timer = clock.setTimeout(() => {
        if (state !== 'notice') return
        timer = null
        d.hide('timeout')
        open('the notice timed out')
      }, totalMs)
    }
    timer = clock.setTimeout(() => decide(false, 'the update check timed out'), timeoutMs)
    ;(timer as { unref?: () => void } | null)?.unref?.()
    let checking: Promise<boolean>
    try {
      checking = d.check()
    } catch (e) {
      checking = Promise.reject(e)
    }
    checking.then(
      (available) => decide(!!available, 'no update'),
      (e) => decide(false, `the update check failed: ${(e as Error)?.message ?? e}`)
    )
  }

  // "Update now" was clicked. Returns whether the update was started.
  async function click(): Promise<boolean> {
    if (state !== 'notice' || !deps) return false
    const d = deps
    clear()
    state = 'updating'
    d.hide('clicked')
    log('[startup] "Update now" clicked: starting the update; no session starts.')
    try {
      await d.startUpdate()
    } catch (e) {
      log(`[startup] The update couldn't start (${(e as Error).message}); carrying on.`)
      d.hide('failed')
      open('the update could not start')
      return false
    }
    timer = clock.setTimeout(() => {
      if (state !== 'updating') return
      d.hide('failed')
      open('the update did not take over')
    }, UPDATING_FALLBACK_MS)
    ;(timer as { unref?: () => void } | null)?.unref?.()
    return true
  }

  // Run `fn` once the gate is open (now, if it already is).
  function whenOpen(fn: () => void): void {
    if (state === 'open') fn()
    else waiting.push(fn)
  }

  return {
    arm,
    begin,
    click,
    whenOpen,
    isOpen: () => state === 'open',
    state: () => state,
    // The notice as it stands (null when it isn't up): for a window that opens while it is.
    notice: () => (state === 'notice' ? { remainingMs: Math.max(0, endsAt - clock.now()), totalMs } : null)
  }
}

export type StartupGate = ReturnType<typeof createStartupGate>

const realClock: GateClock = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout), now: () => Date.now() }

// The one gate of this launch. Open until health.ts arms it.
export const startupGate: StartupGate = createStartupGate(realClock)
