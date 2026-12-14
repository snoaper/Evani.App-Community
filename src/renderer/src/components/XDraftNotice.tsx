// "Draft saved — see X tab › Drafts": the quiet card in the chat when Claude
// saves a post draft for X (either drafting tool, src/main/xWeb.ts). Nothing
// pops up; Open shows the project's X tab with its Drafts list.

import { useEffect } from 'react'
import type { XDraftNoticeCard } from '../../../shared/xweb'
import { loadXWeb, openXDrafts, useXWeb } from '../xWebStore'
import CardComment from './CardComment'
import { onPhone } from '../onPhone'
import '../xweb.css'
import { CardDismissSlot } from './CardDismissSlot'

export default function XDraftNotice({ card }: { card: XDraftNoticeCard }) {
  const phone = onPhone()
  const v = useXWeb(card.projectId)
  useEffect(() => {
    if (!v && !phone) loadXWeb(card.projectId)
  }, [card.projectId, !!v, phone])
  const post = v?.posts.find((p) => p.id === card.postId)
  const gone = post && post.state !== 'draft' && post.state !== 'pending'
  const title = card.replaced ? 'Draft updated' : card.duplicate ? 'Same draft already saved (kept once)' : 'Draft saved'
  return (
    <>
    <div className="notice x-draft-notice row">
      <CardDismissSlot />
      <span className="ellipsis" title={card.preview}>
        <strong>𝕏 {title}</strong> — {phone ? 'kept with the project’s X drafts; it is posted only after you approve it' : 'see X tab › Drafts'}
        {card.thread ? <span className="muted"> · {card.thread}</span> : null}
        <span className="muted">
          {' '}
          · “{card.preview}”{card.media ? ` · 📎 ${card.media}` : ''}
          {gone ? ` · ${post!.state === 'posted' ? 'posted' : 'discarded'}` : ''}
        </span>
      </span>
      <span className="spacer" />
      {!phone && (
        <button className="small" onClick={() => void openXDrafts(card.projectId)}>
          Open
        </button>
      )}
    </div>
    <CardComment cardKey={`xdraft:${card.postId}`} projectId={card.projectId} card={{ kind: 'X draft saved', title: card.preview, worker: card.thread }} />
    </>
  )
}
