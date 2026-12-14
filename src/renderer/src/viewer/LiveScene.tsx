// Live scene: the project's running dev server (e.g. http://localhost:5183/test-road.html)
// in a sandboxed frame, to review the scenery as it really looks in the game.
// Only pages on this computer load. Save a view (its URL and a screenshot) to
// review it like an asset; it then has its own status and history.

import { useEffect, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import { isLocalDevUrl, liveKey, type DevServer, type LiveView, type ReviewRecord, type ReviewResult, type ReviewState, type ViewerSettings } from '../../../shared/viewer'
import { api, errorText } from '../util'
import { ago, statusClass, statusText } from './format'
import ReviewBar from './ReviewBar'
import { shotUrl } from './urls'
import { openInBrowserTab } from '../browserStore'
import Dictate from '../components/Dictate'
import ClearedPicture from '../components/ClearedPicture'

interface Props {
  project: Project
  base: string
  settings: ViewerSettings
  live: { view: LiveView; review: ReviewState }[]
  reviews: Record<string, ReviewRecord>
  visible: boolean
  onSettings: (settings: ViewerSettings) => void
  onReviewed: (result: ReviewResult) => void
  onChanged: () => void // a view was saved or removed: reload the list
}

// Refuse anything but this computer, and never Evani.App's own page.
function usable(url: string): string | null {
  if (!isLocalDevUrl(url)) return 'Only pages on this computer can be shown (http://localhost:… or http://127.0.0.1:…).'
  try {
    if (new URL(url).origin === window.location.origin) return "That's Evani.App itself."
  } catch {
    return 'Not a URL.'
  }
  return null
}

export default function LiveScene({ project, base, settings, live, reviews, visible, onSettings, onReviewed, onChanged }: Props) {
  const [input, setInput] = useState(settings.liveUrl)
  const [url, setUrl] = useState(settings.liveUrl && !usable(settings.liveUrl) ? settings.liveUrl : '')
  const [reload, setReload] = useState(0)
  const [servers, setServers] = useState<DevServer[] | null>(null)
  const [detecting, setDetecting] = useState(false)
  const [showServers, setShowServers] = useState(false)
  const [selected, setSelected] = useState<string | null>(null) // saved view id
  const [naming, setNaming] = useState<string | null>(null)
  const [error, setError] = useState('')
  const frame = useRef<HTMLIFrameElement>(null)

  const detect = async () => {
    setDetecting(true)
    try {
      const found = await api.viewerDevServers(project.id)
      setServers(found)
      setShowServers(true)
      return found
    } catch (e) {
      setError(errorText(e))
      return []
    } finally {
      setDetecting(false)
    }
  }

  // Nothing set yet: look for a running dev server.
  useEffect(() => {
    if (settings.liveUrl) return
    detect().then((found) => {
      const running = found.find((s) => s.running)
      if (running) setInput(`http://localhost:${running.port}/${running.pages.includes('index.html') ? '' : running.pages[0] ?? ''}`)
    })
  }, [project.id])

  const go = async (next = input, persist = true) => {
    const problem = usable(next)
    if (problem) {
      setError(problem)
      return
    }
    setError('')
    setInput(next)
    setUrl(next)
    setReload((r) => r + 1)
    setShowServers(false)
    if (persist && next !== settings.liveUrl) {
      try {
        onSettings(await api.viewerSetSettings(project.id, { liveUrl: next }))
      } catch (e) {
        setError(errorText(e))
      }
    }
  }

  const capture = async (): Promise<string | null> => {
    const el = frame.current
    if (!el) return null
    const r = el.getBoundingClientRect()
    return api.viewerCapture({ x: r.left, y: r.top, width: r.width, height: r.height })
  }

  const save = async () => {
    if (naming === null) return
    try {
      const shot = await capture()
      const view = await api.viewerSaveLiveView(project.id, { name: naming.trim() || url, url, screenshot: shot ?? undefined })
      setNaming(null)
      setSelected(view.id)
      onChanged()
    } catch (e) {
      setError(errorText(e))
    }
  }

  const remove = async (view: LiveView) => {
    if (!confirm(`Remove the saved view "${view.name}"? Its review history stays in the approval log.`)) return
    try {
      onSettings(await api.viewerRemoveLiveView(project.id, view.id))
      if (selected === view.id) setSelected(null)
      onChanged()
    } catch (e) {
      setError(errorText(e))
    }
  }

  const current = live.find((l) => l.view.id === selected)

  return (
    <div className="live-scene">
      <div className="view-toolbar">
        <Dictate>
          <input
            className="live-url"
            value={input}
            placeholder="http://localhost:5173/"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') go()
            }}
          />
        </Dictate>
        <button className="primary" onClick={() => go()}>
          Go
        </button>
        <button disabled={!url} onClick={() => setReload((r) => r + 1)} title="Reload the page">
          Reload
        </button>
        <button onClick={() => (showServers ? setShowServers(false) : detect())} disabled={detecting}>
          {detecting ? 'Looking…' : 'Dev servers ▾'}
        </button>
        <button disabled={!url} onClick={() => window.open(url)} title="Open in your browser">
          ↗
        </button>
        <button disabled={!url} onClick={() => openInBrowserTab(url, project.id)} title="Open in the Browser tab, where you can mark up the page and send your notes to the orchestrator">
          Browser tab
        </button>
      </div>

      {showServers && servers && (
        <div className="dev-servers">
          {servers.length === 0 && <p className="muted small">No dev server ports found in this project.</p>}
          {servers.map((s) => (
            <div key={s.port} className="dev-server">
              <div className="row">
                <span className={s.running ? 'devdot on' : 'devdot'} />
                <strong>:{s.port}</strong>
                <span className="muted small ellipsis">{s.source}</span>
                <span className="spacer" />
                <span className="muted small">{s.running ? 'running' : 'not running'}</span>
              </div>
              {s.running && (
                <div className="row wrap">
                  {(s.pages.length ? s.pages : ['']).map((page) => (
                    <button key={page} className="text-button link" onClick={() => go(`http://localhost:${s.port}/${page === 'index.html' ? '' : page}`)}>
                      /{page === 'index.html' ? '' : page}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
          <p className="muted small">Ports come from .claude/launch.json, Vite configs and package.json scripts. Start the server yourself (or ask the orchestrator), then pick a page.</p>
        </div>
      )}

      <div className="live-saved row wrap">
        <span className="muted small">Saved views:</span>
        {live.length === 0 && <span className="muted small">none yet</span>}
        {live.map(({ view, review }) => (
          <span key={view.id} className={selected === view.id ? 'live-chip selected' : 'live-chip'}>
            <button
              className="text-button"
              title={`${view.url}\nSaved ${ago(view.createdAt)} · ${statusText(review)}`}
              onClick={() => {
                setSelected(view.id)
                go(view.url, false)
              }}
            >
              <span className={statusClass(review)} /> {view.name}
            </button>
            <button className="icon-button small" title="Remove" onClick={() => remove(view)}>
              ×
            </button>
          </span>
        ))}
        <span className="spacer" />
        {naming === null ? (
          <button disabled={!url} onClick={() => setNaming('')} title="Keep this page (and a screenshot) to review it">
            Save view…
          </button>
        ) : (
          <span className="row">
            <Dictate>
              <input
                autoFocus
                placeholder="Name, e.g. Road at dusk"
                value={naming}
                onChange={(e) => setNaming(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Enter') save()
                  if (e.key === 'Escape') setNaming(null)
                }}
              />
            </Dictate>
            <button className="primary" onClick={save}>
              Save
            </button>
            <button onClick={() => setNaming(null)}>Cancel</button>
          </span>
        )}
      </div>

      {error && <div className="error-line">{error}</div>}

      <div className="live-frame">
        {url ? (
          <iframe
            key={`${url}#${reload}`}
            ref={frame}
            src={url}
            title="Live scene"
            sandbox="allow-scripts allow-same-origin allow-forms allow-pointer-lock"
            allow="fullscreen; gamepad; autoplay"
            referrerPolicy="no-referrer"
          />
        ) : (
          <div className="start-screen">
            <h2>Live scene</h2>
            <p className="muted">Show the running game here to review the real scenery. Pick a dev server above or type its address.</p>
          </div>
        )}
        {current?.view.screenshot && (
          <ClearedPicture className="live-saved-shot" src={shotUrl(base, project.id, current.view.screenshot)} alt="" title="The screenshot saved with this view" />
        )}
      </div>

      {current ? (
        <ReviewBar
          projectId={project.id}
          base={base}
          reviewKey={liveKey(current.view.id)}
          title={`live view "${current.view.name}" (${current.view.url})`}
          review={current.review}
          record={reviews[liveKey(current.view.id)]}
          capture={capture}
          context={() => `Page: ${current.view.url}`}
          keysActive={visible}
          onReviewed={(result) => onReviewed(result)}
        />
      ) : (
        <p className="muted small padded">Save a view to review it: approve, request changes (with a screenshot) or reject.</p>
      )}
    </div>
  )
}
