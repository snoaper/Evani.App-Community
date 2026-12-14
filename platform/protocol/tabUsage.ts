// Tab usage (Evani Centre): which tabs people open and for how long, in totals only.
// Shared by Evani.App (src/shared/tabUsage.ts, src/main/tabUsageCore.ts) and the server
// (platform/server/src/tabUsage.ts), so both sides read one definition of what may be sent.
// No Node imports.
//
// A batch is exactly { installId, tabs: [{ tab, activations, seconds }] }:
//   installId    the random id this copy made for itself (the same one the heartbeat uses)
//   tab          one of TAB_USAGE_TABS (a built-in tab id, or "custom" for any user-made tab)
//   activations  how many times the tab was switched to since the last batch
//   seconds      how many seconds it was in front, window focused and the person active
// Nothing else is ever sent or accepted: no chat, file name, path, prompt, project, thread,
// custom tab name, address or account. Always on (owner's decision, 2026-11-13: "No switch it is
// just always on"), so it is kept minimal and anonymous.

export const TAB_USAGE_PATH = '/v1/tab-usage'
export const OWNER_TAB_USAGE_PATH = 'owner/tab-usage'
export const TAB_USAGE_INSTALL_ID = /^[A-Za-z0-9_-]{32,64}$/

// Every tab id Evani.App has (src/shared/projectTabs.ts PROJECT_TABS plus EVANI AI's "every"), and
// "custom" for any user-made tab, whose own name is never sent. tests/tabUsage.test.mjs checks
// that this list covers every built-in tab, so a new tab can't silently go uncounted.
export const TAB_USAGE_TABS: readonly string[] = Object.freeze([
  'threads', 'mail', 'website', 'evanidev', 'motion', 'live', 'files', 'git', 'github', 'mcp', 'viewer',
  'next', 'design', 'studio', 'collab', 'costs', 'disk', 'browser', 'x', 'workflows', 'map', 'every', 'custom'
])

// Bounds. A batch covers about 15 minutes, but a copy that was offline keeps adding to it, so the
// ceilings are a week of seconds and a generous count: past them a value is cut, never refused.
export const TAB_USAGE_MAX_ACTIVATIONS = 100_000
export const TAB_USAGE_MAX_SECONDS = 7 * 24 * 3600
export const TAB_USAGE_MAX_BODY_BYTES = 4096

export interface TabUsageRow { tab: string; activations: number; seconds: number }
export interface TabUsageBatch { installId: string; tabs: TabUsageRow[] }

const KNOWN = new Set<string>(TAB_USAGE_TABS)
export const isTabUsageTab = (id: unknown): boolean => typeof id === 'string' && KNOWN.has(id)

const whole = (v: unknown, max: number): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null

// A batch as the server accepts it, or null: exactly the keys above, known tab ids once each,
// whole numbers within the bounds, at least one tab with something in it.
export function readTabUsageBatch(body: unknown): TabUsageBatch | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const b = body as Record<string, unknown>
  if (Object.keys(b).sort().join(',') !== 'installId,tabs') return null
  if (typeof b.installId !== 'string' || !TAB_USAGE_INSTALL_ID.test(b.installId)) return null
  if (!Array.isArray(b.tabs) || b.tabs.length === 0 || b.tabs.length > TAB_USAGE_TABS.length) return null
  const seen = new Set<string>(), tabs: TabUsageRow[] = []
  for (const r of b.tabs) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return null
    const row = r as Record<string, unknown>
    if (Object.keys(row).sort().join(',') !== 'activations,seconds,tab') return null
    const tab = row.tab
    if (typeof tab !== 'string' || !KNOWN.has(tab) || seen.has(tab)) return null
    const activations = whole(row.activations, TAB_USAGE_MAX_ACTIVATIONS), seconds = whole(row.seconds, TAB_USAGE_MAX_SECONDS)
    if (activations === null || seconds === null) return null
    seen.add(tab)
    if (activations || seconds) tabs.push({ tab, activations, seconds })
  }
  return tabs.length ? { installId: b.installId, tabs } : null
}
