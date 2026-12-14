// How long each tab takes from the owner's click to its first content (owner, 18 Nov 2026: "These things need to be uber
// responsive"; OWN-12). The window marks the click (ProjectPanel.tsx open) and the first content (a built-in tab's page
// drawn, or a custom tab's frame saying it painted: the bridge's evani/painted, customTabsCore.ts bridgeScript), and sends
// one record per open; the main process appends it to logs/tab-open.log (src/main/tabOpenTiming.ts). Plain data, no DOM:
// tests/tabOpenTiming.test.mjs.

export const TAB_TIMING_CHANNEL = 'tabs:timing'
export const TAB_TIMING_LOG = 'tab-open.log'
export const TAB_TIMING_LOG_MAX_BYTES = 512 * 1024
// A tab that shows nothing for this long is recorded as such (and the record is still sent).
export const TAB_TIMING_GIVE_UP_MS = 60_000
// The goal: first content within a second (the owner's brief, 18 Nov 2026).
export const TAB_FIRST_CONTENT_GOAL_MS = 1000

// cold: the tab's page was made for this open (first open in this project panel, after a project switch or after it
// slept); warm: its page was kept and only shown again.
export interface TabOpenRecord {
  tab: string
  project: string
  ms: number
  cold: boolean
  // What counted as first content: 'page' (a built-in tab's page drawn), 'frame' (a custom tab's frame painted),
  // 'gave-up' (nothing within TAB_TIMING_GIVE_UP_MS).
  first: 'page' | 'frame' | 'gave-up'
}

const FIRST = new Set(['page', 'frame', 'gave-up'])

// A record from the window, checked before it is written (the window is ours, but a record is data, never trusted blind).
export function readTabOpenRecord(raw: unknown): TabOpenRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const tab = typeof r.tab === 'string' ? r.tab.slice(0, 80) : ''
  const project = typeof r.project === 'string' ? r.project.slice(0, 80) : ''
  const ms = typeof r.ms === 'number' && Number.isFinite(r.ms) && r.ms >= 0 ? Math.round(Math.min(r.ms, 10 * TAB_TIMING_GIVE_UP_MS)) : -1
  if (!tab || !/^[\w:.-]+$/.test(tab) || ms < 0 || typeof r.first !== 'string' || !FIRST.has(r.first)) return null
  return { tab, project, ms, cold: r.cold === true, first: r.first as TabOpenRecord['first'] }
}

// p50 / p95 / max of a set of timings (nearest-rank).
export function percentile(xs: readonly number[], p: number): number {
  if (!xs.length) return NaN
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]
}

export function summarize(records: readonly TabOpenRecord[]): Record<string, { opens: number; p50: number; p95: number; max: number }> {
  const by = new Map<string, number[]>()
  for (const r of records) by.set(r.tab, [...(by.get(r.tab) ?? []), r.ms])
  const out: Record<string, { opens: number; p50: number; p95: number; max: number }> = {}
  for (const [tab, ms] of by) out[tab] = { opens: ms.length, p50: percentile(ms, 50), p95: percentile(ms, 95), max: Math.max(...ms) }
  return out
}

// ---- The window's side: one pending open per project panel ----

export interface TabOpenClock {
  // The owner asked for `tab` (a click, a card, a voice command). `cold`: its page doesn't exist yet.
  started(tab: string, cold: boolean): void
  // `tab` shows its first content now. Returns the record when this ends a pending open of that tab.
  firstContent(tab: string, first: 'page' | 'frame'): TabOpenRecord | null
  // The pending open, if any (for the give-up timer).
  pending(): { tab: string; at: number } | null
  giveUp(): TabOpenRecord | null
}

export function createTabOpenClock(project: string, now: () => number): TabOpenClock {
  let open: { tab: string; at: number; cold: boolean } | null = null
  const end = (first: TabOpenRecord['first']): TabOpenRecord | null => {
    if (!open) return null
    const r: TabOpenRecord = { tab: open.tab, project, ms: Math.max(0, Math.round(now() - open.at)), cold: open.cold, first }
    open = null
    return r
  }
  return {
    started(tab, cold) {
      open = { tab, at: now(), cold }
    },
    firstContent(tab, first) {
      return open && open.tab === tab ? end(first) : null
    },
    pending: () => (open ? { tab: open.tab, at: open.at } : null),
    giveUp: () => end('gave-up')
  }
}
