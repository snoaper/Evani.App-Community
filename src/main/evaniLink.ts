// evani://item/<id> links: a link on an Evani item page ("Open it from @handle in
// Evani.App") opens that item in Evani.App's Evani.app tab. The rules are in
// src/shared/evaniLink.ts: only an item id passes, and all this ever does is hand
// the id to the window, which opens the Evani.app tab on the item's own page
// (evaniSite:openItem). Nothing else is run, opened or read from the link.
//
//   - Windows and Linux start the app with the link as an argument (first start:
//     process.argv; app already open: the second-instance event). macOS sends
//     open-url. All three end up in openLink().
//   - A link that arrives before the window is ready waits, and is handed over
//     when the window first asks (evaniLink:ready).
//   - evani://premium/done (the website's page after paying for Premium) only makes the
//     app check the account's Premium again (entitlement.ts setPremiumLinkHandler) and
//     brings the window forward. Nothing is read from it.
//   - evani://account/signin?code=…&as=… (the website's "Open in Evani.App") goes to
//     evaniPlatform.ts (setAccountLinkHandler), which asks you before it signs in.
//   - evani://tab/<id>?version=<v> (the Tabs gallery's Install) goes to customTabSharing.ts
//     (setTabLinkHandler): it downloads that listed version and starts the compulsory check.
//     Nothing installs until you read the report and confirm in Settings › Tabs.
//   - evani://mcp/install?v=1&name=…&config=… (a partner's "Add to Evani.App" button) goes to
//     mcpInstallDesk.ts (setMcpInstallLinkHandler): one consent card; only the user's Add puts the
//     server in MCP & plugins for every project (TOOL-28). Any evani://mcp/… link goes there, a broken
//     one too, so it is refused in plain words. A test copy (headless) still takes these from its own
//     start arguments and second starts (its card is in its hidden window), so tests can check them.
//   - Not registered in a test copy (headless) or a side-by-side copy (the Beta,
//     the old Electron fallback): it must never take the link from the user's
//     real Evani.App.

import { app, type BrowserWindow } from 'electron'
import path from 'node:path'
import { isMcpInstallLinkish } from '../shared/mcpInstallLink'
import { EVANI_LINK_SCHEME, evaniLinkFromArgv, isPremiumDoneLink, parseAccountLink, parseEvaniLink, tabLinkFromArgv, type AccountLink } from '../shared/evaniLink'


export const EVANI_LINK_OPEN = 'evaniLink:open'

export interface EvaniLinkHost {
  headless: boolean
  window: () => BrowserWindow | null
  show: () => void // bring Evani.App's window forward (also from the tray)
}

let host: EvaniLinkHost | null = null
let premiumDone: (() => void) | null = null
let premiumPending = false

// What evani://premium/done does (entitlement.ts): check Premium again.
export function setPremiumLinkHandler(fn: () => void): void {
  premiumDone = fn
  if (premiumPending) runPremiumDone()
}

function runPremiumDone(): void {
  if (!premiumDone) {
    premiumPending = true
    return
  }
  premiumPending = false
  try {
    host?.show()
  } catch {
    /* no window yet */
  }
  premiumDone()
}
let pending: string | null = null
let windowReady = false

function deliver(): void {
  const w = host?.window()
  if (!pending || !windowReady || !w || w.isDestroyed()) return
  const id = pending
  pending = null
  host?.show()
  w.webContents.send(EVANI_LINK_OPEN, id)
}

// A link that came in as text (an argument or an open-url address). Anything that isn't an Evani item link is ignored.
export function openLink(raw: unknown): void {
  if (mcpInstallLinkFrom([raw])) return
  if (isPremiumDoneLink(raw)) return runPremiumDone()
  if (accountLinkFrom([raw])) return
  if (tabLinkFrom([raw])) return
  const id = parseEvaniLink(raw)
  if (!id || !host) return
  pending = id
  deliver()
}

// From a second start's arguments (second-instance).
export function openLinkFromArgv(argv: readonly string[]): void {
  if (mcpInstallLinkFrom(argv)) return
  if (argv.some(isPremiumDoneLink)) return runPremiumDone()
  if (accountLinkFrom(argv)) return
  if (tabLinkFrom(argv)) return
  const id = evaniLinkFromArgv(argv)
  if (id) openLink(`${EVANI_LINK_SCHEME}://item/${id}`)
}

