// The project side's tabs, in order (ProjectPanel.tsx). Every project has all
// of them. Evani.dev (the live game engine, EvaniDevPanel.tsx) sits right
// after Evani.app (the Evani website, WebsitePanel.tsx), and Motion (motion
// graphics built live as code, MotionPanel.tsx) right after Evani.dev, then Evani.Live Stream (an
// AI-run live studio that streams to YouTube, LiveStreamPanel.tsx). Evani.Collaborate (Labs: off the bar
// until Settings › Tabs › Labs switches it on, CollaboratePanel.tsx) sits after App Studio.

import { notInstalledTabs, type TabInstallSettings } from './tabCatalog'
import { labsOff, type LabsSettings } from './collab'

export type ProjectTab =
  | 'threads'
  | 'mail'
  | 'website'
  | 'evanidev'
  | 'motion'
  | 'live'
  | 'workflows'
  | 'map'
  | 'files'
  | 'git'
  | 'github'
  | 'mcp'
  | 'viewer'
  | 'next'
  | 'design'
  | 'studio'
  | 'collab'
  | 'costs'
  | 'disk'
  | 'browser'
  | 'x'
  | 'every'

export const PROJECT_TABS: readonly { id: ProjectTab; label: string }[] = [
  { id: 'threads', label: 'Threads' },
  { id: 'mail', label: 'Evani.Mail' },
  { id: 'website', label: 'Evani.app' },
  { id: 'evanidev', label: 'Evani.dev' },
  { id: 'motion', label: 'Evani.Motion' },
  { id: 'live', label: 'Evani.live' },
  { id: 'workflows', label: 'Evani.Workflows' }, // drawn as [E].Workflows on the bar (evaniTabLabel.ts)
  { id: 'map', label: 'Evani.Map' }, // the project's knowledge graph (EvaniMapPanel.tsx, docs/evani-map.md)
  { id: 'files', label: 'Files' },
  { id: 'git', label: 'Git' },
  { id: 'github', label: 'GitHub' },
  { id: 'mcp', label: 'MCP & plugins' },
  { id: 'viewer', label: 'Viewer' },
  { id: 'next', label: 'Next steps' },
  { id: 'design', label: 'Design' },
  { id: 'studio', label: 'App Studio' },
  { id: 'collab', label: 'Evani.Collaborate' },
  { id: 'costs', label: 'Costs' },
  { id: 'browser', label: 'Browser' },
  { id: 'x', label: 'X' }
]

// EVANI AI's own tabs: on her bar only, after the project tabs (ProjectPanel.tsx), never in a project. Disk clean-up
// lives here alone, covering the whole PC and every project at once (DiskAllProjectsPanel.tsx; docs/disk-cleanup.md,
// "Disk clean-up lives in EVANI AI only"; see SAFE-46, 2 Dec 2026). Her "Every project" tab comes after these (drawn by
// TessThreads).
export const EVANI_AI_TABS: readonly { id: ProjectTab; label: string }[] = [{ id: 'disk', label: 'Disk clean-up' }]

// Tabs that are always there, in every project: no path may close or remove
// them (the tab bar marks them). Since Settings › Tabs, the owner can still hide
// them like any other tab; only Threads can never be hidden (ALWAYS_SHOWN_TABS).
export const LOCKED_PROJECT_TABS: ReadonlySet<ProjectTab> = new Set<ProjectTab>(['website'])

// ---- Which tabs show (Settings › Tabs, right-click a tab, Customize tabs…) ----
// A default list for every project (Settings › Tabs: `settings.defaultHiddenTabs`,
// the tabs that are off by default), and each project's own choice on top of it:
//   project `hiddenTabs`  off in this project, whatever the default says
//   project `shownTabs`   on in this project, whatever the default says
//   neither               use the default (unset default: shown)
// Hiding only takes the tab off the bar: nothing is deleted, unloaded or changed,
// and turning it back on brings it back as it was. While a tab is hidden, that
// project's agents can't use its tools (src/shared/tabTools.ts) unless they ask
// and the user says Show (request_tab). All three are opt-out lists, so tabs added
// later, custom tabs included, start visible everywhere, and a version that only
// knows `hiddenTabs` still reads every project's own "off" choices.
// Pure: no Electron or React. tests/tabVisibility.test.mjs, tests/tabDefaults.test.mjs.

