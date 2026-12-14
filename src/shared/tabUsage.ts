// Tab usage counter, pure (no Electron, no React): counts how often each tab is opened and how
// long it is in front, in totals only. The window (renderer/src/tabUsageClient.ts) feeds the
// tracker; the main process (src/main/tabUsageCore.ts) adds the numbers up and sends them to the
// Evani Centre every 15 minutes and on quit. What may be sent is defined once, in
// platform/protocol/tabUsage.ts; the plain-words text is TAB_USAGE_NOTE below.
// Always on, no setting (owner, 2026-11-13: "No switch it is just always on").

import {
  isTabUsageTab,
  TAB_USAGE_MAX_ACTIVATIONS,
  TAB_USAGE_MAX_SECONDS,
  type TabUsageRow
} from '../../platform/protocol/tabUsage'

export type { TabUsageRow }

export const TAB_USAGE_SEND_EVERY_MS = 15 * 60_000
export const TAB_USAGE_FLUSH_EVERY_MS = 30_000 // the window hands its numbers to the main process
export const TAB_USAGE_IDLE_MS = 2 * 60_000 // no mouse, key or scroll for this long: not counted as active
export const TAB_USAGE_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000] as const

export const TAB_USAGE_LABEL = 'Which tabs are used'
export const TAB_USAGE_DESCRIPTION = 'Counts how often each tab is opened and for how long, with no names or content. Always on.'
export const TAB_USAGE_NOTE =
  'Evani.App counts how often each tab is opened and for how many seconds it is in front while you are using it, ' +
  'and sends those totals to the Evani team every 15 minutes and when you quit, so they can see which tabs people use most. ' +
  'Only the tab’s name, those two numbers and the same random number this copy made for itself are sent: no account, ' +
  'no chat, file, folder, prompt or project, and a tab you made yourself is counted just as “custom”. This is always on; it can’t be switched off.'

// A tab id as the counter knows it: a built-in tab by its id, any user-made tab as "custom",
// anything else (unknown) as null, which is not counted.
export function usageTabId(id: unknown): string | null {
  if (typeof id !== 'string') return null
  if (isTabUsageTab(id)) return id
  return id.startsWith('custom:') ? 'custom' : null
}

const clamp = (n: unknown, max: number): number => (typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(0, Math.floor(n))) : 0)

// Whatever arrives over IPC, cleaned: known tabs only, whole numbers within bounds, one row per tab.
export function cleanUsageRows(rows: unknown): TabUsageRow[] {
  if (!Array.isArray(rows)) return []
  const byTab = new Map<string, TabUsageRow>()
  for (const r of rows.slice(0, 64)) {
    if (!r || typeof r !== 'object') continue
    const tab = usageTabId((r as { tab?: unknown }).tab)
    if (!tab) continue
    const activations = clamp((r as { activations?: unknown }).activations, TAB_USAGE_MAX_ACTIVATIONS)
    const seconds = clamp((r as { seconds?: unknown }).seconds, TAB_USAGE_MAX_SECONDS)
    if (!activations && !seconds) continue
    const old = byTab.get(tab)
    byTab.set(tab, old ? { tab, activations: Math.min(TAB_USAGE_MAX_ACTIVATIONS, old.activations + activations), seconds: Math.min(TAB_USAGE_MAX_SECONDS, old.seconds + seconds) } : { tab, activations, seconds })
  }
  return [...byTab.values()]
}

export function mergeUsageRows(a: readonly TabUsageRow[], b: readonly TabUsageRow[]): TabUsageRow[] {
  return cleanUsageRows([...a, ...b])
}

// ---- The tracker (one per window) ----

export interface TrackerDeps { now(): number; idleMs?: number }

export interface TabUsageTracker {
  switchTo(id: unknown): void // the tab in front changed (or the first one at start)
  setPresent(present: boolean): void // window visible and focused
  touch(): void // the person did something (mouse, key, scroll)
  drain(): TabUsageRow[] // everything counted since the last drain, whole seconds; the rest carries over
}

export function createTabUsageTracker(d: TrackerDeps): TabUsageTracker {
  const idleMs = d.idleMs ?? TAB_USAGE_IDLE_MS
  let current: string | null = null
  let present = true
  let at = d.now() // time up to which seconds have been credited
  let lastInput = at
  const ms = new Map<string, number>()
  const acts = new Map<string, number>()
  // Credit the time since the last call to the open tab: only while present, and only up to
  // idleMs after the last input.
  const settle = (now: number): void => {
    if (now > at && current && present) {
      const until = Math.min(now, lastInput + idleMs)
      if (until > at) ms.set(current, (ms.get(current) ?? 0) + (until - at))
    }
    at = Math.max(at, now)
  }
  return {
    switchTo(id) {
      const now = d.now()
      settle(now)
      const tab = usageTabId(id)
      if (!tab || tab === current) {
        if (!tab) current = null
        return
      }
      current = tab
      acts.set(tab, (acts.get(tab) ?? 0) + 1)
      lastInput = now // opening a tab is activity
    },
    setPresent(p) {
      const now = d.now()
      settle(now)
      if (p && !present) lastInput = now
      present = p
    },
    touch() {
      const now = d.now()
      // Time between the last input and this one counts only up to idleMs (settle clips it).
      settle(now)
      lastInput = now
    },
    drain() {
      settle(d.now())
      const rows: TabUsageRow[] = []
      for (const tab of new Set([...acts.keys(), ...ms.keys()])) {
        const whole = Math.floor((ms.get(tab) ?? 0) / 1000)
        const activations = acts.get(tab) ?? 0
        if (whole) ms.set(tab, (ms.get(tab) ?? 0) - whole * 1000)
        acts.delete(tab)
        if (activations || whole) rows.push({ tab, activations, seconds: whole })
      }
      return cleanUsageRows(rows)
    }
  }
}
