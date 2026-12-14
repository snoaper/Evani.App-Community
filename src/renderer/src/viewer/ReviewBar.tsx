// Reviewing one asset (or saved live view): Approve (A), Request changes (C)
// or Reject (R), with a comment and a screenshot of the current view that you
// can mark up. Changes requested can go straight to the orchestrator, with the
// screenshot attached. The history underneath keeps every decision, including
// "changed since review" when the file changed after one.

import { useEffect, useRef, useState } from 'react'
import { REVIEW_LABELS, stateLabel, type ReviewRecord, type ReviewResult, type ReviewState, type ReviewStatus } from '../../../shared/viewer'
import { api, errorText } from '../util'
import Annotator from './Annotator'
import { ago, statusClass } from './format'
import { shotUrl } from './urls'
import Dictate from '../components/Dictate'
import ClearedPicture from '../components/ClearedPicture'
import { useImageAttach } from '../useImageAttach'
import { AttachError, DropHint, ImagePickButton, ImageThumbs } from '../components/ImageAttach'
import { picturesLabel } from '../../../shared/imageAttach'
import type { ImageAttachment } from '../../../shared/types'

interface Props {
  projectId: string
  base: string
  reviewKey: string // asset path, or live:<id>
  title: string // how to name it in a message
  review: ReviewState
  record?: ReviewRecord
  capture: () => Promise<string | null> // PNG (base64) of the current view
  context?: () => string // stats, problems, URL... for the orchestrator
  about?: () => string | undefined // what it is, in plain words (the "What you're reviewing" note)
  keysActive: boolean // A / C / R work (the view is on screen and you're not flying)
  onReviewed: (result: ReviewResult, fromKey: boolean) => void
}

type Draft = { status: ReviewStatus; shot: string | null; attach: boolean; fromKey: boolean }

const isTyping = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement | null
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
}

