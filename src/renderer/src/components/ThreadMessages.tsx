// Messages from you to one thread (worker agent), inside its row in Threads.
// Known helpers receive input directly (src/main/queue.ts); the orchestrator
// gets bounded notes on its next real turn. Running Claude helpers take steers
// at their next tool step; Codex exec waits until completion and resumes.

import { useRef, useState } from 'react'
import type { AgentRun, Project, SendMode, ThreadMessage } from '../../../shared/types'
import { api, errorText } from '../util'
import { useQueue } from '../queueStore'
import { sendModeFor } from './QueuedMessages'
import DictationButton from './DictationButton'
import ReplyChips from './ReplyChips'
import { restoreReplyQuotes, takeReplyQuotes, useFocusOnReply } from '../replyStore'
import { withQuotes } from '../../../shared/replyQuote'
import { picturesLabel } from '../../../shared/imageAttach'
import { useImageAttach } from '../useImageAttach'
import { ImageBox, ImagePickButton } from './ImageAttach'
import type { HeldState } from '../../../shared/heldLabels'
import { messageLabel, messageTitle, messagesPillText } from '../../../shared/threadView'

const RECENT_MS = 10 * 60 * 1000

export const stateLabel = (m: ThreadMessage, held: HeldState | null): string => messageLabel(m, held)
export const stateTitle = (m: ThreadMessage, held: HeldState | null): string => messageTitle(m, held)

// A short summary for the thread's row, e.g. "1 queued" or "delivered".
export function ThreadMessagesPill({ projectId, agentId }: { projectId: string; agentId: string }) {
  const queue = useQueue(projectId)
  const mine = (queue?.threads ?? []).filter((m) => m.agentId === agentId)
  const queued = mine.filter((m) => m.state === 'queued').length
  const text = messagesPillText(mine, Date.now(), RECENT_MS)
  if (!text) return null
  return (
    <span className={`pill thread-msg-pill ${queued ? 'queued' : text === 'delivered' ? 'delivered' : 'sent'}`} title="Your messages to this thread">
      {text}
    </span>
  )
}

export default function ThreadMessages({ project, run }: { project: Project; run: AgentRun }) {
  const queue = useQueue(project.id)
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const box = useRef<HTMLTextAreaElement>(null)
  // Reply on a part of this thread's report quotes it here (replyStore.ts).
  const replyKey = `thread:${run.id}`
  useFocusOnReply(replyKey, box)
  const working = !run.endedAt
  const held = !!queue?.held
  const messages = (queue?.threads ?? []).filter((m) => m.agentId === run.id)
  // Pictures for this helper (paste, drop, +): saved for it to open directly.
  const attach = useImageAttach()
  const canSend = !!text.trim() || attach.images.length > 0

  const send = async (mode: SendMode) => {
    if (!canSend) return
    if (attach.adding) return setError('Still adding your pictures; send again in a moment.')
    const quoted = takeReplyQuotes(replyKey)
    const images = attach.payload()
    const message = withQuotes(quoted, text.trim() ? text : `(${picturesLabel(images.length)} attached)`)
    const typed = text
    const kept = attach.images
    setText('')
    setError('')
    attach.clear()
    try {
      await api.sendToThread(project.id, run.id, message, mode, images, true) // typed here: the owner's own words
    } catch (e) {
      setText(typed)
      attach.addAttachments(kept)
      restoreReplyQuotes(replyKey, quoted)
      setError(errorText(e))
    }
  }

  return (
    // Clicks in here mustn't fold the thread up.
    <div className="thread-messages" onClick={(e) => e.stopPropagation()}>
      {messages.map((m) => (
        <div key={m.id} className="thread-message">
          <span className="thread-message-text" title={m.text}>
            {m.text}
            {(m.images?.length || m.pictures) ? <span className="muted"> · {picturesLabel(m.images?.length || m.pictures || 0)}</span> : null}
          </span>
          {m.deliveryError && m.state === 'queued' && (
            <button className="text-button" title={m.deliveryError} onClick={() => api.retryThreadMessage(project.id, m.id).catch((e) => setError(errorText(e)))}>Retry</button>
          )}
          <span className={`pill thread-msg-pill ${m.state === 'queued' ? 'queued' : m.state === 'delivered' ? 'delivered' : 'sent'}`} title={stateTitle(m, held ? queue! : null)}>
            {stateLabel(m, held ? queue! : null)}
          </span>
          <button
            className="icon-button small"
            title={m.state === 'queued' && !m.receipt ? 'Cancel this message' : 'Stop showing this message'}
            onClick={() => api.removeThreadMessage(project.id, m.id).catch((e) => setError(errorText(e)))}
          >
            ×
          </button>
        </div>
      ))}
      <ReplyChips threadKey={replyKey} compact />
      <ImageBox attach={attach}>
      <div className="thread-compose">
        <textarea
          ref={box}
          data-dictation
          data-slash=""
          rows={1}
          value={text}
          placeholder={
            working ? 'Message this agent: Enter steers it now, Ctrl+Enter queues for when it finishes' : 'Message this agent: it picks the thread up again (Enter)'
          }
          onChange={(e) => setText(e.target.value)}
          onPaste={attach.onPaste}
          onKeyDown={(e) => {
            const mode = sendModeFor(e)
            if (mode) {
              e.preventDefault()
              send(mode)
            }
          }}
        />
        <ImagePickButton attach={attach} />
        <DictationButton target={box} projectId={project.id} onChange={setText} className="compact" />
        {working && (
          <button
            className="queue-button"
            disabled={!canSend}
            title="Queue: send directly when this helper finishes, picking it back up (Ctrl+Enter)"
            onClick={() => send('queue')}
          >
            Queue
          </button>
        )}
        <button
          className="primary"
          disabled={!canSend}
          title={
            working
              ? 'Steer: send directly at its next step, or queue until it finishes (Enter)'
              : 'Send: pick this helper back up directly (Enter)'
          }
          onClick={() => send('steer')}
        >
          {working ? 'Steer' : 'Send'}
        </button>
      </div>
      </ImageBox>
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}
