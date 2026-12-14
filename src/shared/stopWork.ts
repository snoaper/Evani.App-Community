// Pause and Stop for a project's running work (its orchestrator's reply and
// its threads), and "remove everything the stopped work did". Types and plain
// words shared by the main process (src/main/workPause*.ts, src/main/stopWork*.ts,
// src/main/workJournal*.ts) and the window. No imports.
//
//   Pause   halts at a safe point: no new step starts, each thread ends its
//           turn by itself, and the work waits, nothing lost, until you press
//           Resume (even after Evani.App restarts). Resume carries on the same
//           orchestrator and threads with everything they knew.
//   Stop    ends the work for good. Straight after, Evani.App asks whether to
//           remove everything that work did, "so it never existed", listing
//           exactly what that is; you can untick anything, or keep it all.
//           Nothing is removed without that answer, a recovery copy is kept
//           for a week, and Undo puts it back for a while afterwards.

// ---- Pause ----

export interface WorkPauseView {
  projectId: string
  projectName?: string
  // pausing: waiting for each thread to reach a safe point; paused: waiting for
  // Resume; resuming: starting it all again.
  phase: 'pausing' | 'paused' | 'resuming'
  step?: string // plain words for what's happening while it pauses
  pausedAt: number
  workers: number // threads that were paused part-way (they carry on with Resume)
  turn: boolean // the orchestrator's own reply was paused part-way
  burn?: boolean // Burn mode's run is paused with it
  tasks?: string[] // the paused threads' titles (left out when there are none; older PCs never send it)
  // Windows scheduled tasks of the project's that the pause also holds (disabled until Resume: projectOsTasksCore.ts).
  osTasks?: string[]
}

// "Also holding: 2 background tasks (…)" for the Paused badge, or ''.
export function holdingText(names: string[] | undefined): string {
  const list = (names ?? []).filter((n) => typeof n === 'string' && n.trim())
  if (!list.length) return ''
  const shown = list.slice(0, 4).map((n) => n.replace(/^\\+/, ''))
  return `Also holding: ${list.length} background task${list.length === 1 ? '' : 's'} (${shown.join(', ')}${list.length > 4 ? ', …' : ''})`
}

export const PAUSED_TITLE = 'Paused'

// What Resume carries on, in plain words: "Skinning, Drop-a-file conversion and the reply"
// (the threads' titles when known, else how many), or '' when nothing was part-way.
export function resumingWhat(v: Pick<WorkPauseView, 'workers' | 'turn' | 'tasks'>): string {
  const names = (v.tasks ?? []).map((t) => (typeof t === 'string' ? t.trim() : '')).filter(Boolean)
  const shown = names.slice(0, 3)
  const more = Math.max(names.length, v.workers || 0) - shown.length
  const parts = shown.length ? [...shown, ...(more > 0 ? [`${more} more thread${more === 1 ? '' : 's'}`] : [])] : v.workers ? [`${v.workers} thread${v.workers === 1 ? '' : 's'}`] : []
  if (v.turn) parts.push('the reply')
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : (parts[0] ?? '')
}

// "Paused 2 threads and the reply. Nothing is lost: Resume carries on where they left off."
// While resuming: "Carrying on with Skinning and the reply…".
export function pausedText(v: Pick<WorkPauseView, 'phase' | 'step' | 'workers' | 'turn'> & Pick<Partial<WorkPauseView>, 'tasks'>): string {
  if (v.phase === 'pausing') return v.step ?? 'Pausing at a safe point…'
  if (v.phase === 'resuming') {
    const what = resumingWhat(v)
    return what ? `Carrying on with ${what}…` : 'Carrying on where it left off…'
  }
  const what = [v.workers ? `${v.workers} thread${v.workers === 1 ? '' : 's'}` : '', v.turn ? 'the reply' : ''].filter(Boolean).join(' and ')
  return `${what ? `Paused ${what}.` : 'Paused.'} Nothing is lost: Resume carries on where it left off.`
}

// ---- Pause for one job (one thread) ----
//
// The same safe pause for a single worker (src/main/jobPause*.ts): only its
// next step is refused, it ends its turn by itself and waits, while the
// orchestrator and the other jobs carry on. Resume carries on the same worker
// with everything it knew. Saved, so it stays paused across a restart.

export interface JobPauseView {
  projectId: string
  projectName?: string
  agentId: string // the thread (Claude Code's agent id)
  task: string // the job's name, as the Threads tab shows it
  worker: string
  // pausing: waiting for it to reach a safe point; paused: waiting for Resume;
  // resuming: asking the orchestrator to carry it on.
  phase: 'pausing' | 'paused' | 'resuming'
  step?: string // plain words while it pauses
  pausedAt: number
  // Who paused it (ORCH-36): unset is the owner (his Pause, on the PC or phone, or his card's choice). The orchestrator's
  // own pause carries its one-line reason, shown on the row; it may resume that one freely, the owner's only on his word.
  by?: 'owner' | 'orchestrator' | 'handoff' // 'handoff': stopped at the end of its step to move to the owner's other PC (docs/job-handoff.md)
  reason?: string
}

export function jobPausedText(v: Pick<JobPauseView, 'phase' | 'step'> & Partial<Pick<JobPauseView, 'by' | 'reason'>>): string {
  if (v.phase === 'pausing') return v.step ?? 'Pausing at a safe point…'
  if (v.phase === 'resuming') return 'Carrying on…'
  if (v.by === 'orchestrator') return `Paused by the orchestrator${v.reason ? `: ${v.reason.replace(/[.\s]+$/, '')}` : ''}. Nothing is lost: Resume carries on where it left off.`
  return 'Paused by you. Nothing is lost: Resume carries on where it left off.'
}

