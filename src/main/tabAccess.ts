// Which tabs show, in the running app (src/shared/projectTabs.ts has the model):
//   projects:setTabShown    turn one tab on or off in one project (Customize tabs' switches;
//                           saved as the least the project needs of its own)
//   projects:setTabChoice   one project's own on / off / use the default for one tab
//                           (Settings › Tabs, right-click a tab)
//   projects:resetTabs      one project back to the default list
//   projects:setTabOrder    one project's tab order (drag a tab; an empty list = default order)
//   tabs:setDefaultShown    one tab on or off in the default list (Settings › Tabs)
// and request_tab's card (tabAccessCore.ts has the rules): raised in the project's
// chat, answered only by the user's own click (the 'tabaccess' source isn't one
// EVANI AI, the phone's auto answers or "I'm away" decide), and released when the
// work pauses or stops. Registered from index.ts.

import { randomUUID } from 'node:crypto'
import { BrowserWindow } from 'electron'
import type { AppState } from '../shared/types'
import { askMaxWaitMinutes } from '../shared/askUser'
import { awayOf } from '../shared/away'
import { byOwnerOrCeo } from '../shared/ceoMode'
import { applyTabLists, canHideTab, choiceFor, findTab, hiddenTabsFor, withProjectTabChoice, withTabShown, type TabChoice } from '../shared/projectTabs'
import { cleanTabOrder } from '../shared/tabOrder'
import { findProject, getState, updateState } from './store'
import * as chat from './chat'
import { onAttentionAnswer, raiseAttention, settleAttention } from './askUserControl'
import { pickedIndex } from './attentionCore'
import { createTabAccess } from './tabAccessCore'
import { setTabRequest } from './tabAccessTool'
import { onReleaseAskWaits } from './askUserTool'
import { customTabEntries } from './customTabTool'
import { isTabInstalled } from '../shared/tabCatalog'
import { labsOn } from '../shared/collab'
import { installOptionalTab, onTabsInstalledChanged } from './tabCatalog'

