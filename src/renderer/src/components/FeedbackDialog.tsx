// Feedback form (src/main/feedback.ts), opened by the sidebar's Feedback
// button: Bug / Idea / Other, a message, an optional screenshot of this window
// and an optional contact email. Nothing is built or sent until you press Send,
// and that press is the consent for this one message. "See what's sent" shows
// the scrubbed message exactly as it will go. Mounted once, in App.

import { useEffect, useRef, useState } from 'react'
import { FEEDBACK_CATEGORIES, FEEDBACK_MAX_CHARS, FEEDBACK_WORDS, type FeedbackCategory, type FeedbackDraft, type FeedbackResult, type FeedbackShot } from '../../../shared/crashReports'
import { api, errorText } from '../util'
import { closeFeedback, useFeedbackOpen } from '../feedbackStore'
import Dictate from './Dictate'
import '../crashReports.css'
import '../feedback.css'

const frames = (n: number) =>
  new Promise<void>((resolve) => {
    const step = (left: number) => (left <= 0 ? resolve() : requestAnimationFrame(() => step(left - 1)))
    step(n)
  })

export default function FeedbackDialog() {
  const open = useFeedbackOpen()
  return open ? <Form /> : null
}

function Form() {
  const [category, setCategory] = useState<FeedbackCategory>('bug')
  const [message, setMessage] = useState('')
  const [email, setEmail] = useState('')
  const [shot, setShot] = useState<FeedbackShot | null>(null)
  const [hidden, setHidden] = useState(false) // while the window is photographed, the form steps aside
  const [peek, setPeek] = useState(false)
  const [preview, setPreview] = useState('')
  const [serviceOn, setServiceOn] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<FeedbackResult | null>(null)
  const [savedTo, setSavedTo] = useState('')
  const shotRef = useRef<FeedbackShot | null>(null)
  shotRef.current = shot

  useEffect(() => {
    api.feedbackStatus().then((v) => setServiceOn(v.endpointSet), () => {})
    return () => {
      if (shotRef.current) void api.feedbackDropShot().catch(() => {})
    }
  }, [])

  const draft = (): FeedbackDraft => ({ category, message, ...(email.trim() ? { contactEmail: email.trim() } : {}), ...(shot ? { screenshotToken: shot.token } : {}) })

  // "See what's sent": what the app would send for what's typed now.
  useEffect(() => {
    if (!peek) return
    const t = setTimeout(() => {
      api.feedbackPreview({ category, message, ...(email.trim() ? { contactEmail: email.trim() } : {}), ...(shot ? { screenshotToken: shot.token } : {}) }).then(
        (p) => setPreview(p.json),
        (e) => setPreview(errorText(e))
      )
    }, 250)
    return () => clearTimeout(t)
  }, [peek, category, message, email, shot])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy && !hidden) closeFeedback()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, hidden])

  const attach = async () => {
    setError('')
    setHidden(true)
    try {
      await frames(3)
      await new Promise((r) => setTimeout(r, 120))
      setShot(await api.feedbackCapture())
    } catch (e) {
      setError(errorText(e))
    } finally {
      setHidden(false)
    }
  }
  const removeShot = () => {
    setShot(null)
    void api.feedbackDropShot().catch(() => {})
  }

  const send = async () => {
    setBusy(true)
    setError('')
    try {
      setResult(await api.feedbackSubmit(draft()))
      setShot(null) // the app has taken it
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const saveCopy = async () => {
    if (!result) return
    setError('')
    try {
      const file = await api.feedbackSave(result.id)
      if (file) setSavedTo(file)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const empty = !message.trim()

  return (
    <div className="modal-backdrop" style={hidden ? { visibility: 'hidden' } : undefined} onMouseDown={() => !busy && !result && empty && !shot && closeFeedback()}>
      <div className="modal fb-modal" role="dialog" aria-label={FEEDBACK_WORDS.title} data-test="feedback-dialog" onMouseDown={(e) => e.stopPropagation()}>
        <h2>{FEEDBACK_WORDS.title}</h2>
        {result ? (
          <div className="fb-result" data-test="feedback-result" data-outcome={result.outcome}>
            <div className="fb-result-title">
              {result.outcome === 'sent' && FEEDBACK_WORDS.sent}
              {result.outcome === 'held' && FEEDBACK_WORDS.held}
              {result.outcome === 'local' && 'Saved on this computer'}
              {result.outcome === 'failed' && `${FEEDBACK_WORDS.failed}: ${result.detail || 'the feedback service turned it down'}`}
            </div>
            {result.outcome === 'local' && <div className="fb-note">{FEEDBACK_WORDS.local}</div>}
            {result.outcome === 'held' && <div className="fb-note">Evani.App couldn’t reach the feedback service just now. It will try again by itself, and as soon as you’re back online.</div>}
            {result.outcome === 'failed' && <div className="fb-note">Your message is still saved on this computer. You can keep a copy as a file.</div>}
            {savedTo && <div className="fb-note">Saved to {savedTo}</div>}
            {error && <div className="error-line">{error}</div>}
            <div className="fb-actions">
              {result.outcome !== 'sent' && <button onClick={() => void saveCopy()}>Save to file</button>}
              <button className="primary" onClick={closeFeedback}>
                Done
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="fb-cats" role="radiogroup" aria-label="What kind of feedback">
              {FEEDBACK_CATEGORIES.map((c) => (
                <button key={c.id} type="button" role="radio" aria-checked={category === c.id} className="fb-cat" data-category={c.id} onClick={() => setCategory(c.id)}>
                  {c.label}
                </button>
              ))}
            </div>
            <div className="fb-field">
              <span className="fb-label">
                <strong>Your message</strong> (needed)
              </span>
              <Dictate>
                <textarea
                  rows={4}
                  maxLength={FEEDBACK_MAX_CHARS}
                  value={message}
                  autoFocus
                  placeholder={category === 'bug' ? 'What went wrong, and what were you doing?' : category === 'idea' ? 'What would make Evani.App better for you?' : 'What’s on your mind?'}
                  aria-label="Your message"
                  onChange={(e) => setMessage(e.target.value)}
                />
              </Dictate>
              <span className="fb-note">{FEEDBACK_WORDS.messageNote}</span>
            </div>
            <div className="fb-shot" data-test="feedback-shot">
              <span className="fb-label">
                <strong>Screenshot</strong> (optional)
              </span>
              {shot ? (
                <>
                  <img src={shot.preview} alt="The screenshot that will be sent" />
                  <div className="fb-shot-row">
                    <span className="fb-note">
                      {shot.width}×{shot.height}, {Math.max(1, Math.round(shot.bytes / 1024))} KB
                    </span>
                    <button onClick={removeShot}>Remove</button>
                  </div>
                </>
              ) : (
                <div className="fb-shot-row">
                  <button onClick={() => void attach()} disabled={busy}>
                    Attach a screenshot of this window
                  </button>
                </div>
              )}
              <span className="fb-note">{FEEDBACK_WORDS.screenshotNote}</span>
            </div>
            <div className="fb-field">
              <span className="fb-label">
                <strong>Your email</strong> (optional)
              </span>
              <Dictate>
                <input type="email" value={email} placeholder="you@example.com" aria-label="Your email (optional)" onChange={(e) => setEmail(e.target.value)} />
              </Dictate>
              <span className="fb-note">{FEEDBACK_WORDS.contactNote}</span>
            </div>
            <button type="button" className="crash-peek" aria-expanded={peek} onClick={() => setPeek(!peek)}>
              {peek ? 'Hide what’s sent' : 'See what’s sent'}
            </button>
            {peek && <pre className="crash-preview" data-test="feedback-preview">{preview}</pre>}
            {!serviceOn && <div className="info-line" data-test="feedback-no-service">{FEEDBACK_WORDS.noServiceNote}</div>}
            {error && <div className="error-line">{error}</div>}
            <div className="fb-actions">
              <button onClick={closeFeedback} disabled={busy}>
                Cancel
              </button>
              <button className="primary" data-test="feedback-send" disabled={busy || empty} onClick={() => void send()}>
                {busy ? 'Sending…' : 'Send'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
