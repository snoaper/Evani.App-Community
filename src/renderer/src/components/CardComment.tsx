// "Comment" on a card: one small control that every card in the chat carries, so you can send
// guidance or ask for changes without clicking the card's own buttons. It sends to the project's
// orchestrator the way the message box does (api.sendChat), and the chat then shows it as your
// own message with the card quoted above it. Sending a comment never approves, allows or
// publishes anything: the card stays open (src/shared/cardComment.ts holds that rule). Cards that
// already have a decline action can pass it, which adds "Send and decline".
// The one exception (Stage 6 T4, the owner's word; switch tools.ownerWord): a comment that is only an approval word
// ("allow", "yes", "ok", "approve") is that card's own Allow, as the owner's click on it. Evani.App decides that in the
// main process for this card only (ownerWordIntake.ts commentApproves); if it doesn't, the comment goes as today.
//
// Enter sends, Shift+Enter adds a line, Esc closes the box. What you typed (and whether the box
// is open) is kept while the card's row is off the page.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { cardCommentMessage, cleanComment, commentDecision, COMMENT_LIMIT, type CardRef, type CommentAction } from '../../../shared/cardComment'
import { isApprovalWord } from '../../../shared/ownerGrant'
import type { ImageAttachment } from '../../../shared/types'
import { api, errorText } from '../util'
import Dictate from './Dictate'
import { useImageAttach, type PreparedImage } from '../useImageAttach'
import { ImageBox, ImagePickButton } from './ImageAttach'
import '../cardComment.css'

// A card whose comment goes somewhere else than the orchestrator's message box (the 5 Whys card: to the
// worker's thread, which the orchestrator sees as a note). `send` gets your cleaned words and pictures.
export interface CardCommentTarget {
  send: (words: string, images: ImageAttachment[]) => Promise<unknown>
  sent: string // "Comment sent to the worker"
  note: string // the line under the box: where it goes
  title: string // the button's tooltip
}

export interface CardDecline {
  label?: string // default "Send and decline"
  run: () => Promise<unknown> | unknown // the card's own existing decline action
}

const openBoxes = new Set<string>()
const drafts = new Map<string, string>()
const sentCards = new Set<string>()
const allowedCards = new Set<string>() // allowed by an approval word in the comment (Stage 6 T4)
const pictureDrafts = new Map<string, PreparedImage[]>() // pictures attached, kept like the words

