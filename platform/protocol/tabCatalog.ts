// The optional tabs catalog: tabs made by Evani that a person adds from Settings › Tabs › Optional
// (src/shared/tabCatalog.ts has the app side). Shared by the app and the server
// (platform/server/src/tabCatalog.ts serves it at GET /v1/public/tab-catalog).
//
// An optional tab's code always ships inside Evani.App and updates with it. Install asks the
// Evani server for the catalog: the server can only say which of the app's own optional tabs are
// offered right now. Nothing it sends is code, and its words are never shown or given to an agent:
// the app keeps its own names and notes. No server answer (offline, an older server): the copy
// shipped in the app is used. No imports: the server loads this file as it is.

export const TAB_CATALOG_PATH = '/v1/public/tab-catalog'
export const TAB_CATALOG_VERSION = 1

// One optional tab, as the app ships it.
export interface OptionalTabEntry {
  id: string // the project tab's id (src/shared/projectTabs.ts), e.g. "x"
  name: string // as people see it in Settings › Tabs
  description: string // one plain sentence: what the tab is
  usedFor: string // a short capability note the orchestrator reads to match tabs to jobs
}

// The optional tabs, in tab-bar order: Live Stream, then X account.
export const OPTIONAL_TAB_ENTRIES: readonly OptionalTabEntry[] = [
  {
    id: 'live',
    name: 'Evani.live',
    description: 'An AI-run live studio that streams a screen, window or game to YouTube. Nothing goes live until you say yes.',
    usedFor: 'Live streaming to YouTube: choosing what to share, the stream’s title and settings, and going live once the user says yes.'
  },
  {
    id: 'x',
    name: 'X account',
    description: 'The project’s own X (Twitter) account on the X website: sign in once, read your feed and mentions, and review post drafts before they go out.',
    usedFor: 'X / Twitter: reading the feed, mentions, profiles and searches, and drafting posts and replies for the user to review and post.'
  }
]

// The server's answer.
export interface TabCatalogReply {
  version: number
  tabs: { id: string }[]
}

export const tabCatalogReply = (): TabCatalogReply => ({ version: TAB_CATALOG_VERSION, tabs: OPTIONAL_TAB_ENTRIES.map((t) => ({ id: t.id })) })

const ID_RE = /^[a-z][a-z0-9-]{0,39}$/

// The ids a server answer offers, or null when it isn't a catalog answer at all. Only ids are read.
export function offeredTabIds(raw: unknown): string[] | null {
  if (!raw || typeof raw !== 'object') return null
  const tabs = (raw as { tabs?: unknown }).tabs
  if (!Array.isArray(tabs)) return null
  const out: string[] = []
  for (const t of tabs.slice(0, 100)) {
    const id = t && typeof t === 'object' ? (t as { id?: unknown }).id : null
    if (typeof id === 'string' && ID_RE.test(id) && !out.includes(id)) out.push(id)
  }
  return out
}
