// The one-time pause of the two retired Evani.commons daily schedules (docs/evani-commons.md 8.7, 8.8).
//
// Since 2026-11-17 (REPO-09) the server no longer renders or scores: "Evani.commons daily render" (08:30, runs
// `platform/scripts/commons-worker-test.mjs --drain`) and "Evani.commons daily review" (09:00, runs the same script with
// `--review`) only hit 404 "Not found". This pauses them (disabled, never deleted) once, through the scheduler's own
// enable switch (`schedules:enable` = scheduler.setEnabled), so the owner can switch them back on in Schedules.
// A marker records that it ran, so it never pauses them again after he turns them back on.
//
// Electron-free: the caller passes the schedules, the enable switch and the marker.

import type { Schedule } from '../shared/types'

export const COMMONS_RETIRE_MARKER_FILE = 'commons-schedules-retired.json'
export const COMMONS_SCHEDULE_NAMES = ['Evani.commons daily render', 'Evani.commons daily review'] as const

export interface CommonsRetireMarker {
  at: number
  paused: { id: string; name: string }[]
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()

// One of the two schedules, by its name or by what its stored prompt runs: the worker script with --drain (render) or
// --review (review). Any other schedule (even one that mentions commons) is left alone.
export function isRetiredCommonsSchedule(s: Pick<Schedule, 'name' | 'prompt'>): boolean {
  if (COMMONS_SCHEDULE_NAMES.some((n) => squash(n) === squash(s.name ?? ''))) return true
  const prompt = String(s.prompt ?? '')
  return /commons-worker-test\.mjs/.test(prompt) && /--(drain|review)\b/.test(prompt) && /evani\.commons daily (render|review)/i.test(prompt)
}

export interface CommonsRetireDeps {
  schedules: () => Pick<Schedule, 'id' | 'name' | 'prompt' | 'enabled'>[]
  setEnabled: (id: string, on: boolean) => unknown
  readMarker: () => CommonsRetireMarker | null
  writeMarker: (m: CommonsRetireMarker) => void
  now: () => number
}

// Runs at most once per marker: returns the schedules it paused (empty once the marker exists).
export function retireCommonsSchedules(deps: CommonsRetireDeps): { id: string; name: string }[] {
  if (deps.readMarker()) return []
  const paused: { id: string; name: string }[] = []
  for (const s of deps.schedules()) {
    if (!isRetiredCommonsSchedule(s)) continue
    if (s.enabled) {
      deps.setEnabled(s.id, false)
      paused.push({ id: s.id, name: s.name })
    }
  }
  // Written after the pauses, so a failed pause is tried again at the next start.
  deps.writeMarker({ at: deps.now(), paused })
  return paused
}
