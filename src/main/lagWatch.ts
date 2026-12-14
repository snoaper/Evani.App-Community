// The lag watch (rules: lagWatchCore.ts): notices when Evani.App's own work
// holds up its main process or its window, and writes it to the health log
// (userData/logs/health.log, freezeWatch.ts) with what was running. It never
// shows anything: it's there to find what to fix.
//
// Main: a clock ticking every 100 ms (a late tick is a stall, logged over
// 50 ms with the labelled tasks that ran then) and Node's event-loop delay
// histogram (a summary every 5 minutes, only when something was slow).
// Window: src/renderer/src/lagWatch.ts reports long frames over lag:report.
// Garbage collection: the collector's pauses are watched too, and a stall line
// says how much of it was the collector (gcMs, gcCount, gcKinds).

import { ipcMain, type WebContents } from 'electron'
import { monitorEventLoopDelay, performance, PerformanceObserver } from 'node:perf_hooks'
import { healthLog, stallStacks } from './freezeWatch'
import { lagSeverity } from '../shared/lagSeverity'
import {
  ALWAYS_LOG_MS,
  cleanWindowReport,
  delaySummary,
  gateStall,
  GC_SETTLE_MS,
  gcDuring,
  gcKindOf,
  LOG_GAP_MS,
  newGate,
  oldestRequests,
  noteGc,
  recentGcs,
  recentSlowTasks,
  SUMMARY_EVERY_MS,
  summaryWorthLogging,
  takeGcTotals,
  tasksDuring,
  TICK_MS
} from './lagWatchCore'

let started = false

export function startLagWatch(isOwnWindow: (sender: WebContents) => boolean): void {
  if (started) return
  started = true

  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) noteGc(e.startTime, e.duration, gcKindOf(e))
    }).observe({ entryTypes: ['gc'] })
  } catch {
    // No 'gc' entries here: stall lines just carry no collector figures.
  }

  const gate = newGate()
  let expected = performance.now() + TICK_MS
  setInterval(() => {
    const now = performance.now()
    const late = now - expected
    expected = now + TICK_MS
    const g = gateStall(gate, late, now)
    if (!g) return
    const from = now - late - TICK_MS
    const wallTo = Date.now()
    const wallFrom = wallTo - (now - from)
    const line = {
      where: 'main',
      ms: Math.round(late),
      severity: lagSeverity(late),
      during: tasksDuring(recentSlowTasks(), from, now),
      ...(late >= 250 ? { activeIpc: oldestRequests(now) } : {}),
      ...(g.held ? { heldBack: g.held, heldWorstMs: g.heldWorstMs } : {})
    }
    // The collector's entries for this stall arrive on a later turn of the loop, and so do the stall-stack thread's
    // samples of it (freezeWatch.ts stallStacks: what the main thread was running, from STACK_QUICK_MS in).
    setTimeout(() => {
      const stacks = late >= ALWAYS_LOG_MS ? stallStacks(wallFrom, wallTo) : []
      healthLog('lag', { ...line, ...gcDuring(recentGcs(), from, now), ...(stacks.length ? { stacks } : {}) })
    }, GC_SETTLE_MS).unref()
  }, TICK_MS).unref()

  const delay = monitorEventLoopDelay({ resolution: 20 })
  delay.enable()
  setInterval(() => {
    const s = delaySummary(delay)
    delay.reset()
    const gc = takeGcTotals()
    const now = performance.now()
    if (summaryWorthLogging(s)) healthLog('lag-summary', { where: 'main', minutes: SUMMARY_EVERY_MS / 60_000, ...s, ...gc, slowest: tasksDuring(recentSlowTasks(), now - SUMMARY_EVERY_MS, now) })
  }, SUMMARY_EVERY_MS).unref()

  // The window's long frames (already throttled there; held back here too).
  let windowLogAt = -Infinity
  let windowHeld = 0
  ipcMain.on('lag:report', (event, x) => {
    if (!isOwnWindow(event.sender)) return
    const r = cleanWindowReport(x)
    if (!r) return
    const now = performance.now()
    if (now - windowLogAt < LOG_GAP_MS) {
      windowHeld += r.count
      return
    }
    windowLogAt = now
    healthLog('lag', { where: 'window', ...r, severity: lagSeverity(r.ms), ...(windowHeld ? { heldBack: windowHeld } : {}) })
    windowHeld = 0
  })
}
