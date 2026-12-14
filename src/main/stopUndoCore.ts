// Undo for a Stop (src/shared/stopUndo.ts; the Evani Bible's REPO-25). Each Stop of the owner's that ended helpers is
// recorded here with the helpers it ended; for STOP_UNDO_MS his Undo carries each of them on (`carryOn`: out of Archived,
// his stop lifted, its own saved conversation resumed, as his own reply in its thread does). After that the entry goes;
// the row's Carry on stays (stopUndo.ts carryOnOffered). Only his own click in Evani.App's window calls undo (stopWork.ts
// registerWorkControls): no tool, orchestrator or automatic pick-up reaches it, so a Stop he made still holds (ORCH-30).
//
// Electron-free (tests/stopUndo.test.mjs). The wiring: stopUndo.ts.

import { CARRY_ON_TEXT, STOP_UNDO_MS, undoOpen, type CarryOnHow, type StopUndoView } from '../shared/stopUndo'
import type { WorkerEnd } from '../shared/workerEnd'

// ---- Carry on: one stopped helper, on his own click ----

export interface CarryOnRunFacts {
  id: string
  endedAt?: number
  end?: Pick<WorkerEnd, 'kind' | 'by' | 'restored'>
  archived?: { byUser?: boolean }
  carriedOnBy?: { id: string }
}

export interface CarryOnDeps {
  run(projectId: string, runId: string): CarryOnRunFacts | undefined
  // His Stop lifted as his own reply lifts it: out of Archived, the stop marked restored (activity.ts liftStopForOwnerMessage).
  liftStop(projectId: string, runId: string): void
  // Its job is no longer saved as stopped, so its review and fix rounds run as usual afterwards (promptStagesBridge.ts).
  liftJob(projectId: string, runId: string): void
  // His own words in its thread: the helper carries on in its own saved conversation (queue.ts sendToThread, owner 'thread').
  send(projectId: string, runId: string, text: string): Promise<void>
}

// Carry a helper the owner stopped back on. Only his own click calls it (stopWork.ts: Undo, and a row's Carry on).
export function createCarryOn(d: CarryOnDeps) {
  return async function carryOn(projectId: string, runId: string, how: CarryOnHow): Promise<void> {
    const run = d.run(projectId, runId)
    if (!run) throw new Error('That thread is no longer in this project.')
    // Working again already (his reply reached it first): nothing to do.
    if (!run.endedAt && run.end?.kind !== 'stopped') return
    if (run.archived?.byUser) throw new Error('You archived this thread yourself, so it stays archived: Restore it first.')
    if (run.carriedOnBy) throw new Error('A fresh helper already carries this work on, so it is not started twice.')
    if (run.end?.kind !== 'stopped') throw new Error('It wasn’t stopped, so there is nothing to carry on: open it and reply instead.')
    d.liftStop(projectId, runId)
    d.liftJob(projectId, runId)
    await d.send(projectId, runId, CARRY_ON_TEXT[how])
  }
}

export interface StopUndoDeps {
  now(): number
  newId(): string
  emit(views: StopUndoView[]): void
  // His own click: carry this stopped helper on. Throws, in plain words, when it can't.
  carryOn(projectId: string, runId: string): Promise<void>
  log?(line: string): void
}

const UNDONE_SHOWN_MS = 8_000
const ENDED = 'That Undo has ended. Each stopped thread still has Carry on in Threads › Archived.'

export function createStopUndo(d: StopUndoDeps) {
  let entries: StopUndoView[] = []
  const log = (line: string) => d.log?.(line)

  // What the window shows: Undo still open, an Undo under way, or one that has just finished (for a few seconds).
  function views(): StopUndoView[] {
    const now = d.now()
    return entries.filter((e) => undoOpen(e, now) || e.state === 'undoing' || (e.state === 'undone' && now - e.until < UNDONE_SHOWN_MS))
  }
  const emit = () => d.emit(views())

  function expire(): void {
    const now = d.now()
    const before = entries.length
    for (const e of entries) if (e.state === 'open' && now >= e.until) e.state = 'expired'
    entries = entries.filter((e) => e.state === 'open' || e.state === 'undoing' || (e.state === 'undone' && now - e.until < UNDONE_SHOWN_MS))
    if (entries.length !== before) emit()
  }

  return {
    views,
    expire,
    // A Stop of his just ended these helpers: Undo opens for them. Null when it ended none (the orchestrator's reply only).
    record(projectId: string, projectName: string, runs: readonly { id: string; task: string }[]): StopUndoView | null {
      const own = runs.filter((r, i) => r.id && runs.findIndex((x) => x.id === r.id) === i)
      if (!own.length) return null
      const at = d.now()
      // A run already in an open Undo (a second Stop a moment later) moves to the new one.
      for (const e of entries) if (e.state === 'open') e.runs = e.runs.filter((r) => !own.some((o) => o.id === r.id))
      entries = entries.filter((e) => e.state !== 'open' || e.runs.length > 0)
      const view: StopUndoView = { id: d.newId(), projectId, projectName, runs: own.map((r) => ({ id: r.id, task: r.task })), at, until: at + STOP_UNDO_MS, state: 'open' }
      entries.push(view)
      log(`${projectId}: Undo open for ${own.length} stopped helper${own.length === 1 ? '' : 's'} until ${new Date(view.until).toISOString()}`)
      emit()
      return view
    },
    // His Undo. Refused, in plain words, once its time is over (the row's Carry on still works then).
    async undo(id: string): Promise<StopUndoView> {
      const e = entries.find((x) => x.id === id)
      if (!e) throw new Error(ENDED)
      if (e.state === 'undoing' || e.state === 'undone') return e
      if (e.state !== 'open' || !undoOpen(e, d.now())) {
        e.state = 'expired'
        expire()
        throw new Error(ENDED)
      }
      e.state = 'undoing'
      emit()
      const failed: { task: string; why: string }[] = []
      for (const r of e.runs) {
        try {
          await d.carryOn(e.projectId, r.id)
        } catch (err) {
          failed.push({ task: r.task, why: err instanceof Error ? err.message : String(err) })
        }
      }
      e.state = 'undone'
      e.until = d.now() // the "carry on" note shows for a few seconds from now
      if (failed.length) e.failed = failed
      log(`${e.projectId}: Undo by the owner: ${e.runs.length - failed.length} of ${e.runs.length} carry on${failed.length ? ` (${failed.map((f) => f.why).join('; ')})` : ''}`)
      emit()
      return e
    },
    // He closed the bar: Undo goes (the rows' Carry on stays).
    dismiss(id: string): void {
      const e = entries.find((x) => x.id === id)
      if (!e || e.state !== 'open') return
      entries = entries.filter((x) => x !== e)
      emit()
    }
  }
}
