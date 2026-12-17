// Signed over-the-air updates of the built-in tabs in the running app (the rules: tabBundlesCore.ts; Bible REPO-19;
// docs/tab-bundle-updates.md). Wires the core to the data folder, this app's version, the Evani server and the Rust
// shell's signature check (bridge/shim/tabsign.cjs puts it on globalThis.__evaniTabSign). The archived Electron copy has
// no such check, so it never takes a bundle and always runs the shipped tabs.
//
// When: what runs is decided at start; the server is asked a few seconds later and then every six hours.
// EVANI_TAB_UPDATES=off turns the checks off (the stored bundles still run).

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { UPDATABLE_TABS } from '../../platform/protocol/tabBundle'
import { BUILTIN_TABS_DIR } from '../shared/commons'
import { evaniServerOrigin } from './evaniPlatform'
import { createTabBundles, type TabBundles, type Verifier } from './tabBundlesCore'

const FIRST_CHECK_MS = 3_000
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000

let core: TabBundles | null = null
let onChanged: (tab: string) => void = () => {}

// Installed resources first, then the source checkout. Resolving a shipped
// tab must not initialize the Commons controller that consumes the bundle.
export function builtinTabRoots(): string[] {
  return [app.getAppPath(), path.join(__dirname, '..', '..')].map(root => path.join(root, 'resources', BUILTIN_TABS_DIR))
}

function shellVerifier(): Verifier | null {
  const api = (globalThis as { __evaniTabSign?: { verify?: Verifier } }).__evaniTabSign
  return api && typeof api.verify === 'function' ? (data, signature) => api.verify!(data, signature) : null
}

function shippedDir(tab: string): string | null {
  for (const root of builtinTabRoots()) {
    const dir = path.join(root, tab)
    try {
      if (fs.statSync(path.join(dir, 'tab.json')).isFile()) return dir
    } catch {
      // not in this root
    }
  }
  return null
}

export function tabBundles(): TabBundles {
  return (core ??= createTabBundles({
    dataDir: path.join(app.getPath('userData'), 'tab-bundles'),
    now: () => Date.now(),
    hostVersion: () => app.getVersion(),
    server: () => evaniServerOrigin(),
    fetch: (u, i) => globalThis.fetch(u, i),
    verifier: shellVerifier,
    shippedDir,
    changed: (tab) => onChanged(tab),
    log: (line) => console.log(line)
  }))
}

// From registerCustomTabs: `changed` makes the window read the tab list again (an open tab then reloads).
export function startTabBundles(changed: (tab: string) => void): void {
  onChanged = changed
  const b = tabBundles()
  console.log(`[tab-bundles] the shell's signature check is ${shellVerifier() ? 'here' : 'missing (no update is taken)'}`)
  void b
    .start()
    .catch((e) => console.warn(`[tab-bundles] start: ${(e as Error)?.message ?? e}`))
    .finally(() => {
      console.log(`[tab-bundles] running: ${UPDATABLE_TABS.map((t) => `${t} ${b.status(t).running}`).join(', ')}${process.env.EVANI_TAB_UPDATES === 'off' ? ' (checks off)' : ''}`)
      if (process.env.EVANI_TAB_UPDATES === 'off') return
      const checkAll = () => {
        for (const tab of UPDATABLE_TABS) void b.check(tab).then((r) => console.log(`[tab-bundles] ${tab}: ${JSON.stringify(r)}`)).catch((e) => console.warn(`[tab-bundles] ${tab}: ${(e as Error)?.message ?? e}`))
      }
      setTimeout(checkAll, FIRST_CHECK_MS).unref?.()
      setInterval(checkAll, CHECK_EVERY_MS).unref?.()
    })
}