// Threads (the main chat) is always shown: the owner's rule.
export const ALWAYS_SHOWN_TABS: ReadonlySet<string> = new Set<string>(['threads'])

// Where a hidden tab's view falls back to.
export const FALLBACK_TAB: ProjectTab = 'threads'

// One row in the registry: a built-in tab, or a custom tab (user-made tabs plug
// in here by id, e.g. "custom:notes", when they exist; there are none yet).
export interface TabEntry {
  id: string
  label: string
  custom?: boolean
}

// Every tab a project can show, in tab-bar order: the built-in ones, then custom ones.
export function tabRegistry(custom: readonly TabEntry[] = []): TabEntry[] {
  const builtIn = new Set<string>(PROJECT_TABS.map((t) => t.id))
  const extra = custom.filter((t) => t.id && !builtIn.has(t.id) && !ALWAYS_SHOWN_TABS.has(t.id)).map((t) => ({ id: t.id, label: t.label, custom: true }))
  return [...PROJECT_TABS.map((t) => ({ id: t.id as string, label: t.label })), ...extra]
}

export const canHideTab = (id: string): boolean => !!id && !ALWAYS_SHOWN_TABS.has(id)

// Is `id` shown in a project with this hidden list? (Unset list: every tab is shown.)
export function isTabShown(hiddenTabs: readonly string[] | undefined, id: string): boolean {
  if (!canHideTab(id)) return true
  return !(hiddenTabs ?? []).includes(id)
}

// The project's hidden list, cleaned (no tab that can't be hidden, no repeats).
export function cleanHiddenTabs(hiddenTabs: unknown): string[] {
  if (!Array.isArray(hiddenTabs)) return []
  const out: string[] = []
  for (const id of hiddenTabs) if (typeof id === 'string' && canHideTab(id) && !out.includes(id)) out.push(id)
  return out
}

// The new hidden list after turning one tab on (shown) or off. Undefined when
// nothing is hidden (the project saves no list). Threads and locked tabs can't be hidden.
export function withTabShown(hiddenTabs: readonly string[] | undefined, id: string, shown: boolean): string[] | undefined {
  const list = cleanHiddenTabs(hiddenTabs).filter((t) => t !== id)
  if (!shown && canHideTab(id)) list.push(id)
  return list.length ? list : undefined
}

// The tabs to put on the bar, in their usual order.
export function visibleTabs<T extends { id: string }>(tabs: readonly T[], hiddenTabs: readonly string[] | undefined): T[] {
  return tabs.filter((t) => isTabShown(hiddenTabs, t.id))
}

// The open tab, or Threads when the open one is hidden.
export function fallbackTab<T extends string>(current: T, hiddenTabs: readonly string[] | undefined): T | typeof FALLBACK_TAB {
  return isTabShown(hiddenTabs, current) ? current : FALLBACK_TAB
}

// ---- The default list and each project's own choice ----

// What a project has for one tab: its own on or off, or the default.
export type TabChoice = 'shown' | 'hidden' | 'default'

// The parts of a project that say which tabs it shows.
export interface ProjectTabLists {
  hiddenTabs?: readonly string[]
  shownTabs?: readonly string[]
}

// The tabs hidden in a project: the default list plus its own "off" tabs, minus its own "on" tabs.
// Everything that hides a tab or closes its tools reads this (the tab bar, request_tab, tool guards).
export function effectiveHiddenTabs(project: ProjectTabLists | null | undefined, defaultHidden: readonly string[] | undefined): string[] {
  const shown = new Set(cleanHiddenTabs(project?.shownTabs))
  const out: string[] = []
  for (const id of [...cleanHiddenTabs(defaultHidden), ...cleanHiddenTabs(project?.hiddenTabs)]) if (!shown.has(id) && !out.includes(id)) out.push(id)
  return out
}

