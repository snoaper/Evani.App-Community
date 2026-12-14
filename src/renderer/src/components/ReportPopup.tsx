// The failure popup: when an update fails or Evani.App hits a problem, it says
// what went wrong in plain words and asks whether to send the report to the
// Evani team (support@evani.app). "What will be sent" shows the exact,
// redacted text. Send to Evani support, View report, Not now. One popup at a
// time ("1 of 3"); Not now and Esc always close it at once. Nothing is sent
// without the Send click (supportReportStore.ts, src/main/supportReport.ts).

import { useEffect, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { currentItem, sendOf, SUPPORT_WORDS, type SupportPreview } from '../../../shared/supportReport'
import { closeItem, refreshCrashes, sendItem, useSupportPopup } from '../supportReportStore'
import { api, errorText } from '../util'
import '../reportPopup.css'

const kb = (bytes: number) => (bytes < 1024 ? `${bytes} bytes` : `${Math.round(bytes / 102.4) / 10} KB`)

export default function ReportPopup() {
  const model = useSupportPopup()
  const item = currentItem(model)
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<SupportPreview | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [report, setReport] = useState<{ text: string; markdown: boolean } | null>(null)
  const [viewError, setViewError] = useState('')
  const sendRef = useRef<HTMLButtonElement>(null)

  // Crash and error reports: now, and whenever one is recorded (crash:update).
  useEffect(() => {
    void refreshCrashes()
    api.crashStatus().catch(() => {}) // so this window hears crash:update
    return api.onCrashUpdate(() => void refreshCrashes())
  }, [])

  // A new item on screen: details closed, preview fetched again when opened.
  useEffect(() => {
    setOpen(false)
    setPreview(null)
    setPreviewError('')
    setReport(null)
    setViewError('')
    if (item) setTimeout(() => sendRef.current?.focus(), 0)
  }, [item?.key])

  useEffect(() => {
    if (!item || !open || preview) return
    let live = true
    api
      .supportPreview(item.source)
      .then((p) => live && (p ? setPreview(p) : setPreviewError('That report isn’t here any more.')))
      .catch((e) => live && setPreviewError(errorText(e)))
    return () => {
      live = false
    }
  }, [item?.key, open, preview])

  useEffect(() => {
    if (!item) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      if (report) setReport(null)
      else closeItem(item.key)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [item?.key, report])

  if (!item) return null
  const status = sendOf(model, item.key)
  const total = model.items.length
  const sending = status.state === 'sending'
  const sent = status.state === 'sent'
  const failed = status.state === 'failed'

  const viewReport = async () => {
    setViewError('')
    try {
      if (item.source.kind === 'update') setReport({ text: await api.readUpdateReport(item.source.id), markdown: true })
      else {
        const p = preview ?? (await api.supportPreview(item.source))
        if (!p) throw new Error('That report isn’t here any more.')
        setReport({ text: p.text, markdown: false })
      }
    } catch (e) {
      setViewError(errorText(e))
    }
  }

  return (
    <div className="modal-backdrop report-popup-backdrop" data-test="report-popup-backdrop">
      <div className="modal report-popup" role="dialog" aria-modal="true" aria-labelledby="report-popup-title" data-test="report-popup" data-state={status.state}>
        <div className="rp-head">
          <span className={`rp-badge${sent ? ' ok' : ''}`} aria-hidden="true">
            {sent ? '✓' : '!'}
          </span>
          <div className="rp-head-text">
            <div className="rp-kicker">
              {item.source.kind === 'update' ? 'Update' : 'Problem report'}
              {total > 1 && <span className="rp-count" data-test="report-popup-count">{SUPPORT_WORDS.of(1, total)}</span>}
            </div>
            <h2 id="report-popup-title">{item.headline}</h2>
          </div>
        </div>
        <p className="rp-detail">
          {item.detail}
          {item.count ? ` It happened ${item.count} times.` : ''}
        </p>

        {!sent && (
          <div className="rp-ask">
            <strong>{SUPPORT_WORDS.title}</strong> {SUPPORT_WORDS.ask}
          </div>
        )}

        <div className={`rp-what${open ? ' open' : ''}`}>
          <button type="button" className="rp-what-toggle" aria-expanded={open} onClick={() => setOpen(!open)} data-test="report-popup-what">
            <span className="rp-chevron" aria-hidden="true">
              ›
            </span>
            {SUPPORT_WORDS.whatSent}
            {preview && <span className="rp-size">{kb(preview.bytes)}</span>}
          </button>
          {open && (
            <div className="rp-what-body">
              <div className="rp-hint">
                {SUPPORT_WORDS.whatSentHint}
                {preview?.cut ? ' It was shortened to fit: the start and the end are kept.' : ''}
              </div>
              {previewError ? <div className="error-line">{previewError}</div> : <pre className="rp-preview" data-test="report-popup-preview">{preview ? preview.text : 'Getting it ready…'}</pre>}
            </div>
          )}
        </div>

        <div className={`rp-status ${status.state}`} role="status" aria-live="polite" data-test="report-popup-status">
          {sending && (
            <>
              <span className="rp-spinner" aria-hidden="true" />
              {SUPPORT_WORDS.sending}
            </>
          )}
          {sent && SUPPORT_WORDS.sent}
          {failed && (status.error || SUPPORT_WORDS.failed)}
        </div>

        <div className="rp-actions">
          {sent ? (
            <button ref={sendRef} className="primary" onClick={() => closeItem(item.key)} data-test="report-popup-close">
              {total > 1 ? SUPPORT_WORDS.next : SUPPORT_WORDS.close}
            </button>
          ) : (
            <button ref={sendRef} className="primary" disabled={sending} onClick={() => void sendItem(item.key)} data-test="report-popup-send">
              {failed ? SUPPORT_WORDS.tryAgain : sending ? SUPPORT_WORDS.sending : SUPPORT_WORDS.send}
            </button>
          )}
          <button onClick={() => void viewReport()} data-test="report-popup-view">
            {SUPPORT_WORDS.view}
          </button>
          <span className="spacer" />
          {!sent && (
            <button className="text-button" onClick={() => closeItem(item.key)} data-test="report-popup-notnow">
              {sending ? SUPPORT_WORDS.close : SUPPORT_WORDS.notNow}
            </button>
          )}
        </div>
        {viewError && <div className="error-line">{viewError}</div>}
      </div>

      {report && (
        <div className="modal-backdrop report-viewer-backdrop" onMouseDown={() => setReport(null)}>
          <div className="modal report-modal" onMouseDown={(e) => e.stopPropagation()} data-test="report-popup-viewer">
            {report.markdown ? (
              <div className="report-body markdown">
                <Markdown remarkPlugins={[remarkGfm]}>{report.text}</Markdown>
              </div>
            ) : (
              <pre className="report-body rp-preview">{report.text}</pre>
            )}
            <div className="row end">
              {item.source.kind === 'update' && <button onClick={() => api.openUpdateReport(item.source.id).catch((e) => setViewError(errorText(e)))}>Open file</button>}
              <button className="primary" onClick={() => setReport(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
