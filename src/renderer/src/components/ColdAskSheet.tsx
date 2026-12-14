// The pop-up above the message box when you send into a chat whose you have been away a while and Settings > Replies
// says "Ask me" (src/shared/coldCompact.ts). It rises from behind the message box, as wide as it, and is more
// pronounced than the quiet note above it: compact the chat first and then send (the typed message goes
// unchanged), send it as it is, always compact from now on, never ask again, or keep writing (nothing is sent).
// It never sends or compacts by itself: ChatPanel's send() waits for the answer.

import { useEffect, useRef } from 'react'
import type { ContextInfo } from '../../../shared/context'
import {
  COLD_ASK_ALWAYS,
  COLD_ASK_CANCEL,
  COLD_ASK_NEVER,
  COLD_ASK_NO,
  COLD_ASK_TITLE,
  COLD_ASK_YES,
  coldAskBody,
  type ColdAnswer
} from '../../../shared/coldCompact'
import '../context.css'

export default function ColdAskSheet({ open, info, onAnswer }: { open: boolean; info: ContextInfo | null; onAnswer: (answer: ColdAnswer) => void }) {
  const yes = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    yes.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      onAnswer('cancel')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])
  if (!open) return null
  return (
    <div className="cold-ask" role="alertdialog" aria-labelledby="cold-ask-title" aria-describedby="cold-ask-body" data-test="cold-ask">
      <div className="cold-ask-text">
        <strong id="cold-ask-title">{COLD_ASK_TITLE}</strong>
        <p id="cold-ask-body">{coldAskBody(info)}</p>
      </div>
      <div className="cold-ask-actions">
        <button ref={yes} className="primary" data-test="cold-ask-compact" onClick={() => onAnswer('compact')}>
          {COLD_ASK_YES}
        </button>
        <button data-test="cold-ask-send" onClick={() => onAnswer('send')}>
          {COLD_ASK_NO}
        </button>
        <button className="text-button" data-test="cold-ask-cancel" title="Nothing is sent; your message stays in the box" onClick={() => onAnswer('cancel')}>
          {COLD_ASK_CANCEL}
        </button>
      </div>
      <div className="cold-ask-future">
        <button className="text-button" data-test="cold-ask-always" title="Changes Settings > Replies: from now on, when you come back to a chat after a while, Evani.App compacts it first without asking" onClick={() => onAnswer('always')}>
          {COLD_ASK_ALWAYS}
        </button>
        <button className="text-button" data-test="cold-ask-never" title="Changes Settings > Replies: from now on a message is sent as it is, without asking or compacting" onClick={() => onAnswer('never')}>
          {COLD_ASK_NEVER}
        </button>
      </div>
    </div>
  )
}
