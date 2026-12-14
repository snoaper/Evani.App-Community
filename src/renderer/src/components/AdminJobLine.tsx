// A job's thread line while the owner's yes for owner-approved admin work is live (SAFE-33, src/main/adminJobs.ts):
// "Admin approved for this job on your phone (…) · ends when the job ends, at most … more" and Revoke. One shared list,
// read once and again whenever the admin screen changes; a copy without the call (the phone page) shows nothing.

import { useEffect, useSyncExternalStore } from 'react'
import { ADMIN_REVOKE } from '../../../shared/adminJobs'
import { api } from '../util'

type Line = { id: string; projectId: string; jobId: string; line: string }

let lines: Line[] = []
const subs = new Set<() => void>()
// The refresh runs only while at least one line is on screen: the last one to go stops the minute timer and
// the change listener (a forever timer kept every test process that renders the Threads tab from exiting).
let mounted = 0
let stopRefresh: (() => void) | null = null
const load = () => {
  const f = (api as { adminJobsLines?: () => Promise<Line[]> }).adminJobsLines
  if (typeof f !== 'function') return
  void f()
    .then((x) => {
      lines = Array.isArray(x) ? x : []
      subs.forEach((s) => s())
    })
    .catch(() => {})
}
function start(): () => void {
  if (mounted++ === 0) {
    load()
    const on = (api as { onAdminPromptsChanged?: (cb: () => void) => (() => void) | void }).onAdminPromptsChanged
    const off = typeof on === 'function' ? on(load) : undefined
    const timer = setInterval(load, 60_000)
    stopRefresh = () => {
      clearInterval(timer)
      if (typeof off === 'function') off()
    }
  }
  return () => {
    if (--mounted > 0) return
    mounted = 0
    stopRefresh?.()
    stopRefresh = null
  }
}

export default function AdminJobLine({ projectId, jobId }: { projectId: string; jobId: string }) {
  useEffect(start, [])
  const all = useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => subs.delete(cb)
    },
    () => lines
  )
  const mine = all.find((l) => l.projectId === projectId && l.jobId === jobId)
  if (!mine) return null
  return (
    <div className="thread-status worker-switch-note admin-job-line" data-test="thread-admin-job" title={mine.line}>
      <span className="admin-job-line-text">{mine.line}</span>{' '}
      <button
        type="button"
        className="text-button small"
        data-test="thread-admin-job-revoke"
        onClick={(e) => {
          e.stopPropagation()
          void (api as { adminJobsRevoke?: (id: string, where: 'thread') => Promise<unknown> }).adminJobsRevoke?.(mine.id, 'thread').finally(load)
        }}
      >
        {ADMIN_REVOKE}
      </button>
    </div>
  )
}
