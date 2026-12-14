// Who is driving Chrome. Several projects, and several threads in each, can use
// the same Chrome through Claude in Chrome. Every Chrome tool call (from the
// hooks, see chrome.ts) is recorded against its project and thread (the
// orchestrator, or the worker agent that made it), along with the tabs it
// created or acted on. Pure: no Electron, so tests can load it directly.

import type { ChromeActivity, ChromeDriver, ChromeTab } from '../shared/types'

const PREFIX = 'mcp__claude-in-chrome__'
const MAX_DRIVERS = 40
const MAX_TABS = 60
const STALE_CALL_MS = 3 * 60_000 // a call with no result after this long no longer counts as running

export interface ChromeEvent {
  phase: 'pre' | 'post' | 'fail' // PreToolUse, PostToolUse, PostToolUseFailure / PermissionDenied
  projectId: string
  projectName: string
  agentId: string // 'orchestrator' or a worker's agent id
  thread: string
  toolName: string
  toolUseId?: string
  input: unknown
  response?: unknown
  label: string // describeChromeTool's line for it
  time?: number
}

interface TabInfo {
  tabId: number
  url?: string
  title?: string
}

// ---- Reading tab ids out of inputs and results ----

function textsOf(response: unknown): string[] {
  if (typeof response === 'string') return [response]
  if (Array.isArray(response)) return response.flatMap((b: any) => (b && b.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
  if (response && typeof response === 'object') {
    const r: any = response
    if (Array.isArray(r.content)) return textsOf(r.content)
    return [JSON.stringify(r)]
  }
  return []
}

// The JSON objects in a piece of text: the whole text, or each {...} in it.
function jsonObjects(text: string): any[] {
  const out: any[] = []
  try {
    const whole = JSON.parse(text)
    if (whole && typeof whole === 'object') return [whole]
  } catch {
    // Not all JSON; look for objects inside it.
  }
  // Each top-level {...} span (brace counting, skipping strings).
  let depth = 0
  let start = -1
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
      continue
    }
    if (c === '"' && depth > 0) inString = true
    else if (c === '{') {
      if (depth++ === 0) start = i
    } else if (c === '}' && depth > 0 && --depth === 0) {
      try {
        out.push(JSON.parse(text.slice(start, i + 1)))
      } catch {
        // Not JSON after all.
      }
    }
  }
  return out
}

