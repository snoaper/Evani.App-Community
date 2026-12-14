// Tab workspaces: how the right-hand lane's tab bar is organised (ProjectPanel.tsx, TabLauncher.tsx,
// WorkspaceManager.tsx). Navigation only: a workspace is a named list of tab ids (references into the one
// tab registry, src/shared/projectTabs.ts plus custom tabs), never a copy of a tab, a session or a project.
//
//   Threads and Mail are fixed first and second (FIXED_TABS): never in a workspace, never in More, never removable.
//   A workspace lists the optional tabs it shows, in its own order. A tab may be in several workspaces.
//   Pins are global: pinned tabs show in every workspace, first, in the order you pinned or moved them
//   (never by recency).
//   Which tabs a project shows at all is unchanged (Settings › Tabs, Customize tabs: projectTabs.ts):
//   a tab hidden in a project stays off its bar, whatever a workspace says, and its agents' tools stay closed.
//   New tabs (a new built-in tab after an update, a newly made or installed custom tab) join the default
//   workspace, or the one picked in Settings › Tabs › Make a new tab, so nothing new goes missing.
//   Deleting a workspace deletes only the grouping: its tabs stay registered and in their other workspaces,
//   and every tab, in a workspace or not, is in the launcher (Ctrl+K).
//
// Saved per user in the app's settings (Settings.tabWorkspaces, cleaned by cleanWorkspaces in main's
// settings:set). The launcher's recent list is a light history kept in the window's localStorage
// (RECENT_TABS_KEY), separate from chat and project history.
// Pure: no Electron, React or DOM. tests/tabWorkspaces.test.mjs.

import { orderTabs } from './tabOrder'

// Threads and Mail: first and second, always on the bar, in every workspace. ('every' is EVANI AI's own
// list of every project, only in her view; it is fixed after them there.)
export const FIXED_TABS: readonly string[] = ['threads', 'mail', 'every']
export const isFixedTab = (id: string): boolean => FIXED_TABS.includes(id)

export const CORE_WORKSPACE_ID = 'core'
export const CORE_WORKSPACE_NAME = 'Core'
export const MAX_WORKSPACES = 50
export const MAX_NAME = 40
const MAX_TAB_REFS = 2000
const MAX_KNOWN = 4000
export const MAX_RECENT = 20
// The launcher's pick in Settings › Tabs › Make a new tab waits this long for the new tab to arrive.
export const NEW_TAB_PICK_MS = 6 * 60 * 60 * 1000
export const RECENT_TABS_KEY = 'evani.recentTabs'

export interface TabWorkspace {
  id: string
  name: string
  tabs: string[] // tab ids in this workspace's order (references, no repeats, never Threads or Mail)
  core?: boolean // the first workspace, made from the tabs you had: can be renamed, not deleted
}

export interface TabWorkspaces {
  v: 1
  workspaces: TabWorkspace[] // in the order you put them
  active: string // the workspace on the bar now
  defaultId: string // where new tabs go, and the one shown when the active one is deleted
  pins: string[] // pinned tab ids, in pin order
  known: string[] // every tab id already placed, so a tab that arrives later is told apart from one you removed
  newTabTo?: { workspace: string; until: number } // Make a new tab's pick ('' = no workspace), for the next new custom tab
}

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200

