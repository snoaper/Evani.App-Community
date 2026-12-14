// What agents are driving right now (src/main/watch.ts), kept outside React like
// the process manager's store: pushed by the main process when it changes, nothing polls.

import { useMemo, useSyncExternalStore } from 'react'
import { watchForAgent, watchForSteps, type WatchTarget } from '../../shared/watch'
import type { ToolLike } from '../../shared/artifacts'
import { api } from './util'

let targets: WatchTarget[] = []
const listeners = new Set<() => void>()

function emit(): void {
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

api.onWatchTargets((next) => {
  targets = next
  emit()
})
void api
  .watchList()
  .then((next) => {
    targets = next
    emit()
  })
  .catch(() => {})

import.meta.hot?.accept(() => location.reload())

export function useWatchTargets(): WatchTarget[] {
  return useSyncExternalStore(subscribe, () => targets)
}

// Whether a target is still being driven (an open panel stops when it isn't).
export function useWatchLive(targetId: string | undefined): boolean {
  return useSyncExternalStore(subscribe, () => !targetId || targets.some((t) => t.id === targetId))
}

export function useWatchForSteps(projectId: string, tools: readonly (ToolLike & { id: string })[]): WatchTarget[] {
  const all = useWatchTargets()
  return useMemo(() => watchForSteps(all, projectId, tools), [all, projectId, tools])
}

export function useWatchForAgent(projectId: string, agentId: string): WatchTarget[] {
  const all = useWatchTargets()
  return useMemo(() => watchForAgent(all, projectId, agentId), [all, projectId, agentId])
}