// Tabs listed in a result ({availableTabs: [{tabId, url, title}], selectedTabId}).
export function tabsFromResponse(response: unknown): { tabs: TabInfo[]; selected?: number; mentioned: number[] } {
  const tabs: TabInfo[] = []
  let selected: number | undefined
  const mentioned: number[] = []
  for (const text of textsOf(response)) {
    for (const o of jsonObjects(text)) {
      if (Array.isArray(o.availableTabs)) {
        for (const t of o.availableTabs) {
          if (t && typeof t.tabId === 'number') {
            tabs.push({ tabId: t.tabId, url: typeof t.url === 'string' ? t.url : undefined, title: typeof t.title === 'string' ? t.title : undefined })
          }
        }
      }
      if (typeof o.selectedTabId === 'number') selected = o.selectedTabId
      if (typeof o.tabId === 'number') mentioned.push(o.tabId)
    }
    // Plain text such as "Created new tab. Tab ID: 1234" or "tab 1234".
    for (const m of text.matchAll(/\btab(?:\s*id)?\s*[:#]?\s*(\d{2,})/gi)) mentioned.push(Number(m[1]))
  }
  return { tabs, selected, mentioned: [...new Set(mentioned)] }
}

// Tab ids a call acts on (browser_batch: each step's).
export function tabIdsFromInput(toolName: string, input: unknown): number[] {
  const t: any = input && typeof input === 'object' ? input : {}
  if (toolName === `${PREFIX}browser_batch` && Array.isArray(t.actions)) {
    return [...new Set(t.actions.flatMap((a: any) => (typeof a?.input?.tabId === 'number' ? [a.input.tabId] : [])))] as number[]
  }
  return typeof t.tabId === 'number' ? [t.tabId] : []
}

// The URL a call sends a tab to (navigate, or navigate steps in a batch).
function urlFromInput(toolName: string, input: unknown): { tabId?: number; url: string } | null {
  const t: any = input && typeof input === 'object' ? input : {}
  if (toolName === `${PREFIX}navigate` && typeof t.url === 'string' && t.url !== 'back' && t.url !== 'forward') {
    return { tabId: typeof t.tabId === 'number' ? t.tabId : undefined, url: t.url }
  }
  if (toolName === `${PREFIX}browser_batch` && Array.isArray(t.actions)) {
    const nav = [...t.actions].reverse().find((a: any) => a?.name === 'navigate' && typeof a?.input?.url === 'string' && !/^(back|forward)$/.test(a.input.url))
    if (nav) return { tabId: typeof nav.input.tabId === 'number' ? nav.input.tabId : undefined, url: nav.input.url }
  }
  return null
}

// ---- The tracker ----

export interface ChromeTracker {
  record(event: ChromeEvent): void
  snapshot(now?: number): ChromeActivity
  tabUrl(tabId: number): string | undefined
  // The site a call targets: its URL, or the address of the tab it acts on.
  targetUrl(toolName: string, input: unknown): string | undefined
}

export function createChromeTracker(): ChromeTracker {
  const drivers = new Map<string, ChromeDriver & { inflight: Map<string, number> }>()
  const tabs = new Map<number, ChromeTab>()

  const owner = (e: ChromeEvent, time: number) => ({
    projectId: e.projectId,
    projectName: e.projectName,
    agentId: e.agentId,
    thread: e.thread,
    lastAt: time
  })

  // A tab this driver created or acted on: it's theirs now.
  const claim = (tabId: number, e: ChromeEvent, time: number, info: Partial<TabInfo> = {}) => {
    const prev = tabs.get(tabId)
    tabs.delete(tabId) // re-insert as newest
    tabs.set(tabId, { tabId, url: info.url ?? prev?.url, title: info.title ?? prev?.title, ...owner(e, time) })
  }

  const trim = () => {
    while (tabs.size > MAX_TABS) tabs.delete(tabs.keys().next().value!)
    if (drivers.size > MAX_DRIVERS) {
      const oldest = [...drivers.values()].sort((a, b) => a.lastAt - b.lastAt)
      for (const d of oldest.slice(0, drivers.size - MAX_DRIVERS)) drivers.delete(d.key)
    }
  }

  const action = (name: string) => name.slice(PREFIX.length)

  return {
    record(e) {
      const time = e.time ?? Date.now()
      const key = `${e.projectId}:${e.agentId}`
      let d = drivers.get(key)
      if (!d) {
        d = { key, projectId: e.projectId, projectName: e.projectName, agentId: e.agentId, thread: e.thread, lastAt: time, lastLabel: e.label, running: 0, calls: 0, inflight: new Map() }
        drivers.set(key, d)
      }
      drivers.delete(key) // keep most recent last
      drivers.set(key, d)
      d.projectName = e.projectName
      d.thread = e.thread
      d.lastAt = time
      d.lastLabel = e.label
      const id = e.toolUseId || `${e.toolName}:${time}`

      if (e.phase === 'pre') {
        d.calls++
        d.inflight.set(id, time)
        for (const tabId of tabIdsFromInput(e.toolName, e.input)) claim(tabId, e, time)
        const nav = urlFromInput(e.toolName, e.input)
        if (nav?.tabId !== undefined) claim(nav.tabId, e, time, { url: nav.url })
        if (nav) d.site = nav.url
        else {
          const acted = tabIdsFromInput(e.toolName, e.input)[0]
          const url = acted !== undefined ? tabs.get(acted)?.url : undefined
          if (url) d.site = url
        }
        trim()
        return
      }

      d.inflight.delete(id)
      if (e.phase === 'fail') return
      const name = action(e.toolName)
      const { tabs: listed, selected, mentioned } = tabsFromResponse(e.response)
      // Listings refresh the address and title of tabs already known.
      for (const t of listed) {
        const known = tabs.get(t.tabId)
        if (known) {
          if (t.url) known.url = t.url
          if (t.title) known.title = t.title
        }
      }
      if (name === 'tabs_close_mcp') {
        for (const tabId of tabIdsFromInput(e.toolName, e.input)) tabs.delete(tabId)
      } else if (name === 'tabs_create_mcp') {
        // The new tab: named in the result, else the selected one, else the newest id listed.
        const fresh = mentioned.find((tabId) => !tabs.has(tabId)) ?? selected ?? (listed.length ? Math.max(...listed.map((t) => t.tabId)) : undefined)
        if (fresh !== undefined) claim(fresh, e, time, listed.find((t) => t.tabId === fresh))
      } else if (name === 'navigate' || name === 'browser_batch') {
        // Navigate without a tab id uses the session's first tab and lists the tabs after it.
        const nav = urlFromInput(e.toolName, e.input)
        if (nav && nav.tabId === undefined) {
          const tabId = selected ?? listed[0]?.tabId ?? mentioned[0]
          if (tabId !== undefined) claim(tabId, e, time, { ...listed.find((t) => t.tabId === tabId), url: listed.find((t) => t.tabId === tabId)?.url ?? nav.url })
        }
      }
      const acted = tabIdsFromInput(e.toolName, e.input)[0]
      const url = acted !== undefined ? tabs.get(acted)?.url : undefined
      if (url) d.site = url
      trim()
    },

    snapshot(now = Date.now()) {
      const list: ChromeDriver[] = [...drivers.values()]
        .map(({ inflight, ...d }) => ({ ...d, running: [...inflight.values()].filter((t) => now - t < STALE_CALL_MS).length }))
        .sort((a, b) => b.lastAt - a.lastAt)
      return { drivers: list, tabs: [...tabs.values()].sort((a, b) => b.lastAt - a.lastAt) }
    },

    tabUrl: (tabId) => tabs.get(tabId)?.url,

    targetUrl(toolName, input) {
      const nav = urlFromInput(toolName, input)
      if (nav) return nav.url
      for (const tabId of tabIdsFromInput(toolName, input)) {
        const url = tabs.get(tabId)?.url
        if (url) return url
      }
      return undefined
    }
  }
}
