// An archived thread's row: what it offers instead of Try again.
//
//   carrierOf(run, runs)       the later thread that carries an archived one on (or undefined)
//   archivedOffer(run, runs)   'carried' (a "Carried on in …" link), 'restore' (Restore), or null (not archived)
//   tryAgainArchivedNote(...)  the plain words Try again shows when it can't start an archived thread
//
// Why: an archived thread inside a request group used to keep its Try again button and lose its
// Restore (ThreadsPanel.tsx runRow). Try again then restarted it, the restart was refused straight
// away because it is archived (workerResume.ts recoveryHold "This task was archived…"), and the row
// swallowed the refusal: nothing visible happened (thread aa5cdca4bad73aba9, 2026-10-24).
//
// Pure: no Electron (tests/archivedThread.test.mjs). The renderer and the main process both use it.

import type { AgentRun } from './types'
import { promptKey } from './promptGroups'
import { HELP_LABEL_TAG } from './threadHelp'

type CarrierRun = Pick<AgentRun, 'id' | 'task' | 'startedAt' | 'endedAt' | 'archived' | 'continues' | 'submittedRequest'>

const requestOf = (r: CarrierRun): string | undefined => (r.submittedRequest ? promptKey(r.submittedRequest) : undefined)

// The thread that carries an archived one on: one that names it as the work it continues, else a
// thread of the same request that started after it ended (the one started nearest its archiving).
// `sameGroup` adds the caller's own idea of "the same request" (the Threads tab's row group).
export function carrierOf<R extends CarrierRun>(run: CarrierRun, runs: readonly R[], sameGroup?: (r: R) => boolean): R | undefined {
  if (!run.archived) return undefined
  const live = runs.filter((r) => r.id !== run.id && !r.archived)
  const named = live.find((r) => r.continues === run.id)
  if (named) return named
  const key = requestOf(run)
  const since = run.endedAt ?? run.startedAt
  const later = live.filter((r) => r.startedAt >= since && ((key !== undefined && requestOf(r) === key) || !!sameGroup?.(r)))
  const at = run.archived.at
  return later.sort((a, b) => Math.abs(a.startedAt - at) - Math.abs(b.startedAt - at))[0]
}

export type ArchivedOffer = { kind: 'carried'; by: { id: string; title: string } } | { kind: 'restore' }

// What an archived thread's row offers: never Try again.
export function archivedOffer<R extends CarrierRun>(run: CarrierRun, runs: readonly R[], sameGroup?: (r: R) => boolean): ArchivedOffer | null {
  if (!run.archived) return null
  const c = carrierOf(run, runs, sameGroup)
  return c ? { kind: 'carried', by: { id: c.id, title: c.task } } : { kind: 'restore' }
}

const clip = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

export const carriedOnLabel = (title: string): string => `Carried on in “${clip(title, 60)}”`

// Try again on an archived thread that another thread carries on: it isn't started twice.
export const tryAgainArchivedNote = (carrierTitle: string): string =>
  `Not started again: this job was archived and “${clip(carrierTitle, 60)}” carries its work on.`

// Try again that could not start: the orchestrator is asked to fix it, or to comment if it isn't
// needed (the owner's rule: a retry can't just not happen). It goes the thread-help route's way.
export function tryAgainOrchestratorMessage(t: { title: string; id: string }, why?: string): string {
  const reason = clip(String(why ?? '').replace(/^Error(?: invoking remote method '[^']*')?:\s*/i, '').replace(/^Error:\s*/i, ''), 300)
  return (
    `${HELP_LABEL_TAG} The owner pressed Try again on “${clip(t.title, 100)}” (${t.id}), but it couldn't restart` +
    `${reason ? `: ${reason}` : '.'}${reason && !/[.!?]$/.test(reason) ? '.' : ''} ` +
    'Check it with get_thread, then fix it (thread_repair, thread_restart, or thread_restore and a retry), ' +
    "or, if it isn't needed (for example another thread carries it on), tell the owner so in one short line."
  )
}

// Try again that could not start (the main process said no, or threw): its own words, else a plain line.
export const tryAgainFailedNote = (why?: string): string => {
  const t = clip(String(why ?? '').replace(/^Error(?: invoking remote method '[^']*')?:\s*/i, '').replace(/^Error:\s*/i, ''), 160)
  return t ? `Couldn't start it again: ${t}` : "Couldn't start it again. Open it to reply with what to do next."
}