function cleanIds(list: unknown, max = MAX_TAB_REFS): string[] {
  if (!Array.isArray(list)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of list) {
    if (!isId(id) || isFixedTab(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= max) break
  }
  return out
}

export const cleanName = (name: unknown): string =>
  String(typeof name === 'string' ? name : '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME)

// A saved value, cleaned: undefined when it isn't one (then the bar migrates the tabs you have).
export function cleanWorkspaces(raw: unknown): TabWorkspaces | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (!Array.isArray(r.workspaces)) return undefined
  const workspaces: TabWorkspace[] = []
  const ids = new Set<string>()
  for (const w of r.workspaces as unknown[]) {
    if (!w || typeof w !== 'object') continue
    const o = w as Record<string, unknown>
    const id = isId(o.id) && o.id.length <= 60 ? o.id : ''
    const name = cleanName(o.name)
    if (!id || !name || ids.has(id)) continue
    ids.add(id)
    workspaces.push({ id, name, tabs: cleanIds(o.tabs), ...(o.core === true ? { core: true } : {}) })
    if (workspaces.length >= MAX_WORKSPACES) break
  }
  if (!workspaces.length) return undefined
  // At most one core workspace.
  let core = false
  for (const w of workspaces) {
    if (w.core && core) delete w.core
    if (w.core) core = true
  }
  const first = workspaces[0].id
  const active = isId(r.active) && ids.has(r.active) ? r.active : first
  const defaultId = isId(r.defaultId) && ids.has(r.defaultId) ? r.defaultId : first
  const out: TabWorkspaces = { v: 1, workspaces, active, defaultId, pins: cleanIds(r.pins, 200), known: cleanIds(r.known, MAX_KNOWN) }
  const pick = r.newTabTo as Record<string, unknown> | undefined
  if (pick && typeof pick === 'object' && typeof pick.until === 'number' && Number.isFinite(pick.until) && typeof pick.workspace === 'string' && (pick.workspace === '' || ids.has(pick.workspace))) {
    out.newTabTo = { workspace: pick.workspace, until: pick.until }
  }
  return out
}

// ---- First run after the update: every tab you had goes into one workspace, in the order you had them ----

// registry: every optional tab id in the bar's default order (built-in, then custom); order: the tab order
// you used (the open project's saved order, tabOrder.ts). Nothing is hidden by this: the one workspace has them all.
export function migrateWorkspaces(registry: readonly string[], order?: readonly string[]): TabWorkspaces {
  const tabs = orderTabs(
    cleanIds(registry).map((id) => ({ id })),
    order
  ).map((t) => t.id)
  return { v: 1, workspaces: [{ id: CORE_WORKSPACE_ID, name: CORE_WORKSPACE_NAME, tabs, core: true }], active: CORE_WORKSPACE_ID, defaultId: CORE_WORKSPACE_ID, pins: [], known: [...tabs] }
}

// Tabs that arrived since the last look (registry: every optional tab id now): each joins the pick from
// Make a new tab (custom tabs, while it lasts) or the default workspace. Returns null when nothing changes.
export function reconcileWorkspaces(ws: TabWorkspaces, registry: readonly string[], now: number): TabWorkspaces | null {
  const known = new Set(ws.known)
  const arrived = cleanIds(registry).filter((id) => !known.has(id))
  if (!arrived.length) return null
  const pick = ws.newTabTo && ws.newTabTo.until > now ? ws.newTabTo : undefined
  let next: TabWorkspaces = { ...ws, known: [...ws.known, ...arrived].slice(-MAX_KNOWN) }
  let pickUsed = false
  for (const id of arrived) {
    const custom = id.startsWith('custom:')
    if (custom && pick && !pickUsed) {
      pickUsed = true
      if (pick.workspace) next = addTabTo(next, pick.workspace, id)
      continue // '' : in no workspace (the launcher still has it)
    }
    // Already placed by hand (e.g. added from the launcher before it was ever seen): leave it.
    if (next.workspaces.some((w) => w.tabs.includes(id))) continue
    next = addTabTo(next, next.defaultId, id)
  }
  if (pickUsed || (ws.newTabTo && ws.newTabTo.until <= now)) delete next.newTabTo
  return next
}

// ---- Managing workspaces (WorkspaceManager.tsx) ----

export const workspaceById = (ws: TabWorkspaces, id: string): TabWorkspace | undefined => ws.workspaces.find((w) => w.id === id)
export const activeWorkspace = (ws: TabWorkspaces): TabWorkspace => workspaceById(ws, ws.active) ?? ws.workspaces[0]

function newId(ws: TabWorkspaces, name: string): string {
  const base =
    'ws-' +
    (name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 24) || 'workspace')
  let id = base
  for (let n = 2; ws.workspaces.some((w) => w.id === id); n++) id = `${base}-${n}`
  return id
}

// A new, empty workspace after the others. Returns the same value when the name is empty or there are too many.
export function addWorkspace(ws: TabWorkspaces, name: string, tabs: readonly string[] = []): { ws: TabWorkspaces; id: string | null } {
  const clean = cleanName(name)
  if (!clean || ws.workspaces.length >= MAX_WORKSPACES) return { ws, id: null }
  const id = newId(ws, clean)
  return { ws: { ...ws, workspaces: [...ws.workspaces, { id, name: clean, tabs: cleanIds(tabs) }] }, id }
}

