// Which transcript the transcript viewer shows (one at a time). The chat and
// Threads open it; the viewer itself is mounted once, in App.

import { useSyncExternalStore } from 'react'
import type { Project } from '../../shared/types'
import type { TranscriptRef } from '../../shared/transcript'

export interface TranscriptTarget {
  project: Project
  ref: TranscriptRef
  opened: number // a new number each time, so opening again starts afresh
}

let target: TranscriptTarget | null = null
const listeners = new Set<() => void>()

function emit(): void {
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// No ref: the project's current orchestrator conversation.
export function openTranscript(project: Project, ref: TranscriptRef = {}): void {
  target = { project, ref, opened: Date.now() }
  emit()
}

export function closeTranscriptViewer(): void {
  target = null
  emit()
}

export function useTranscriptTarget(): TranscriptTarget | null {
  return useSyncExternalStore(subscribe, () => target)
}

// Whether the viewer is open (for EVANI AI's summary of the window).
export const getTranscriptTarget = (): TranscriptTarget | null => target
