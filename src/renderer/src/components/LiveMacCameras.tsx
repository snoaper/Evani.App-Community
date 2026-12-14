// The Evani.live page's Cameras on a Mac (LiveDevices.tsx shows it instead of the Windows list). The order and the words: src/shared/macCamera.ts. Main side: "live:macCamera" in
// src/main/liveStream.ts; the window's camera permission: src/main/voice.ts.

import { useCallback, useEffect, useRef, useState } from 'react'
import { MAC_CAMERA_WORDS, listMacCameras, pickMacCamera, type MacCam, type MacCameraAccess } from '../../../shared/macCamera'
import { api } from '../util'

const NONE = ''
const SAVED_KEY = 'evani.live.macCamera' // the camera picked last (its deviceId), on this Mac only

const readSaved = (): string | null => {
  try {
    return localStorage.getItem(SAVED_KEY) || null
  } catch {
    return null
  }
}

// Plain words for a camera that wouldn't open (getUserMedia's error names).
function openProblem(e: unknown): string {
  const name = (e as { name?: string })?.name ?? ''
  if (name === 'NotAllowedError' || name === 'SecurityError') return MAC_CAMERA_WORDS.blocked
  if (name === 'NotReadableError' || name === 'AbortError') return 'This camera is being used by another app. Close it there, then press Refresh cameras.'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'This camera isn’t connected any more. Press Refresh cameras.'
  return 'This camera wouldn’t start. Press Refresh cameras to try again.'
}

// The Mac's cameras and macOS's access state, listed again on plug in or out, window focus and
// refresh: shared by this panel and Computer Setup's Camera picker (LiveSetup.tsx), so both list the
// same cameras the same way. `enabled` false (not a Mac): nothing is asked.
export function useMacCameras(enabled = true) {
  const [access, setAccess] = useState<MacCameraAccess | null>(null)
  const [cams, setCams] = useState<MacCam[]>([])
  const [saved, setSaved] = useState<string | null>(readSaved)
  const turn = useRef(0) // the latest refresh wins

  // Steps 1, 3 and 4: the access state, then the cameras with their names.
  const refresh = useCallback(async () => {
    const mine = ++turn.current
    const st = await api.liveMacCamera('status').catch(() => null)
    if (mine !== turn.current) return
    const a = st?.access ?? 'unknown'
    setAccess(a)
    if (a !== 'granted' || !navigator.mediaDevices?.enumerateDevices) {
      setCams([])
      return
    }
    try {
      const list = await listMacCameras(navigator.mediaDevices)
      if (mine === turn.current) setCams(list)
    } catch {
      if (mine === turn.current) setCams([])
    }
  }, [])

  useEffect(() => {
    if (!enabled) return
    void refresh()
    const md = navigator.mediaDevices
    const again = () => void refresh()
    const onVis = () => document.visibilityState === 'visible' && again()
    md?.addEventListener?.('devicechange', again)
    window.addEventListener('focus', again)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      md?.removeEventListener?.('devicechange', again)
      window.removeEventListener('focus', again)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [refresh, enabled])

  const pick = (next: string) => {
    const v = next || null
    setSaved(v)
    try {
      if (v) localStorage.setItem(SAVED_KEY, v)
      else localStorage.removeItem(SAVED_KEY)
    } catch {
      // private storage off: the pick lasts until the tab closes
    }
  }
  return { access, cams, id: pickMacCamera(cams, saved), pick, refresh }
}

export default function LiveMacCameras({ visible }: { visible: boolean }) {
  const { access, cams, id, pick, refresh } = useMacCameras(true)
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const [playing, setPlaying] = useState(false)
  const video = useRef<HTMLVideoElement>(null)
  const showing = visible && access === 'granted' && !!id

  // The live picture, only while the tab is on screen; the camera is closed otherwise.
  useEffect(() => {
    if (!showing || !id) return
    let on = true
    let stream: MediaStream | null = null
    setProblem('')
    setPlaying(false)
    navigator.mediaDevices
      .getUserMedia({ video: { deviceId: { exact: id } }, audio: false })
      .then((s) => {
        if (!on) return s.getTracks().forEach((t) => t.stop())
        stream = s
        if (video.current) video.current.srcObject = s
        s.getVideoTracks()[0]?.addEventListener('ended', () => on && setProblem('The camera stopped (unplugged, or another app took it). Press Refresh cameras.'))
      })
      .catch((e) => {
        if (!on) return
        setProblem(openProblem(e))
        void refresh()
      })
    return () => {
      on = false
      stream?.getTracks().forEach((t) => t.stop())
      if (video.current) video.current.srcObject = null
    }
  }, [showing, id, refresh])

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
    } finally {
      setBusy(false)
      void refresh()
    }
  }

  return (
    <section className="live-section live-devices-col live-camera" aria-label="Cameras" data-test="live-camera" data-tour="live-camera" data-mac-camera={access ?? 'checking'}>
      <div className="live-section-head">
        <h3>Cameras</h3>
      </div>

      {access === null && <p className="muted small">Checking the camera…</p>}

      {(access === 'not-determined' || access === 'unknown') && (
        <div className="live-mac-cam-actions" data-test="live-mac-cam-ask">
          <p className="muted small">{MAC_CAMERA_WORDS.ask}</p>
          <button type="button" className="small" disabled={busy} onClick={() => void run(() => api.liveMacCamera('ask'))}>
            Allow camera
          </button>
        </div>
      )}

      {access === 'denied' && (
        <div className="live-mac-cam-actions" role="status" data-test="live-mac-cam-blocked">
          <p className="error-line small">{MAC_CAMERA_WORDS.blocked}</p>
          <button type="button" className="small" disabled={busy} onClick={() => void run(() => api.liveMacCamera('settings'))}>
            Open System Settings
          </button>
        </div>
      )}

      {access === 'restricted' && (
        <p className="error-line small" role="status" data-test="live-mac-cam-restricted">
          {MAC_CAMERA_WORDS.restricted}
        </p>
      )}

      {access === 'granted' && (
        <>
          <p className="muted small live-cam-note">{cams.length ? MAC_CAMERA_WORDS.streaming : MAC_CAMERA_WORDS.none}</p>
          <label className="live-cam-field" data-tour="live-camera">
            <span className="small muted">Camera</span>
            <select value={id ?? NONE} data-test="live-cam-pick" onChange={(e) => pick(e.target.value)}>
              <option value={NONE}>No camera</option>
              {cams.map((c) => (
                <option key={c.id} value={c.id} title={c.label}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          {id && (
            <div className="live-cam-view" data-test="live-cam-view">
              <video ref={video} autoPlay muted playsInline aria-label="The camera’s live picture" onPlaying={() => setPlaying(true)} />
              {(problem || !playing) && <span className={`live-cam-wait small ${problem ? 'live-cam-stopped' : 'muted'}`}>{problem || 'Starting the camera…'}</span>}
            </div>
          )}
          <div className="live-mac-cam-actions">
            <button type="button" className="small" disabled={busy} data-test="live-mac-cam-refresh" onClick={() => void run(async () => undefined)}>
              Refresh cameras
            </button>
          </div>
        </>
      )}
    </section>
  )
}
