// "Start a new conversation" (New conversation with handoff), the way the compact-chat sheet works (ColdAskSheet.tsx,
// src/shared/handoffSheet.ts): a sheet from behind the message box asks once; after Start it becomes a status line while
// the handoff note and the new conversation run in the background, so nothing else waits. The sheet's reasons are the
// old dialog's (src/shared/handoffReasons.ts): an open question of the orchestrator's is named first, with Answer it now
// or Carry it over. It lives in handoffStore.ts, so a tab switch loses nothing.

import { useEffect, useRef } from 'react'
import type { AppState, Project } from '../../../shared/types'
import { HANDOFF_ASK_BODY, HANDOFF_ASK_NOTE, HANDOFF_ASK_TITLE, HANDOFF_BACKGROUND, HANDOFF_CANCEL, HANDOFF_WORKING_STATUS, HANDOFF_YES } from '../../../shared/handoffSheet'
import { pendingAsks, showAsk, useAsks } from '../askStore'
import { closeHandoff, setHandoffBlock, startHandoff, useHandoff } from '../handoffStore'
import { api } from '../util'
import '../context.css'

export default function HandoffSheet({ project, onStateChange, hidden }: { project: Project; onStateChange: (state: AppState) => void; hidden?: boolean }) {
  const ui = useHandoff(project.id)
  const asks = useAsks()
  const openIds = pendingAsks(asks, project.id)
    .map((r) => r.id)
    .join(',')
  const asking = ui?.phase === 'asking'
  const yes = useRef<HTMLButtonElement>(null)
  // Checked as it opens, and again when the orchestrator's questions change.
  useEffect(() => {
    if (!asking) return
    let live = true
    api
      .newConversationBlocker?.(project.id)
      .then((block) => live && setHandoffBlock(project.id, block))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [project.id, asking, openIds])
  useEffect(() => {
    if (!asking || hidden) return
    yes.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      closeHandoff(project.id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [project.id, asking, hidden])
  if (!ui || hidden) return null
  if (ui.phase === 'working') {
    return (
      <div className="cache-hint cold-note cold-shortening handoff-working" role="status" data-test="handoff-working">
        <span className="cache-dot cold" aria-hidden />
        <span>{HANDOFF_WORKING_STATUS}</span>
      </div>
    )
  }
  const questions = ui.questions
  const canCarry = questions.length > 0 && questions.every((q) => q.carriable)
  const answerNow = () => {
    const first = questions[0]
    closeHandoff(project.id)
    if (first) void showAsk(first.id)
  }
  const start = (carryOver: boolean) => void startHandoff(project.id, carryOver, onStateChange)
  return (
    <div className="cold-ask handoff-ask" role="alertdialog" aria-labelledby="handoff-ask-title" aria-describedby="handoff-ask-body" data-test="handoff-ask">
      <div className="cold-ask-text">
        <strong id="handoff-ask-title">{HANDOFF_ASK_TITLE}</strong>
        <p id="handoff-ask-body">{HANDOFF_ASK_BODY(project.name)}</p>
        <p className="cold-ask-sub">
          {HANDOFF_ASK_NOTE} {HANDOFF_BACKGROUND}
        </p>
        {ui.error && (
          <div className="error-line" data-test="handoff-reason">
            {ui.error}
          </div>
        )}
      </div>
      <div className="cold-ask-actions">
        {questions.length > 0 ? (
          <>
            {canCarry && (
              <button
                ref={yes}
                className="primary"
                onClick={() => start(true)}
                title="Starts the new conversation now. Its first message lists the open question, so the orchestrator asks it again there."
                data-test="handoff-carry-over"
              >
                {questions.length === 1 ? 'Carry it over' : 'Carry them over'}
              </button>
            )}
            <button ref={canCarry ? undefined : yes} onClick={answerNow} title="Opens the question so you can answer it; then start the new conversation again." data-test="handoff-answer-now">
              {questions.length === 1 ? 'Answer it now' : 'Answer them now'}
            </button>
          </>
        ) : (
          <button ref={yes} className="primary" onClick={() => start(false)} data-test="handoff-start">
            {HANDOFF_YES}
          </button>
        )}
        <button className="text-button" onClick={() => closeHandoff(project.id)} data-test="handoff-cancel">
          {HANDOFF_CANCEL}
        </button>
      </div>
    </div>
  )
}