export function renameWorkspace(ws: TabWorkspaces, id: string, name: string): TabWorkspaces {
  const clean = cleanName(name)
  if (!clean || !workspaceById(ws, id)) return ws
  return { ...ws, workspaces: ws.workspaces.map((w) => (w.id === id ? { ...w, name: clean } : w)) }
}

export const canDeleteWorkspace = (ws: TabWorkspaces, id: string): boolean => {
  const w = workspaceById(ws, id)
  return !!w && !w.core && ws.workspaces.length > 1
}

// Deleting a workspace removes only the grouping. Its tabs stay registered, pinned and in any other
// workspace; none is deleted, closed or stopped. The active or default one moves to the first left.
export function deleteWorkspace(ws: TabWorkspaces, id: string): TabWorkspaces {
  if (!canDeleteWorkspace(ws, id)) return ws
  const workspaces = ws.workspaces.filter((w) => w.id !== id)
  const fallback = ws.defaultId !== id ? ws.defaultId : workspaces[0].id
  const next: TabWorkspaces = { ...ws, workspaces, defaultId: fallback, active: ws.active === id ? fallback : ws.active }
  if (next.newTabTo?.workspace === id) delete next.newTabTo
  return next
}

export function moveWorkspace(ws: TabWorkspaces, id: string, dir: -1 | 1): TabWorkspaces {
  const i = ws.workspaces.findIndex((w) => w.id === id)
  const j = i + dir
  if (i < 0 || j < 0 || j >= ws.workspaces.length) return ws
  const list = [...ws.workspaces]
  ;[list[i], list[j]] = [list[j], list[i]]
  return { ...ws, workspaces: list }
}

export const setDefaultWorkspace = (ws: TabWorkspaces, id: string): TabWorkspaces => (workspaceById(ws, id) ? { ...ws, defaultId: id } : ws)

export function addTabTo(ws: TabWorkspaces, workspaceId: string, tabId: string): TabWorkspaces {
  const w = workspaceById(ws, workspaceId)
  if (!w || !isId(tabId) || isFixedTab(tabId) || w.tabs.includes(tabId) || w.tabs.length >= MAX_TAB_REFS) return ws
  return { ...ws, workspaces: ws.workspaces.map((x) => (x.id === workspaceId ? { ...x, tabs: [...x.tabs, tabId] } : x)) }
}

// Takes the tab off this workspace's bar. The tab itself, its page, its data and its other workspaces are untouched.
export function removeTabFrom(ws: TabWorkspaces, workspaceId: string, tabId: string): TabWorkspaces {
  const w = workspaceById(ws, workspaceId)
  if (!w || !w.tabs.includes(tabId)) return ws
  return { ...ws, workspaces: ws.workspaces.map((x) => (x.id === workspaceId ? { ...x, tabs: x.tabs.filter((t) => t !== tabId) } : x)) }
}

export const workspacesOf = (ws: TabWorkspaces, tabId: string): TabWorkspace[] => ws.workspaces.filter((w) => w.tabs.includes(tabId))

// ---- Pins ----

export const isPinned = (ws: TabWorkspaces, id: string): boolean => ws.pins.includes(id)
export function pinTab(ws: TabWorkspaces, id: string): TabWorkspaces {
  if (!isId(id) || isFixedTab(id) || ws.pins.includes(id) || ws.pins.length >= 200) return ws
  return { ...ws, pins: [...ws.pins, id] }
}
export const unpinTab = (ws: TabWorkspaces, id: string): TabWorkspaces => (ws.pins.includes(id) ? { ...ws, pins: ws.pins.filter((p) => p !== id) } : ws)

// Move one item of a list so it sits at `toIndex` among `visible` (the ones on the bar, in their order);
// items in the list but not visible (hidden in this project, overflowed) keep their slots.
function moveAmong(list: readonly string[], visible: readonly string[], id: string, toIndex: number): string[] | null {
  const from = visible.indexOf(id)
  if (from < 0) return null
  const to = Math.max(0, Math.min(visible.length - 1, Math.trunc(toIndex)))
  if (to === from) return null
  const nextVisible = visible.filter((v) => v !== id)
  nextVisible.splice(to, 0, id)
  const shown = new Set(visible)
  let i = 0
  return list.map((t) => (shown.has(t) ? nextVisible[i++] : t))
}

