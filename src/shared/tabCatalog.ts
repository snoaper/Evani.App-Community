// The tabs catalog (Settings › Tabs › Default and Optional). Every built-in project tab is in it:
//   default    built in and always there (the owner can still hide one: Customize tabs)
//   optional   made by Evani, off until someone installs it in Settings › Tabs › Optional.
//              Installed: on the tab bar in every project, kept after a restart, and updated with
//              the app (its code ships inside Evani.App; platform/protocol/tabCatalog.ts).
// Not installed, an optional tab is treated like a hidden tab everywhere (hiddenTabsFor in
// projectTabs.ts): off the tab bar and its tools closed to agents, until the user installs it in
// Settings or on request_tab's Install card (src/main/tabAccessCore.ts). Uninstall only takes it
// away again; its saved sign-in and data stay unless the user also confirms deleting them.
// Pure: no Electron or React; only a type import from projectTabs.ts (which imports this file).
// tests/tabCatalog.test.mjs.

import type { ProjectTab } from './projectTabs'
import { OPTIONAL_TAB_ENTRIES, type OptionalTabEntry } from '../../platform/protocol/tabCatalog'
import { LABS_TABS, isLabsTab, labsOn, type LabsSettings } from './collab'

export { OPTIONAL_TAB_ENTRIES, TAB_CATALOG_PATH, offeredTabIds } from '../../platform/protocol/tabCatalog'
export type { OptionalTabEntry } from '../../platform/protocol/tabCatalog'

// labs: an early feature made by Evani, off the tab bar until Settings › Tabs › Labs switches it on
// (src/shared/collab.ts). Its code ships in the app; nothing is installed or downloaded.
export type TabKind = 'default' | 'optional' | 'labs'

export interface CatalogTab {
  id: ProjectTab
  kind: TabKind
  name: string
  description: string
  usedFor: string // what it's for, in a few words: the orchestrator matches tabs to jobs with it
}

const d = (id: ProjectTab, name: string, description: string, usedFor: string): CatalogTab => ({ id, kind: 'default', name, description, usedFor })

// Every built-in tab: the default ones in tab-bar order, then the optional ones (PROJECT_TABS has all of
// them in bar order; tests check the two agree).
export const TAB_CATALOG: readonly CatalogTab[] = [
  d('threads', 'Threads', 'Every agent the orchestrator starts, with what it is doing and found.', 'Following and steering the project’s work.'),
  d('mail', 'Evani.Mail', 'The project’s own email accounts: read, search and send.', 'Email for the project.'),
  d('website', 'Evani.app', 'The Evani library: browse, download and publish playgrounds and models.', 'The Evani library.'),
  d('evanidev', 'Evani.dev', 'A live game engine to build and try small games and worlds.', 'Building and playing games live.'),
  d('motion', 'Evani.Motion', 'Short animations made as code, with sound, saved as video or GIF.', 'Motion graphics and short videos.'),
  d('workflows', 'Evani.Workflows', 'Step-by-step recipes helpers follow, drawn as flowcharts, with their recent runs.', 'Work done the same way every time.'),
  d('map', 'Evani.Map', 'A map of the project: its files, what is in them and what uses what, in groups you can open.', 'Seeing how the project’s files connect.'),
  d('files', 'Files', 'The files agents read and change, and the project’s folder.', 'Browsing project files.'),
  d('git', 'Git', 'The project’s saved history and the changes waiting to be saved.', 'Saved history of changes.'),
  d('github', 'GitHub', 'Put the project online as a GitHub repository.', 'GitHub repositories.'),
  d('mcp', 'MCP & plugins', 'Extra tools for agents, switched on per project.', 'Connecting extra tools.'),
  d('viewer', 'Viewer', 'Look at and approve 3D models, textures and scenes.', 'Reviewing 3D assets.'),
  d('next', 'Next steps', 'The project’s ranked to-do list.', 'Planning what comes next.'),
  d('design', 'Design', 'The project’s design components and their changes.', 'Design components.'),
  d('studio', 'App Studio', 'Before-and-after reviews of app screens on phone and tablet frames.', 'Reviewing app screens.'),
  d('costs', 'Costs', 'What the project’s work has cost.', 'Spending on AI work.'),
  d('browser', 'Browser', 'Any web page, marked up for the orchestrator.', 'Web pages and previews.'),
  ...OPTIONAL_TAB_ENTRIES.map((e: OptionalTabEntry): CatalogTab => ({ id: e.id as ProjectTab, kind: 'optional', name: e.name, description: e.description, usedFor: e.usedFor })),
  ...LABS_TABS.map((e): CatalogTab => ({ id: e.id as ProjectTab, kind: 'labs', name: e.name, description: e.description, usedFor: 'Working on one project with other Evani users and their agents: a shared folder, a group chat, one writer per file.' }))
]

