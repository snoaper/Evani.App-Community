// Schedules (see src/main/scheduler.ts), kept outside React so the sidebar,
// the project side, the composer and Next steps can all open the Schedules
// window, which is mounted once in App.

import { useSyncExternalStore } from 'react'
import type { Effort, ScheduleInput, SchedulesView } from '../../shared/types'
import { api } from './util'

export interface EditorTarget {
  id?: string // editing this schedule (else a new one)
  draft: ScheduleInput
  onSaved?: () => void // e.g. the composer clears its text
}

export interface ScheduleDialog {
  open: boolean
  projectId: string | null // filter: one project, or null for all
  editor: EditorTarget | null
}

let view: SchedulesView | null = null
let dialog: ScheduleDialog = { open: false, projectId: null, editor: null }
let loading = false
const listeners = new Set<() => void>()

function emit(): void {
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setSchedules(next: SchedulesView): void {
  view = next
  emit()
}

api.onSchedules(setSchedules)
// A schedule notification was clicked.
api.onShowSchedules(() => openSchedules())

// In `npm run dev`, editing this file reloads the window, so the listeners
// above are never registered twice.
import.meta.hot?.accept(() => location.reload())

export function useSchedules(): SchedulesView | null {
  const current = useSyncExternalStore(subscribe, () => view)
  if (!current && !loading) {
    loading = true
    api
      .getSchedules()
      .then(setSchedules)
      .catch(() => {})
      .finally(() => (loading = false))
  }
  return current
}

export function useScheduleDialog(): ScheduleDialog {
  return useSyncExternalStore(subscribe, () => dialog)
}

// The Schedules window: every project, or just one.
export function openSchedules(projectId: string | null = null): void {
  dialog = { open: true, projectId, editor: null }
  emit()
}

export function closeSchedules(): void {
  dialog = { open: false, projectId: dialog.projectId, editor: null }
  emit()
}

export function setScheduleFilter(projectId: string | null): void {
  dialog = { ...dialog, projectId }
  emit()
}

export function editSchedule(target: EditorTarget | null): void {
  dialog = { ...dialog, open: true, editor: target }
  emit()
}

// The next full hour, an hour from now: a sensible default for a one-off.
function soon(): number {
  const d = new Date(Date.now() + 60 * 60 * 1000)
  d.setMinutes(0, 0, 0)
  return d.getTime() + 60 * 60 * 1000
}

export function newScheduleDraft(o: { projectId: string; prompt?: string; name?: string; effort?: Effort }): ScheduleInput {
  const prompt = o.prompt?.trim() ?? ''
  const firstLine = prompt.split('\n')[0].replace(/^Next step:\s*/i, '')
  return {
    name: o.name?.trim() || (firstLine.length > 48 ? `${firstLine.slice(0, 47)}…` : firstLine),
    projectId: o.projectId,
    prompt,
    trigger: { kind: 'once', at: soon() },
    effort: o.effort,
    delivery: 'idle',
    missed: 'ask',
    enabled: true,
    notify: { start: false, finish: true }
  }
}

// "Schedule…" from the composer or a Next steps item: the editor with this prompt.
export function scheduleMessage(o: { projectId: string; prompt: string; name?: string; effort?: Effort; onSaved?: () => void }): void {
  dialog = { open: true, projectId: o.projectId, editor: { draft: newScheduleDraft(o), onSaved: o.onSaved } }
  emit()
}

// Whether the Schedules window is open (for EVANI AI's summary of the window).
export const isSchedulesOpen = (): boolean => dialog.open
