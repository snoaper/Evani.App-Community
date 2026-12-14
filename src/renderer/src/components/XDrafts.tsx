// X tab › Drafts: every post Claude drafted for this project's X account, from
// either drafting tool (the X tab's own, or the older Share to X one), in one
// list, newest first. Each shows its text, media, who drafted it and when, with
// Open (X's post box in the X tab with the text and media in, for you to press
// Post: Show draft), Edit (saved here, nothing is posted) and Discard (with
// Undo). Posted and discarded drafts are behind the small filter; drafts left
// untouched for 30 days are set aside into Discarded (restorable). Media files
// are never deleted from here.

import { useEffect, useState } from 'react'
import type { XPostCard } from '../../../shared/askUser'
import { countPostChars, mediaKindFor } from '../../../shared/xshare'
import { DRAFT_ARCHIVE_DAYS, X_WEB_LIMITS, draftsIn, type XDraftFilter, type XWebPost, type XWebView } from '../../../shared/xweb'
import { api, errorText } from '../util'
import { openPostInX, setXWebView, showDraftInX, useShowDraft } from '../xWebStore'
import { ShowDraftOutcome } from './XPostReview'
import Dictate from './Dictate'
import ClearedPicture from './ClearedPicture'
import ArtifactViewer, { type Viewing } from './ArtifactViewer'
import { assetBase } from '../viewer/urls'
import { isClearedText } from '../../../shared/clearedPicture'
import '../xweb.css'

export const cardOf = (p: XWebPost, handle?: string): XPostCard => ({
  postId: p.id,
  kind: p.kind,
  text: p.text,
  ...(handle || p.account ? { handle: p.account ?? handle } : {}),
  ...(p.replyTo ? { replyTo: { url: p.replyTo.url, handle: p.replyTo.handle, ...(p.replyTo.text ? { text: p.replyTo.text } : {}) } } : {}),
  media: p.media.map((m) => m.split(/[\\/]/).pop() ?? m),
  ...(p.media.length ? { paths: p.media } : {}),
  ...(p.at ? { at: p.at } : {}),
  ...(p.note ? { note: p.note } : {})
})

