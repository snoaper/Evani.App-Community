// Which thread's "Compare before & after" is open (one at a time). A ready card
// opens it; the overlay itself (components/VisualCompare.tsx) is mounted once, in App.

import { useSyncExternalStore } from 'react'

export interface CompareTarget {
  projectId: string
  agentId: string
  askId?: string // the ready card it came from (its Looks good / Needs changes)
  title: string
  opened: number // a new number each time, so opening again starts afresh
}

let target: CompareTarget | null = null
const listeners = new Set<() => void>()

const emit = () => listeners.forEach((l) => l())

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function openCompare(t: Omit<CompareTarget, 'opened'>): void {
  target = { ...t, opened: Date.now() }
  emit()
}

export function closeCompare(): void {
  target = null
  emit()
}

export const useCompareTarget = (): CompareTarget | null => useSyncExternalStore(subscribe, () => target)

// A comparison is open now (opened only from a ready card's button).
export const compareOpen = (): boolean => target !== null