export function movePin(ws: TabWorkspaces, visible: readonly string[], id: string, toIndex: number): TabWorkspaces {
  const next = moveAmong(ws.pins, visible.filter((v) => ws.pins.includes(v)), id, toIndex)
  return next ? { ...ws, pins: next } : ws
}

export function moveTabInWorkspace(ws: TabWorkspaces, workspaceId: string, visible: readonly string[], id: string, toIndex: number): TabWorkspaces {
  const w = workspaceById(ws, workspaceId)
  if (!w) return ws
  const next = moveAmong(w.tabs, visible.filter((v) => w.tabs.includes(v)), id, toIndex)
  return next ? { ...ws, workspaces: ws.workspaces.map((x) => (x.id === workspaceId ? { ...x, tabs: next } : x)) } : ws
}

// The workspace's tabs back in the bar's default order (Reset tab order).
export function resetWorkspaceOrder(ws: TabWorkspaces, workspaceId: string, registry: readonly string[]): TabWorkspaces {
  const w = workspaceById(ws, workspaceId)
  if (!w) return ws
  const rank = new Map(registry.map((id, i) => [id, i] as const))
  const tabs = [...w.tabs].sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9))
  return { ...ws, workspaces: ws.workspaces.map((x) => (x.id === workspaceId ? { ...x, tabs } : x)) }
}

// ---- The bar ----

export type BarRole = 'fixed' | 'pinned' | 'workspace' | 'visiting'
export interface BarItem {
  id: string
  role: BarRole
}

// What the bar holds, in display order: Threads and Mail, the pinned tabs, the active workspace's tabs,
// then the open tab when it is in neither ("visiting": opened from the launcher, kept in view while open).
// available: the tab ids this project shows (registry minus hidden), in default order.
export function barItems(ws: TabWorkspaces, available: readonly string[], selected: string): BarItem[] {
  const have = new Set(available)
  const out: BarItem[] = []
  const seen = new Set<string>()
  const push = (id: string, role: BarRole) => {
    if (seen.has(id) || !have.has(id)) return
    seen.add(id)
    out.push({ id, role })
  }
  for (const id of FIXED_TABS) push(id, 'fixed')
  for (const id of ws.pins) push(id, 'pinned')
  for (const id of activeWorkspace(ws).tabs) push(id, 'workspace')
  if (selected) push(selected, 'visiting')
  return out
}

// The room for the workspace's tabs, from the lane's measurements (ProjectPanel.tsx). inner: the tabs' row width
// inside its padding; more: More's drawn width plus the gap before it (0 while More isn't shown); ownRow: the tabs
// sit on a row of their own under More (a narrow lane, tabLane.css @container lane (max-width: 470px)).
// More's width counts as the tabs' room only when More shares their row: there, hiding More gives its width back.
// On their own row it never was theirs, so it isn't counted and fitTabs keeps no room for it either. Counting it
// there made the bar flip for ever (More shown: everything fits, so More hides; then not everything fits, so More
// shows...), React's "Maximum update depth exceeded" (#185) at start-up on a laptop, 19 Nov 2026.
export interface LaneRoom {
  avail: number
  moreW: number // the room fitTabs keeps for More (0: not on the tabs' row, or not drawn yet)
  ownRow: boolean
}
export function laneRoom(inner: number, more: number, ownRow: boolean): LaneRoom {
  const ok = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0)
  if (ownRow) return { avail: Math.floor(ok(inner)), moreW: 0, ownRow: true }
  return { avail: Math.floor(ok(inner) + ok(more)), moreW: ok(more), ownRow: false }
}

