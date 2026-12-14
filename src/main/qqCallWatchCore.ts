// A request_review call never waits forever (2026-11-14). A helper sat in one QQloop review call for over an hour after a
// Restart & update: the call never returned, its row said "Waiting for its QQloop review", and the stall watch read the open
// step as "a step it started is still running" (sessionLifeCore.ts), so nothing flagged it and thread_repair refused it
// ("only a blocked step can be repaired"). What this file adds, all pure (tests/qqCallRestart.test.mjs):
//
//   - A backstop on every call (qqCallBackstop): whatever happens inside the review, the call answers by
//     QQ_CALL_ANSWER_BY_MS (the controller's own limit, QQ_CALL_LIMIT_MS, plus a margin). A review still running then gets
//     the usual "still running" answer (its next call waits for that same review); otherwise the cut-off answer, so the
//     helper asks again. Neither counts a round: a round counts only on a verdict (shared/qqLoop.ts).
//   - Who made a call that reached a restarted Evani.App (QQReplayCallers): the helper host re-sends a call nobody answered
//     to the window that takes the helper back, with its tool-use id (checked against the real Claude Code:
//     scripts/helper-host-check.mjs --only=tool), but the note of who made it (qqLoop.ts callers, from the PreToolUse hook)
//     was in the old window's memory only, so the call wasn't anyone's. The take-back replays the helper's conversation;
//     its open request_review steps name the caller again, so the review resumes here and its verdict answers that call.
//   - A call open past QQ_CALL_LOST_MS is lost (none can be that old while this window holds it): the stall watch says so
//     in plain words and its remedy cuts that turn off with the cut-off note (sessionLifeCore.ts 'lost-review').

import { QQ_LABEL, QQ_TOOL } from '../shared/bible/names' // words: the Evani Bible

// QQ_CALL_LIMIT_MS (qqLoopCore.ts, 30 min) plus a margin: the controller answers first; this only catches a call it didn't.
export const QQ_CALL_ANSWER_BY_MS = 35 * 60_000
// Older than this, an open request_review step has no call behind it in this window (the backstop above would have answered).
export const QQ_CALL_LOST_MS = 40 * 60_000

// Its full tool name in a Claude session, and in a Codex one (deviceMcpHttpCore.ts names it under its own server).
export const isReviewToolName = (name: unknown): boolean => typeof name === 'string' && (name === QQ_TOOL || name.endsWith(`__${QQ_TOOL}`))

const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000))

// The answer to a call whose review was lost (Evani.App restarted, or the call outlived every limit): never a pass, nothing
// reviewed for it, no round used. The helper simply asks again.
export function qqCallCutOffText(why: string): string {
  return `${QQ_LABEL}: this review call was cut off before it finished (${why}). Nothing was reviewed for it, it has NOT passed, and no review round was used. ` +
    `Call ${QQ_TOOL} again now (the same arguments are fine); don't change the files under review meanwhile.`
}
export const QQ_CUT_OFF_RESTART = 'Evani.App restarted while it waited, so it no longer knew which helper had asked'
export const QQ_CUT_OFF_LIMIT = (ms: number) => `it had no answer after ${minutes(ms)} minutes, past the time every review call answers by`

// `call`, but never past `limitMs`: then `onLimit()` answers (and `call`'s own answer, when it comes, is dropped).
export function qqCallBackstop<T>(call: Promise<T>, limitMs: number, onLimit: () => T, timers: { set: (fn: () => void, ms: number) => unknown; clear: (t: unknown) => void } = { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t as NodeJS.Timeout) }): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let over = false
    const t = timers.set(() => {
      if (over) return
      over = true
      try { resolve(onLimit()) } catch (e) { reject(e) }
    }, Math.max(0, limitMs))
    call.then(
      (v) => { if (!over) { over = true; timers.clear(t); resolve(v) } },
      (e) => { if (!over) { over = true; timers.clear(t); reject(e) } }
    )
  })
}

// Evani.App's own in-process tools (the `vibedeck` server): the ones a re-sent call can be for.
const isAppToolName = (name: unknown): boolean => typeof name === 'string' && name.startsWith('mcp__vibedeck__')

// The steps of Evani.App's own tools a helper had open (request_review, ask_user, ask_orchestrator...), read from its
// replayed conversation after a take-back: tool-use id -> who. Only a step still open at the end of the replay can be
// asked again; one with its result is forgotten. Each tool's own caller lookup asks this when its hook's note is missing.
export class QQReplayCallers {
  private open = new Map<string, { projectId: string; runId: string }>()
  private max: number
  constructor(max = 200) {
    this.max = max
  }

  note(projectId: string, runId: string, m: any): void {
    if (!m || typeof m !== 'object' || m.parent_tool_use_id) return
    const blocks = Array.isArray(m.message?.content) ? m.message.content : []
    if (m.type === 'assistant') {
      for (const b of blocks) if (b?.type === 'tool_use' && typeof b.id === 'string' && isAppToolName(b.name)) this.open.set(b.id, { projectId, runId })
      while (this.open.size > this.max) this.open.delete(this.open.keys().next().value!)
    } else if (m.type === 'user') {
      for (const b of blocks) if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') this.open.delete(b.tool_use_id)
    }
  }

  // Who made this call, once (its project must match): '' when it isn't one of the open steps seen.
  take(projectId: string, toolUseId: string | undefined): string {
    const c = toolUseId ? this.open.get(toolUseId) : undefined
    if (!c || c.projectId !== projectId) return ''
    this.open.delete(toolUseId!)
    return c.runId
  }

  get size(): number {
    return this.open.size
  }
}

// This window's notes (threadDirect.ts writes them as it takes a helper back; qqLoop.ts qqCaller, askUserControl.ts
// whoCalled and askOrchestrator.ts read them). Kept here, a leaf, so the take-back needn't load those tools.
export const qqReplayCallers = new QQReplayCallers()
export const qqNoteReplayed = (projectId: string, runId: string, m: unknown): void => qqReplayCallers.note(projectId, runId, m)
export const replayedCaller = (projectId: string, toolUseId: unknown): string => qqReplayCallers.take(projectId, typeof toolUseId === 'string' ? toolUseId : undefined)