const when = (t: number) => {
  const d = new Date(t)
  return d.toDateString() === new Date().toDateString()
    ? `today ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

const PREVIEW = 280

export default function XDrafts({ projectId, view }: { projectId: string; view: XWebView }) {
  const [filter, setFilter] = useState<XDraftFilter>('waiting')
  const [undo, setUndo] = useState<{ postId: string; preview: string } | null>(null)
  const [error, setError] = useState('')
  // The one draft video playing (a pop-up over the list); starting another replaces it.
  const [playing, setPlaying] = useState<Viewing | null>(null)
  const list = draftsIn(view.posts, filter)
  const counts = { waiting: draftsIn(view.posts, 'waiting').length, posted: draftsIn(view.posts, 'posted').length, discarded: draftsIn(view.posts, 'discarded').length }

  // The Undo bar goes after a while.
  useEffect(() => {
    if (!undo) return
    const timer = setTimeout(() => setUndo(null), 12_000)
    return () => clearTimeout(timer)
  }, [undo])

  const act = async (fn: () => Promise<XWebView>) => {
    setError('')
    try {
      setXWebView(projectId, await fn())
      return true
    } catch (e) {
      setError(errorText(e))
      return false
    }
  }

  // A draft's attached video, served only through the draft's own recorded attachment (assetServe.ts /xd/).
  const play = async (p: XWebPost, index: number) => {
    try {
      const base = await assetBase()
      const name = p.media[index]?.split(/[\\/]/).pop() ?? 'Video'
      setPlaying({ kind: 'video', name, src: `${base}/xd/${encodeURIComponent(projectId)}/${encodeURIComponent(p.id)}/${index}` })
    } catch (e) {
      setError(errorText(e))
    }
  }

  const discard = async (p: XWebPost) => {
    if (await act(() => api.xwebDecide(projectId, p.id, 'reject'))) setUndo({ postId: p.id, preview: p.text.replace(/\s+/g, ' ').slice(0, 60) })
  }

  return (
    <div className="x-drafts">
      <div className="x-drafts-head row">
        <h3>Drafts</h3>
        <span className="muted small">The agent’s drafts for this account. Open one to put it in X’s post box, then press Post yourself.</span>
        <span className="spacer" />
        <div className="x-drafts-filter" role="tablist">
          {(['waiting', 'posted', 'discarded'] as const).map((f) => (
            <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'active' : ''} onClick={() => setFilter(f)}>
              {f === 'waiting' ? 'Waiting' : f === 'posted' ? 'Posted' : 'Discarded'}
              {counts[f] > 0 && <span className="x-drafts-n">{counts[f]}</span>}
            </button>
          ))}
        </div>
      </div>
      {undo && (
        <div className="x-drafts-undo row">
          <span className="ellipsis">Discarded “{undo.preview}”</span>
          <span className="spacer" />
          <button
            className="primary"
            onClick={() => {
              const id = undo.postId
              setUndo(null)
              void act(() => api.xwebRestoreDraft(projectId, id))
            }}
          >
            Undo
          </button>
          <button className="icon-button small" title="Dismiss" onClick={() => setUndo(null)}>
            ×
          </button>
        </div>
      )}
      {error && (
        <div className="error-line row">
          <span>{error}</span>
          <span className="spacer" />
          <button className="icon-button small" title="Dismiss" onClick={() => setError('')}>
            ×
          </button>
        </div>
      )}
      {!list.length && (
        <p className="muted x-drafts-empty">
          {filter === 'waiting'
            ? 'No drafts waiting. When the agent drafts a post for X, it lands here for you to review.'
            : filter === 'posted'
              ? 'Nothing posted from these drafts yet.'
              : `Nothing discarded. Drafts you discard, and ones left untouched for ${DRAFT_ARCHIVE_DAYS} days, go here; you can bring them back.`}
        </p>
      )}
      <div className="x-drafts-list">
        {list.map((p) => (
          <DraftRow key={p.id} projectId={projectId} post={p} handle={view.status.handle} filter={filter} onDiscard={() => void discard(p)} onPlay={(i) => void play(p, i)} act={act} />
        ))}
      </div>
      {playing && <ArtifactViewer key={playing.src} viewing={playing} autoPlay onClose={() => setPlaying(null)} />}
    </div>
  )
}

function DraftRow({
  projectId,
  post: p,
  handle,
  filter,
  onDiscard,
  onPlay,
  act
}: {
  projectId: string
  post: XWebPost
  handle?: string
  filter: XDraftFilter
  onDiscard: () => void
  onPlay: (index: number) => void
  act: (fn: () => Promise<XWebView>) => Promise<boolean>
}) {
  const [full, setFull] = useState(false)
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(p.text)
  const [busy, setBusy] = useState(false)
  const [thumbs, setThumbs] = useState<({ src: string } | { missing: string } | { cleared: string })[]>([])
  const showing = useShowDraft(p.id)
  const card = cardOf(p, handle)

  // Previews of the media (the same inspector as Share to X); a file that's gone says so.
  useEffect(() => {
    if (!p.media.length) return setThumbs([])
    let live = true
    api
      .xInspect(p.media)
      .then((infos) => live && setThumbs(infos.map((i, n) => ('thumb' in i && i.thumb ? { src: i.thumb } : 'error' in i && isClearedText(i.error) ? { cleared: card.media[n] ?? 'file' } : { missing: card.media[n] ?? 'file' }))))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [p.media.join('|')])

  const long = p.text.length > PREVIEW
  const shown = full || !long ? p.text : `${p.text.slice(0, PREVIEW - 1)}…`
  const count = countPostChars(editing ? text : p.text)
  const waiting = filter === 'waiting'

  const save = async () => {
    setBusy(true)
    if (await act(() => api.xwebEditDraft(projectId, p.id, text))) setEditing(false)
    setBusy(false)
  }

  return (
    <div className={`x-draft${p.state === 'pending' ? ' pending' : ''}`}>
      <div className="x-draft-meta row muted small">
        <span title={p.source === 'share' ? 'Drafted with the Share to X tool' : 'Drafted with the X tab’s tools'}>{p.kind === 'reply' ? 'Reply' : 'Post'}</span>
        <span>·</span>
        <span className="ellipsis" title={p.thread ? `Drafted by ${p.thread}` : 'Drafted by the agent'}>
          {p.by === 'user' ? 'You' : p.thread ? p.thread : 'Agent'}
        </span>
        <span>·</span>
        <span title={new Date(p.createdAt).toLocaleString()}>{when(p.createdAt)}</span>
        <span className="spacer" />
        {p.state === 'pending' && <span className="x-draft-badge">Waiting for your approval</span>}
        {p.edited && waiting && <span className="x-draft-badge quiet">Edited</span>}
        {p.archived && <span className="x-draft-badge quiet">Set aside after {DRAFT_ARCHIVE_DAYS} days</span>}
      </div>
      {p.replyTo && (
        <div className="xpost-replyto muted small">
          Replying to{' '}
          <button className="text-button link" title="Show that post in the X tab" onClick={() => void openPostInX(projectId, p.replyTo!.url)}>
            @{p.replyTo.handle}
          </button>
        </div>
      )}
      {editing ? (
        <Dictate>
          <textarea className="xpost-edit" rows={Math.min(10, Math.max(3, text.split('\n').length + 1))} value={text} autoFocus onChange={(e) => setText(e.target.value)} />
        </Dictate>
      ) : (
        <div className="xpost-text">
          {shown || <span className="muted">(media only)</span>}
          {long && (
            <button className="text-button small x-draft-more" onClick={() => setFull(!full)}>
              {full ? 'Less' : 'More'}
            </button>
          )}
        </div>
      )}
      {thumbs.length > 0 && (
        <div className="xpost-thumbs">
          {thumbs.map((t, i) =>
            'src' in t && mediaKindFor(p.media[i] ?? '') === 'video' ? (
              <button
                key={i}
                type="button"
                className="xpost-thumb-play"
                data-test="x-draft-video"
                title={`Play ${card.media[i] ?? 'this video'}`}
                aria-label={`Play video ${card.media[i] ?? ''}`}
                onClick={() => onPlay(i)}
              >
                <img src={t.src} alt="" draggable={false} />
                <span className="xpost-thumb-play-icon" aria-hidden="true">
                  ▶
                </span>
              </button>
            ) : 'src' in t ? (
              <img key={i} src={t.src} alt={card.media[i] ?? ''} title={p.media[i]} />
            ) : 'cleared' in t ? (
              <ClearedPicture key={i} missing alt={t.cleared} placeholderClassName="x-draft-missing small" />
            ) : (
              <span key={i} className="x-draft-missing small" title={p.media[i]}>
                {t.missing}: not found
              </span>
            )
          )}
        </div>
      )}
      {p.replies && p.replies.length > 0 && (
        <div className="x-draft-replies small">
          <div className="muted">Thread replies (add these under the post yourself):</div>
          <ol>
            {p.replies.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ol>
        </div>
      )}
      <div className="row xpost-meta muted small">
        {p.media.length > 0 && <span title={p.media.join('\n')}>📎 {p.media.length === 1 ? card.media[0] : `${p.media.length} files`}</span>}
        {p.state === 'posted' && p.postedAt && <span>Posted {when(p.postedAt)}{p.manual ? ' by you' : ''}</span>}
        <span className="spacer" />
        {waiting && (
          <span className={count > X_WEB_LIMITS.standardChars ? 'xpost-count over' : 'xpost-count'} title="X counts each link as 23 and emoji as 2. Over 280 needs X Premium.">
            {count}/{X_WEB_LIMITS.standardChars}
          </span>
        )}
      </div>
      {p.note && <div className="muted small xpost-note">The agent’s note: {p.note}</div>}
      {waiting && <ShowDraftOutcome projectId={projectId} card={card} />}
      <div className="row end xpost-actions">
        {waiting && editing && (
          <>
            <button disabled={busy} onClick={() => (setEditing(false), setText(p.text))}>
              Cancel
            </button>
            <button className="primary" disabled={busy || text === p.text} onClick={() => void save()}>
              Save
            </button>
          </>
        )}
        {waiting && !editing && (
          <>
            <button disabled={busy} title="Throw this draft away (you can undo it, or bring it back from Discarded)" onClick={onDiscard}>
              Discard
            </button>
            <button disabled={busy} title="Change the text (nothing is posted)" onClick={() => (setText(p.text), setEditing(true))}>
              Edit
            </button>
            <button
              className="primary"
              disabled={busy || showing?.busy}
              title="Open X’s post box in the X tab with this text and media in. Change it there if you like, then press Post yourself."
              onClick={() => void showDraftInX(projectId, p.id, p.text)}
            >
              {showing?.busy ? 'Opening…' : 'Open in X'}
            </button>
          </>
        )}
        {filter === 'discarded' && (
          <button onClick={() => void act(() => api.xwebRestoreDraft(projectId, p.id))} title="Put it back in the waiting drafts">
            Bring back
          </button>
        )}
        {filter === 'posted' && p.url && (
          <button className="text-button link" title={p.url} onClick={() => void openPostInX(projectId, p.url!)}>
            View on X
          </button>
        )}
      </div>
    </div>
  )
}
