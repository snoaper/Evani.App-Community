// A card's PDF, or a picture or video over 4 MB, on the paired phone (src/shared/phoneMedia.ts; the owner, 2026-11-17:
// every card answerable on the phone, nothing pushed to the PC).
//   a big picture or video   fetched in pieces, one after another, with how far it has got; shown from a blob: address
//                            that goes again when the card closes (the phone keeps no copy)
//   a PDF                    one page at a time, drawn on the PC, with Previous and Next; where the PC can't draw it,
//                            the PDF itself is fetched in pieces and offered to keep on the phone
// Every piece and page is asked for through the card it was opened from, and the PC checks that card again each time.

import { useEffect, useRef, useState } from 'react'
import type { EmbedOpen } from '../../../shared/chatEmbeds'
import { MEDIA_WORDS, cleanPdfPage, fetchMediaParts, type PdfPage } from '../../../shared/phoneMedia'
import { phoneMedia } from '../phoneCalls'
import { errorText } from '../util'

type Stream = Extract<EmbedOpen, { action: 'stream' }>
type Pages = Extract<EmbedOpen, { action: 'pdf-pages' }>

const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`
const breathe = () => new Promise<void>((r) => setTimeout(r, 0))

export default function PhoneMedia({ shown, title }: { shown: Stream | Pages; title: string }) {
  return shown.action === 'stream' ? <PhoneStream shown={shown} title={title} /> : <PhonePdf shown={shown} title={title} />
}

function PhoneStream({ shown, title, note }: { shown: Stream; title: string; note?: string }) {
  const [got, setGot] = useState(0)
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [tries, setTries] = useState(0)
  useEffect(() => {
    let alive = true
    let made = ''
    setGot(0)
    setUrl('')
    setError('')
    const via = shown.via
    if (!via) {
      setError(MEDIA_WORDS.gone)
      return
    }
    fetchMediaParts({ size: shown.bytes, kind: shown.kind, get: (offset) => phoneMedia(via, { kind: 'chunk', offset }), alive: () => alive, progress: (n) => alive && setGot(n), pause: breathe }).then(
      (parts) => {
        if (!alive || !parts) return
        made = URL.createObjectURL(new Blob(parts as BlobPart[], { type: shown.mime }))
        setUrl(made)
      },
      (e) => alive && setError(errorText(e))
    )
    return () => {
      alive = false
      if (made) URL.revokeObjectURL(made)
    }
  }, [shown.via, shown.bytes, shown.kind, shown.mime, tries])

  if (error)
    return (
      <div className="embed-note phone-media" role="alert" data-test="phone-media-error">
        {error}{' '}
        <button type="button" className="text-button phone-media-btn" onClick={() => setTries((n) => n + 1)}>
          Try again
        </button>
      </div>
    )
  if (!url)
    return (
      <div className="embed-note muted phone-media" role="status" data-test="phone-media-loading">
        Getting it… {Math.min(99, Math.floor((got / shown.bytes) * 100))}% of {mb(shown.bytes)}
      </div>
    )
  if (shown.kind === 'image') return <img className="embed-image" src={url} alt={title} draggable={false} data-test="phone-media-image" />
  if (shown.kind === 'video') return <video className="embed-video" src={url} controls playsInline preload="metadata" data-test="phone-media-video" />
  return (
    <div className="embed-note phone-media" data-test="phone-media-file">
      {note && <p className="muted small">{note}</p>}
      <a className="text-button phone-media-btn" href={url} download={shown.name || 'document.pdf'}>
        Save {shown.name || 'the PDF'} to this phone
      </a>
    </div>
  )
}

function PhonePdf({ shown, title }: { shown: Pages; title: string }) {
  const [page, setPage] = useState(0)
  const [drawn, setDrawn] = useState<PdfPage | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [keep, setKeep] = useState(false) // this PC can't draw pages: the PDF itself, to keep
  const [tries, setTries] = useState(0)
  const pages = useRef(0)
  useEffect(() => {
    let alive = true
    const via = shown.via
    if (!via) {
      setError(MEDIA_WORDS.gone)
      return
    }
    setBusy(true)
    setError('')
    phoneMedia(via, { kind: 'page', page }).then(
      (v) => {
        if (!alive) return
        const p = cleanPdfPage(v)
        if (!p) return setError('This page could not be shown. Try again.')
        pages.current = p.pages
        setDrawn(p)
      },
      (e) => {
        if (!alive) return
        const words = errorText(e)
        if (words.includes(MEDIA_WORDS.noPages)) setKeep(true)
        else setError(words)
      }
    ).finally(() => alive && setBusy(false))
    return () => {
      alive = false
    }
  }, [shown.via, page, tries])

  if (keep) return <PhoneStream shown={{ action: 'stream', name: shown.name, ext: 'pdf', kind: 'pdf', mime: 'application/pdf', bytes: shown.bytes, via: shown.via }} title={title} note={MEDIA_WORDS.noPages} />
  const total = drawn?.pages ?? pages.current
  return (
    <div className="phone-pdf" data-test="phone-pdf">
      {drawn ? <img className="embed-image phone-pdf-page" src={drawn.src} alt={`${title}, page ${drawn.page + 1}`} draggable={false} data-test="phone-pdf-page" /> : !error && <div className="embed-note muted">Drawing the page…</div>}
      {error && (
        <div className="embed-note" role="alert">
          {error}{' '}
          <button type="button" className="text-button phone-media-btn" onClick={() => setTries((n) => n + 1)}>
            Try again
          </button>
        </div>
      )}
      {total > 0 && (
        <div className="phone-pdf-bar">
          <button type="button" className="phone-media-btn" disabled={busy || page <= 0} onClick={() => setPage((p) => Math.max(0, p - 1))} data-test="phone-pdf-prev">
            Previous
          </button>
          <span className="muted small" role="status" data-test="phone-pdf-at">
            {busy ? 'Drawing…' : `Page ${page + 1} of ${total}`}
          </span>
          <button type="button" className="phone-media-btn" disabled={busy || page >= total - 1} onClick={() => setPage((p) => Math.min(total - 1, p + 1))} data-test="phone-pdf-next">
            Next
          </button>
        </div>
      )}
    </div>
  )
}
