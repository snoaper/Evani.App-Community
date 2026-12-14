// A test instance (VIBEDECK_HEADLESS=1 or --smoke-test) ends by itself when
// whatever started it has gone, and after a time limit. A check script that is
// killed hard (a tool's time limit, a stop button, a crash) never gets to run
// its own clean-up, and its hidden Evani.App would otherwise run on unseen.
//
//   VIBEDECK_PARENT_PID       whose going ends it (default: the process that started it;
//                             0 = none, for an instance started to outlive its starter,
//                             such as the updater's)
//   VIBEDECK_HEADLESS_MAX_MS  the longest it may run (default 60 minutes; 0 = no limit)
//
// Also: how often the main process may show a blocking error box (each one
// stops the main process until it's clicked, so a burst of errors can't pile
// them up).
// No Electron here, so tests run it in Node (tests/headlessGuard.test.mjs).

export const HEADLESS_MAX_MS = 60 * 60_000
export const PARENT_CHECK_MS = 2000
export const ERROR_BOX_GAP_MS = 60_000

const pidOf = (v: unknown): number | null => {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : null
}

export function headlessParentPid(env: Record<string, string | undefined>, ppid: number | undefined): number | null {
  const set = env.VIBEDECK_PARENT_PID?.trim()
  if (set === '0') return null
  return pidOf(set) ?? pidOf(ppid)
}

export function headlessMaxMs(env: Record<string, string | undefined>): number {
  const raw = env.VIBEDECK_HEADLESS_MAX_MS
  if (raw === undefined || raw.trim() === '') return HEADLESS_MAX_MS
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : HEADLESS_MAX_MS
}

// Whether `pid` still runs (signal 0 only asks; it never stops anything).
export function processAlive(pid: number, kill: (pid: number, signal: 0) => void = (p, s) => void process.kill(p, s)): boolean {
  try {
    kill(pid, 0)
    return true
  } catch (e) {
    // EPERM: it runs, as someone else.
    return (e as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

// Whether an error box may be shown now (one a minute at most; the rest are only logged).
export function errorBoxAllowed(lastShownAt: number | null, now: number, gapMs = ERROR_BOX_GAP_MS): boolean {
  return lastShownAt === null || now - lastShownAt >= gapMs
}