// The room the bar is fitted to, held steady while the lane and its tabs stay the same (ProjectPanel.tsx). More's
// drawn width depends on the fit itself: its count ("More 10" is wider than "More 11" in proportional digits, as in
// Segoe UI and SF Pro), and the room is measured to the pixel, so it can wobble by one. Fitted straight to the newest
// measure, a tab on the edge moved into More, More got narrower, the tab fitted again, More got wider... and the bar
// flickered for ever, a frame or two apart, so the per-frame guard never caught it (the owner's recording, 3 Dec 2026).
// Within one `key` (the lane's own width and everything the fit depends on) the room only shrinks (More's widest
// width, the smallest room), so the fit settles in a step or two; a real change (a resize, a tab added, a badge,
// another theme) makes a new key and starts afresh. A room growing by more than the pixel wobble (another part of the
// bar, such as the alarm clock, giving its width back) is taken too.
export interface SteadyRoom {
  key: string
  avail: number
  moreW: number
}
const ROOM_WOBBLE = 2 // px: the most the measured room moves when only More's width changes (rounding)
export function steadyRoom(prev: SteadyRoom | null, key: string, avail: number, moreW: number): SteadyRoom {
  if (!prev || prev.key !== key) return { key, avail, moreW }
  return {
    key,
    avail: avail > prev.avail + ROOM_WOBBLE ? avail : Math.min(prev.avail, avail),
    moreW: Math.max(prev.moreW, moreW),
  }
}

// Which of the bar's non-fixed tabs fit, the rest going under More. Priority (the owner's order): the open
// tab, the pinned tabs, tabs picked from More this session (newest first), then the workspace's order.
// Every tab keeps its readable width (no squeezing); the shown ones keep display order.
// widths: each tab's width in px; avail: the room for them; moreWidth: the More button's width.
export function fitTabs(items: readonly BarItem[], widths: ReadonlyMap<string, number> | Record<string, number>, avail: number, moreWidth: number, selected: string, promoted: readonly string[] = [], gap = 2): { shown: string[]; overflow: string[] } {
  const w = (id: string) => (widths instanceof Map ? widths.get(id) : (widths as Record<string, number>)[id]) ?? 80
  const flexible = items.filter((i) => i.role !== 'fixed')
  const total = flexible.reduce((s, i) => s + w(i.id) + gap, 0)
  if (total <= avail) return { shown: flexible.map((i) => i.id), overflow: [] }
  const rank = (i: BarItem): number => {
    if (i.id === selected) return 0
    if (i.role === 'pinned') return 1
    const p = promoted.indexOf(i.id)
    if (p >= 0) return 2 + p / 1000
    return 3
  }
  const byPriority = flexible.map((item, order) => ({ item, order, r: rank(item) })).sort((a, b) => a.r - b.r || a.order - b.order)
  const room = Math.max(0, avail - moreWidth)
  const keep = new Set<string>()
  let used = 0
  for (const { item } of byPriority) {
    const need = w(item.id) + gap
    // The open tab always shows; then by priority. One that doesn't fit goes under More, and smaller ones after
    // it may still use the room left, so the bar never shows an empty gap before More.
    if (item.id === selected || used + need <= room) {
      keep.add(item.id)
      used += need
    }
  }
  const shown = flexible.filter((i) => keep.has(i.id)).map((i) => i.id)
  const overflow = flexible.filter((i) => !keep.has(i.id)).map((i) => i.id)
  return { shown, overflow }
}

// A tab picked from More moves to the front of this session's promoted list (in view next time it fits).
export const promote = (list: readonly string[], id: string, max = 8): string[] => [id, ...list.filter((x) => x !== id)].slice(0, max)

// Switching workspace: the open tab stays when it is Threads or Mail, pinned, or in the destination workspace;
// otherwise the lane goes back to Threads. The tab's page is not closed: it stays loaded as when you pick
// Threads yourself, and it is still in its workspace, the launcher and Recent.
export function switchWorkspace(ws: TabWorkspaces, to: string, selected: string): { ws: TabWorkspaces; tab: string } {
  const target = workspaceById(ws, to)
  if (!target) return { ws, tab: selected }
  const next = { ...ws, active: to }
  const stays = isFixedTab(selected) || ws.pins.includes(selected) || target.tabs.includes(selected)
  return { ws: next, tab: stays ? selected : 'threads' }
}

// ---- Badges ----

// A workspace's total: each tab on its bar counted once (pinned and in the list counts once; Threads and
// Mail are their own and not counted here). Reading a total never marks anything read.
export function workspaceBadgeTotal(ws: TabWorkspaces, workspaceId: string, badges: Readonly<Record<string, number>>, available?: readonly string[]): number {
  const w = workspaceById(ws, workspaceId)
  if (!w) return 0
  const have = available ? new Set(available) : null
  const ids = new Set<string>([...ws.pins, ...w.tabs])
  let sum = 0
  for (const id of ids) if (!isFixedTab(id) && (!have || have.has(id))) sum += Math.max(0, Math.floor(badges[id] ?? 0))
  return sum
}

