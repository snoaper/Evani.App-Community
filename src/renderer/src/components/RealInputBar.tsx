// "Using your mouse and keyboard": shown at the top while an agent has your OK
// to use the real mouse and keyboard for a test (src/main/realInputGate.ts),
// with Stop. Stop and Ctrl+Alt+Shift+F ("Free my mouse", src/main/freeMouse.ts)
// end it and free the cursor; then a short "Mouse freed" notice shows here.

import { useEffect, useState } from 'react'
import { MOUSE_FREED, type MouseFreed, type RealInputStatus } from '../../../shared/realInput'
import { api, errorText } from '../util'
import '../settings.css'

const timeOf = (t: number) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

export default function RealInputBar() {
  const [status, setStatus] = useState<RealInputStatus | null>(null)
  const [freed, setFreed] = useState<MouseFreed | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    api
      .realInputStatus()
      .then((s) => live && setStatus(s))
      .catch(() => {})
    const offUpdate = api.onRealInputUpdate((s) => setStatus(s))
    const offFreed = api.onMouseFreed((r) => setFreed(r))
    return () => {
      live = false
      offUpdate()
      offFreed()
    }
  }, [])

  // The notice goes after a few seconds.
  useEffect(() => {
    if (!freed) return
    const timer = setTimeout(() => setFreed(null), 4500)
    return () => clearTimeout(timer)
  }, [freed])

  const sessions = status?.sessions ?? []
  if (!sessions.length && !freed && !error) return null

  const stop = async () => {
    setError('')
    try {
      setFreed(await api.freeMouse())
      setStatus(await api.realInputStatus())
    } catch (e) {
      setError(errorText(e))
    }
  }

  const keys = status?.hotkey ?? 'Ctrl+Alt+Shift+F'
  const who = [...new Set(sessions.map((s) => s.projectName))].join(', ')
  const until = sessions.length ? Math.max(...sessions.map((s) => s.until)) : 0
  const keyboardOnly = sessions.length > 0 && sessions.every((s) => s.what === 'keyboard')

  return (
    <div className="realinput-stack" role="region" aria-label="Your mouse and keyboard">
      {sessions.length > 0 && (
        <div className="realinput-bar" role="status">
          <span className="realinput-dot" />
          <span className="realinput-text">
            <b>{keyboardOnly ? 'Using your keyboard' : 'Using your mouse and keyboard'}</b>
            <span className="muted">
              {' '}
              · {who} is testing, until {timeOf(until)}
            </span>
            <span className="realinput-keys">
              {status?.hotkeyOn === false ? 'Stop frees your mouse' : <>Press <kbd>{keys}</kbd> to stop</>}
            </span>
          </span>
          <button type="button" className="danger" onClick={() => void stop()} title={`Stop and free your mouse (${keys})`}>
            Stop
          </button>
        </div>
      )}
      {freed && (
        <div className="realinput-freed" role="status">
          <span className="realinput-tick" aria-hidden="true">
            ✓
          </span>
          <span>
            <b>{MOUSE_FREED}</b>
            <span className="muted"> · your mouse and keyboard are yours again</span>
          </span>
        </div>
      )}
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}
