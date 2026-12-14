// A prompt of a project synced with other PCs, in the chat (docs/sync-with.md, src/shared/projectSync.ts SyncJobCard).
// It reads as one conversation: your message in the normal message look, the answer in the normal reply look, and only a
// small PC badge on each says which PC it was typed on or came back from (PcBadge.tsx, src/shared/syncBadge.ts); no box
// or "Typed on …" head around it. How far it is shows as the badge's dot and, when there is news, one quiet line; the
// rest (earlier answers, helpers, files that stayed, replaced runs) are small links in the normal message style.
// Questions only the owner decides (a PC that doesn’t answer, files that need a yes, changes to bring in or ask for
// again) and Stop (which ends the job on the PC that runs it too, fresh review MF-1) are as they were. Dismiss shows when
// the message is hovered or focused (always on a touch screen). Everything another PC wrote is shown as plain text,
// never as markup. Each paragraph has the same Reply button as a local message; a reply goes back to the PC that ran
// the job, and waits for it while it is off (SyncWords below).

import { useMemo, useState } from 'react'
import type { SyncJobCard as Card } from '../../../shared/projectSync'
import { STATE_WORDS, badgeTitle, plainLine, quietLine, toneOf } from '../../../shared/syncBadge'
import { paragraphsOf, parseQuoted, textQuote } from '../../../shared/replyQuote'
import { api, errorText } from '../util'
import { onPhone } from '../onPhone'
import PcBadge from './PcBadge'
import { ReplyBlock } from './ReplyBlocks'
import { CardDismissSlot } from './CardDismissSlot'
import '../projectSync.css'
import '../reply.css'

const THREAD_WORDS = { working: 'working', done: 'done', stopped: 'stopped', failed: 'failed' } as const

// The job's words, still plain text (never markup), each paragraph with the same Reply button as a local message
// (ReplyBlocks.tsx; shown only where the chat has a message box to quote into). What is quoted carries the job, so the
// reply goes back to the PC that did the work (ChatPanel.tsx replyTo, syncEngineCore.ts prompt). `mine`: your message's
// side (the button sits to its left, as on your own messages).
function SyncWords({ text, card, mine }: { text: string; card: Card; mine?: boolean }) {
  const to = { syncJob: card.job, syncOn: card.onHere ? '' : card.on }
  return (
    <>
      {paragraphsOf(text).map((p, i) => {
        const q = textQuote('text', p)
        return (
          <ReplyBlock key={i} tag="div" noun="paragraph" className={mine ? 'bubble-para' : 'sync-para'} draft={q && { ...q, ...to }}>
            {p}
          </ReplyBlock>
        )
      })}
    </>
  )
}

// What was typed: as your own message shows it, the parts it replied to as quotes above the words.
function SyncTyped({ card }: { card: Card }) {
  const { quotes, body } = useMemo(() => parseQuoted(card.text), [card.text])
  return (
    <>
      {quotes.length > 0 && (
        <div className="bubble-quotes" data-test="bubble-quotes">
          {quotes.map((q, i) => (
            <blockquote key={i} className="bubble-quote" title={q}>
              {q}
            </blockquote>
          ))}
        </div>
      )}
      {(body.trim() || !quotes.length) && <SyncWords text={body} card={card} mine />}
    </>
  )
}