export default function ReviewBar({ projectId, base, reviewKey, title, review, record, capture, context, about, keysActive, onReviewed }: Props) {
  const [comment, setComment] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [annotating, setAnnotating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [showHistory, setShowHistory] = useState(false)
  const [bigShot, setBigShot] = useState<string | null>(null)
  // The last "changes requested", ready to hand to the orchestrator.
  // Pictures you add go only with "Send to orchestrator" / "Put in chat box"
  // (the review record keeps just the screenshot).
  const [lastChanges, setLastChanges] = useState<{ comment: string; shot: string | null; hash?: string; pictures: ImageAttachment[] } | null>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const attach = useImageAttach()

  // A different asset: start fresh.
  useEffect(() => {
    setComment('')
    setDraft(null)
    setError('')
    setInfo('')
    setLastChanges(null)
    attach.clear()
  }, [reviewKey])

  const submit = async (status: ReviewStatus, shot: string | null, fromKey: boolean) => {
    setBusy(true)
    setError('')
    try {
      const pictures = status === 'changes' ? attach.payload() : []
      const result = await api.viewerReview(projectId, { key: reviewKey, status, comment: comment.trim() || undefined, screenshot: shot ?? undefined })
      setInfo(`${REVIEW_LABELS[status]}${comment.trim() ? ' with a comment' : ''}${shot ? ' and a screenshot' : ''}.`)
      setLastChanges(status === 'changes' ? { comment: comment.trim(), shot, hash: result.record.hash, pictures } : null)
      setComment('')
      attach.clear()
      setDraft(null)
      onReviewed(result, fromKey)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  // Approve goes straight through; Changes and Reject open the comment box
  // with a screenshot of what you're looking at.
  const start = async (status: ReviewStatus, fromKey = false) => {
    if (busy) return
    if (status === 'approved') return submit('approved', null, fromKey)
    const shot = await capture().catch(() => null)
    setDraft({ status, shot, attach: !!shot, fromKey })
    setInfo('')
    setTimeout(() => textarea.current?.focus(), 0)
  }

  const startRef = useRef(start)
  startRef.current = start
  useEffect(() => {
    if (!keysActive) return
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e) || document.querySelector('.modal-backdrop')) return
      const status = ({ a: 'approved', c: 'changes', r: 'rejected' } as Record<string, ReviewStatus>)[e.key.toLowerCase()]
      if (!status) return
      e.preventDefault()
      startRef.current(status, true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [keysActive])

  const message = (c: { comment: string; hash?: string; pictures?: ImageAttachment[] }) =>
    [
      `Changes requested on ${title} (reviewed in Evani.App's Viewer).`,
      '',
      `File: ${reviewKey.startsWith('live:') ? title : reviewKey}`,
      c.hash && !reviewKey.startsWith('live:') ? `Reviewed version: content sha256 ${c.hash.slice(0, 12)}` : '',
      about?.() ? `What I was looking at: ${about()}` : '',
      '',
      'What to change:',
      c.comment || '(no comment)',
      context ? `\n${context()}` : '',
      '',
      lastChanges?.shot ? 'The attached screenshot shows the view I reviewed.' : '',
      c.pictures?.length ? `I also attached ${picturesLabel(c.pictures.length)} of my own.` : ''
    ]
      .filter((line, i, all) => line !== '' || (all[i - 1] ?? '') !== '')
      .join('\n')
      .trim()

  const images = (): ImageAttachment[] => [...(lastChanges?.shot ? [{ mediaType: 'image/png', data: lastChanges.shot }] : []), ...(lastChanges?.pictures ?? [])]

  // Straight to the orchestrator: now if it's free, else after its current turn.
  const sendToOrchestrator = async () => {
    if (!lastChanges) return
    try {
      await api.sendChat(projectId, message(lastChanges), images(), 'queue')
      setInfo('Sent to the orchestrator (queued if it was busy).')
      setLastChanges(null)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const putInChatBox = () => {
    if (!lastChanges) return
    window.dispatchEvent(new CustomEvent('vibedeck:compose', { detail: { projectId, text: message(lastChanges), images: images() } }))
    setInfo(images().length ? 'Put in the chat box, with the pictures attached.' : 'Put in the chat box.')
    setLastChanges(null)
  }

  const history = [...(record?.history ?? [])].reverse()

  return (
    <div className="review-bar">
      <div className="row wrap">
        <span className={statusClass(review) + ' label'} title={record ? `Last decision ${ago(record.at)}` : 'No decision yet'}>
          {stateLabel(review)}
        </span>
        <span className="spacer" />
        <button className="review-approve" disabled={busy} onClick={() => start('approved')} title="Approve (A)">
          Approve <kbd>A</kbd>
        </button>
        <button className="review-changes" disabled={busy} onClick={() => start('changes')} title="Request changes, with a comment and screenshot (C)">
          Changes <kbd>C</kbd>
        </button>
        <button className="review-reject" disabled={busy} onClick={() => start('rejected')} title="Reject (R)">
          Reject <kbd>R</kbd>
        </button>
        {!!record?.history.length && (
          <button className="text-button" onClick={() => setShowHistory(!showHistory)}>
            History ({record.history.length}) {showHistory ? '▾' : '▸'}
          </button>
        )}
      </div>

      {!draft && (
        <Dictate>
          <input
            className="review-comment-line"
            placeholder="Comment (optional for Approve)…"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
          />
        </Dictate>
      )}

      {draft && (
        <div className={`review-draft img-drop${attach.drop.over ? ' drop-over' : ''}`} {...(draft.status === 'changes' ? attach.drop.props : {})}>
          {draft.status === 'changes' && <DropHint attach={attach} />}
          <div className="row">
            <strong>{REVIEW_LABELS[draft.status]}</strong>
            <span className="spacer" />
            <span className="muted small">Ctrl+Enter to save · Esc to cancel</span>
          </div>
          {draft.status === 'changes' && <ImageThumbs attach={attach} />}
          <Dictate>
            <textarea
              ref={textarea}
              data-slash=""
              onPaste={draft.status === 'changes' ? attach.onPaste : undefined}
              rows={3}
              placeholder={draft.status === 'changes' ? 'What needs to change?' : 'Why is it rejected? (optional)'}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation()
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submit(draft.status, draft.attach ? draft.shot : null, draft.fromKey)
                if (e.key === 'Escape') setDraft(null)
              }}
            />
          </Dictate>
          <div className="row wrap">
            {draft.shot && <img className="review-shot" src={`data:image/png;base64,${draft.shot}`} alt="" onClick={() => setAnnotating(true)} title="Click to mark it up" />}
            <label className="checkbox small">
              <input type="checkbox" checked={draft.attach} disabled={!draft.shot} onChange={(e) => setDraft({ ...draft, attach: e.target.checked })} />
              Attach screenshot
            </label>
            {draft.shot && <button onClick={() => setAnnotating(true)}>Mark up…</button>}
            {draft.status === 'changes' && <ImagePickButton attach={attach} />}
            <button onClick={async () => setDraft({ ...draft, shot: await capture().catch(() => draft.shot), attach: true })}>Retake</button>
            <span className="spacer" />
            <button onClick={() => setDraft(null)}>Cancel</button>
            <button
              className="primary"
              disabled={busy || attach.adding || (draft.status === 'changes' && !comment.trim())}
              title={draft.status === 'changes' && !comment.trim() ? 'Say what needs to change' : ''}
              onClick={() => submit(draft.status, draft.attach ? draft.shot : null, draft.fromKey)}
            >
              Save
            </button>
          </div>
          {draft.status === 'changes' && <AttachError attach={attach} />}
        </div>
      )}

      {error && <div className="error-line">{error}</div>}
      {info && !lastChanges && <div className="info-line">{info}</div>}
      {lastChanges && (
        <div className="banner">
          Changes requested.
          <span className="spacer" />
          <button className="primary" onClick={sendToOrchestrator} title="Sends it now if the orchestrator is free, or queues it for when its turn ends">
            Send to orchestrator
          </button>
          <button onClick={putInChatBox} title="Put it in the message box (with the screenshot) so you can edit it first">
            Put in chat box
          </button>
          <button className="icon-button small" title="Dismiss" onClick={() => setLastChanges(null)}>
            ×
          </button>
        </div>
      )}

      {showHistory && (
        <div className="review-history">
          {history.map((e, i) => (
            <div key={i} className="review-event">
              <span className={`vstatus ${e.auto ? 'changed' : e.status}`} />
              <span className="muted small" title={new Date(e.at).toLocaleString()}>
                {ago(e.at)}
              </span>
              <span>{e.auto === 'changed' ? 'File changed since review' : REVIEW_LABELS[e.status]}</span>
              {e.hash && <code title={`content sha256 ${e.hash}`}>{e.hash.slice(0, 8)}</code>}
              {e.comment && <div className="review-event-comment">{e.comment}</div>}
              {e.screenshot && (
                <ClearedPicture className="review-shot small" src={shotUrl(base, projectId, e.screenshot)} alt="" onClick={() => setBigShot(shotUrl(base, projectId, e.screenshot!))} />
              )}
            </div>
          ))}
        </div>
      )}

      {annotating && draft?.shot && (
        <Annotator
          image={draft.shot}
          onCancel={() => setAnnotating(false)}
          onDone={(png) => {
            setDraft({ ...draft, shot: png, attach: true })
            setAnnotating(false)
          }}
        />
      )}
      {bigShot && (
        <div className="modal-backdrop" onMouseDown={() => setBigShot(null)}>
          <ClearedPicture className="review-shot-big" src={bigShot} alt="" />
        </div>
      )}
    </div>
  )
}
