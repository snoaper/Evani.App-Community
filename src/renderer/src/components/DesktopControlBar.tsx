// The "Claude is using <app>" bar while a session controls a desktop app
// (src/main/desktopControl.ts), with Stop, Resume when it's paused, and the
// approval cards: "This time", "Always" or "Don't allow" (a foreground card
// has no Always: it's asked once per app each session; nor does any card when
// "Remember apps I always allow" is off). Browsers and money apps are
// look-only: "Claude is looking at <app>". Also the "Using your
// mouse and keyboard" banner and "Mouse freed" notice (RealInputBar.tsx).

import { useEffect, useState } from 'react'
import { requestWords, type DesktopChoice, type DesktopStatus } from '../../../shared/desktopControl'
import { suggestDesktop } from '../../../shared/cardSuggest'
import { api, errorText } from '../util'
import RealInputBar from './RealInputBar'
import '../settings.css'
import '../ask.css' // the "Recommended" mark

export default function DesktopControlBar() {
  return (
    <>
      <RealInputBar />
      <DesktopBar />
    </>
  )
}

function DesktopBar() {
  const [status, setStatus] = useState<DesktopStatus | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    api
      .desktopStatus()
      .then((v) => live && setStatus(v))
      .catch(() => {})
    const off = api.onDesktopUpdate((s) => setStatus(s))
    return () => {
      live = false
      off()
    }
  }, [])

  if (!status || (!status.active && !status.paused && status.requests.length === 0)) return null

  const run = async (fn: () => Promise<DesktopStatus>) => {
    setError('')
    try {
      setStatus(await fn())
    } catch (e) {
      setError(errorText(e))
    }
  }
  const answer = (id: string, choice: DesktopChoice) => void run(() => api.desktopAnswer(id, choice))

  return (
    <div className="desktop-bar-stack" role="region" aria-label="Agent using desktop apps">
      {status.requests.map((r) => {
        const w = requestWords(r)
        // The suggested choice (src/shared/cardSuggest.ts): never Always; a mark only, nothing is picked.
        const rec = suggestDesktop(r)
        const badge = (c: DesktopChoice) => rec.choice === c && <span className="rec-badge">Recommended</span>
        return (
          <div key={r.id} className="desktop-card" role="alertdialog" aria-label={w.title}>
            <div className="desktop-card-title">{w.title}</div>
            <div className="muted small">{w.body}</div>
            <div className="desktop-card-actions">
              <button type="button" className={rec.choice === 'session' ? 'primary recommended' : 'primary'} onClick={() => answer(r.id, 'session')}>
                This time
                {badge('session')}
              </button>
              <button type="button" disabled={!w.always} onClick={() => answer(r.id, 'always')}>
                Always allow
              </button>
              <button type="button" className={rec.choice === 'deny' ? 'recommended' : undefined} onClick={() => answer(r.id, 'deny')}>
                Don’t allow
                {badge('deny')}
              </button>
            </div>
            {!w.always && <div className="muted small">This request needs your approval each time.</div>}
            <div className="rec-why">
              <strong>Recommended:</strong> {rec.why}
            </div>
          </div>
        )
      })}
      {(status.active || status.paused) && (
        <div className={`desktop-bar${status.paused ? ' paused' : ''}`} role="status">
          <span className="desktop-bar-dot" />
          <span className="desktop-bar-text">
            {status.paused ? (
              status.paused
            ) : (
              <>
                {status.active!.viewOnly ? 'The agent is looking at ' : 'The agent is using '}
                <b>{status.active!.app || 'a desktop app'}</b>
                <span className="muted"> · {status.active!.projectName}</span>
              </>
            )}
          </span>
          {status.paused ? (
            <button type="button" className="primary" onClick={() => void run(() => api.desktopResume())}>
              Resume
            </button>
          ) : (
            <kbd className="desktop-bar-key" title="Press these keys together at any time to stop the agent">
              Ctrl+Alt+Esc
            </kbd>
          )}
          <button type="button" className="danger" onClick={() => void run(() => api.desktopStop())} title="Stop (Ctrl+Alt+Esc)">
            Stop
          </button>
        </div>
      )}
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}
