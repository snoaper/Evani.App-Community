// Settings › Tabs › Optional in the running app (src/shared/tabCatalog.ts has the model):
//   tabs:install     install an optional tab: ask the Evani server's catalog (tabCatalogCore.ts;
//                    offline: the app's own copy), then save it in settings.installedTabs. The tab's
//                    code ships inside Evani.App, so it keeps updating with the app.
//   tabs:uninstall   take it off every project's tab bar. Its saved sign-in and data stay, unless the
//                    user also confirmed deleting them in the uninstall step (deleteData).
// Also the one-time upgrade check (runTabCatalogCheck), run before the window first reads the
// state: a profile that already used the X tab, or the Live Stream tab, keeps it. (Live Stream's
// background services follow the install: liveServices.ts.) request_tab's Install card calls
// installOptionalTab too (tabAccess.ts), only after the user's own Install click.

import { app, BrowserWindow } from 'electron'
import type { AppState } from '../shared/types'
import { TAB_CATALOG_CHECK, applyUpgradeCheck, catalogTab, isOptionalTab, isTabInstalled, liveUsageSigns, withTabInstalled, xUsageSigns, type InstallVia } from '../shared/tabCatalog'
import { applyTabLists, choiceFor, withProjectTabChoice } from '../shared/projectTabs'
import { getState, updateState } from './store'
import { askServer, installDecision, readLiveUsage, readXUsage } from './tabCatalogCore'
import { vaultTextNames } from './keyVault'
import { VAULT_CLIENT, VAULT_STREAM, VAULT_TOKEN } from './liveStudioCore'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

const listeners: (() => void)[] = []
// Something that must follow installs (request_tab's open cards: tabAccess.ts).
export function onTabsInstalledChanged(fn: () => void): void {
  listeners.push(fn)
}
function changed(): void {
  for (const fn of listeners) {
    try {
      fn()
    } catch {
      // A listener's trouble never stops an install.
    }
  }
  for (const w of BrowserWindow.getAllWindows?.() ?? []) if (!w.webContents.isDestroyed()) w.webContents.send('state:changed')
}

function optional(tab: unknown): string {
  const id = String(tab ?? '')
  if (!isOptionalTab(id)) throw new Error(`There is no optional tab called "${id}".`)
  return id
}

async function serverBase(): Promise<string | null> {
  try {
    return (await import('./evaniPlatform')).evaniServerOrigin()
  } catch {
    return null
  }
}

// Install one optional tab (Settings › Tabs, or request_tab's Install card with the project it was asked in:
// the tab is then also shown there if that project had it off).
export async function installOptionalTab(tab: unknown, via: InstallVia, projectId?: string): Promise<AppState> {
  const id = optional(tab)
  if (!isTabInstalled(getState().settings, id)) {
    const answer = await askServer({ base: await serverBase(), fetch: (u, i) => globalThis.fetch(u, i as RequestInit) })
    const decision = installDecision(id, answer)
    if (!decision.ok) throw new Error(decision.why)
    updateState((s) => {
      const list = withTabInstalled(s.settings.installedTabs, id, { at: Date.now(), via, source: decision.source })
      if (list) s.settings.installedTabs = list
    })
  }
  if (projectId) {
    updateState((s) => {
      const p = s.projects.find((x) => x.id === projectId)
      if (p) applyTabLists(p, withProjectTabChoice(p, id, choiceFor(s.settings.defaultHiddenTabs, id, true)))
    })
  }
  changed()
  return getState()
}

// Uninstall: off the tab bar everywhere. Saved data stays unless deleteData (the user's confirm in the uninstall step).
export async function uninstallOptionalTab(tab: unknown, deleteData: unknown): Promise<AppState> {
  const id = optional(tab)
  updateState((s) => {
    const list = withTabInstalled(s.settings.installedTabs, id, null)
    if (list) s.settings.installedTabs = list
    else delete s.settings.installedTabs
  })
  if (deleteData === true && id === 'x') {
    // The X tab's own saved sign-in, page and records, in every project (xWeb.ts removeXWeb).
    const xWeb = await import('./xWeb')
    for (const p of getState().projects) await xWeb.removeXWeb(p.id).catch(() => {})
  }
  changed()
  return getState()
}

// The one-time upgrade check: optional tabs a profile already used stay installed. Never throws.
// Live Stream's own entries in the key vault (liveStudioCore.ts), by name, and how the log names each.
const LIVE_SIGN_INS = [
  { name: VAULT_CLIENT.name, words: 'Google sign-in key' },
  { name: VAULT_TOKEN.name, words: 'YouTube sign-in' },
  { name: VAULT_STREAM.name, words: 'stream key' }
] as const

export function runTabCatalogCheck(): string[] {
  try {
    const s = getState()
    if ((s.settings.tabCatalogChecked ?? 0) >= TAB_CATALOG_CHECK) return []
    const userData = app.getPath('userData')
    const signs = {
      x: xUsageSigns(readXUsage({ userData, projects: s.projects })),
      live: liveUsageSigns(readLiveUsage({ userData, projects: s.projects, vaultNames: vaultTextNames(), signInNames: LIVE_SIGN_INS, toursSeen: s.settings.toursSeen }))
    }
    let added: string[] = []
    updateState((st) => {
      added = applyUpgradeCheck(st.settings, signs, Date.now())
    })
    if (added.length) console.log(`[tabs] kept after the upgrade: ${added.map((t) => `${catalogTab(t)?.name ?? t} (${signs[t as 'x' | 'live']?.join(', ')})`).join('; ')}`)
    return added
  } catch (e) {
    console.warn('[tabs] the optional tabs upgrade check failed:', (e as Error)?.message ?? e)
    return []
  }
}

export function registerTabCatalog(handle: Handle): void {
  runTabCatalogCheck()
  handle('tabs:install', (tab: string) => installOptionalTab(tab, 'settings'))
  handle('tabs:uninstall', (tab: string, deleteData: boolean) => uninstallOptionalTab(tab, deleteData === true))
}
