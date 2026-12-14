// What is pinned to this project's chat, as removable chips above the message box (pinStore.ts).
// A chip stays until you remove it with the x; a ✓ says it has already gone to the agent.

import { unpin, usePins } from '../pinStore'
import { threadPinAgent } from '../../../shared/threadView'
import '../pin.css'

const PIN = 'M8 14.5s4.5-4 4.5-7.5a4.5 4.5 0 0 0-9 0c0 3.5 4.5 7.5 4.5 7.5Z'

export default function PinnedChips({ projectId }: { projectId: string }) {
  const pins = usePins(projectId)
  if (!pins.length) return null
  return (
    <div className="pin-chips" data-test="pinned-chips" role="list" aria-label="Pinned to this chat">
      {pins.map((p) => (
        <div
          key={p.key}
          className={p.sent ? 'pin-chip sent' : 'pin-chip'}
          role="listitem"
          data-test="pinned-chip"
          data-kind={p.kind}
          title={`${p.title}\n${p.sent ? 'Already in the chat. It stays pinned until you remove it.' : 'Goes to the chat with your next message.'}`}
        >
          <svg className="pin-chip-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
            <path d={PIN} />
            <circle cx="8" cy="7" r="1.6" />
          </svg>
          {p.kind === 'thread' && threadPinAgent(p.key, projectId) ? (
            // A linked thread: click it to open it again (full size in place of the chat; the Threads tab loads it if needed).
            <button
              type="button"
              className="pin-chip-text pin-chip-link"
              data-test="pinned-thread-open"
              title="Open this thread"
              onClick={() => window.dispatchEvent(new CustomEvent('vibedeck:show-thread', { detail: { projectId, agentId: threadPinAgent(p.key, projectId)! } }))}
            >
              {p.title}
            </button>
          ) : (
            <span className="pin-chip-text">{p.title}</span>
          )}
          {p.images.length > 0 && <span className="pin-chip-extra">+{p.images.length} {p.images.length === 1 ? 'picture' : 'pictures'}</span>}
          {p.sent && (
            <span className="pin-chip-sent" aria-label="Already in the chat">
              ✓
            </span>
          )}
          <button type="button" className="icon-button small" data-test="unpin" aria-label={`Unpin ${p.title}`} title="Unpin" onClick={() => unpin(projectId, p.key)}>
            ×
          </button>
        </div>
      ))}
    </div>
  )
}
