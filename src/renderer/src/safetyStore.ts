// Your safety level and guide as the window shows them (src/main/safety.ts
// keeps them; only Settings changes them). Loaded once, then updated by the
// Settings calls themselves.

import { useEffect, useSyncExternalStore } from 'react'
import { DEFAULT_SAFETY_LEVEL, type SafetyLevel } from '../../shared/safety'
import { api } from './util'

export type SafetyView = Awaited<ReturnType<typeof api.safetyGet>>

let view: SafetyView = { level: DEFAULT_SAFETY_LEVEL, guide: '', projects: {} }
let loaded = false
let loading: Promise<void> | null = null
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

function set(next: SafetyView): SafetyView {
  view = next
  loaded = true
  emit()
  return next
}

export function loadSafety(): Promise<void> {
  loading ??= api
    .safetyGet()
    .then((v) => void set(v))
    .catch(() => {})
    .finally(() => (loading = null))
  return loading
}

export const setSafetyLevel = async (level: SafetyLevel): Promise<SafetyView> => set(await api.safetySetLevel(level))
export const setSafetyGuide = async (projectId: string | null, text: string): Promise<SafetyView> => set(await api.safetySetGuide(projectId, text))

export function useSafety(): SafetyView {
  useEffect(() => {
    if (!loaded) void loadSafety()
  }, [])
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => view
  )
}
