// OpenAI accounts (src/main/providerAccounts.ts), kept outside React
// like the Claude accounts (accountStore.ts): the list and sign-ins in progress.
// Only names, status and a key's last four ever reach the window.

import { useMemo, useSyncExternalStore } from 'react'
import type { AccountInfo } from '../../shared/types'
import type { ProviderAccountInfo, ProviderLogin } from '../../shared/providers'
import { api } from './util'
import { aiAccounts, accountOption } from '../../shared/aiAccounts'

let accounts: ProviderAccountInfo[] = []
const logins = new Map<string, ProviderLogin>()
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

export function setProviderAccounts(list: ProviderAccountInfo[]): void {
  accounts = list
  emit()
}

api.onProviderAccounts(setProviderAccounts)
api.onProviderLogin((login) => {
  logins.set(login.accountId, login)
  emit()
})

import.meta.hot?.accept(() => location.reload())

export function useProviderAccounts(): ProviderAccountInfo[] {
  if (!loaded) {
    loaded = true
    api
      .listProviderAccounts()
      .then(setProviderAccounts)
      .catch(() => (loaded = false))
  }
  return useSyncExternalStore(subscribe, () => accounts)
}

// OpenAI accounts as choices for a worker's usage account in Threads: a worker put there
// runs as a Codex agent (main/workerAccount.ts). Same shape as a Claude account's entry.
export function useCodexWorkerAccounts(): AccountInfo[] {
  const list = useProviderAccounts()
  return useMemo(
    () =>
      aiAccounts([], list).map(accountOption),
    [list]
  )
}

export function useProviderLogin(accountId: string | null): ProviderLogin | undefined {
  useSyncExternalStore(subscribe, () => version)
  return accountId ? logins.get(accountId) : undefined
}