export function badgeSum(ids: readonly string[], badges: Readonly<Record<string, number>>): number {
  let sum = 0
  for (const id of new Set(ids)) sum += Math.max(0, Math.floor(badges[id] ?? 0))
  return sum
}

// ---- Recent (the launcher's light history) ----

export function pushRecent(list: readonly string[], id: string, max = MAX_RECENT): string[] {
  if (!isId(id)) return [...list]
  return [id, ...list.filter((x) => x !== id)].slice(0, max)
}
export function parseRecent(raw: string | null): string[] {
  try {
    const v = JSON.parse(raw ?? '[]')
    return Array.isArray(v) ? v.filter(isId).slice(0, MAX_RECENT) : []
  } catch {
    return []
  }
}

// ---- The launcher's search (TabLauncher.tsx): light metadata only, never a tab's contents ----

export type LauncherKind = 'built-in' | 'custom' | 'optional' | 'labs'
export type LauncherStatus = 'shown' | 'hidden' | 'not-installed' | 'labs-off'
export interface LauncherEntry {
  id: string
  label: string
  kind: LauncherKind
  description: string
  status: LauncherStatus
  badge: number
}
export type LauncherFilter = 'all' | 'recent' | 'pinned' | 'custom' | 'unassigned' | `ws:${string}`

export const KIND_WORDS: Record<LauncherKind, string> = { 'built-in': 'Built-in tab', custom: 'Custom tab', optional: 'Optional tab', labs: 'Labs tab' }

// The entries that match a query and a filter, best first. Matches tab names, custom titles, descriptions
// and workspace names. With no query: Recent keeps recency, everything else the registry's order.
export function searchTabs(entries: readonly LauncherEntry[], query: string, filter: LauncherFilter, ws: TabWorkspaces, recent: readonly string[]): LauncherEntry[] {
  let list: LauncherEntry[]
  const inAny = new Set(ws.workspaces.flatMap((w) => w.tabs))
  if (filter === 'recent') {
    const byId = new Map(entries.map((e) => [e.id, e] as const))
    list = recent.map((id) => byId.get(id)).filter((e): e is LauncherEntry => !!e)
  } else if (filter === 'pinned') {
    const byId = new Map(entries.map((e) => [e.id, e] as const))
    list = ws.pins.map((id) => byId.get(id)).filter((e): e is LauncherEntry => !!e)
  } else if (filter === 'custom') list = entries.filter((e) => e.kind === 'custom')
  else if (filter === 'unassigned') list = entries.filter((e) => !isFixedTab(e.id) && !inAny.has(e.id))
  else if (filter.startsWith('ws:')) {
    const w = workspaceById(ws, filter.slice(3))
    const byId = new Map(entries.map((e) => [e.id, e] as const))
    list = w ? w.tabs.map((id) => byId.get(id)).filter((e): e is LauncherEntry => !!e) : []
  } else list = [...entries]
  const q = query.trim().toLowerCase()
  if (!q) return list
  const words = q.split(/\s+/).filter(Boolean)
  const wsNames = new Map<string, string>()
  for (const e of list) wsNames.set(e.id, workspacesOf(ws, e.id).map((w) => w.name.toLowerCase()).join(' '))
  const scored: { e: LauncherEntry; s: number; i: number }[] = []
  list.forEach((e, i) => {
    const name = e.label.toLowerCase()
    const hay = `${name} ${e.id.toLowerCase()} ${e.description.toLowerCase()} ${KIND_WORDS[e.kind].toLowerCase()} ${wsNames.get(e.id) ?? ''}`
    if (!words.every((w) => hay.includes(w))) return
    let s = 0
    if (name === q) s += 100
    else if (name.startsWith(q)) s += 60
    else if (name.split(/[\s.&-]+/).some((part) => part.startsWith(words[0]))) s += 40
    else if (name.includes(words[0])) s += 25
    else if ((wsNames.get(e.id) ?? '').includes(words[0])) s += 10
    scored.push({ e, s, i })
  })
  return scored.sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.e)
}
