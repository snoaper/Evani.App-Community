// The open top-level tab, remembered per project (ProjectPanel.tsx keeps the map in localStorage,
// key `projectTabs`: { [projectId]: tabId }). Pure helpers, so they can be tested without a window.

export const PROJECT_TABS_KEY = 'projectTabs'
export const LEGACY_TAB_KEY = 'projectTab' // the old single, global value
export const DEFAULT_TAB = 'threads'

export type TabMap = Record<string, string>

// Parse the stored map; anything unreadable is an empty map (nothing remembered).
export function parseTabMap(raw: string | null | undefined): TabMap | null {
  if (raw == null) return null
  try {
    const v = JSON.parse(raw)
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
    const out: TabMap = {}
    for (const [k, t] of Object.entries(v)) if (typeof t === 'string') out[k] = t
    return out
  } catch {
    return {}
  }
}

// The tab to open for a project: its stored tab if that is still available, else Threads.
// `legacy` (the old global value) is only used when no map has ever been saved (first run after
// an update); a project with no entry in an existing map gets the default.
export function tabForProject(map: TabMap | null, projectId: string, available: readonly string[], legacy?: string | null): string {
  const stored = map ? map[projectId] : legacy
  return stored && available.includes(stored) ? stored : DEFAULT_TAB
}

// The map with this project's tab set (a new object; other projects untouched).
export function withProjectTab(map: TabMap | null, projectId: string, tab: string): TabMap {
  return { ...(map ?? {}), [projectId]: tab }
}
