// A mistaken Stop costs nothing: the rule is the Evani Bible's REPO-25 (owner, 2026-11-15). This file holds its pieces
// the main process and the window share: when a Stop asks first (stopConfirmOf), how long its Undo lasts, the words on the
// question and the Undo bar, which archived rows offer Carry on (carryOnOffered), and the words his click sends the helper.
// Undo and Carry on lift his Stop only as ORCH-30 allows. Electron-free (tests/stopUndo.test.mjs).

import { ownerStopHolds, type WorkerEnd } from './workerEnd'

// A helper that has worked this long asks before its Stop ("a few minutes").
export const STOP_LONG_MS = 3 * 60_000
// How long Undo stays after a Stop (at least 30 seconds, by the owner's brief).
export const STOP_UNDO_MS = 60_000

export interface StopTarget {
  id: string
  task: string
  startedAt: number // when this helper (its thread) started working
}

export interface StopConfirm {
  title: string
  body: string
  confirm: string
  cancel: string
}

const clip = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

export function workedFor(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000))
  if (min < 60) return `${min} minute${min === 1 ? '' : 's'}`
  const h = Math.floor(min / 60)
  const m = min % 60
  return `${h} hour${h === 1 ? '' : 's'}${m ? ` ${m} minute${m === 1 ? '' : 's'}` : ''}`
}

const UNDO_WORDS = `Their work so far is kept, and you can undo this for ${STOP_UNDO_MS / 1000} seconds afterwards.`
const UNDO_WORDS_ONE = `Its work so far is kept, and you can undo this for ${STOP_UNDO_MS / 1000} seconds afterwards.`

// Should this Stop ask first? `helpers`: the running helpers it would end (not the orchestrator's own reply). Null: it
// stops at once (nothing running, or one helper that only just started).
export function stopConfirmOf(helpers: readonly StopTarget[], now: number): StopConfirm | null {
  const live = helpers.filter((h, i) => helpers.findIndex((x) => x.id === h.id) === i)
  if (!live.length) return null
  if (live.length >= 2) {
    const names = live.slice(0, 3).map((h) => `“${clip(h.task, 50)}”`).join(', ')
    const more = live.length > 3 ? ` and ${live.length - 3} more` : ''
    return { title: `Stop ${live.length} running helpers?`, body: `${names}${more} will stop. ${UNDO_WORDS}`, confirm: 'Stop', cancel: 'Cancel' }
  }
  const one = live[0]
  const ran = now - one.startedAt
  if (!(ran >= STOP_LONG_MS)) return null
  return { title: `Stop “${clip(one.task, 60)}”?`, body: `It has been working for ${workedFor(ran)}. ${UNDO_WORDS_ONE}`, confirm: 'Stop', cancel: 'Cancel' }
}

// ---- Undo ----

export type StopUndoState = 'open' | 'undoing' | 'undone' | 'expired'
export interface StopUndoView {
  id: string
  projectId: string
  projectName: string
  runs: { id: string; task: string }[] // the helpers that Stop ended
  at: number // when it stopped
  until: number // Undo shows until then
  state: StopUndoState
  failed?: { task: string; why: string }[] // after Undo: the ones that could not carry on, and why
}

export const undoOpen = (v: Pick<StopUndoView, 'state' | 'until'>, now: number): boolean => v.state === 'open' && now < v.until

export function stopUndoText(v: Pick<StopUndoView, 'runs' | 'state' | 'failed'>): string {
  const n = v.runs.length
  const what = n === 1 ? `“${clip(v.runs[0].task, 60)}”` : `${n} helpers`
  if (v.state === 'undoing') return `Bringing back ${what}…`
  if (v.state === 'undone') {
    const failed = v.failed?.length ?? 0
    if (!failed) return n === 1 ? `${what} carries on.` : `${what} carry on.`
    if (failed === n) return `${what} could not carry on: ${v.failed![0].why}`
    return `${n - failed} of ${n} helpers carry on; “${clip(v.failed![0].task, 40)}” could not: ${v.failed![0].why}`
  }
  return `Stopped ${what}. Their work so far is kept.`.replace('Their work', n === 1 ? 'Its work' : 'Their work')
}

// ---- Carry on ----

export interface CarryOnRun {
  archived?: { byUser?: boolean }
  end?: Pick<WorkerEnd, 'kind' | 'by' | 'restored'>
}

// Does this thread's row offer Carry on? Archived by the owner's own Stop, still in force (not restored), and not one he
// archived himself (only his Restore lifts that: ownerArchive.ts).
export const carryOnOffered = (run: CarryOnRun): boolean => !!run.archived && !run.archived.byUser && ownerStopHolds(run)

// What his click sends the helper, as his own words in its thread (so its stop lifts as his reply does: ORCH-30).
export const CARRY_ON_TEXT = {
  undo: 'Carry on where you left off. I stopped this by mistake a moment ago and pressed Undo: your work so far is all still there.',
  'carry-on': 'Carry on where you left off. I stopped this earlier and now want it to carry on: your work so far is all still there.'
} as const
export type CarryOnHow = keyof typeof CARRY_ON_TEXT

// ---- A fresh helper started to carry on a stopped thread ----
//
// 15 Nov 2026 (thread a7cf810de4a8b6c0a): after his mistaken Stop the owner said "please carry on", and the orchestrator
// started a fresh helper with the stopped thread's link in its brief. The helper joined the thread and took on the
// archive that came with the Stop (src/main/activity.ts inheritedArchive), but the Stop itself stayed: the computer queue read the
// archive as "its helper ended" and refused every heavy step, its requests were held as archived, and after the restart
// the pick-up ended it as stopped on purpose. Now the orchestrator's own start of a carry-on (its Agent or
// run_worker_on_account call, whose brief links the thread) lifts that Stop as Carry on does (src/main/stopUndoCore.ts createCarryOn): out of Archived, the
// stop marked restored, its job's saved stop lifted. Evani.App's own starts (a resume, a hand-back, a fresh helper it
// starts, a tab's round) never reach this (ORCH-30: they are refused for a stopped thread first), and an archive the
// owner made himself stays (only his Restore lifts it).

export interface CarryOnStartSegment {
  id: string
  end?: Pick<WorkerEnd, 'kind' | 'restored' | 'at'>
  archived?: { byUser?: boolean; at?: number }
}

// Does a fresh carry-on of this thread (its workers, without the new one) lift its stop? Only when a stop holds on it and
// every archive on it came with a stop (the same moment), never an archive of the owner's own or one made otherwise.
export function carryOnStartLiftsStop(thread: readonly CarryOnStartSegment[]): boolean {
  const stops = thread.filter((s) => s.end?.kind === 'stopped' && !s.end.restored)
  if (!stops.length || thread.some((s) => s.archived?.byUser)) return false
  const stopAt = new Set(stops.map((s) => s.end!.at))
  return thread.every((s) => !s.archived || (s.archived.at !== undefined && stopAt.has(s.archived.at)))
}
