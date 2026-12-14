// One post Claude drafted for a project's X account, as you review it: the
// text exactly as it would go out, what it replies to, its media and Claude's
// note, then Approve / Edit / Reject (a card in the chat, or "Waiting for you"
// in the X tab), or Post now… / Edit / Discard for a draft ("Drafts only").
// Approving is the only way Evani.App posts anything (src/main/xWeb.ts).
// Show draft (any of them, no Approve needed) puts it in X's post box in the
// project's X tab instead, for you to press Post there yourself.

import { useEffect, useState } from 'react'
import type { XPostCard } from '../../../shared/askUser'
import { countPostChars } from '../../../shared/xshare'
import { suggestCard } from '../../../shared/cardSuggest'
import { SHOW_DRAFT_TEXT, X_WEB_LIMITS, seenOnCard } from '../../../shared/xweb'
import { api, errorText } from '../util'
import { clearShowDraft, goXPage, loadXWeb, openPostInX, openXTab, setXWebView, showDraftInX, useShowDraft, useXWeb } from '../xWebStore'
import Dictate from './Dictate'
import ClearedPicture from './ClearedPicture'
import { PICTURE_CLEARED_TEXT, isClearedText } from '../../../shared/clearedPicture'
import '../xweb.css'

const XPOST_OPTIONS = ['Approve', 'Reject'] // the "needs you" item's options (src/main/xWeb.ts)
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// Posts being edited (their text so far), by project and post: a card scrolled out
// of the chat's view is taken off the page (VirtualList.tsx) and comes back as it was.
const edits = new Map<string, string>()

