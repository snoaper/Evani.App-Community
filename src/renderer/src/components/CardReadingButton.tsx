// ASK-19: a decision card's "Open <name>" (src/main/cardReadingCore.ts): the document the choice depends on, opened in
// Evani.App. Main opens the original while it is there, else the copy Evani.App kept when the card was made, so the
// button works for as long as the card is open. A click that fails says so on the card in plain words, and the card's
// maker is told.
//
// The click opens it right there under the button, inside the chat (ORCH-35; the chat's own viewers,
// ChatEmbedView.tsx): a note, a picture, a video or a page in its locked-down frame. Its Open in tab still opens it in
// the reader, the viewer or the project's Browser tab. Scrolled out of view it closes (the page's frame and the video
// are removed, not hidden) and opens again only on a click.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { AskReading } from '../../../shared/askUser'
import type { ArtifactOpenResult } from '../../../shared/artifacts'
import { EMBED_WORDS, isLocalEmbedUrl, type EmbedOpen } from '../../../shared/chatEmbeds'
import { api, errorText } from '../util'
import { openUrlInProjectBrowser } from '../cardOpen'
import ArtifactViewer from './ArtifactViewer'
import MarkdownReader from './MarkdownReader'
import { EmbedShown } from './ChatEmbedView'

const FAILED = 'This could not be opened.'
// Neither the document nor the copy kept with the card is there: the button greys out with this note (the owner's default,
// 2026-11-15), checked when the card is shown and again on click (ask:readingStatus).
export const READING_MISSING = 'The document couldn’t be found.'

export const readingLabel = (name: string): string => {
  const n = name.replace(/\s+/g, ' ').trim()
  return /^open\b/i.test(n) ? n.charAt(0).toUpperCase() + n.slice(1) : `Open ${n}`
}

type Opened = Extract<ArtifactOpenResult, { action: 'markdown' | 'image' | 'video' | 'browser' }>

// What the chat's viewer shows for a reading main opened; null: nothing to show here (opened with the computer's app).
// On the paired phone the PC sends the reading's own content, phone-sized (asks.reading, src/main/phoneCardsCore.ts).
export function readingInline(r: ArtifactOpenResult, name: string): EmbedOpen | null {
  const phone = (r as { phone?: EmbedOpen }).phone
  if (phone) return phone
  switch (r.action) {
    case 'markdown':
      return { action: 'markdown', name: r.name || name, text: r.text, clipped: r.clipped, ext: 'md' }
    case 'image':
    case 'video':
      return { action: r.action, src: r.src, name: r.name || name, ext: (r.name.split('.').pop() ?? '').toLowerCase() }
    case 'browser':
      return { action: 'page', url: r.url, name, local: isLocalEmbedUrl(r.url) }
    default:
      return null
  }
}

export default function CardReadingButton({ askId, projectId, reading, primary = true }: { askId: string; projectId: string; reading: AskReading; primary?: boolean }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [shown, setShown] = useState<{ from: Opened; view: EmbedOpen } | null>(null)
  const [overlay, setOverlay] = useState<ReactNode>(null)
  const box = useRef<HTMLDivElement>(null)
  const [gone, setGone] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => api.askReadingStatus(askId))
      .then((st) => live && setGone(st.ok === false ? st.why : null))
      .catch(() => undefined) // a failed check leaves the button on: the click checks again
    return () => {
      live = false
    }
  }, [askId])
  const label = readingLabel(reading.name)
  const fail = (message: string, tell: boolean) => {
    const words = message.startsWith(FAILED) ? message : `${FAILED} ${message}`.trim()
    setError(words)
    if (tell) void api.askReadingFailed(askId, message).catch(() => undefined)
  }
  const open = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const st = await Promise.resolve().then(() => api.askReadingStatus(askId)).catch(() => ({ ok: true as const }))
      if (st.ok === false) return setGone(st.why)
      const r = await api.askOpenReading(askId)
      if (r.action === 'error') return fail(r.message, false) // main already told the card's maker
      const view = readingInline(r, reading.name)
      if (view) setShown({ from: r as Opened, view })
      // 'system': opened with the computer's own app. 'folder' never comes for a reading.
    } catch (e) {
      fail(errorText(e), true)
    } finally {
      setBusy(false)
    }
  }
  // Open in tab: what the click did before it opened here (the reader, the viewer, the project's Browser tab).
  const inTab = async () => {
    if (!shown) return
    const r = shown.from
    const close = () => setOverlay(null)
    if (r.action === 'browser') {
      const stuck = await openUrlInProjectBrowser(projectId, r.url)
      if (stuck?.tone === 'stuck') fail(stuck.message, true)
    } else if (r.action === 'markdown') setOverlay(<MarkdownReader reading={{ name: reading.name, text: r.text, clipped: r.clipped }} onClose={close} />)
    else setOverlay(<ArtifactViewer viewing={{ kind: r.action, src: r.src, name: reading.name }} onClose={close} />)
  }
  // Fully out of view: it closes (a click on Open brings it back).
  const live = !!shown
  useEffect(() => {
    const el = box.current
    if (!live || !el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver((entries) => {
      if (!entries[entries.length - 1].isIntersecting) setShown(null)
    })
    io.observe(el)
    return () => io.disconnect()
  }, [live])
  const tabWords = !shown || (shown.from as { phone?: unknown }).phone ? '' : shown.from.action === 'browser' ? 'Open in Browser tab' : shown.from.action === 'markdown' ? 'Open in reader' : 'Open full size'
  return (
    <>
      <button
        type="button"
        className={`ask-reading-button${primary ? ' primary' : ''}`}
        data-test="ask-reading-open"
        disabled={busy || !!gone}
        aria-expanded={!!shown}
        title={gone ? `${READING_MISSING} ${gone}` : `${label}: read it before you choose`}
        onClick={() => void open()}
      >
        <span className="ask-reading-label">{label}</span>
      </button>
      {gone && (
        <div className="muted small ask-reading-missing" role="status" data-test="ask-reading-missing" title={gone}>
          {READING_MISSING}
        </div>
      )}
      {error && (
        <div className="error-line ask-reading-error" role="alert" data-test="ask-reading-error">
          {error}
        </div>
      )}
      {shown && (
        <div ref={box} className="chat-embed open ask-reading-inline" data-test="ask-reading-inline">
          <div className="chat-embed-head">
            <span className="chat-embed-title ellipsis" title={reading.name}>
              {reading.name}
            </span>
            <span className="chat-embed-spacer" />
            {tabWords && (
              <button type="button" className="chat-embed-btn" data-test="ask-reading-tab" onClick={() => void inTab()}>
                {tabWords}
              </button>
            )}
            <button type="button" className="chat-embed-btn" data-test="ask-reading-close" onClick={() => setShown(null)} title="Close it here (Open brings it back)">
              {EMBED_WORDS.close}
            </button>
          </div>
          <div className="chat-embed-body">
            <div className="embed-item" data-kind={shown.view.action}>
              <div className="embed-item-stage">
                <EmbedShown shown={shown.view} title={reading.name} auto={false} onRetry={() => void open()} onSystem={() => undefined} />
              </div>
            </div>
          </div>
        </div>
      )}
      {overlay && typeof document !== 'undefined' ? createPortal(overlay, document.body) : null}
    </>
  )
}