export const OPTIONAL_TABS: readonly CatalogTab[] = TAB_CATALOG.filter((t) => t.kind === 'optional')
export const LABS_CATALOG_TABS: readonly CatalogTab[] = TAB_CATALOG.filter((t) => t.kind === 'labs')
export const DEFAULT_TABS: readonly CatalogTab[] = TAB_CATALOG.filter((t) => t.kind === 'default')
const OPTIONAL_IDS: ReadonlySet<string> = new Set(OPTIONAL_TABS.map((t) => t.id))

export const isOptionalTab = (id: string): boolean => OPTIONAL_IDS.has(String(id ?? ''))
export const catalogTab = (id: string): CatalogTab | null => TAB_CATALOG.find((t) => t.id === id) ?? null

// ---- Install state (settings.installedTabs, saved with the app's settings) ----

export type InstallVia = 'settings' | 'card' | 'upgrade'
export interface InstalledTab {
  at: number
  via: InstallVia // Settings › Tabs, request_tab's Install card, or the one-time upgrade check
  source?: 'server' | 'built-in' // the catalog came from the Evani server, or the app's own copy (offline)
}
export interface TabInstallSettings {
  installedTabs?: Record<string, InstalledTab>
}

export function isTabInstalled(settings: TabInstallSettings | null | undefined, id: string): boolean {
  if (!isOptionalTab(id)) return true // default tabs are always there
  const rec = settings?.installedTabs?.[id]
  return !!rec && typeof rec === 'object'
}

// The optional tabs not installed (treated as hidden in every project).
export const notInstalledTabs = (settings: TabInstallSettings | null | undefined): string[] => OPTIONAL_TABS.filter((t) => !isTabInstalled(settings, t.id)).map((t) => t.id)

// The settings' list after installing (or uninstalling) one optional tab. Undefined: none installed.
export function withTabInstalled(list: Record<string, InstalledTab> | undefined, id: string, rec: InstalledTab | null): Record<string, InstalledTab> | undefined {
  const next: Record<string, InstalledTab> = {}
  for (const [k, v] of Object.entries(list ?? {})) if (isOptionalTab(k) && v && typeof v === 'object' && k !== id) next[k] = v
  if (rec && isOptionalTab(id)) next[id] = rec
  return Object.keys(next).length ? next : undefined
}

// The tabs a list (Settings, Customize tabs, the tab bar) shows: default and custom tabs, optional
// tabs only once installed, and Labs tabs only once switched on.
export function installedOnly<T extends { id: string }>(tabs: readonly T[], settings: (TabInstallSettings & LabsSettings) | null | undefined): T[] {
  return tabs.filter((t) => isTabInstalled(settings, t.id) && (!isLabsTab(t.id) || labsOn(settings, t.id)))
}

// ---- The one-time upgrade check ----
// Profiles from before the catalog keep the tabs they use: an optional tab with any sign of use
// is marked installed once (via 'upgrade'). Run once per profile (settings.tabCatalogChecked);
// a fresh profile has no signs, so nothing is installed, and an uninstall later is never undone.
// Each tab is judged by the check version it joined the catalog in (CHECKED_IN): a profile that was
// already checked at version 1 (X account) is checked once more, for Live Stream only, at version 2.

export const TAB_CATALOG_CHECK = 2
const CHECKED_IN: Readonly<Record<string, number>> = { x: 1, live: 2 }

export interface UsageSigns {
  // Per optional tab id: what was found (plain words, for the log), empty when none.
  [tabId: string]: string[]
}

// Signs the X account tab was used, from what's on disk and in the projects (src/main/tabCatalog.ts reads them).
export interface XUsageFacts {
  projectsShowingX: string[] // projects whose own choice is "on" for the X tab
  xWebProjects: string[] // projects with a saved X sign-in or page state (x-web/<project>/)
  xShareSignedIn: boolean // a connected X account for Share to X (x-share/config.json, secrets.bin)
  xShareDrafts: number // saved X drafts (x-share/drafts/*.json)
  xShareHistory: boolean // posts made from Evani.App (x-share/history.json)
}

