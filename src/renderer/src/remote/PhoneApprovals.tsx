// The approval card on the phone (docs/remote.md "Phone approvals"): what an agent sent for the owner's OK,
// after the owner asked for phone approval. A picture shows itself; any other file shows its name, type
// and size. Caption, the agent's question, an optional comment, Reject and Approve. "Later" folds it to a
// small strip so the phone stays usable; the request waits on the PC either way (24 hours at most).
// The data and the copies live in phoneApprovalStore.ts; this is only the drawing.

import { useEffect, useState, useSyncExternalStore } from 'react'
import { formatSize, APPROVAL_TYPES, extOf, COMMENT_MAX } from '../../../shared/phoneApproval'
import type { ApprovalItem, ApprovalStore } from './phoneApprovalStore'

function FilePreview({ item, onRetry }: { item: ApprovalItem; onRetry: () => void }) {
  const { view } = item
  const label = APPROVAL_TYPES[extOf(view.name)]?.label ?? 'File'
  if (item.state === 'failed')
    return (
      <div className="phone-approval-file" data-remote="approval-failed">
        <span>{item.error ?? 'The file couldn’t be fetched.'}</span>
        <button type="button" className="text-button" data-remote="approval-retry" onClick={onRetry}>
          Try again
        </button>
      </div>
    )
  if (view.kind === 'image') {
    if (item.state !== 'ready' || !item.url)
      return (
        <div className="phone-approval-picture loading" data-remote="approval-loading" role="status">
          Getting the picture… {view.size ? Math.min(99, Math.floor((item.received / view.size) * 100)) : 0}%
        </div>
      )
    return (
      <div className="phone-approval-picture">
        <img src={item.url} alt={view.caption} data-remote="approval-image" />
      </div>
    )
  }
  return (
    <div className="phone-approval-file" data-remote="approval-file">
      <span className="phone-approval-file-icon" aria-hidden="true">
        {view.kind === 'pdf' ? 'PDF' : extOf(view.name).toUpperCase() || 'FILE'}
      </span>
      <span className="phone-approval-file-text">
        <span className="phone-approval-file-name" title={view.name}>
          {view.name}
        </span>
        <span className="muted small">
          {label} · {formatSize(view.size)}
          {item.state === 'loading' ? ' · getting it…' : ''}
        </span>
      </span>
      {item.state === 'ready' && item.url && (view.kind === 'pdf' || view.mime.startsWith('text/')) && (
        <a className="text-button small" href={item.url} target="_blank" rel="noopener noreferrer" data-remote="approval-open">
          Open
        </a>
      )}
    </div>
  )
}

export default function PhoneApprovals({ store, canAct }: { store: ApprovalStore; canAct: boolean }) {
  const items = useSyncExternalStore(store.subscribe, store.items, store.items)
  const [folded, setFolded] = useState(false)
  const [comment, setComment] = useState('')
  const item = items[0]
  const id = item?.view.id
  // A new request opens the card again; its comment box starts empty.
  useEffect(() => {
    setComment('')
    if (id) setFolded(false)
  }, [id])
  if (!item) return null
  if (folded)
    return (
      <button type="button" className="phone-approval-strip" data-remote="approval-strip" onClick={() => setFolded(false)}>
        <span className="phone-approval-dot" aria-hidden="true" />
        <span className="phone-approval-strip-text">
          {items.length === 1 ? '1 approval waits for you' : `${items.length} approvals wait for you`}
        </span>
        <span className="phone-approval-strip-open">Open</span>
      </button>
    )
  const { view } = item
  const busy = !!item.sending
  return (
    <div className="phone-approval" data-remote="approval" data-id={view.id} role="dialog" aria-modal="true" aria-labelledby="phone-approval-title">
      <div className="phone-approval-head">
        <span className="phone-approval-title" id="phone-approval-title">
          Approval request{items.length > 1 ? ` · 1 of ${items.length}` : ''}
        </span>
        <span className="remote-spacer" />
        <button type="button" className="text-button small" data-remote="approval-later" onClick={() => setFolded(true)}>
          Later
        </button>
      </div>
      <div className="phone-approval-body">
        {view.thread && (
          <div className="phone-approval-thread muted small" title={view.thread}>
            From: {view.thread}
          </div>
        )}
        <div className="phone-approval-caption" data-remote="approval-caption">
          {view.caption}
        </div>
        {view.question && (
          <div className="phone-approval-question" data-remote="approval-question">
            {view.question}
          </div>
        )}
        <FilePreview item={item} onRetry={() => store.retry(view.id)} />
        {canAct ? (
          <label className="phone-approval-comment">
            <span className="muted small">Comment (optional)</span>
            <textarea
              data-remote="approval-comment"
              rows={2}
              maxLength={COMMENT_MAX}
              value={comment}
              placeholder="Say what to change, if anything"
              onChange={(e) => setComment(e.target.value)}
              disabled={busy}
            />
          </label>
        ) : (
          <p className="muted small" data-remote="approval-view-only">
            This phone can only view. Pair it again with full access to approve or reject.
          </p>
        )}
        {item.error && item.state !== 'failed' && (
          <p className="phone-approval-error" role="alert" data-remote="approval-error">
            {item.error}
          </p>
        )}
      </div>
      {canAct && (
        <div className="phone-approval-actions">
          <button type="button" className="phone-approval-reject" data-remote="approval-reject" disabled={busy} onClick={() => void store.decide(view.id, 'reject', comment)}>
            Reject
          </button>
          <button type="button" className="primary phone-approval-approve" data-remote="approval-approve" disabled={busy} onClick={() => void store.decide(view.id, 'approve', comment)}>
            {busy ? 'Sending…' : 'Approve'}
          </button>
        </div>
      )}
    </div>
  )
}