// The same, from a project and the app's settings (unset settings: no default list), plus the
// optional tabs not installed (src/shared/tabCatalog.ts): those are off in every project,
// whatever a project's own choice says, until installed in Settings › Tabs › Optional. Labs tabs
// (src/shared/collab.ts) are off the same way until Settings › Tabs › Labs switches them on.
export const hiddenTabsFor = (project: ProjectTabLists | null | undefined, settings: ({ defaultHiddenTabs?: readonly string[] } & TabInstallSettings & LabsSettings) | null | undefined): string[] => {
  const out = effectiveHiddenTabs(project, settings?.defaultHiddenTabs)
  for (const id of [...notInstalledTabs(settings), ...labsOff(settings)]) if (!out.includes(id)) out.push(id)
  return out
}

// The project's own choice for one tab. A tab in both lists (a hand edit) counts as on.
export function projectTabChoice(project: ProjectTabLists | null | undefined, id: string): TabChoice {
  if (!canHideTab(id)) return 'default'
  if (cleanHiddenTabs(project?.shownTabs).includes(id)) return 'shown'
  if (cleanHiddenTabs(project?.hiddenTabs).includes(id)) return 'hidden'
  return 'default'
}

// A project's lists after setting one tab's choice. An empty list is left out
// (undefined), so a project with no choices of its own saves nothing.
export function withProjectTabChoice(project: ProjectTabLists | null | undefined, id: string, choice: TabChoice): { hiddenTabs?: string[]; shownTabs?: string[] } {
  const hidden = cleanHiddenTabs(project?.hiddenTabs).filter((t) => t !== id)
  const shown = cleanHiddenTabs(project?.shownTabs).filter((t) => t !== id)
  if (canHideTab(id) && choice === 'hidden') hidden.push(id)
  if (canHideTab(id) && choice === 'shown') shown.push(id)
  return { hiddenTabs: hidden.length ? hidden : undefined, shownTabs: shown.length ? shown : undefined }
}

// The choice that makes a tab shown (or hidden) in a project with the least of its
// own: "use the default" when the default already does it, else the project's own.
// (Customize tabs' switches and request_tab's Show.)
export function choiceFor(defaultHidden: readonly string[] | undefined, id: string, shown: boolean): TabChoice {
  const offByDefault = !isTabShown(defaultHidden, id)
  if (shown) return offByDefault ? 'shown' : 'default'
  return offByDefault ? 'default' : 'hidden'
}

// Write a project's lists back onto it: set, or removed when empty.
export function applyTabLists(target: { hiddenTabs?: string[]; shownTabs?: string[] }, lists: { hiddenTabs?: string[]; shownTabs?: string[] }): void {
  if (lists.hiddenTabs?.length) target.hiddenTabs = lists.hiddenTabs
  else delete target.hiddenTabs
  if (lists.shownTabs?.length) target.shownTabs = lists.shownTabs
  else delete target.shownTabs
}

// How many tabs a project sets itself (for "Reset to default").
export const projectTabOverrides = (project: ProjectTabLists | null | undefined): number =>
  new Set([...cleanHiddenTabs(project?.hiddenTabs), ...cleanHiddenTabs(project?.shownTabs)]).size

// A tab's name for people ("Mail", "X", "Evani.dev"); the id if it isn't known.
export function tabLabel(id: string, custom: readonly TabEntry[] = []): string {
  return tabRegistry(custom).find((t) => t.id === id)?.label ?? EVANI_AI_TABS.find((t) => t.id === id)?.label ?? id
}

// A tab named by an agent or a person: its id ("mail") or its label ("Mail", "next steps"), any case.
export function findTab(name: string, custom: readonly TabEntry[] = []): TabEntry | null {
  const want = String(name ?? '').trim().toLowerCase()
  if (!want) return null
  const all = tabRegistry(custom)
  // The full name, the id, or the name without its "Evani." ("workflows" for Evani.Workflows, "link" for Evani.Link).
  return all.find((t) => t.id.toLowerCase() === want || t.label.toLowerCase() === want) ?? all.find((t) => t.label.toLowerCase() === 'evani.' + want) ?? null
}