// The window reads the state again (the tab bar shows the tab).
function stateChanged(): void {
  for (const w of BrowserWindow.getAllWindows?.() ?? []) if (!w.webContents.isDestroyed()) w.webContents.send('state:changed')
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// A tab named by the window: known (built-in or custom), else a plain error.
function tabEntry(tab: unknown) {
  const entry = findTab(String(tab ?? ''), customTabEntries())
  if (!entry || entry.id === 'every') throw new Error(`There is no tab called "${String(tab ?? '')}".`)
  return entry
}

// Save one tab's visibility for one project (Customize tabs' switches). Threads can't be hidden.
// Saved as the least the project needs of its own: "use the default" when the default already does it.
export function setProjectTabShown(projectId: string, tab: string, shown: boolean): AppState {
  const entry = tabEntry(tab)
  if (!shown && !canHideTab(entry.id)) throw new Error(`The ${entry.label} tab is always shown.`)
  return setProjectTabChoice(projectId, entry.id, choiceFor(getState().settings.defaultHiddenTabs, entry.id, shown))
}

// One project's own choice for one tab: on, off, or the default (Settings › Tabs, right-click a tab).
export function setProjectTabChoice(projectId: string, tab: string, choice: TabChoice): AppState {
  const project = findProject(String(projectId))
  const entry = tabEntry(tab)
  if (choice !== 'shown' && choice !== 'hidden' && choice !== 'default') throw new Error('Choose on, off or the default.')
  if (choice === 'hidden' && !canHideTab(entry.id)) throw new Error(`The ${entry.label} tab is always shown.`)
  const next = updateState((s) => {
    const p = s.projects.find((x) => x.id === project.id)
    if (p) applyTabLists(p, withProjectTabChoice(p, entry.id, choice))
  })
  tabAccess.visibilityChanged(project.id)
  return next
}

// One project back to the default list: its own on and off choices go.
export function resetProjectTabs(projectId: string): AppState {
  const project = findProject(String(projectId))
  const next = updateState((s) => {
    const p = s.projects.find((x) => x.id === project.id)
    if (p) applyTabLists(p, {})
  })
  tabAccess.visibilityChanged(project.id)
  return next
}

// One project's tab order (a tab dragged, or Ctrl+Shift+Left/Right): saved on the project, nothing else
// changes. An empty list is the default order (Reset tab order). Unknown ids are kept (cleaned, see tabOrder.ts):
// they are skipped when the bar is drawn, so a removed or hidden tab never breaks it.
export function setProjectTabOrder(projectId: string, order: unknown): AppState {
  const project = findProject(String(projectId))
  const clean = cleanTabOrder(order)
  return updateState((s) => {
    const p = s.projects.find((x) => x.id === project.id)
    if (!p) return
    if (clean.length) p.tabOrder = clean
    else delete p.tabOrder
  })
}

// One tab on or off in the default list (every project without its own choice for it).
export function setDefaultTabShown(tab: string, shown: boolean): AppState {
  const entry = tabEntry(tab)
  if (!shown && !canHideTab(entry.id)) throw new Error(`The ${entry.label} tab is always shown.`)
  const next = updateState((s) => {
    const list = withTabShown(s.settings.defaultHiddenTabs, entry.id, shown)
    if (list) s.settings.defaultHiddenTabs = list
    else delete s.settings.defaultHiddenTabs
  })
  for (const p of next.projects) tabAccess.visibilityChanged(p.id)
  return next
}

export const tabAccess = createTabAccess({
  hidden: (projectId) => {
    const s = getState()
    const p = s.projects.find((x) => x.id === projectId)
    return p ? hiddenTabsFor(p, s.settings) : null
  },
  // Show (the user's own click on request_tab's card): shown here, whatever the default says.
  show: (projectId, tab) => {
    updateState((s) => {
      const p = s.projects.find((x) => x.id === projectId)
      if (p) applyTabLists(p, withProjectTabChoice(p, tab, choiceFor(s.settings.defaultHiddenTabs, tab, true)))
    })
  },
  away: () => awayOf(getState().settings).on,
  raise: (item) => !!raiseAttention(item),
  close: (key, why) => void settleAttention((r) => r.key === key, why),
  waitMs: () => askMaxWaitMinutes(getState().settings) * 60_000,
  later: (ms, fn) => {
    const t = setTimeout(fn, ms)
    return () => clearTimeout(t)
  },
  newId: randomUUID,
  // Custom tabs join the registry (customTabs.ts registers them).
  customTabs: () => customTabEntries(),
  // Optional tabs (tabCatalog.ts): Install on request_tab's card is the user's own click only (onAttentionAnswer below).
  installed: (tab) => isTabInstalled(getState().settings, tab),
  labsOn: (tab) => labsOn(getState().settings, tab),
  install: async (projectId, tab) => {
    try {
      await installOptionalTab(tab, 'card', projectId)
      return { ok: true }
    } catch (e) {
      return { ok: false, why: String((e as Error)?.message ?? e) }
    }
  }
})

// Installed or uninstalled in Settings › Tabs: open cards for tabs now on the bar are done.
onTabsInstalledChanged(() => {
  for (const p of getState().projects) tabAccess.visibilityChanged(p.id)
})

setTabRequest((projectId, agentId, tab, reason, signal) => tabAccess.request(projectId, agentId, tab, reason, signal))

// Paused or stopped work: waiting request_tab calls return now; their cards stay open.
chat.onReleasePermissions((projectIds, agentId) => {
  tabAccess.release(projectIds, agentId)
  return []
})

// Restart & update, a usage pause or your Pause: the same (with ask_user's waits).
onReleaseAskWaits((projectIds) => tabAccess.release(projectIds))

onAttentionAnswer('tabaccess', (r) => {
  // Show only from your own click on the card (or a CEO mode decision, OWN-13): never an "I'm away" or EVANI AI decision.
  const show = r.state === 'answered' && pickedIndex(r) === 0 && byOwnerOrCeo(r)
  if (!tabAccess.answered(r.key, r.projectId, show, show)) throw new Error('It is no longer waiting for this.')
  if (show) stateChanged()
  return 'app'
})

export function registerTabAccess(handle: Handle): void {
  handle('projects:setTabShown', (projectId: string, tab: string, shown: boolean) => setProjectTabShown(projectId, tab, shown === true))
  handle('projects:setTabChoice', (projectId: string, tab: string, choice: TabChoice) => setProjectTabChoice(projectId, tab, choice))
  handle('projects:setTabOrder', (projectId: string, order: unknown) => setProjectTabOrder(projectId, order))
  handle('projects:resetTabs', (projectId: string) => resetProjectTabs(projectId))
  handle('tabs:setDefaultShown', (tab: string, shown: boolean) => setDefaultTabShown(tab, shown === true))
}
