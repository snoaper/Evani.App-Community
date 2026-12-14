// What is running where, for the AI Capacity panel's and dashboard's "in use" mark (capacityStore.ts).
// App passes its projects and running set; kept apart from capacityStore so App can set it without
// loading the account stores.

import { useSyncExternalStore } from 'react'

const listeners = new Set<() => void>()
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export interface CapacityWork {
  projects: readonly { id: string; accountId?: string; workerAccount?: string }[]
  running: readonly string[]
}
let work: CapacityWork = { projects: [], running: [] }
export function setCapacityWork(next: CapacityWork): void {
  const same = next.running.join(',') === work.running.join(',') && next.projects.length === work.projects.length &&
    next.projects.every((p, i) => p.id === work.projects[i]?.id && p.accountId === work.projects[i]?.accountId && p.workerAccount === work.projects[i]?.workerAccount)
  if (same) return
  work = { projects: next.projects.map((p) => ({ id: p.id, accountId: p.accountId, workerAccount: p.workerAccount })), running: [...next.running] }
  listeners.forEach((l) => l())
}
export const useCapacityWork = (): CapacityWork => useSyncExternalStore(subscribe, () => work, () => work)

