// The window's half of the lag watch (src/main/lagWatch.ts): frames that kept
// the window from answering for more than STALL_MS are reported to main, which
// writes them to the health log. Nothing is ever shown. Reports are grouped:
// at most one every REPORT_GAP_MS, with the longest frame and the scripts that
// took the time (from the browser's long-animation-frame timing, where it has
// it; long tasks otherwise).

import { WARNING_LAG_MS } from '../../shared/lagSeverity'

const SHELL_STALL_MS = 250
const REPORT_GAP_MS = 5000

interface Held {
  ms: number
  count: number
  blockingMs: number
  scripts: Map<string, number>
  shellMs: number
}

let held: Held | null = null
let timer: ReturnType<typeof setTimeout> | undefined
let lastSentAt = -Infinity

function send(): void {
  timer = undefined
  const h = held
  held = null
  if (!h) return
  lastSentAt = performance.now()
  const scripts = [...h.scripts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([source, ms]) => ({ source, ms: Math.round(ms) }))
  try {
    window.api.reportLag({ ms: Math.round(h.ms), count: h.count, blockingMs: Math.round(h.blockingMs), ...(scripts.length ? { scripts } : {}), ...(h.shellMs ? { shellMs: Math.round(h.shellMs) } : {}), visible: document.visibilityState === 'visible' })
  } catch {
    // The log is best effort.
  }
}

function note(ms: number, blockingMs: number, scripts: { source: string; ms: number }[], shellMs = 0): void {
  held ??= { ms: 0, count: 0, blockingMs: 0, scripts: new Map(), shellMs: 0 }
  held.shellMs = Math.max(held.shellMs, shellMs)
  held.ms = Math.max(held.ms, ms)
  held.count++
  held.blockingMs += blockingMs
  for (const s of scripts) {
    if (held.scripts.has(s.source) || held.scripts.size < 20) held.scripts.set(s.source, (held.scripts.get(s.source) ?? 0) + s.ms)
  }
  if (timer === undefined) timer = setTimeout(send, Math.max(0, REPORT_GAP_MS - (performance.now() - lastSentAt)))
}

// Where a script came from, short: "invoker (file:line)".
function scriptName(s: PerformanceEntry & Record<string, unknown>): string {
  const file = String(s.sourceURL ?? '').replace(/^.*\//, '')
  const fn = String(s.sourceFunctionName ?? '')
  const invoker = String(s.invoker ?? '')
  return `${invoker || fn || 'script'}${file ? ` (${file}${s.sourceCharPosition !== undefined ? `:${String(s.sourceCharPosition)}` : ''})` : ''}`.slice(0, 200)
}

export function startLagWatch(): void {
  if (typeof PerformanceObserver === 'undefined') return
  const types = PerformanceObserver.supportedEntryTypes ?? []
  try {
    if (types.includes('long-animation-frame')) {
      new PerformanceObserver((list) => {
        if (document.visibilityState !== 'visible') return
        for (const e of list.getEntries() as (PerformanceEntry & Record<string, unknown>)[]) {
          if (e.duration < WARNING_LAG_MS) continue
          const scripts = ((e.scripts as (PerformanceEntry & Record<string, unknown>)[] | undefined) ?? []).slice(0, 20).map((s) => ({ source: scriptName(s), ms: s.duration }))
          note(e.duration, Number(e.blockingDuration) || 0, scripts)
        }
      }).observe({ type: 'long-animation-frame', buffered: false })
    } else if (types.includes('longtask')) {
      new PerformanceObserver((list) => {
        if (document.visibilityState !== 'visible') return
        for (const e of list.getEntries()) if (e.duration >= WARNING_LAG_MS) note(e.duration, e.duration - 50, [])
      }).observe({ type: 'longtask', buffered: false })
    }
  } catch {
    // No observer: nothing is watched.
  }
}

// ---- The shell's UI thread (debug only) ----
// 10 Dec 2026: the owner's window froze for seconds while the page itself was idle: the Rust shell's UI thread (which
// hosts the window and answers the page's calls) was waiting for the main code. Behind a debug switch, so it costs
// nothing otherwise: localStorage "evani.freezeProbe" = "1" (DevTools, then reload). Once a second the page asks the
// shell something it answers itself (bridge_hello, no main code involved); an answer slower than STALL_MS goes to the
// health log as a window lag with shellMs, so a future freeze names the thread that held it.
export const FREEZE_PROBE_KEY = 'evani.freezeProbe'
const PROBE_EVERY_MS = 1000

export function freezeProbeOn(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): boolean {
  try {
    return storage?.getItem(FREEZE_PROBE_KEY) === '1'
  } catch {
    return false
  }
}

type Invoke = (cmd: string) => Promise<unknown>

// The probe's timing, apart from the page (tests): each answer slower than STALL_MS is noted with its time.
export function shellProbe(invoke: Invoke, onSlow: (ms: number) => void, now: () => number = () => performance.now()): () => Promise<number> {
  return async () => {
    const t = now()
    try {
      await invoke('bridge_hello')
    } catch {
      // A refused or failed call still timed the thread.
    }
    const ms = now() - t
    if (ms >= SHELL_STALL_MS) onSlow(ms)
    return ms
  }
}

export function startShellProbe(): void {
  const invoke = (globalThis as { __TAURI_INTERNALS__?: { invoke?: Invoke } }).__TAURI_INTERNALS__?.invoke
  if (typeof invoke !== 'function' || !freezeProbeOn()) return
  const probe = shellProbe(invoke, (ms) => note(ms, 0, [], ms))
  let busy = false
  setInterval(() => {
    if (busy) return
    busy = true
    void probe().finally(() => (busy = false))
  }, PROBE_EVERY_MS)
}