export default function XPostReview({ projectId, card, mode }: { projectId: string; card: XPostCard; mode: 'pending' | 'draft' }) {
  const editKey = `${projectId}:${card.postId}`
  const [editing, setEditingState] = useState(() => edits.has(editKey))
  const [text, setTextState] = useState(() => edits.get(editKey) ?? card.text)
  const setEditing = (on: boolean) => {
    if (on) edits.set(editKey, text)
    else edits.delete(editKey)
    setEditingState(on)
  }
  const setText = (value: string) => {
    if (edits.has(editKey)) edits.set(editKey, value)
    setTextState(value)
  }
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Previews of the media, so you see what you approve (the same inspector as Share to X).
  const [thumbs, setThumbs] = useState<string[]>([])
  const showing = useShowDraft(card.postId)
  useEffect(() => {
    if (!card.paths?.length) return
    let live = true
    api
      .xInspect(card.paths)
      .then((infos) => live && setThumbs(infos.map((i) => ('thumb' in i && i.thumb) || ('error' in i && isClearedText(i.error) ? PICTURE_CLEARED_TEXT : '')).filter(Boolean)))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [card.paths?.join('|')])
  const shown = editing ? text : card.text
  const count = countPostChars(shown)
  const where = card.handle ? `@${card.handle}` : 'X'
  // A post waiting for approval: the suggested choice of its card's own options, Approve / Reject
  // (src/shared/cardSuggest.ts, the same rule as its "needs you" item). A mark only; nothing is picked.
  const rec = mode === 'pending' ? suggestCard({ source: 'xpost', options: XPOST_OPTIONS }) : undefined

  const decide = async (decision: 'approve' | 'reject') => {
    setBusy(true)
    setError('')
    try {
      // Approve covers what this card shows you (its text, media, account, reply and time).
      const view = await api.xwebDecide(projectId, card.postId, decision, decision === 'approve' && editing ? text : undefined, decision === 'approve' ? seenOnCard(card) : undefined)
      setXWebView(projectId, view)
      setEditing(false)
      setConfirming(false)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="xpost-review">
      {card.replyTo && (
        <div className="xpost-replyto muted small">
          Replying to{' '}
          <button className="text-button link" title="Show that post in the X tab" onClick={() => void openPostInX(projectId, card.replyTo!.url)}>
            @{card.replyTo.handle}
          </button>
          {card.replyTo.text && <span className="xpost-quote"> “{clip(card.replyTo.text.replace(/\s+/g, ' '), 160)}”</span>}
        </div>
      )}
      {editing ? (
        <Dictate>
          <textarea className="xpost-edit" rows={Math.min(8, Math.max(3, text.split('\n').length + 1))} value={text} autoFocus onChange={(e) => setText(e.target.value)} />
        </Dictate>
      ) : (
        <div className="xpost-text">{card.text || <span className="muted">(media only)</span>}</div>
      )}
      {thumbs.length > 0 && (
        <div className="xpost-thumbs">
          {thumbs.map((src, i) =>
            // A thumbnail is a picture address; the note's own text marks a picture the Disk clean-up removed.
            src === PICTURE_CLEARED_TEXT ? (
              <ClearedPicture key={i} missing alt={card.media[i] ?? ''} placeholderClassName="x-draft-missing small" />
            ) : (
              <img key={i} src={src} alt={card.media[i] ?? ''} title={card.media[i]} />
            )
          )}
        </div>
      )}
      <div className="row xpost-meta muted small">
        {card.media.length > 0 && <span title={card.media.join('\n')}>📎 {card.media.length === 1 ? card.media[0] : `${card.media.length} files`}</span>}
        {card.at && <span>⏰ {new Date(card.at).toLocaleString()}</span>}
        <span className="spacer" />
        <span className={count > X_WEB_LIMITS.standardChars ? 'xpost-count over' : 'xpost-count'} title="X counts each link as 23 and emoji as 2. Over 280 needs X Premium.">
          {count}/{X_WEB_LIMITS.standardChars}
        </span>
      </div>
      {card.note && <div className="muted small xpost-note">The agent’s note: {card.note}</div>}
      {card.why && <div className="muted small xpost-note">{card.why}</div>}
      {error && <div className="error-line">{error}</div>}
      <ShowDraftOutcome projectId={projectId} card={card} />
      {confirming ? (
        <div className="xpost-confirm">
          <span>
            Post this publicly to X as <strong>{where}</strong>? Everyone can see it.
          </span>
          <div className="row end">
            <button disabled={busy} onClick={() => setConfirming(false)}>
              Back
            </button>
            <button className="primary" disabled={busy || (!shown.trim() && !card.media.length)} onClick={() => void decide('approve')}>
              Post as {where}
            </button>
          </div>
        </div>
      ) : (
        <div className="row end xpost-actions">
          <button
            className="xpost-show"
            disabled={busy || editing || showing?.busy}
            title={
              editing
                ? 'Cancel your edit first: Show draft puts the draft as it is into X'
                : 'Open X’s post box in the X tab with this text typed in. You change it there if you like and press Post yourself.'
            }
            onClick={() => void showDraftInX(projectId, card.postId, card.text)}
          >
            {showing?.busy ? 'Opening…' : 'Show draft'}
          </button>
          {editing ? (
            <button disabled={busy} onClick={() => (setEditing(false), setText(card.text))}>
              Cancel edit
            </button>
          ) : (
            <button disabled={busy} title="Change the text before it goes out" onClick={() => setEditing(true)}>
              Edit
            </button>
          )}
          <button className={rec?.index === 1 ? 'recommended' : undefined} disabled={busy} title={mode === 'draft' ? 'Throw this draft away' : 'Don’t post it'} onClick={() => void decide('reject')}>
            {mode === 'draft' ? 'Discard' : 'Reject'}
            {rec?.index === 1 && <span className="rec-badge">Recommended</span>}
          </button>
          {mode === 'draft' ? (
            <button className="primary" disabled={busy} onClick={() => setConfirming(true)}>
              Post now…
            </button>
          ) : (
            <button className={rec?.index === 0 ? 'primary recommended' : 'primary'} disabled={busy || (!shown.trim() && !card.media.length)} title={`Evani.App types it in the X tab and posts it as ${where}`} onClick={() => void decide('approve')}>
              {editing ? 'Approve edited' : 'Approve'}
              {rec?.index === 0 && <span className="rec-badge">Recommended</span>}
            </button>
          )}
        </div>
      )}
      {rec && !confirming && (
        <div className="rec-why">
          <strong>Recommended:</strong> {rec.why}
        </div>
      )}
    </div>
  )
}

// After Show draft: where the draft is now, or why it couldn't go in X's post box (with what to do).
export function ShowDraftOutcome({ projectId, card }: { projectId: string; card: XPostCard }) {
  const shown = useShowDraft(card.postId)
  const v = useXWeb(projectId)
  const [copied, setCopied] = useState(false)
  if (!shown || shown.busy) return null
  const r = shown.result
  const close = (
    <button className="icon-button small" title="Dismiss" onClick={() => clearShowDraft(card.postId)}>
      ×
    </button>
  )
  if (r.ok) {
    // Only while Evani.App is watching for it: once it's posted (or the box was closed) this goes.
    if (v?.status.showing?.postId !== card.postId) return null
    return (
      <div className="xpost-shown">
        <div className="row">
          <span>{SHOW_DRAFT_TEXT.shown}</span>
          <span className="spacer" />
          {close}
        </div>
        {r.note && <div className="muted small">{r.note}</div>}
        {r.mediaMissing?.map((name) => (
          <div key={name} className="row small">
            <span>
              Add the picture yourself: <strong>{name}</strong>
            </span>
            <span className="spacer" />
            <button className="text-button" title={card.paths?.[card.media.indexOf(name)] ?? name} onClick={() => void api.xwebShowMedia(projectId, card.postId, Math.max(0, card.media.indexOf(name)))}>
              Show in folder
            </button>
          </div>
        ))}
      </div>
    )
  }
  const signIn = () => {
    clearShowDraft(card.postId)
    openXTab(projectId)
    if (v?.status.savedLogin) void api.xwebSignIn(projectId).then((view) => setXWebView(projectId, view)).catch(() => {})
    else void goXPage(projectId, 'home')
  }
  return (
    <div className="xpost-shown failed">
      <div className="row">
        <span>{r.message}</span>
        <span className="spacer" />
        {close}
      </div>
      {r.reason === 'signed-out' && (
        <div className="row end">
          <button className="primary" title={v?.status.savedLogin ? 'Sign in with the login saved for this project' : 'Sign in on X’s page in the X tab'} onClick={signIn}>
            Sign in
          </button>
        </div>
      )}
      {r.reason === 'needs-you' && (
        <div className="row end">
          <button onClick={() => openXTab(projectId)}>Open X tab</button>
        </div>
      )}
      {r.reason === 'no-composer' && (
        <>
          <div className="xpost-text xpost-copy">{r.text ?? card.text}</div>
          <div className="row end">
            <button
              className="primary"
              onClick={() =>
                void navigator.clipboard.writeText(r.text ?? card.text).then(
                  () => setCopied(true),
                  () => setCopied(false)
                )
              }
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </>
      )}
    </div>
  )
}

// A decided card: what became of the post (posting, posted with a link, failed), live from the X tab.
export function XPostOutcome({ projectId, postId, text, why }: { projectId: string; postId: string; text: string; why?: string }) {
  const v = useXWeb(projectId)
  useEffect(() => {
    if (!v) loadXWeb(projectId)
  }, [projectId, !!v])
  const post = v?.posts.find((p) => p.id === postId)
  let line = why || 'Sorted elsewhere.'
  if (post?.state === 'posted' && post.manual) line = `You posted it yourself in the X tab${post.editedInX ? ' (edited before posting)' : ''}.`
  else if (post?.state === 'posted') line = `Posted${post.edited ? ' with your edits' : ''}.`
  else if (post?.state === 'failed') line = `Not posted: ${post.error ?? 'something went wrong.'}`
  else if (post?.state === 'posting') line = 'Approved. Evani.App is posting it…'
  else if (post?.state === 'scheduled' && post.at) line = `Approved. It will be posted at ${new Date(post.at).toLocaleString()}.`
  return (
    <>
      <div className="xpost-text">{(post?.postedText ?? post?.text ?? text) || '(media only)'}</div>
      <div className="ask-card-result muted small">
        {line}{' '}
        {post?.url && (
          <button className="text-button link small" title={post.url} onClick={() => void openPostInX(projectId, post.url!)}>
            View
          </button>
        )}
      </div>
    </>
  )
}
