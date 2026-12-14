// The Disk clean-up delete as a background job (src/main/diskDeleteJobCore.ts): the types the main process and the
// window share, and the words for its progress, indicator and summary. The job belongs to the main process, never to
// the tab: leaving the tab, switching project or reloading the window does not stop it. Pure: no Node or React.

import { bytesText } from './diskRetention'
import { countOf } from './diskAll'

export type DeleteJobState = 'running' | 'cancelling' | 'done' | 'cancelled' | 'interrupted'

/** What the owner ticked in one project, from that project's preview (what the confirm showed). */
export interface DeleteJobPick {
  projectId: string
  name: string
  scanId: string
  ids: string[]
}

export interface DeleteJobProject {
  projectId: string
  name: string
  items: number
  done: number
  state: 'waiting' | 'running' | 'done' | 'refused'
  reason?: string // refused: why nothing was deleted there
}

export interface DeleteJobLeft {
  projectId: string
  name: string
  id: string
  why: string
}

export const JOB_LIST_MAX = 200 // entries of each list kept in the view (the counts are always complete)

export interface DeleteJobView {
  id: string
  state: DeleteJobState
  startedAt: number
  endedAt: number | null
  at: number // when this view was made (for the elapsed time of a running job)
  items: number // ticked, in all projects
  done: number // ended so far: removed + left + failed
  deleted: number
  left: number // left as they were, with a why (in use, protected, changed since…)
  failed: number // could not be deleted (in use, refused by Windows…): recorded, the job carried on
  bytes: number // the ticked items' sizes as the check measured them
  bytesDone: number // those of the items ended so far
  freed: number // what the removed items really held
  current: { project: string; item: string } | null
  projects: DeleteJobProject[]
  leftList: DeleteJobLeft[]
  failedList: DeleteJobLeft[]
  refused: { name: string; reason: string }[]
  space: { volume: string; before: number; after: number }[]
  /** Interrupted (Evani.App quit mid-delete) or cancelled: how many ticked items were never begun. */
  notBegun: number
  /** Files and folders removed so far inside the items (a big folder moves the count while the item count waits). */
  files?: number
  /** When the job last moved: an item began or ended, or a file went. A running job that stays still too long is stalled. */
  progressAt?: number
}

/** A running job that has not moved for this long shows as stalled (it still runs; a huge folder can be slow to start). */
export const STALL_MS = 60_000

/** How long a running job has not moved, or 0 when it is moving (or not running). */
export function stalledMs(v: DeleteJobView, now = v.at): number {
  if (!isLive(v)) return 0
  const still = now - (v.progressAt ?? v.startedAt)
  return still >= STALL_MS ? still : 0
}

/** How an ended job went: ok (everything ticked went), partial (some went, some did not), failed (nothing went). */
export type DeleteOutcome = 'ok' | 'partial' | 'failed'
export function outcomeOf(v: DeleteJobView): DeleteOutcome {
  if (v.deleted === 0 && v.items > 0 && v.state !== 'cancelled') return 'failed'
  return v.failed > 0 || v.refused.length > 0 || v.left > 0 || v.notBegun > 0 ? 'partial' : 'ok'
}

/** The heading of an ended job. */
export function endTitle(v: DeleteJobView): string {
  if (v.state === 'cancelled') return 'Deleting stopped'
  if (v.state === 'interrupted') return 'Deleting was interrupted'
  const o = outcomeOf(v)
  return o === 'failed' ? 'Deleting failed: nothing was removed' : o === 'partial' ? 'Deleting finished, but not everything went' : 'Deleting finished'
}

export const isLive = (v: DeleteJobView | null | undefined): boolean => !!v && (v.state === 'running' || v.state === 'cancelling')

export function percentOf(v: DeleteJobView): number {
  if (v.state === 'done') return 100
  const byBytes = v.bytes > 0 ? v.bytesDone / v.bytes : 0
  const byItems = v.items > 0 ? v.done / v.items : 0
  // (The bigger of the two never goes backwards: bytes lead when there are big items, the count when there are many small ones.)
  return Math.max(0, Math.min(99, Math.floor(Math.max(byBytes, byItems) * 100)))
}

export function clockText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

export function elapsedMs(v: DeleteJobView, now = v.at): number {
  return Math.max(0, (v.endedAt ?? now) - v.startedAt)
}

/** A rough time left, or null while it is too early to say (under 3 seconds in, or under 2% done). */
export function etaMs(v: DeleteJobView, now = v.at): number | null {
  if (!isLive(v)) return null
  const spent = elapsedMs(v, now)
  const f = Math.max(v.bytes > 0 ? v.bytesDone / v.bytes : 0, v.items > 0 ? v.done / v.items : 0)
  if (spent < 3000 || f < 0.02 || f >= 1) return null
  return Math.round((spent * (1 - f)) / f)
}

export function etaText(v: DeleteJobView, now = v.at): string {
  const e = etaMs(v, now)
  return e === null ? 'working out the time left' : `about ${clockText(Math.max(1000, Math.ceil(e / 5000) * 5000))} left`
}

/** "812 of 12,198 items, 31.4 GB of 444 GB freed" */
export function countsLine(v: DeleteJobView): string {
  const files = v.files ? ` (${countOf(v.files, 'file')} removed)` : ''
  return `${v.done.toLocaleString('en-GB')} of ${countOf(v.items, 'item')}, ${bytesText(v.freed)} of ${bytesText(v.bytes)} freed${files}`
}

/** The small indicator outside the tab: "Deleting… 38%". */
export function indicatorText(v: DeleteJobView): string {
  if (v.state === 'cancelling') return 'Stopping…'
  return `Deleting… ${percentOf(v)}%${stalledMs(v) ? ' (no progress)' : ''}`
}

export function currentLine(v: DeleteJobView): string {
  return v.current ? `${v.current.project}: ${v.current.item}` : v.state === 'cancelling' ? 'Finishing the item in progress' : 'Starting'
}

/** What an ended job says, in plain words (the summary under the bar). */
export function summaryLine(v: DeleteJobView): string {
  const parts: string[] = []
  const took = clockText(elapsedMs(v))
  if (v.state === 'interrupted') {
    parts.push(`Interrupted: Evani.App was closed while deleting. ${countOf(v.notBegun, 'item')} left, nothing carries on by itself.`)
    parts.push(`Before that it removed ${countOf(v.deleted, 'item')} and freed ${bytesText(v.freed)}.`)
  } else if (v.state === 'cancelled') {
    parts.push(`Stopped by you after ${took}. Removed ${countOf(v.deleted, 'item')} and freed ${bytesText(v.freed)}; ${countOf(v.notBegun, 'item')} not touched.`)
  } else {
    parts.push(`Done in ${took}. Removed ${countOf(v.deleted, 'item')} and freed ${bytesText(v.freed)}.`)
  }
  if (v.left) parts.push(`${countOf(v.left, 'item')} left as ${v.left === 1 ? 'it was' : 'they were'} (the reasons are listed).`)
  if (v.failed) parts.push(`${countOf(v.failed, 'item')} could not be deleted (each says why: what has it open, or that Windows refused access); the rest went on.`)
  for (const x of v.refused) parts.push(`${x.name}: ${x.reason}`)
  return parts.join(' ')
}

export function spaceLine(v: DeleteJobView): string {
  return v.space.map((s) => `${s.volume} free space ${bytesText(s.before)} → ${bytesText(s.after)}`).join('; ')
}
