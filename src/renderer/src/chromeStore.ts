// Claude in Chrome in the window: each project's Chrome status (on/off,
// connected) and who is driving Chrome right now, kept outside React like the
// chat store. Also the jump to whoever is driving it.

import { useEffect, useState, useSyncExternalStore } from 'react'
import type { AppState, ChromeActivity, ChromeDriver, ChromeStatus } from '../../shared/types'
import { activeDrivers } from '../../shared/chrome'
import { api } from './util'

const statuses = new Map<string, ChromeStatus>()
let activity: ChromeActivity = { drivers: [], tabs: [] }
const listeners = new Set<() => void>()

function emit(): void {
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

api.onChromeStatus((id, status) => {
  statuses.set(id, status)
  emit()
})
// One clock for every Chrome badge (one per project and thread row), ticking only while a
// badge is on screen and someone has used Chrome lately: with no drivers there's nothing
// to expire, so an idle window doesn't re-render each row every 5 s.
let clock = Date.now()
let clockTimer: ReturnType<typeof setInterval> | undefined
const clockListeners = new Set<() => void>()
function syncClock(): void {
  const needed = clockListeners.size > 0 && activity.drivers.length > 0
  if (needed && !clockTimer) {
    clock = Date.now()
    clockTimer = setInterval(() => { clock = Date.now(); clockListeners.forEach((l) => l()) }, 5000)
  }
  if (!needed && clockTimer) { clearInterval(clockTimer); clockTimer = undefined }
}
function subscribeClock(listener: () => void): () => void {
  clockListeners.add(listener)
  syncClock()
  return () => { clockListeners.delete(listener); syncClock() }
}
// New Chrome activity: the clock is now, and ticks if someone is driving.
function activityChanged(next: ChromeActivity): void {
  activity = next
  clock = Date.now()
  syncClock()
  emit()
}

api.onChromeActivity(activityChanged)
api
  .getChromeActivity()
  .then(activityChanged)
  .catch(() => {})

import.meta.hot?.accept(() => location.reload())

export async function loadChromeStatus(projectId: string): Promise<void> {
  statuses.set(projectId, await api.getChromeStatus(projectId))
  emit()
}

export async function checkChrome(projectId: string): Promise<void> {
  statuses.set(projectId, await api.checkChrome(projectId))
  emit()
}

// A project's Chrome status. Reloaded when `key` changes (e.g. the project's
// own choice or the Settings default), since those live in the app state.
export function useChromeStatus(projectId: string | undefined, key?: unknown): ChromeStatus | undefined {
  useEffect(() => {
    if (projectId) loadChromeStatus(projectId).catch(() => {})
  }, [projectId, key])
  return useSyncExternalStore(subscribe, () => (projectId ? statuses.get(projectId) : undefined))
}

export function useChromeActivity(): ChromeActivity {
  return useSyncExternalStore(subscribe, () => activity)
}

// The current time, ticking, so "active in the last 30s" expires on screen.
export function useNow(ms = 5000): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(timer)
  }, [ms])
  return now
}

// Drivers using Chrome right now (most recent first).
export function useActiveDrivers(): ChromeDriver[] {
  const { drivers } = useChromeActivity()
  const now = useSyncExternalStore(subscribeClock, () => clock)
  return activeDrivers(drivers, now)
}

// "Gauntlet › Hazard test (worker)"
export function driverText(d: ChromeDriver, withProject = true): string {
  const who = d.agentId === 'orchestrator' ? 'Orchestrator' : `${d.thread} (worker)`
  return withProject ? `${d.projectName} › ${who}` : who
}

// The other drivers active alongside this project (or this thread), for "Chrome
// is also being used by …".
export function othersThan(drivers: ChromeDriver[], projectId: string, agentId?: string): ChromeDriver[] {
  return drivers.filter((d) => (agentId === undefined ? d.projectId !== projectId : d.projectId !== projectId || d.agentId !== agentId))
}

// Show a driver: select its project and, for a worker, open its thread.
export async function showDriver(d: Pick<ChromeDriver, 'projectId' | 'agentId'>, selectedProjectId: string | null, onChange: (state: AppState) => void): Promise<void> {
  if (d.projectId !== selectedProjectId) onChange(await api.selectProject(d.projectId))
  if (d.agentId === 'orchestrator') return
  // The project side mounts after the switch; give it a moment.
  setTimeout(() => window.dispatchEvent(new CustomEvent('vibedeck:show-thread', { detail: { projectId: d.projectId, agentId: d.agentId } })), 80)
}