export function xUsageSigns(f: XUsageFacts): string[] {
  const out: string[] = []
  if (f.xWebProjects.length) out.push(`saved X sign-in or state in ${f.xWebProjects.length} project${f.xWebProjects.length === 1 ? '' : 's'}`)
  if (f.xShareSignedIn) out.push('a signed-in X account')
  if (f.xShareDrafts > 0) out.push(`${f.xShareDrafts} saved X draft${f.xShareDrafts === 1 ? '' : 's'}`)
  if (f.xShareHistory) out.push('posts made from Evani.App')
  if (f.projectsShowingX.length) out.push(`the X tab turned on in ${f.projectsShowingX.length} project${f.projectsShowingX.length === 1 ? '' : 's'}`)
  return out
}

// Signs the Live Stream tab was used (src/main/tabCatalog.ts reads them). Only deliberate use counts:
// the studio saves its files only when someone changes a setting, picks a source or signs in.
export interface LiveUsageFacts {
  savedStudios: number // saved stream settings, details or chosen source (live-studio/<project>.json)
  youtubeChannel: boolean // a remembered YouTube channel name (live-studio/youtube.json)
  keptSignIns: string[] // Live Stream's entries in the key vault: Google sign-in key, YouTube sign-in, stream key
  projectsShowingLive: string[] // projects whose own choice is "on" for the Live Stream tab
  tabCardClosed: boolean // the Live Stream tab's first-open card was closed (toursSeen "tabcard:live")
}

export function liveUsageSigns(f: LiveUsageFacts): string[] {
  const out: string[] = []
  if (f.savedStudios > 0) out.push(`saved stream settings in ${f.savedStudios} project${f.savedStudios === 1 ? '' : 's'}`)
  if (f.youtubeChannel) out.push('a remembered YouTube channel')
  if (f.keptSignIns.length) out.push(`a saved ${f.keptSignIns.join(' and ')}`)
  if (f.projectsShowingLive.length) out.push(`the Evani.live tab turned on in ${f.projectsShowingLive.length} project${f.projectsShowingLive.length === 1 ? '' : 's'}`)
  if (f.tabCardClosed) out.push('the Evani.live tab opened before')
  return out
}

export interface CatalogCheckSettings extends TabInstallSettings {
  tabCatalogChecked?: number
}

// Apply the upgrade check to the settings (in place). Returns the tabs it installed. Does nothing
// when it already ran; an optional tab already installed (or uninstalled after a check) is left as it is,
// and so is one an earlier check version already judged.
export function applyUpgradeCheck(settings: CatalogCheckSettings, signs: UsageSigns, now: number): string[] {
  const was = settings.tabCatalogChecked ?? 0
  if (was >= TAB_CATALOG_CHECK) return []
  const added: string[] = []
  for (const t of OPTIONAL_TABS) {
    if ((CHECKED_IN[t.id] ?? 1) <= was) continue // judged by an earlier check; an uninstall since is never undone
    if (isTabInstalled(settings, t.id) || !signs[t.id]?.length) continue
    const list = withTabInstalled(settings.installedTabs, t.id, { at: now, via: 'upgrade' })
    if (list) settings.installedTabs = list
    added.push(t.id)
  }
  settings.tabCatalogChecked = TAB_CATALOG_CHECK
  return added
}

// ---- The orchestrator's note ----

// Optional tabs not installed, with what each is for, and how to ask for one. Empty when all are installed.
// The optional tabs nobody installed, by name and tab id (the orchestrator's core line, TOOL-19).
export function optionalTabNames(settings: TabInstallSettings | null | undefined): string {
  return OPTIONAL_TABS.filter((t) => !isTabInstalled(settings, t.id)).map((t) => `${t.name} ("${t.id}")`).join(', ')
}

export function optionalTabsPromptNote(settings: TabInstallSettings | null | undefined): string {
  const missing = OPTIONAL_TABS.filter((t) => !isTabInstalled(settings, t.id))
  if (!missing.length) return ''
  const list = missing.map((t) => `${t.name} (tab "${t.id}"): ${t.usedFor}`).join(' ')
  return optionalTabsText(list)
}

import { optionalTabsText } from './bible/tools' // words: the Evani Bible
// ---- request_tab's Install card ----

const INSTALL_PREFIX = 'tabinstall:'
export const tabInstallKey = (id: string, tab: string) => `${INSTALL_PREFIX}${id}:${tab}`
export const isTabInstallKey = (key: string | undefined | null): boolean => !!key && key.startsWith(INSTALL_PREFIX)
export function tabOfInstallKey(key: string | undefined | null): string | null {
  if (!isTabInstallKey(key)) return null
  const rest = key!.slice(INSTALL_PREFIX.length)
  const at = rest.indexOf(':')
  const tab = at > 0 && at < rest.length - 1 ? rest.slice(at + 1) : ''
  return isOptionalTab(tab) ? tab : null
}
export const TAB_INSTALL_OPTIONS = ['Install', 'Not now'] as const
