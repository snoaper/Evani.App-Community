// The window's tab timing (src/shared/tabOpenTiming.ts): ProjectPanel marks the owner's click, the tab's page says when
// its first content is up, and one record per open goes to the main process (logs/tab-open.log). Never in the way: a
// failed send is dropped.

import { TAB_TIMING_GIVE_UP_MS, createTabOpenClock, type TabOpenClock, type TabOpenRecord } from '../../shared/tabOpenTiming'

const clocks = new Map<string, { clock: TabOpenClock; timer: ReturnType<typeof setTimeout> | null }>()

function send(r: TabOpenRecord | null): void {
  if (!r) return
  try {
    void window.api?.tabOpenTiming?.(r)?.catch?.(() => {})
  } catch {
    // the timing log is best effort
  }
}

function entry(project: string) {
  let e = clocks.get(project)
  if (!e) {
    e = { clock: createTabOpenClock(project, () => performance.now()), timer: null }
    clocks.set(project, e)
  }
  return e
}

// The owner asked for `tab` in `project` now. `cold`: its page is made for this open.
export function tabOpenStarted(project: string, tab: string, cold: boolean): void {
  const e = entry(project)
  e.clock.started(tab, cold)
  if (e.timer) clearTimeout(e.timer)
  e.timer = setTimeout(() => {
    e.timer = null
    send(e.clock.giveUp())
  }, TAB_TIMING_GIVE_UP_MS)
}

// `tab` shows its first content in `project` now ('page': its page is drawn; 'frame': a custom tab's frame painted).
export function tabFirstContent(project: string, tab: string, first: 'page' | 'frame'): void {
  const e = clocks.get(project)
  if (!e) return
  const r = e.clock.firstContent(tab, first)
  if (!r) return
  if (e.timer) clearTimeout(e.timer)
  e.timer = null
  send(r)
}

// After the next frame is drawn (a page counts as shown once the browser has painted it).
export function afterPaint(fn: () => void): () => void {
  let cancelled = false
  const id = requestAnimationFrame(() => setTimeout(() => !cancelled && fn(), 0))
  return () => {
    cancelled = true
    cancelAnimationFrame(id)
  }
}