// ---- What a project's Pause and Stop would act on ----
//
// The Threads tab's Working section shows the project's Pause and Stop only
// when they'd act on something, judged the way the main process does when it
// pauses or stops (src/main/pause.ts summarizeWork, src/main/stopWork.ts):
//   reply    the orchestrator is mid-reply: its chat status says busy (not the
//            hooks' "orchestrator busy", which a cut-off turn can leave behind)
//   threads  the rows Working lists, but only ones still really running: agents
//            run inside their orchestrator's process, so with it closed a row
//            still marked working is left over (one in a session of its own, on
//            another usage account, still runs). App Studio's own edits
//            (a session id of their own) aren't stopped by it.
// Null: nothing to pause or stop (the buttons hide; while paused, the project's
// Resume shows regardless).

export interface WorkTarget {
  reply: boolean
  threads: number
}

export function workTarget(i: {
  connected: boolean // the orchestrator is running
  replying: boolean // its chat status says busy
  rows: { sessionId?: string; workerSessionId?: string }[] // the rows Working lists
}): WorkTarget | null {
  const reply = i.connected && i.replying
  const threads = i.rows.filter((r) => !r.sessionId && (i.connected || !!r.workerSessionId)).length
  return reply || threads ? { reply, threads } : null
}

// What a Working list's Pause and Stop (the bar's, the project's in the Tess list) act on:
// only the threads. The orchestrator's own reply doesn't count, so "Working 0" with the
// orchestrator replying shows neither (the chat's own Stop covers that reply).
export function listWorkTarget(t: WorkTarget | null): WorkTarget | null {
  return t && t.threads > 0 ? { reply: false, threads: t.threads } : null
}

// "the orchestrator's reply", "2 threads", "the orchestrator's reply and 1 thread".
export function workTargetText(t: WorkTarget): string {
  const threads = t.threads ? `${t.threads} thread${t.threads === 1 ? '' : 's'}` : ''
  return [t.reply ? "the orchestrator's reply" : '', threads].filter(Boolean).join(' and ')
}

// ---- Stop, and what removing the stopped work would take away ----

//   files    its file changes that aren't committed
//   chat     its chat messages and cards (questions, ready-to-check, research
//            cards, sidebar tags), its threads in the Threads list, and what
//            the orchestrator remembers of it
//   steps    Next steps it added
//   drafts   drafts it made (X posts)
//   records  saved transcripts of its threads, and research reports it wrote
export type RemovalGroup = 'files' | 'chat' | 'steps' | 'drafts' | 'records'

export const REMOVAL_GROUPS: { id: RemovalGroup; title: string }[] = [
  { id: 'files', title: 'Changes to files (not committed yet)' },
  { id: 'chat', title: 'Chat messages and cards' },
  { id: 'steps', title: 'Next steps it added' },
  { id: 'drafts', title: 'Drafts it made' },
  { id: 'records', title: 'Saved transcripts and research reports' }
]

export interface RemovalItem {
  id: string // unique within the offer
  group: RemovalGroup
  label: string // plain words, e.g. "src/editor/io.ts: changed"
  detail?: string // a second line, e.g. "Changed by another thread too, so it's kept"
  // Can't be removed safely: shown so you know, never ticked, never touched.
  kept?: string
}

export interface RemovalOutcome {
  at: number
  removed: number // items removed
  kept: { label: string; why: string }[] // items left as they were (changed since, shared…)
}

export interface UndoOutcome {
  at: number
  restored: number
  kept: { label: string; why: string }[]
}

//   offered   the question is open (nothing removed yet)
//   kept      you chose Keep everything
//   removing  removing what you ticked
//   removed   done; Undo is offered until undoUntil
//   undone    Undo put it back
export type StopOfferState = 'offered' | 'kept' | 'removing' | 'removed' | 'undone'

export interface StopOffer {
  id: string
  projectId: string
  projectName: string
  stoppedAt: number
  since: number // the stopped work started then
  title: string // what was stopped, in plain words
  items: RemovalItem[]
  notes: string[] // things to know, e.g. changes made by commands can't be told apart
  state: StopOfferState
  removal?: RemovalOutcome
  undo?: UndoOutcome
  undoUntil?: number // Undo is offered until then (ms)
  error?: string
}

export const UNDO_MS = 15 * 60_000 // Undo shows this long after removing (or until you send a new message)
export const RECOVERY_DAYS = 7 // the recovery copy is kept this long

// "Remove 6 things", "Remove 1 thing".
export function removeButtonText(n: number): string {
  return n ? `Remove ${n} thing${n === 1 ? '' : 's'}` : 'Remove'
}

// The items you can tick (not the ones kept for safety).
export const removable = (offer: Pick<StopOffer, 'items'>) => offer.items.filter((i) => !i.kept)

// After removing: one line for the window.
export function removedText(o: RemovalOutcome): string {
  const kept = o.kept.length ? ` ${o.kept.length} ${o.kept.length === 1 ? 'thing was' : 'things were'} kept because ${o.kept.length === 1 ? 'it' : 'they'} changed since or ${o.kept.length === 1 ? 'is' : 'are'} shared with other work.` : ''
  return `Removed ${o.removed} thing${o.removed === 1 ? '' : 's'}.${kept}`
}

export function undoneText(o: UndoOutcome): string {
  const kept = o.kept.length ? ` ${o.kept.length} couldn't be put back because ${o.kept.length === 1 ? 'it has' : 'they have'} changed since.` : ''
  return `Put back ${o.restored} thing${o.restored === 1 ? '' : 's'}.${kept}`
}
