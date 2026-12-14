// The locked-down artifact viewer: a web page or React component a model wrote,
// shown over the window in a sandboxed frame (docs/claude-plugins-and-artifacts.md,
// item 4). The main process (src/main/artifactViewer.ts) gives each view its own
// origin with a strict policy: no internet, no logins, no storage, no way out.
//
// The frame is <iframe sandbox="allow-scripts"> without allow-same-origin, so it
// can't touch this window, its cookies or its storage, and it never has the
// preload or Node. It can only say four things (its height, an error, an address
// it was stopped from reaching, ready), checked in readBridgeMessage; this
// window never sends it anything.
//
// Reload asks again (a page is read from disk again, a component built again).
// Full screen fills the window. "Open in Browser tab" is the explicit choice for
// a page that truly needs the internet: that tab has your logins and no limits.

import { useCallback, useEffect, useRef, useState } from 'react'
import { VIEWER_WORDS, readBridgeMessage, type ArtifactViewRequest, type ArtifactViewResult } from '../../../shared/artifactViewer'
import { openInBrowserTab } from '../browserStore'
import { api } from '../util'
import '../artifactViewer.css'

export interface ArtifactViewerSpec {
  request: ArtifactViewRequest
  title: string
  // A page saved as a file can also go to the Browser tab.
  projectId?: string
  path?: string
  worker?: string // a helper's page: once it is gone, its copy kept with the conversation opens
}

const MIN_HEIGHT = 220

export default function ArtifactFrameViewer({ spec, onClose }: { spec: ArtifactViewerSpec; onClose: () => void }) {
  const [result, setResult] = useState<ArtifactViewResult | null>(null)
  const [round, setRound] = useState(0)
  const [full, setFull] = useState(false)
  const [height, setHeight] = useState<number | null>(null)
  const [problem, setProblem] = useState('')
  const [blocked, setBlocked] = useState<string[]>([])
  const [note, setNote] = useState('')
  const frame = useRef<HTMLIFrameElement>(null)

  // Ask for a view (again on Reload).
  useEffect(() => {
    let alive = true
    setResult(null)
    setProblem('')
    setBlocked([])
    setHeight(null)
    api
      .artifactView(spec.request)
      .then((r) => alive && setResult(r))
      .catch(() => alive && setResult({ ok: false, title: spec.title, message: VIEWER_WORDS.failed }))
    return () => {
      alive = false
    }
  }, [spec, round])

  // The frame's one channel: only from its own window, with this view's channel id.
  useEffect(() => {
    if (!result?.ok) return
    const channel = result.channel
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return
      const m = readBridgeMessage(e.data, channel)
      if (!m) return
      if (m.type === 'size') setHeight(m.height)
      else if (m.type === 'error') setProblem((p) => p || m.message)
      else if (m.type === 'blocked') setBlocked((b) => (b.includes(m.what) || b.length >= 4 ? b : [...b, m.what]))
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [result])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (full) setFull(false)
      else onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [full, onClose])

  const toBrowser = useCallback(async () => {
    if (!spec.projectId || !spec.path) return
    setNote('')
    try {
      const r = await api.artifactOpen(spec.projectId, { path: spec.path, ...(spec.worker ? { worker: spec.worker } : {}) })
      if (r.action === 'browser') {
        openInBrowserTab(r.url, spec.projectId)
        onClose()
      } else if (r.action === 'error') setNote(r.message)
    } catch {
      setNote(VIEWER_WORDS.failed)
    }
  }, [spec, onClose])

  const title = result?.title ?? spec.title
  const kind = result?.ok ? result.kind : 'kind' in spec.request ? spec.request.kind : 'html'
  const canBrowser = result?.ok ? result.canBrowser : !!spec.path
  const frameHeight = full ? undefined : Math.max(MIN_HEIGHT, height ?? 640)

  return (
    <div
      className={full ? 'lightbox afv full' : 'lightbox afv'}
      onMouseDown={full ? undefined : onClose}
      role="dialog"
      aria-label={title}
      data-test="artifact-viewer"
    >
      <div className="afv-panel" onMouseDown={(e) => e.stopPropagation()}>
        <div className="afv-head">
          <span className="afv-kind">{kind === 'react' ? 'React' : 'Page'}</span>
          <span className="afv-title ellipsis" title={title}>
            {title}
          </span>
          <span className="afv-lock" title="Shown in a locked-down frame: no internet, no logins, no saved data, and it can't reach Evani.App">
            Offline · locked down
          </span>
          <span className="afv-spacer" />
          <button onClick={() => setRound((n) => n + 1)} title="Load it again (a file is read again, a component built again)" data-test="afv-reload">
            Reload
          </button>
          <button onClick={() => setFull((f) => !f)} title={full ? 'Back to the smaller viewer (Esc)' : 'Fill the window'} data-test="afv-full">
            {full ? 'Exit full screen' : 'Full screen'}
          </button>
          {canBrowser && (
            <button
              onClick={() => void toBrowser()}
              title="For pages that need the internet. The Browser tab has your logins and no limits, so only if you trust the page."
              data-test="afv-browser"
            >
              Open in Browser tab
            </button>
          )}
          <button onClick={onClose} title="Close (Esc)" data-test="afv-close">
            Close
          </button>
        </div>
        {(problem || blocked.length > 0 || note) && (
          <div className="afv-notes" role="status">
            {problem && <div className="afv-problem">{VIEWER_WORDS.runtime(problem)}</div>}
            {blocked.length > 0 && <div className="afv-blocked">{VIEWER_WORDS.blocked(blocked.join(', '))}</div>}
            {note && <div className="afv-blocked">{note}</div>}
          </div>
        )}
        <div className="afv-body" style={frameHeight ? { height: `min(${frameHeight}px, calc(100vh - 150px))` } : undefined}>
          {result === null ? (
            <div className="afv-state">
              <span className="spinner" /> Getting it ready…
            </div>
          ) : !result.ok ? (
            <div className="afv-state afv-failed" data-test="afv-failed">
              <div>{result.message}</div>
              {result.detail && <div className="afv-detail">{result.detail}</div>}
            </div>
          ) : (
            <iframe
              key={result.url}
              ref={frame}
              src={result.url}
              title={title}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              data-test="afv-frame"
            />
          )}
        </div>
      </div>
    </div>
  )
}
