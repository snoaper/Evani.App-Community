// The background shreds (src/main/shred.ts, the Evani Bible's SAFE-50) as the window sees them: each project's progress
// for its row (Sidebar.tsx) and each result for its notice (ShredNotice.tsx). Asked once, then kept up to date from
// the main process's `shred:jobs` pushes; one subscription for the whole window.

import { useEffect, useState } from 'react'
import type { ShredJobView } from '../../shared/shred'
import { api } from './util'

let jobs: ShredJobView[] = []
const listeners = new Set<(j: ShredJobView[]) => void>()
let started = false

function set(next: ShredJobView[]): void {
  jobs = Array.isArray(next) ? next : []
  for (const l of listeners) l(jobs)
}

function start(): void {
  if (started) return
  started = true
  try {
    api.onShredJobs?.((j) => set(j))
    void api.shredJobs?.().then(set, () => {})
  } catch {
    // An older main process without the background shred: no jobs.
  }
}

export const shredJobsNow = (): ShredJobView[] => jobs
export const setShredJobs = (j: ShredJobView[]): void => set(j)

export function useShredJobs(): ShredJobView[] {
  const [j, setJ] = useState<ShredJobView[]>(jobs)
  useEffect(() => {
    start()
    listeners.add(setJ)
    setJ(jobs)
    return () => {
      listeners.delete(setJ)
    }
  }, [])
  return j
}
