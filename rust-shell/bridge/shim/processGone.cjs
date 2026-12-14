'use strict'
// A shared WebView2 helper process stopping (the GPU process, a utility), reported once per stop.
//
// Every WebView2 in the environment (the main page, native/page.rs, and each guest, wv2.rs) gets its own
// ProcessFailed for the same GPU or utility process. Crash report 5f70ea0c (14 Nov 2026): one GPU process exit was
// turned into one Electron-style 'child-process-gone' per page, each with a made-up reason ("crashed", exit code 0),
// so the report counted it twice and the graphics guard (src/main/gpuGuardCore.ts, 2 stops in 15 minutes) could switch
// the window to drawing without the graphics card after a single stop.
//
// Here: the first notice opens a short window (GATHER_MS); the same kind heard again inside JOIN_MS is the same stop,
// counted as one more page that saw it. When the window closes, one 'child-process-gone' goes out with WebView2's own
// reason and exit code (when the runtime gives them) and `pages`: how many pages heard it.
//
//   kinds    COREWEBVIEW2_PROCESS_FAILED_KIND: 4 utility, 5 sandbox helper, 6 GPU, 7 and 8 plugin, 9 unknown
//   reasons  COREWEBVIEW2_PROCESS_FAILED_REASON, in Electron's words (crashReport.ts STOPPED decides what is a crash):
//            0 unexpected → abnormal-exit, 1 unresponsive → abnormal-exit, 2 terminated (ended from outside, e.g.
//            Task Manager or a kill) → killed, 3 crashed, 4 launch-failed, 5 out of memory → oom, 6 profile deleted →
//            abnormal-exit. No reason given (an older runtime): crashed, as before.
//
// Tests: rust-shell/bridge/processGone.test.cjs.

const GATHER_MS = 1500
const JOIN_MS = 5000

const TYPE = { 4: 'Utility', 5: 'Sandbox helper', 6: 'GPU', 7: 'Pepper Plugin', 8: 'Pepper Plugin Broker', 9: 'Unknown' }
const REASON = { 0: 'abnormal-exit', 1: 'abnormal-exit', 2: 'killed', 3: 'crashed', 4: 'launch-failed', 5: 'oom', 6: 'abnormal-exit' }
const WV2_REASON = { 0: 'unexpected', 1: 'unresponsive', 2: 'terminated', 3: 'crashed', 4: 'launch-failed', 5: 'out-of-memory', 6: 'profile-deleted' }

const isSharedHelper = (kind) => Number.isInteger(kind) && kind >= 4 && kind <= 9

// The details 'child-process-gone' carries for a shared helper's notice.
function detailsOf(a) {
  const kind = Number(a?.kind)
  const r = Number.isInteger(a?.reason) ? a.reason : undefined
  return {
    type: TYPE[kind] ?? 'Unknown',
    reason: r === undefined ? 'crashed' : (REASON[r] ?? 'abnormal-exit'),
    exitCode: Number.isInteger(a?.exitCode) ? a.exitCode : 0,
    ...(r !== undefined ? { webview2Reason: WV2_REASON[r] ?? `reason ${r}` } : {}),
    ...(r === undefined ? { reasonKnown: false } : {})
  }
}

// emit(details): called once per stop. now/timer are for tests.
function createHelperGone({ emit, now = Date.now, setTimer = (fn, ms) => setTimeout(fn, ms) }) {
  const open = new Map() // kind -> { first, details, pages, sent }
  return {
    /** A page heard that a shared helper process stopped. Returns true when it opened a new stop. */
    seen(a) {
      const kind = Number(a?.kind)
      if (!isSharedHelper(kind)) return false
      const t = now()
      const cur = open.get(kind)
      if (cur && t - cur.first <= JOIN_MS) {
        cur.pages++
        // A notice that knows the reason fills in one that didn't.
        if (cur.details.reasonKnown === false && Number.isInteger(a?.reason)) cur.details = detailsOf(a)
        return false
      }
      const stop = { first: t, details: detailsOf(a), pages: 1, sent: false }
      open.set(kind, stop)
      const t1 = setTimer(() => {
        stop.sent = true
        const { reasonKnown: _k, ...d } = stop.details
        try {
          emit({ ...d, pages: stop.pages })
        } catch (e) {
          console.error(`[sidecar] helper process gone: ${e?.message ?? e}`)
        }
      }, GATHER_MS)
      t1?.unref?.()
      const t2 = setTimer(() => {
        if (open.get(kind) === stop) open.delete(kind)
      }, JOIN_MS + 1)
      t2?.unref?.()
      return true
    }
  }
}

// The one per sidecar, shared by window.cjs (the main page) and views.cjs (the guests).
function helperGoneOf(ctx, preventable) {
  ctx.helperGone ??= createHelperGone({ emit: (d) => ctx.appEvents?.emit('child-process-gone', preventable(), d) })
  return ctx.helperGone
}

module.exports = { createHelperGone, helperGoneOf, detailsOf, isSharedHelper, GATHER_MS, JOIN_MS }
