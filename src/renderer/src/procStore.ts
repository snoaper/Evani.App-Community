// The process manager in the window: what each project left running (from
// src/main/procManager.ts), kept outside React like the Chrome store, so the
// top-bar button and the sidebar's PC icons share one copy. Updates are pushed
// by the main process when a process starts or ends; nothing here polls.

import { useSyncExternalStore } from 'react'
import { EMPTY_PROC_VIEW, type ProcCloseResult, type ProcProject, type ProcView } from '../../shared/procs'
import { api, errorText } from './util'

let view: ProcView = EMPTY_PROC_VIEW
const listeners = new Set<() => void>()

function emit(): void {
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

api.onProcs((next) => {
  view = next
  emit()
})

// The list now (also re-checks anything left from before a restart).
export async function refreshProcs(): Promise<void> {
  try {
    view = await api.procsList()
    emit()
  } catch {
    // The main process isn't ready yet: the next update brings it.
  }
}
void refreshProcs()

import.meta.hot?.accept(() => location.reload())

export function useProcs(): ProcView {
  return useSyncExternalStore(subscribe, () => view)
}

// One project's running processes (undefined when none).
export function useProjectProcs(projectId: string): ProcProject | undefined {
  return useSyncExternalStore(subscribe, () => view.projects.find((p) => p.projectId === projectId))
}

const asError = (e: unknown): ProcCloseResult => ({ ok: false, error: errorText(e) })

export function closeProc(projectId: string, itemId: string): Promise<ProcCloseResult> {
  return api.procsClose(projectId, itemId).catch(asError)
}

export function closeProjectProcs(projectId: string): Promise<ProcCloseResult> {
  return api.procsCloseProject(projectId).catch(asError)
}

// A provider session (Claude Code, Codex): Stop ends it and everything it started.
export function stopSession(id: string): Promise<ProcCloseResult> {
  return api.procsStopSession(id).catch(asError)
}

// Every session Evani.App owns, and everything each one started.
export function stopAllSessions(): Promise<ProcCloseResult> {
  return api.procsStopAll().catch(asError)
}

// A session's log, as plain text in the PC's text viewer.
export function openSessionLog(id: string): Promise<ProcCloseResult> {
  return api.procsSessionLog(id).catch(asError)
}

// A paused job carries on now instead of when its time is up.
export function resumePausedJob(id: string): Promise<ProcCloseResult> {
  return api.procsResumePaused(id).catch(asError)
}
