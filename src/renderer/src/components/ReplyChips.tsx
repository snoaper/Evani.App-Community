// The parts of earlier messages you are replying to, as removable chips above a
// message box (replyStore.ts). Each is a short piece of the text, a picture's
// thumbnail, or a link's words and site. They are put in front of what you send.

import { MAX_QUOTES } from '../../../shared/replyQuote'
import { removeReplyQuote, useReplyQuotes } from '../replyStore'
import '../reply.css'

export default function ReplyChips({ threadKey, compact = false }: { threadKey: string; compact?: boolean }) {
  const quotes = useReplyQuotes(threadKey)
  if (!quotes.length) return null
  return (
    <div className={compact ? 'reply-chips compact' : 'reply-chips'} data-test="reply-chips" role="list" aria-label="You are replying to">
      {quotes.map((q) => (
        <div key={q.id} className="reply-chip" role="listitem" data-kind={q.kind} title={q.syncOn ? `${q.text}\n\nYour reply goes to ${q.syncOn}, which did this work.` : q.text}>
          {q.kind === 'image' && q.image?.src ? (
            <img className="reply-chip-thumb" src={q.image.src} alt="" />
          ) : (
            <span className="reply-chip-mark" aria-hidden="true">
              ↩
            </span>
          )}
          <span className="reply-chip-text">{q.snippet}</span>
          {q.syncOn && (
            <span className="reply-chip-to muted" data-test="reply-chip-to">
              to {q.syncOn}
            </span>
          )}
          <button type="button" className="icon-button small" aria-label={`Remove this quote: ${q.snippet}`} title="Remove" onClick={() => removeReplyQuote(threadKey, q.id)}>
            ×
          </button>
        </div>
      ))}
      {quotes.length >= MAX_QUOTES && <span className="reply-chips-note muted small">That’s the most you can quote at once.</span>}
    </div>
  )
}
