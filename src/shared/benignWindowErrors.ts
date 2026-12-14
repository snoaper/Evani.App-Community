// Browser notices that reach a window's `error` event but are no error: nothing broke and nothing is lost. Chromium
// raises "ResizeObserver loop completed with undelivered notifications" (and older engines "ResizeObserver loop limit
// exceeded") when a layout settles over two frames; the observers get their notification on the next frame. Report
// 12607ccc (build a34255b8c) was one, after opening a chevron in the Threads tab at 3440x1392. These are never a window
// error report: the window doesn't report them (renderer health.ts), the main process doesn't record them
// (crashReport.ts) and a queued one is never sent to support (crashQueueCore.ts sendDue). Pure (tests/benignWindowErrors.test.mjs).

const BENIGN = [/^\s*(?:Uncaught\s+)?(?:Error:\s*)?ResizeObserver loop completed with undelivered notifications\.?/i, /^\s*(?:Uncaught\s+)?(?:Error:\s*)?ResizeObserver loop limit exceeded\.?/i]

/** A window error message that is only a benign browser notice. */
export function benignWindowNotice(message: unknown): boolean {
  const text = String(message ?? '')
  return BENIGN.some((re) => re.test(text))
}