export default function SyncJobCard({ card }: { card: Card }) {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const phone = onPhone() // the paired phone shows the card; its questions are answered on the PC
  const tone = toneOf(card.state)
  const where = card.onHere ? 'this PC' : card.on || 'another PC'
  const typedWhere = card.typedHere ? 'this PC' : card.typedOn
  const quiet = quietLine(card)
  const last = card.replies.length ? card.replies[card.replies.length - 1] : ''
  const ranBadge = <PcBadge pc={card.on || card.typedOn} title={badgeTitle(card, 'ran')} part="ran" tone={tone} test="sync-job-badge-ran" />

  const answer = async (option: string) => {
    setBusy(option)
    setError('')
    try {
      if (!(await api.projectSyncAnswer(card.projectId, card.id, option))) setError('That choice is no longer open: the job has moved on.')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="sync-msg" data-test="sync-job-card" data-state={card.state} data-tone={tone} data-typed-here={card.typedHere ? 'true' : 'false'}>
      {/* Dismiss: a small action at the top right, shown on hover or focus (projectSync.css). */}
      <CardDismissSlot />
      {/* What was typed: the normal message look, the badge beside it. */}
      <div className="msg-user sync-msg-user">
        <PcBadge pc={card.typedOn} title={badgeTitle(card, 'typed')} part="typed" test="sync-job-badge-typed" />
        <div className="bubble" data-test="sync-job-text">
          <SyncTyped card={card} />
          {card.pictures > 0 && (
            <div className="bubble-note" title={`The pictures stay on ${typedWhere}; only the words went to the other PC.`}>
              📎 {card.pictures === 1 ? '1 picture' : `${card.pictures} pictures`}
            </div>
          )}
        </div>
      </div>
      {/* What came back (or, while nothing has, how it stands): the normal reply look, the badge leading it. */}
      {last ? (
        <div className="sync-msg-replies" data-test="sync-job-replies">
          {card.replies.length > 1 && (
            <details className="sync-more">
              <summary>Earlier answers ({card.replies.length - 1})</summary>
              {card.replies.slice(0, -1).map((t, i) => (
                <div key={i} className="msg-assistant sync-reply earlier">
                  <SyncWords text={t} card={card} />
                </div>
              ))}
            </details>
          )}
          <div className="msg-assistant sync-reply" data-test="sync-job-reply">
            {ranBadge}
            <SyncWords text={last} card={card} />
          </div>
        </div>
      ) : (
        <div className="msg-assistant sync-reply sync-reply-wait" role="status" data-test="sync-job-line">
          {ranBadge}
          {plainLine(card) || STATE_WORDS[card.state]}
        </div>
      )}
      {last && quiet && (
        <div className="sync-line" role="status" data-test="sync-job-line">
          {quiet}
        </div>
      )}
      {card.canStop && !phone && (
        <div className="ask-card-ready-actions sync-job-actions">
          <button type="button" disabled={!!busy} title={card.on && !card.onHere ? `It ends on ${card.on} too, and never starts there after this.` : 'It never runs after this.'} data-test="sync-job-stop" onClick={() => void answer('stop')}>
            Stop
          </button>
        </div>
      )}
      {card.ask && (
        <div className="sync-job-ask" data-test="sync-job-ask">
          <div className="ask-card-question">{card.ask.question}</div>
          {card.ask.detail && <div className="sync-job-detail">{card.ask.detail}</div>}
          {phone ? (
            <div className="muted small">Answer this on the PC.</div>
          ) : (
            <div className="ask-card-ready-actions sync-job-actions">
              {card.ask.options.map((o, i) => (
                <button key={o.id} type="button" className={i === 0 ? 'primary' : ''} disabled={!!busy} title={o.what} data-test={`sync-job-option-${o.id}`} onClick={() => void answer(o.id)}>
                  {o.label}
                </button>
              ))}
            </div>
          )}
          <ul className="sync-job-whats muted small">
            {card.ask.options.map((o) => (
              <li key={o.id}>
                <strong>{o.label}:</strong> {o.what}
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && (
        <div className="error-line" role="alert">
          {error}
        </div>
      )}
      {card.threads.length > 0 && (
        <details className="sync-more" data-test="sync-job-threads">
          <summary>
            Helpers on {where} ({card.threads.length})
          </summary>
          <ul className="sync-job-threads">
            {card.threads.map((t, i) => (
              <li key={i} data-state={t.state}>
                <span className="sync-job-thread-title" title={t.title}>
                  {t.title}
                </span>
                <span className={`sync-job-thread-state ${t.state}`}>{THREAD_WORDS[t.state]}</span>
                {t.report && <div className="sync-job-reply earlier">{t.report}</div>}
              </li>
            ))}
          </ul>
        </details>
      )}
      {card.held.length > 0 && (
        <details className="sync-more" data-test="sync-job-held">
          <summary>
            {card.held.length === 1 ? '1 file stayed' : `${card.held.length} files stayed`} on {typedWhere}
          </summary>
          <ul className="sync-job-held">
            {card.held.map((h, i) => (
              <li key={i}>
                <span className="sync-job-path">{h.path}</span>
                <span className="muted"> — {h.why}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {card.replaced.map((r, i) => (
        <details key={i} className="sync-more" data-test="sync-job-replaced">
          <summary>An earlier run on {r.on} (replaced)</summary>
          <div className="sync-job-reply earlier">{r.text || 'It gave no answer.'}</div>
        </details>
      ))}
    </div>
  )
}
