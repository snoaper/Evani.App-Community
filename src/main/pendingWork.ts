// Finished work that isn't in the installed Evani.App yet (rules: src/shared/pendingWork.ts).
// The one list behind the chat's "N changes are still waiting for Restart & update" line and the
// Restart & update card's "What's in this update" box. Read from the workers' own records, keyed
// against the build that is actually running (src/main/updatePending.ts), so a failed or
// rolled-back update never counts as built in.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentRun } from '../shared/types'
import { writeFileAtomicSync } from './atomicWriteCore'
import { pendingWork, type PendingWorkItem, type PendingWorkReport, type WorkRun } from '../shared/pendingWork'
import { sourceOf } from '../shared/askUser'
import { getState } from './store'
import { getActivity } from './activity'
import { askRequests } from './askUserControl'
import { runningBuild, updatePendingNow } from './updatePending'
import { isVibeDeckFolder } from './update'
import { updateSourceDir } from './shellSelfBuild'

const MAX_DISMISSED = 500
const dismissedFile = () => path.join(app.getPath('userData'), 'pending-work-dismissed.json')

let dismissed: string[] | null = null

function loadDismissed(): string[] {
  if (!dismissed) {
    try {
      const saved = JSON.parse(fs.readFileSync(dismissedFile(), 'utf8'))
      dismissed = Array.isArray(saved) ? saved.filter((k): k is string => typeof k === 'string') : []
    } catch {
      dismissed = []
    }
  }
  return dismissed
}

// You closed it in the chat's list: it stays out of both lists until the thread finishes again.
export function dismissPendingWork(key: string): void {
  const list = loadDismissed()
  if (list.includes(key)) return
  dismissed = [...list, key].slice(-MAX_DISMISSED)
  try {
    writeFileAtomicSync(dismissedFile(), JSON.stringify(dismissed)) // never cut short by a crash (code audit 2026-10-22)
  } catch {
    // Kept until the next start.
  }
}

// Evani.App's own project(s): the folder the running build is made from.
const ownProjects = () => getState().projects.filter((p) => isVibeDeckFolder(p.path))

function reportFor(projectId: string): PendingWorkReport {
  const update = updatePendingNow()
  const builtAt = Date.parse(runningBuild()?.builtAt ?? '')
  const waitingCards = askRequests()
    .filter((r) => r.state === 'pending' && sourceOf(r) === 'ready' && !!r.later && r.projectId === projectId)
    .map((r) => ({ id: r.id, agentId: r.agentId ?? '' }))
  return pendingWork(getActivity(projectId).runs as (AgentRun & WorkRun)[], {
    projectId,
    root: updateSourceDir(),
    updatePending: update.checkedAt ? update.pending : null,
    runningBuiltAt: Number.isFinite(builtAt) ? builtAt : undefined,
    dismissed: new Set(loadDismissed()),
    waitingCards
  })
}

// The finished work not in the running build, newest first: what both lists show.
export function listPendingWork(): PendingWorkItem[] {
  return ownProjects()
    .flatMap((p) => reportFor(p.id).items)
    .sort((a, b) => b.endedAt - a.endedAt)
}

// Every file a worker touched that isn't in the running build (finished or not): these are
// described by the task titles, so "other changes" leaves them out.
export function claimedFiles(): Set<string> {
  const out = new Set<string>()
  for (const p of ownProjects()) for (const f of reportFor(p.id).claimed) out.add(f)
  return out
}
