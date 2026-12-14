// Keep-alive for a custom tab with an open run (TOOL-26; docs/custom-tabs.md "Runs"): which tabs get a background copy.
//
// A tab's page lives in its project's panel (ProjectPanel.tsx): it goes when the owner switches project, and after a
// restart it isn't there until he opens the tab. A run he started (the tab's Go) would then stop starting rounds,
// because no page hears its helpers' results (evani.on("agent")). So while a tab has an open run in a project, and no
// page of it is mounted for that project, the window keeps one background copy of it loaded (hidden, muted, never on
// screen: customTabKeepAlive.ts). It gets the same events and makes the same bridge calls as the tab's own page, with no
// click: it can start and wake helpers only within that run's limits, and can't press Go (that needs the owner's click,
// or an agent's action). It is unloaded when the run ends, or when the tab's own page is mounted again for that project.
//
// One copy per tab and project, and at most MAX_BACKGROUND_COPIES at once (each is a page in the window: memory and CPU).
// No Electron, no DOM: tests/tabKeepAlive.test.mjs.

export const MAX_BACKGROUND_COPIES = 4
// The window asks again this often, besides every change it hears of (a run can end on its own: its time, a widening update).
export const KEEP_ALIVE_RECHECK_MS = 60_000

export interface OpenRun {
  tabId: string
  projectId: string
  at: number // when its Go was pressed (the oldest runs keep their copies first when over the cap)
  filesKey?: string // the tab's files now (CustomTabView.filesKey): a copy loaded with other files is reloaded
}

export const copyKey = (tabId: string, projectId: string) => `${tabId}@${projectId}`

// What to load and unload. open: the runs the main process says are open (tab ready and shown in that project).
// mounted: tab pages on screen or kept in a panel (copyKey). loaded: the background copies there now (copyKey).
// loadedFiles: the filesKey each loaded copy was loaded with. A tab update that keeps the run changes the files but not the run:
// the copy loaded with the old files is in both unload and load (the caller unloads first), so the run carries on in a copy of
// the new version at once, with no click (docs/custom-tabs.md "Updating a tab with a run open").
export function keepAlivePlan(
  open: readonly OpenRun[],
  mounted: ReadonlySet<string>,
  loaded: ReadonlySet<string>,
  max = MAX_BACKGROUND_COPIES,
  loadedFiles: ReadonlyMap<string, string | undefined> = new Map()
): { load: OpenRun[]; unload: string[]; wanted: string[] } {
  const seen = new Set<string>()
  const wantedRuns = [...open]
    .filter((r) => {
      const k = copyKey(r.tabId, r.projectId)
      if (seen.has(k) || mounted.has(k)) return false
      seen.add(k)
      return true
    })
    // Over the cap: copies already loaded stay first (no flapping), then the oldest runs.
    .sort((a, b) => Number(loaded.has(copyKey(b.tabId, b.projectId))) - Number(loaded.has(copyKey(a.tabId, a.projectId))) || a.at - b.at)
    .slice(0, Math.max(0, max))
  const wanted = wantedRuns.map((r) => copyKey(r.tabId, r.projectId))
  const want = new Set(wanted)
  const stale = (r: OpenRun) => {
    const k = copyKey(r.tabId, r.projectId)
    const was = loadedFiles.get(k)
    return loaded.has(k) && !!r.filesKey && !!was && was !== r.filesKey
  }
  return {
    load: wantedRuns.filter((r) => !loaded.has(copyKey(r.tabId, r.projectId)) || stale(r)),
    unload: [...loaded].filter((k) => !want.has(k) || wantedRuns.some((r) => copyKey(r.tabId, r.projectId) === k && stale(r))),
    wanted
  }
}

// The list the main process sends (customTabs:openRuns), checked before the window believes it.
export function readOpenRuns(raw: unknown): OpenRun[] {
  if (!Array.isArray(raw)) return []
  const ok = (s: unknown): s is string => typeof s === 'string' && /^[\w.:-]{1,200}$/.test(s)
  return raw
    .filter((r): r is OpenRun => !!r && typeof r === 'object' && ok((r as OpenRun).tabId) && ok((r as OpenRun).projectId))
    .map((r) => ({ tabId: r.tabId, projectId: r.projectId, at: Number.isFinite(r.at) ? Number(r.at) : 0, ...(ok((r as OpenRun).filesKey) ? { filesKey: (r as OpenRun).filesKey } : {}) }))
    .slice(0, 50)
}

// ---- "changed" for every copy of a tab (2026-11-08) ----
// An agent's action or read runs in its own hidden copy (customTabActionHost.ts). When it stored something (or ended
// well), the window sends TAB_ACTION_RAN_EVENT and every other copy of that tab in that project, the visible page
// (CustomTabPage.tsx) and the background copy kept for an open run (customTabKeepAlive.ts), gets evani/changed, so it
// reads its storage again without a clock of its own. No echo: only the action's own copy causes a notice, and a copy's
// own storage writes (the page's or the background copy's) never do, so redrawing on "changed" can't loop.
export interface TabChangeNotice {
  tabId: string
  projectId?: string // left out: every project's copy of that tab
  type: string // 'read' | 'action'
  name: string
  stored?: boolean // the action's copy wrote the tab's storage
}
export const STORAGE_SET_METHOD = 'evani/storage/set'
// Whether a finished action run tells the other copies: when it ended well, or when it stored something before failing.
export const shouldNoticeRun = (ok: boolean, stored: boolean): boolean => ok || stored
// The evani/changed message for the copy of tabId in projectId, or null when the notice is about another tab or project.
export function changedMessageFor(n: TabChangeNotice | null | undefined, tabId: string, projectId: string): { jsonrpc: '2.0'; method: 'evani/changed'; params: { by: 'agent'; type: string; name: string; stored?: true } } | null {
  if (!n || n.tabId !== tabId || (n.projectId !== undefined && n.projectId !== projectId)) return null
  return { jsonrpc: '2.0', method: 'evani/changed', params: { by: 'agent', type: String(n.type ?? ''), name: String(n.name ?? ''), ...(n.stored ? { stored: true as const } : {}) } }
}
