// "Start a new conversation" (New conversation with handoff) as an inline, non-blocking sheet.
//
// It used to be a pop-up in the middle of the window with a backdrop: while the orchestrator wrote the handoff note
// (up to a few minutes) nothing else could be done. A user's report (relayed by the owner, 2026-11-25): "get rid of
// this box and instead have it work the same way that the warning box works when clicking compact chat... I don't like
// this box because it forces me to sit and wait for the compaction to complete. I can't do anything else while it
// compacts."
//
// Now it works like the compact-chat sheet (ColdAskSheet.tsx, src/shared/coldCompact.ts): a sheet rises from behind the
// message box and asks once (start, or cancel; carry over / answer an open question when there is one). After "Start new
// conversation" the sheet turns into a status line above the message box, the handoff note and the new conversation run in
// the background (main's autoTidy.newConversationWithHandoff, which never blocked: only the pop-up did), and the state
// lives outside the chat view (renderer/src/handoffStore.ts), so switching tabs or projects doesn't lose it. If it can't
// go ahead the sheet comes back with the reason, in the same words as before (handoffReasons.ts).
//
// Pure and Electron-free: the store, the sheet and the tests share it. Tests: tests/handoffSheet.test.mjs.

import type { FreshHandoffResult, HandoffBlock, HandoffQuestion } from './handoffReasons'

export const HANDOFF_ASK_TITLE = 'Start a new conversation'
export const HANDOFF_ASK_BODY = (project: string): string =>
  `The orchestrator first writes a short handoff note: the goal, open threads and their ids, decisions waiting for you, and the plan. Then ${project} starts a fresh conversation from that note, so every message after this costs less.`
export const HANDOFF_ASK_NOTE = 'The current conversation isn’t deleted: it stays in the Transcript list. Agents that are still working have to finish first.'
export const HANDOFF_BACKGROUND = 'It runs in the background, so you can switch tabs or carry on in other projects meanwhile.'
export const HANDOFF_YES = 'Start new conversation'
export const HANDOFF_CANCEL = 'Cancel'

// The status line while it runs, above the message box.
export const HANDOFF_WORKING_STATUS = 'Writing the handoff note, then a new conversation starts from it… you can switch tabs or carry on in other projects meanwhile.'

// What each state of the sheet is.
export type HandoffPhase = 'asking' | 'working'
export interface HandoffUi {
  phase: HandoffPhase
  error: string // why it couldn't go ahead (the red line), or ''
  questions: HandoffQuestion[] // the orchestrator's open questions that hold the note request
  // The reason comes from a start that failed (not from the check as the sheet opened): the check finding nothing in the way
  // now must not wipe it before it has been read. A question's reason isn't kept: answering it clears it.
  fromRun?: boolean
}

export const handoffAsking = (): HandoffUi => ({ phase: 'asking', error: '', questions: [] })
export const handoffWorking = (): HandoffUi => ({ phase: 'working', error: '', questions: [] })

// The sheet's reason line and questions for a block (the check as it opens, or a failed start).
export function blockUi(block: HandoffBlock | null): Pick<HandoffUi, 'error' | 'questions'> {
  return { error: block?.error ?? '', questions: block?.code === 'question' ? (block.questions ?? []) : [] }
}

// What a finished call means for the sheet: gone (it started), or back with the reason.
export type HandoffOutcome = { started: true } | { started: false; ui: HandoffUi }
export function afterHandoff(result: FreshHandoffResult | { error: unknown }): HandoffOutcome {
  if ('error' in result && !('ok' in result)) {
    const e = result.error
    return { started: false, ui: { ...handoffAsking(), error: e instanceof Error ? e.message : String(e), fromRun: true } }
  }
  const r = result as FreshHandoffResult
  if (r.ok) return { started: true }
  return { started: false, ui: { ...handoffAsking(), ...blockUi(r), fromRun: r.code !== 'question' } }
}

// Can a new conversation be started from this sheet or the "Start fresh" button right now?
export const handoffBusy = (ui: HandoffUi | undefined): boolean => ui?.phase === 'working'
