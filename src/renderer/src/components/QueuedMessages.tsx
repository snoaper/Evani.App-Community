// Messages queued for the orchestrator, shown above the message box. Evani.App
// sends them one at a time, each as a new message once Claude's turn ends.
// Click one to edit it; move it, remove it, or send it now (it then steers).

import { useState } from 'react'
import type { MessageQueue, Project, SendMode } from '../../../shared/types'
import { api, errorText } from '../util'
import { queuedTooltip, titleFor } from '../../../shared/queuedTitle'
import { isCheckInMessage } from '../../../shared/threadCheckIn'
import Dictate from './Dictate'
import { HELD_START_TITLE, heldListLabel, heldStartLabel } from '../../../shared/heldLabels'
import '../queueSkipped.css'

// Enter steers (sends now), Ctrl/Alt/Cmd+Enter queues, Shift+Enter is a new line.
export function sendModeFor(e: React.KeyboardEvent): SendMode | null {
  if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return null
  return e.ctrlKey || e.altKey || e.metaKey ? 'queue' : 'steer'
}

interface Props {
  project: Project
  queue: MessageQueue
  onError: (text: string) => void
}

export default function QueuedMessages({ project, queue, onError }: Props) {
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const call = (p: Promise<unknown>) => p.catch((e) => onError(errorText(e)))
  const ids = queue.chat.map((m) => m.id)

  const move = (from: number, to: number) => {
    const next = ids.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    call(api.reorderQueued(project.id, next))
  }

  const save = () => {
    if (!editing) return
    if (editing.text.trim()) call(api.editQueued(project.id, editing.id, editing.text))
    setEditing(null)
  }

  return (
    <div className="queued">
      <div className="queued-head">
        {queue.held ? heldListLabel(queue) : 'Queued · sent one at a time when the agent’s turn ends'}
      </div>
      {queue.chat.map((m, i) => (
        <div key={m.id} className="queued-chip">
          <span className="queued-number">{i + 1}</span>
          {editing?.id === m.id ? (
            <Dictate>
              <textarea
                className="queued-edit"
                data-slash=""
                autoFocus
                rows={Math.min(6, editing.text.split('\n').length)}
                value={editing.text}
                onChange={(e) => setEditing({ id: m.id, text: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    save()
                  } else if (e.key === 'Escape') setEditing(null)
                }}
                onBlur={save}
              />
            </Dictate>
          ) : (
            // A short plain title, never the raw frame (src/shared/queuedTitle.ts); the full words are the tooltip. What is sent is unchanged.
            <span className="queued-text" title={queuedTooltip(m.text)} onClick={isCheckInMessage(m.text) ? undefined : () => setEditing({ id: m.id, text: m.text })}>
              {m.text.trim() ? titleFor(m) : '(images only)'}
            </span>
          )}
          {queue.checking === m.id && (
            <span className="queued-checking" title="Checking it isn't already done before it goes (when in doubt, it's sent)">
              checking it’s still needed…
            </span>
          )}
          {(m.pictures ?? m.images.length) > 0 && (
            <span className="muted small" title="Attached images">
              📎 {m.pictures ?? m.images.length}
            </span>
          )}
          <button className="icon-button small" title="Move up" disabled={i === 0} onClick={() => move(i, i - 1)}>
            ▴
          </button>
          <button className="icon-button small" title="Move down" disabled={i === ids.length - 1} onClick={() => move(i, i + 1)}>
            ▾
          </button>
          <button
            className="text-button small"
            title="Send it now: the agent reads it at its next step, without waiting for the turn to end (steer)"
            onClick={() => call(api.sendQueuedNow(project.id, m.id))}
          >
            Send now
          </button>
          <button className="icon-button small" title="Remove from the queue" onClick={() => call(api.removeQueued(project.id, m.id))}>
            ×
          </button>
        </div>
      ))}
      {/* Helpers the orchestrator tried to start while Evani.App waits to update: they start after
          the restart, or now with Send now (src/main/toolGate.ts held starts). */}
      {(queue.heldStarts ?? []).map((s) => (
        <div key={s.id} className="queued-chip held-start">
          <span className="queued-text held-start-text" title={heldStartLabel(s.task)}>
            {heldStartLabel(s.task)}
          </span>
          <button className="text-button small" title={HELD_START_TITLE} onClick={() => call(api.startHeldNow(project.id, s.id))}>
            Send now
          </button>
        </div>
      ))}
    </div>
  )
}
