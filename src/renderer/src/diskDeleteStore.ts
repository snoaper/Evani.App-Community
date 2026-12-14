// The Disk clean-up delete job as every part of the window sees it (src/main/diskDeleteJobCore.ts: the main process owns the
// job; this only mirrors it). One subscription for the whole window, started the first time anything asks: the panel, its
// Selection card and the sidebar indicator all read the same view, and a window that opens or reloads mid-job reads it again
// from the main process, so it shows the progress of the job that is already running.

import { useEffect, useSyncExternalStore } from 'react'
import { isLive, type DeleteJobView } from '../../shared/diskDeleteJob'
import { ASSISTANT_ID } from '../../shared/assistant'
import { api } from './util'

let view: DeleteJobView | null = null
let started = false
const listeners = new Set<() => void>()
// While a job runs, its view is also read again every few seconds: a lost event never leaves the bar frozen, and a main
// process that stops answering shows as stalled (the view's last move gets old) instead of looking fine.
const POLL_MS = 3000
let poll: ReturnType<typeof setInterval> | null = null
const set = (v: DeleteJobView | null) => {
  view = v
  if (isLive(v) && !poll) poll = setInterval(refreshDeleteJob, POLL_MS)
  else if (!isLive(v) && poll) {
    clearInterval(poll)
    poll = null
  }
  listeners.forEach((l) => l())
}
/** Show a view at once (the start's own answer: the bar appears before the first event arrives). */
export const setDeleteJob = (v: DeleteJobView | null): void => set(v)

function start(): void {
  if (started) return
  started = true
  // (The paired phone's page has no such job: it deletes project by project through the PC's own delete.)
  if (typeof api.diskDeleteStatus !== 'function' || typeof api.onDiskDeleteUpdate !== 'function') return
  api.onDiskDeleteUpdate((v) => set(v))
  api.diskDeleteStatus().then(set).catch(() => {})
}

/** Read the job again (the tab opened, the window came back). */
export function refreshDeleteJob(): void {
  if (typeof api.diskDeleteStatus === 'function') api.diskDeleteStatus().then(set).catch(() => {})
}

export function useDeleteJob(): DeleteJobView | null {
  useEffect(start, [])
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => view
  )
}

export const jobIsLive = (v: DeleteJobView | null): boolean => isLive(v)

/** Open EVANI AI's Disk clean-up tab (the indicator's click). */
export const openDiskCleanup = (): void => {
  window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId: ASSISTANT_ID, tab: 'disk' } }))
}
