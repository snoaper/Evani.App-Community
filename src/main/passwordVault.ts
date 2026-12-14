// The password vault, Electron side (Settings > Passwords, and the Browser
// tab's "Save this login?" offer). The logic is in passwordVaultCore.ts:
//
//   - Saved logins are encrypted with Electron safeStorage (Windows DPAPI) in
//     userData/password-vault/vault.bin. The window gets site and username
//     only; a password leaves the main process only when you click Reveal.
//   - A login you submit in the Browser tab (browser.ts, onBrowserLogin) is
//     held here, in memory only, while the tab asks you whether to save it:
//     one offer per project, gone after 10 minutes or your answer. Nothing is
//     saved without your Save. Offers go to Evani.App's own window only (the
//     phone link forwards listed channels only, and this isn't one).
//   - Agents (passwordTool.ts) can list sites and usernames and add a login.
//     Nothing here gives an agent a password.
//   - Every change updates what's masked in Evani.App (secretRedact.ts), so a
//     saved password is hidden in chats, transcripts, logs and reports.

import { app, ipcMain, safeStorage, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { createPasswordVault, type PasswordVault } from './passwordVaultCore'
import { setPasswordDesk } from './passwordTool'
import { setRedactionSecrets } from './secretRedact'
import { registeredChannels, untrustedSenders } from './health'
import { OFFER_TTL_MS, PASSWORDS_UI_READY, type PasswordInput, type PasswordOffer, type PasswordOfferAnswer, type PasswordVaultView } from '../shared/passwords'

let instance: PasswordVault | null = null
const vault = (): PasswordVault =>
  (instance ??= createPasswordVault({
    file: path.join(app.getPath('userData'), 'password-vault', 'vault.bin'),
    canEncrypt: () => safeStorage.isEncryptionAvailable(),
    encrypt: (text) => safeStorage.encryptString(text),
    decrypt: (data) => safeStorage.decryptString(data),
    now: Date.now,
    newId: randomUUID
  }))

let ui: WebContents | null = null

export function setPasswordVaultUi(webContents: WebContents): void {
  ui = webContents
}

const send = (channel: string, payload: unknown): void => {
  if (ui && !ui.isDestroyed()) ui.send(channel, payload)
}

function mask(): void {
  try {
    setRedactionSecrets(vault().patterns(), 'passwords')
  } catch {
    // A vault that can't be opened masks nothing (and stores nothing).
  }
}

function refresh(): PasswordVaultView {
  mask()
  const view = vault().view()
  send('passwords:changed', view)
  return view
}

// ---- The Browser tab's offers (memory only) ----

interface Pending {
  offer: PasswordOffer
  password: string
  timer: ReturnType<typeof setTimeout>
}
const pending = new Map<string, Pending>() // project id -> its one offer

function dropOffer(projectId: string, tell = true): void {
  const p = pending.get(projectId)
  if (!p) return
  clearTimeout(p.timer)
  pending.delete(projectId)
  if (tell) send('passwords:offer', { projectId, offer: null })
}

// A login was submitted on a page in a project's Browser tab.
export function onBrowserLogin(projectId: string, origin: string, username: string, password: string): void {
  // No "Save this login?" card in the window yet: hold nothing (shared/passwords.ts).
  if (!PASSWORDS_UI_READY) return
  try {
    const decision = vault().offerDecision({ origin, username, password })
    if (decision.kind !== 'offer') return
    dropOffer(projectId, false)
    const offer: PasswordOffer = { offerId: randomUUID(), projectId, origin: decision.origin, username: decision.username, update: decision.update }
    const timer = setTimeout(() => dropOffer(projectId), OFFER_TTL_MS)
    timer.unref?.()
    pending.set(projectId, { offer, password, timer })
    send('passwords:offer', { projectId, offer })
  } catch {
    // The vault can't be opened: no offer.
  }
}

function answer(offerId: string, choice: PasswordOfferAnswer, username?: string): PasswordVaultView {
  const entry = [...pending.values()].find((p) => p.offer.offerId === offerId)
  if (!entry) throw new Error('That offer has gone. Sign in again to be asked again.')
  dropOffer(entry.offer.projectId)
  if (choice === 'save') {
    const name = typeof username === 'string' ? username : entry.offer.username
    vault().saveFromBrowser({ origin: entry.offer.origin, username: name, password: entry.password })
  } else if (choice === 'never') vault().never(entry.offer.origin)
  return refresh()
}

// ---- The account windows (accountWebWindow.ts) ----
// Their own small door into the vault, never reachable over IPC or by an agent: the window asks only on
// the user's own click in it. Offers made there are kept under 'account-web:<account id>' and answered in
// that window's strip, not in a project's Browser tab.

/** Saved logins (site and username only, no passwords) for the account windows' "Fill as …" links. */
export function vaultLogins(): { id: string; origin: string; username: string }[] {
  try {
    return vault().view().entries.map((e) => ({ id: e.id, origin: e.origin, username: e.username }))
  } catch {
    return []
  }
}

/** One login's password for a fill the user clicked, or null. The caller checks the exact site first (accountWebWindowCore.ts accountWebMayFill). */
export function vaultPasswordForFill(id: string): string | null {
  try {
    return vault().reveal(id)
  } catch {
    return null
  }
}

/** The account window's offer to save, if one is up. */
export function vaultOfferFor(key: string): PasswordOffer | null {
  return pending.get(key)?.offer ?? null
}

/** The account window's answer to its offer: saved, not now, or never for that site. Returns what was saved. */
export function answerVaultOffer(key: string, choice: PasswordOfferAnswer): { origin: string; username: string } | null {
  const entry = pending.get(key)
  if (!entry) return null
  answer(entry.offer.offerId, choice)
  return choice === 'save' ? { origin: entry.offer.origin, username: entry.offer.username } : null
}

/** Removes one saved login (the account window's "Sign out and forget", with its vault box ticked). */
export function removeVaultLogin(id: string): void {
  try {
    vault().remove(id)
    refresh()
  } catch {
    // Already gone, or the vault can't be opened.
  }
}

// The offers still up (the window asks when it opens).
function offers(): PasswordOffer[] {
  return [...pending.values()].map((p) => p.offer)
}

// ---- Start ----

export function initPasswordVault(): void {
  mask()
  setPasswordDesk({
    status: () => {
      const view = vault().view()
      return { available: view.available, ...(view.problem ? { problem: view.problem } : {}), count: view.entries.length, offerToSave: view.offerToSave }
    },
    list: (filter) => vault().agentList(filter),
    add: (input, projectName) => {
      const saved = vault().addFromAgent(input, projectName)
      refresh()
      return saved
    }
  })
}

// ---- The window's requests ----
// Answered for Evani.App's own window only: never a web page in the Browser or X
// tab, or an App Studio pane, even if one found a way to call them.

function handle(channel: string, fn: (...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!ui || ui.isDestroyed() || event.sender.id !== ui.id || untrustedSenders.has(event.sender)) throw new Error('Not allowed.')
    return fn(...args)
  })
  registeredChannels.add(channel) // checked by the updater's smoke test
}

export function registerPasswordVault(): void {
  handle('passwords:list', () => vault().view())
  handle('passwords:add', (input: PasswordInput) => {
    vault().add(input ?? ({} as PasswordInput))
    return refresh()
  })
  handle('passwords:edit', (id: string, changes: Partial<PasswordInput>) => {
    vault().edit(String(id), changes ?? {})
    return refresh()
  })
  handle('passwords:remove', (id: string) => {
    vault().remove(String(id))
    return refresh()
  })
  handle('passwords:reveal', (id: string) => vault().reveal(String(id)))
  handle('passwords:never', (site: string) => {
    vault().never(String(site))
    return refresh()
  })
  handle('passwords:allowSite', (site: string) => {
    vault().allowSite(String(site))
    return refresh()
  })
  handle('passwords:setOffer', (on: boolean) => {
    vault().setOfferToSave(on === true)
    return refresh()
  })
  handle('passwords:offers', () => offers())
  handle('passwords:answer', (offerId: string, choice: PasswordOfferAnswer, username?: string) => {
    if (choice !== 'save' && choice !== 'notNow' && choice !== 'never') throw new Error('Unknown answer.')
    return answer(String(offerId), choice, typeof username === 'string' ? username : undefined)
  })
}