// The window is ready for a link: returns one that arrived early (once).
export function linkReady(): string | null {
  windowReady = true
  const id = pending
  pending = null
  if (id) host?.show()
  return id
}

// ---- evani://account/signin (the website's "Open in Evani.App", shared/evaniLink.ts) ----
// Handed to evaniPlatform.ts, which only offers it: Evani.App asks you before signing in.
// The code stays in the main process: never sent to a window, never logged.
let accountLinkHandler: ((link: AccountLink) => void) | null = null
let accountPending: AccountLink | null = null

export function setAccountLinkHandler(fn: (link: AccountLink) => void): void {
  accountLinkHandler = fn
  if (accountPending) {
    const l = accountPending
    accountPending = null
    runAccountLink(l)
  }
}

function runAccountLink(l: AccountLink): void {
  if (!accountLinkHandler) {
    accountPending = l
    return
  }
  try {
    host?.show()
  } catch {
    /* no window yet */
  }
  accountLinkHandler(l)
}

function accountLinkFrom(raws: readonly unknown[]): boolean {
  for (const r of raws) {
    const l = parseAccountLink(r)
    if (l) {
      runAccountLink(l)
      return true
    }
  }
  return false
}

// ---- evani://tab/<id>?version=<v> (the Tabs gallery's Install, shared/evaniLink.ts) ----
// Handed to customTabSharing.ts, which downloads that listed version and starts the compulsory
// check (tabInstallToolCore stageGalleryTab). Only the checked id and version leave this file;
// the link never reaches openExternal or a shell. Installing still needs the user's confirm.
let tabLinkHandler: ((link: { id: string; version: string }) => void) | null = null
let tabPending: { id: string; version: string } | null = null

export function setTabLinkHandler(fn: (link: { id: string; version: string }) => void): void {
  tabLinkHandler = fn
  if (tabPending) {
    const l = tabPending
    tabPending = null
    runTabLink(l)
  }
}

function runTabLink(l: { id: string; version: string }): void {
  if (!tabLinkHandler) {
    tabPending = l
    return
  }
  try {
    host?.show()
  } catch {
    /* no window yet */
  }
  tabLinkHandler(l)
}

function tabLinkFrom(raws: readonly unknown[]): boolean {
  const l = tabLinkFromArgv(raws.filter((r): r is string => typeof r === 'string'))
  if (!l) return false
  runTabLink(l)
  return true
}

// ---- evani://mcp/install (a partner's "Add to Evani.App" button, shared/mcpInstallLink.ts) ----
// Handed to mcpInstallDesk.ts as the text it came in as: the desk reads it once and shows one card.
// Waits for its handler (a link that started Evani.App), like the others.
let mcpLinkHandler: ((raw: string) => void) | null = null
const mcpPending: string[] = []

export function setMcpInstallLinkHandler(fn: (raw: string) => void): void {
  mcpLinkHandler = fn
  for (const raw of mcpPending.splice(0)) runMcpLink(raw)
}

function runMcpLink(raw: string): void {
  if (!mcpLinkHandler) {
    if (mcpPending.length < 4) mcpPending.push(raw) // the desk shows one card and dismisses the rest anyway
    return
  }
  try {
    host?.show()
  } catch {
    /* no window yet */
  }
  mcpLinkHandler(raw)
}

function mcpInstallLinkFrom(raws: readonly unknown[]): boolean {
  let found = false
  for (const r of raws) {
    if (typeof r === 'string' && isMcpInstallLinkish(r)) {
      runMcpLink(r)
      found = true
    }
  }
  return found
}

// A second start's arguments in a test copy (index.ts skips the rest of second-instance there).
export function openMcpInstallFromArgv(argv: readonly string[]): void {
  mcpInstallLinkFrom(argv)
}

// Set up before the app is ready (macOS may send open-url at launch).
export function setupEvaniLinks(h: EvaniLinkHost): void {
  host = h
  mcpInstallLinkFrom(process.argv) // waits for its handler (mcpInstallDesk.ts)
  if (h.headless) return
  // Community builds leave the installed application’s evani:// registration intact.
  app.on('open-url', (event, url) => {
    event.preventDefault()
    openLink(url)
  })
  if (process.argv.some(isPremiumDoneLink)) premiumPending = true
  accountLinkFrom(process.argv) // waits for its handler (evaniPlatform.ts)
  tabLinkFrom(process.argv) // waits for its handler (customTabSharing.ts)
  const first = evaniLinkFromArgv(process.argv)
  if (first) pending = first
}
