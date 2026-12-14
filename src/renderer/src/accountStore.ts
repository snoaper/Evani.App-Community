// Claude accounts (see src/main/accounts.ts), kept outside React like the
// chats: the list with each one's status, sign-ins in progress, and the
// suggestions to move a project to another account.

import { useSyncExternalStore } from 'react'
import type { AccountInfo, AccountLogin, AccountSuggestion, Project } from '../../shared/types'
import { api } from './util'
import { accountShortLabel } from '../../shared/workerAccount'
import { accountModeOf } from '../../shared/accountPolicy'

let accounts: AccountInfo[] = []
const logins = new Map<string, AccountLogin>()
const suggestions = new Map<string, AccountSuggestion>()
const listeners = new Set<() => void>()
let version = 0
let loaded = false

function emit(): void {
  version++
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setAccounts(list: AccountInfo[]): void {
  accounts = list
  emit()
}

api.onAccounts(setAccounts)
api.onAccountLogin((login) => {
  logins.set(login.accountId, login)
  emit()
})
api.onAccountSuggestion((projectId, suggestion) => {
  if (suggestion) suggestions.set(projectId, suggestion)
  else suggestions.delete(projectId)
  emit()
})

// In `npm run dev`, editing this file reloads the window, so the listeners
// above are never registered twice.
import.meta.hot?.accept(() => location.reload())

function load(): void {
  if (loaded) return
  loaded = true
  api.listAccounts().then(setAccounts).catch(() => (loaded = false))
  api
    .getAccountSuggestions()
    .then((list) => {
      for (const s of list) suggestions.set(s.projectId, s)
      emit()
    })
    .catch(() => {})
}

export function useAccounts(): AccountInfo[] {
  load()
  return useSyncExternalStore(subscribe, () => accounts)
}

export function useAccountLogin(accountId: string | null): AccountLogin | undefined {
  useSyncExternalStore(subscribe, () => version)
  return accountId ? logins.get(accountId) : undefined
}

export function useAccountSuggestion(projectId: string | undefined): AccountSuggestion | undefined {
  load()
  useSyncExternalStore(subscribe, () => version)
  return projectId ? suggestions.get(projectId) : undefined
}

// The account a project runs on (Account 1 if its own is gone).
export function projectAccount(list: AccountInfo[], project: Pick<Project, 'accountId'> | null | undefined): AccountInfo | undefined {
  return list.find((a) => a.id === project?.accountId) ?? list.find((a) => a.isDefault)
}

// A short badge text: "A1", "A2", or the first letters of a name you gave it.
export function accountShort(account: AccountInfo | undefined): string {
  if (!account) return ''
  // "Account 2" and "Account 2 (work@example.com)" are both A2. Shared with the worker
  // account line, so "Usage account: S2C" in a brief names the account badged S2C.
  return accountShortLabel(account.label)
}

// Settings › Accounts is on Automatic: badges then say only "Claude" or "OpenAI"
// (accountBadgeText), unless an account was chosen. App.tsx passes each new state
// in (noteAccountMode); a badge drawn first reads it once by itself.
let automatic = false
let modeLoaded = false
export function noteAccountMode(settings: { accountMode?: unknown } | null | undefined): void {
  modeLoaded = true
  const next = accountModeOf(settings) === 'automatic'
  if (next === automatic) return
  automatic = next
  emit()
}

function loadMode(): void {
  if (modeLoaded) return
  modeLoaded = true
  const read = () => void api.getState().then((s) => noteAccountMode(s?.settings)).catch(() => {})
  read()
  api.onStateChanged(read)
}

export function useAutomaticAccounts(): boolean {
  loadMode()
  return useSyncExternalStore(subscribe, () => automatic)
}

export function accountTitle(account: AccountInfo | undefined): string {
  if (!account) return ''
  const who = [account.email, account.plan && `${account.plan} plan`].filter(Boolean).join(', ')
  return `Runs on ${account.label}${who ? ` (${who})` : ''}`
}