export default function CardComment({
  cardKey,
  projectId,
  card,
  decline,
  target,
  className
}: {
  cardKey: string // stable per card, e.g. "ask:<id>"
  projectId?: string
  card: CardRef
  decline?: CardDecline
  target?: CardCommentTarget
  className?: string
}) {
  const [open, setOpenState] = useState(() => openBoxes.has(cardKey))
  const [draft, setDraftState] = useState(() => drafts.get(cardKey) ?? '')
  const [sent, setSent] = useState(() => sentCards.has(cardKey))
  const [allowed, setAllowed] = useState(() => allowedCards.has(cardKey))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const wrap = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  // Pictures with the comment (paste, drop, +): they go to the orchestrator with it.
  const attach = useImageAttach({ initial: pictureDrafts.get(cardKey) })
  useEffect(() => {
    if (attach.images.length) pictureDrafts.set(cardKey, attach.images)
    else pictureDrafts.delete(cardKey)
  }, [attach.images, cardKey])

  const setOpen = (on: boolean) => {
    if (on) openBoxes.add(cardKey)
    else openBoxes.delete(cardKey)
    setOpenState(on)
  }
  const setDraft = (value: string) => {
    if (value) drafts.set(cardKey, value)
    else drafts.delete(cardKey)
    setDraftState(value)
  }

  // The box starts one line and grows with the words (up to a few lines, then it scrolls).
  useLayoutEffect(() => {
    const box = wrap.current?.querySelector('textarea')
    if (!box) return
    box.style.height = 'auto'
    box.style.height = `${Math.min(box.scrollHeight, 132)}px`
  }, [draft, open])
  useEffect(() => {
    if (open) wrap.current?.querySelector('textarea')?.focus()
  }, [open])

  if (!projectId) return null

  const close = () => {
    setOpen(false)
    setError('')
    button.current?.focus()
  }
  const send = async (action: CommentAction) => {
    const d = commentDecision(action, !!decline, draft)
    const message = cardCommentMessage(card, draft, d.declines)
    if (!d.sends || !message || busy) return
    if (attach.adding) return setError('Still adding your pictures; send again in a moment.')
    setBusy(true)
    setError('')
    // Only an approval word, on this card's own box: it may be the card's Allow (Evani.App decides; else it is sent).
    if (action === 'send' && !target && /^(?:permission|ask):/.test(cardKey) && !attach.images.length && isApprovalWord(draft)) {
      try {
        if (await api.cardCommentApprove(projectId, cardKey, draft)) {
          setDraft('')
          allowedCards.add(cardKey)
          setAllowed(true)
          setOpen(false)
          setBusy(false)
          return
        }
      } catch {
        // Not taken as the Allow: it goes as a comment, as always.
      }
    }
    try {
      if (target) await target.send(cleanComment(draft), attach.payload())
      else await api.sendChat(projectId, message, attach.payload(), 'steer', true) // typed by the owner: their own words
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
      return
    }
    // The comment is on its way: what was typed is done with either way. A review card may act on the owner's words
    // too ("no visual review needed" turns it off for that job, and closes the card): then there's nothing to decline.
    const words = cleanComment(draft)
    let settled = false
    if (!target && /^ask:/.test(cardKey) && typeof api.cardCommentNoted === 'function') {
      try { settled = await api.cardCommentNoted(projectId, cardKey, words) } catch { settled = false }
    }
    setDraft('')
    attach.clear()
    sentCards.add(cardKey)
    setSent(true)
    setOpen(false)
    if (d.declines && decline && !settled) {
      try {
        await decline.run()
      } catch (e) {
        setError(`Your comment was sent, but the card could not be declined: ${errorText(e)}`)
      }
    }
    setBusy(false)
  }

  const empty = !draft.trim()
  return (
    <div className={`card-comment${className ? ` ${className}` : ''}`} data-test="card-comment" ref={wrap}>
      {!open && (
        <div className="card-comment-bar">
          {(sent || allowed) && (
            <span className="muted small card-comment-sent" role="status">
              {allowed ? 'Allowed by your comment' : (target?.sent ?? 'Comment sent to the orchestrator')}
            </span>
          )}
          <button
            ref={button}
            type="button"
            className="card-comment-btn"
            data-test="card-comment-button"
            aria-expanded={false}
            aria-label={`Comment on this card (${card.kind}) or ask for changes`}
            title={target?.title ?? 'Comment on this card or ask for changes. It goes to the orchestrator; the card is not approved.'}
            onClick={() => setOpen(true)}
          >
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
              <path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinejoin="round" />
            </svg>
            Comment
          </button>
        </div>
      )}
      {open && (
        <form
          className="card-comment-form"
          data-test="card-comment-form"
          aria-label="Comment on this card"
          onSubmit={(e) => {
            e.preventDefault()
            void send('send')
          }}
        >
          <ImageBox attach={attach}>
          <Dictate projectId={projectId}>
            <textarea
              data-slash={projectId}
              rows={1}
              value={draft}
              maxLength={COMMENT_LIMIT}
              placeholder="Comment or ask for changes…"
              aria-label={`Your comment on this card: ${card.title}`}
              disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
              onPaste={attach.onPaste}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  close()
                } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void send('send')
                }
              }}
            />
          </Dictate>
          </ImageBox>
          <div className="card-comment-actions">
            <ImagePickButton attach={attach} />
            <span className="muted small card-comment-note">{target?.note ?? 'Goes to the orchestrator. The card stays as it is.'}</span>
            <button type="button" disabled={busy} onClick={close}>
              Cancel
            </button>
            {decline && (
              <button
                type="button"
                data-test="card-comment-decline"
                disabled={busy || empty}
                title="Sends your comment and also declines this card"
                onClick={() => void send('send-and-decline')}
              >
                {decline.label ?? 'Send and decline'}
              </button>
            )}
            <button type="submit" className="primary" data-test="card-comment-send" disabled={busy || empty}>
              Send
            </button>
          </div>
        </form>
      )}
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}
