// The look of pictures in an AI box (useImageAttach.ts does the work): the
// thumbnails with their ×, the + picker and the error line. Shared by every box
// that sends to Claude, so they all look and behave the same.

import { useRef } from 'react'
import { formatBytes } from '../../../shared/attachRule'
import type { ImageAttach } from '../useImageAttach'

// The thumbnails, each with a × to take it off. Nothing when there are none.
export function ImageThumbs({ attach, children }: { attach: ImageAttach; children?: React.ReactNode }) {
  if (!attach.images.length && !attach.refs.length && !attach.adding && !children) return null
  return (
    <div className="attachments" data-test="image-attachments">
      {children}
      {attach.refs.map((r, i) => (
        <div
          key={`ref${i}:${r.path}`}
          className="attachment text-attachment ref-attachment"
          data-test="file-reference"
          title={`${r.path}${r.dir ? '' : ` (${formatBytes(r.size)})`}\n${attach.refNote ?? 'Sent as a link to this file; nothing is copied.'}`}
        >
          <svg className="ref-attachment-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M6.5 9.5a3 3 0 0 0 4.2 0l2.3-2.3a3 3 0 0 0-4.2-4.2l-.8.8" />
            <path d="M9.5 6.5a3 3 0 0 0-4.2 0L3 8.8a3 3 0 0 0 4.2 4.2l.8-.8" />
          </svg>
          <span className="text-attachment-title">{r.name}</span>
          {!r.dir && <span className="ref-attachment-size muted">{formatBytes(r.size)}</span>}
          <button type="button" className="icon-button small" title="Remove this file" aria-label="Remove this file" onClick={() => attach.removeRef(i)}>
            ×
          </button></div>
      ))}
      {attach.images.map((a, i) => (
        <div key={`${i}:${a.data.length}`} className="attachment" data-test="image-attachment" title={`${a.name}: sent with your message`}>
          <img src={a.url} alt={a.name} />
          <button type="button" className="icon-button small" title="Remove this picture" aria-label="Remove this picture" onClick={() => attach.remove(i)}>
            ×
          </button>
        </div>
      ))}
      {attach.adding && <div className="attachment attachment-adding muted">Adding…</div>}
    </div>
  )
}

// The + button: pick pictures from the PC. Greyed out, with the reason, where pictures can't go.
export function ImagePickButton({ attach, className = '' }: { attach: ImageAttach; className?: string }) {
  const input = useRef<HTMLInputElement>(null)
  const full = attach.images.length >= attach.max
  // Boxes that take any file: Windows' own Open box (every file shown). Small pictures go in the message; everything else is sent as a link to its path.
  if (attach.references) {
    return (
      <button
        type="button"
        className={`icon-button attach${attach.disabled ? ' disabled' : ''}${className ? ` ${className}` : ''}`}
        title={attach.disabled ?? attach.pickTitle ?? 'Attach files: small pictures go in the message, everything else is linked by its path (or drop files here)'}
        aria-label="Attach files"
        data-test="image-pick"
        disabled={!!attach.disabled}
        onClick={() => void attach.pick()}
      >
        +
      </button>
    )
  }
  const title = attach.disabled ?? (full ? `Up to ${attach.max} pictures can go with one message` : 'Attach pictures (or paste or drop them here)')
  return (
    <label className={`icon-button attach${attach.disabled || full ? ' disabled' : ''}${className ? ` ${className}` : ''}`} title={title} data-test="image-pick">
      +
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        multiple
        hidden
        disabled={!!attach.disabled}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = '' // the same picture can be picked again
          void attach.add(files)
        }}
      />
    </label>
  )
}

// What was left out, and why, in plain words.
export function AttachError({ attach }: { attach: ImageAttach }) {
  if (!attach.error) return null
  return (
    <div className="error-line attach-error" data-test="image-attach-error" role="alert">
      {attach.error}
      <button type="button" className="icon-button small" title="Dismiss" onClick={() => attach.setError('')}>
        ×
      </button>
    </div>
  )
}

// A small AI box with pictures: wrap its textarea (give that onPaste={attach.onPaste})
// and put <ImagePickButton> by its Send. Drops land anywhere on it; thumbnails go
// above the text, the error line below.
export function ImageBox({ attach, children, className = '' }: { attach: ImageAttach; children: React.ReactNode; className?: string }) {
  return (
    <div className={`img-drop${attach.drop.over ? ' drop-over' : ''}${className ? ` ${className}` : ''}`} {...attach.drop.props}>
      <DropHint attach={attach} />
      <ImageThumbs attach={attach} />
      {children}
      <AttachError attach={attach} />
    </div>
  )
}

// "Drop pictures to attach them" over the box while pictures are dragged over it.
export function DropHint({ attach }: { attach: ImageAttach }) {
  return attach.drop.over ? <div className="drop-hint">{attach.dropWords ?? 'Drop pictures to attach them'}</div> : null
}
