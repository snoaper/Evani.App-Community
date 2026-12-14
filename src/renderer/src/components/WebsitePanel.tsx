// The Evani.app tab (every project, right after Mail; it can't be closed or
// hidden): the Evani website in one page shared by every project (src/main/
// evaniSite.ts draws it over the placeholder below, so the page and its scroll
// move with you). The strip on top (no address bar): back,
// forward and reload, who you're signed in as (the Evani library's sign-in),
// which project downloads go into, and "How to upload" (EvaniHowToUpload.tsx:
// the guide and the template for the orchestrator; there is no upload form, as
// only the Publish card of Claude's evani_publish tools uploads).
// The site's Download, Fork and Save to library ask here first: a banner under
// the strip (the page stays in view) with Yes and No.

import { useEffect, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import type { EvaniStatus } from '../../../shared/evaniPlatform'
import { ACTION_VERB, confirmDetail, confirmQuestion, type EvaniSiteView } from '../../../shared/evaniSite'
import { api, errorText } from '../util'
import { useViewSlot } from '../viewSlot'
import EvaniHowToUpload from './EvaniHowToUpload'
import ContentGrowthConcepts from './ContentGrowthConcepts'
import { useThemeChoice } from '../theme'
import '../browser.css'
import '../website.css'

type Fail = { ok: false; error: string }
const failed = (r: unknown): r is Fail => !!r && typeof r === 'object' && (r as { ok?: unknown }).ok === false

export default function WebsitePanel({ project, visible }: { project: Project; visible: boolean }) {
  const pid = project.id
  const [v, setV] = useState<EvaniSiteView | null>(null)
  const [status, setStatus] = useState<EvaniStatus | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [hiddenNote, setHiddenNote] = useState(0)
  const [howTo, setHowTo] = useState(false)
  const slot = useRef<HTMLDivElement>(null)
  const seenUpload = useRef<number | null>(null)
  const choice = useThemeChoice()

  // The one shared page's state (the same for every project).
  useEffect(() => {
    const off = api.onEvaniSiteUpdate((next) => setV(next))
    void api.evaniSiteView().then(setV)
    return off
  }, [])

  const loadStatus = () =>
    void api.evaniStatus().then((s) => {
      if (!failed(s)) setStatus(s)
    })

  // Signed in or out somewhere else (the account gate, Settings): say so here too.
  useEffect(() => api.onEvaniChanged(loadStatus), [])

  // The first look in each project opens the page (or says the site isn't running).
  useEffect(() => {
    if (!visible) return
    loadStatus()
    void api
      .evaniSiteOpen(pid)
      .then(setV)
      .catch((e) => setError(errorText(e)))
  }, [visible, pid])

  // The site follows Evani.App's theme: dark, or light (light and Sticker Shop).
  useEffect(() => {
    if (visible) void api.evaniSiteTheme(choice === 'dark' ? 'dark' : 'light').catch(() => {})
  }, [visible, choice, v?.state])

  // A sign-in problem reported by the page: look again.
  useEffect(() => {
    if (v?.note) loadStatus()
  }, [v?.note?.at])

  // The page's own Upload button: open How to upload here.
  useEffect(() => {
    if (!v) return
    if (seenUpload.current === null) seenUpload.current = v.uploadAsked
    else if (v.uploadAsked !== seenUpload.current) {
      seenUpload.current = v.uploadAsked
      if (visible) setHowTo(true)
    }
  }, [v?.uploadAsked, visible])

  const up = v?.state === 'up'
  // Hidden while How to upload is open (the page is drawn above the window).
  useViewSlot(slot, visible && up && !howTo, pid, (rect) => void api.evaniSiteBounds(pid, rect).catch(() => {}))

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label)
    setError('')
    try {
      const r = await fn()
      if (failed(r)) setError(r.error)
      else if (r && typeof r === 'object' && 'state' in r) setV(r as EvaniSiteView)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  const signIn = () =>
    run('signin', async () => {
      const s = await api.evaniSignIn()
      if (!failed(s)) setStatus(s)
      return s
    })

  if (!v) return <p className="muted padded">Loading…</p>
  const confirm = v.confirm && v.confirm.projectId === pid ? v.confirm : null
  const note = v.note && v.note.at !== hiddenNote ? v.note : null

  return (
    <div className="browser-panel website-panel">
      <div className="browser-toolbar website-strip">
        <button className="icon-button" disabled={!up || !v.canGoBack} onClick={() => api.evaniSiteGo('back')} title="Back" aria-label="Back">
          ←
        </button>
        <button className="icon-button" disabled={!up || !v.canGoForward} onClick={() => api.evaniSiteGo('forward')} title="Forward" aria-label="Forward">
          →
        </button>
        <button className="icon-button" disabled={!up} onClick={() => api.evaniSiteGo('reload')} title="Reload" aria-label="Reload">
          ↻
        </button>
        <button className="icon-button" disabled={!up} onClick={() => api.evaniSiteGo('home')} title="Evani home (Alt+Home)" aria-label="Evani home" data-test="site-home">
          ⌂
        </button>
        <span className="website-who">
          {status?.signedIn ? (
            <>
              <span title="Your Evani account: the same one on evani.app in your browser">
                Signed in as <b>@{status.handle}</b>
              </span>{' '}
              <button
                className="text-button small"
                disabled={busy === 'web'}
                onClick={() => void run('web', () => api.evaniOpenWebsite('home'))}
                title="Open evani.app in your normal browser, already signed in as you"
                data-test="site-open-browser"
              >
                {busy === 'web' ? 'Opening…' : 'Open in your browser'}
              </button>
            </>
          ) : (
            <button className="text-button small" disabled={busy === 'signin' || status?.signingIn} onClick={() => void signIn()} title="Sign in to the Evani library (in your browser)">
              {busy === 'signin' || status?.signingIn ? 'Signing in…' : 'Sign in'}
            </button>
          )}
        </span>
        <span className="website-into ellipsis" title="Download and Fork put things into this project’s evani folder">
          Downloads go into: <b>{project.name}</b>
        </span>
        <button className="website-howto" onClick={() => setHowTo(true)} title="What a playground or an asset needs (engines and Code Packs show inside a playground), and the template to send to this project’s orchestrator">
          How to upload
        </button>
        <ContentGrowthConcepts projectId={pid} />
      </div>
      <div className={up && v.loading ? 'browser-loading on' : 'browser-loading'} />
      {confirm && (
        <div className="website-confirm" aria-live="polite">
          <div className="website-confirm-text">
            <strong>{confirmQuestion(confirm)}</strong>
            <span className="small">{confirmDetail(confirm)}</span>
          </div>
          <div className="website-confirm-buttons">
            <button className="primary" onClick={() => void api.evaniSiteAnswer(confirm.id, true)}>
              {ACTION_VERB[confirm.action]}
            </button>
            <button onClick={() => void api.evaniSiteAnswer(confirm.id, false)}>Not now</button>
          </div>
        </div>
      )}
      {note && (
        <div className={note.bad ? 'error-line row' : 'info-line row'}>
          <span>{note.text}</span>
          <span className="spacer" />
          <button className="icon-button small" title="Dismiss" onClick={() => setHiddenNote(note.at)}>
            ×
          </button>
        </div>
      )}
      {error && (
        <div className="error-line row">
          <span>{error}</span>
          <span className="spacer" />
          <button className="icon-button small" title="Dismiss" onClick={() => setError('')}>
            ×
          </button>
        </div>
      )}
      <div className="browser-body">
        <div className="browser-slot website-slot" ref={slot}>
          {!up && (
            <div className="start-screen website-down">
              {v.state === 'down' ? (
                <>
                  <h2>The Evani site isn’t running yet</h2>
                  <p className="muted">
                    {v.canStartLocal
                      ? 'This tab shows the Evani library’s website. For testing, Evani.App can run a local copy of it on this computer.'
                      : `Evani.App can’t reach ${v.site} right now. Try again in a moment.`}
                  </p>
                  {v.startError && <p className="error-line">{v.startError}</p>}
                  <div className="row wrap">
                    {v.canStartLocal && (
                      <button className="primary" disabled={!!busy} onClick={() => void run('start', () => api.evaniSiteStartLocal())}>
                        Start the local test site
                      </button>
                    )}
                    <button disabled={!!busy} onClick={() => void run('retry', () => api.evaniSiteRetry())}>
                      Try again
                    </button>
                  </div>
                </>
              ) : (
                <p className="muted">{v.state === 'starting' ? 'Starting the local test site…' : 'Opening the Evani site…'}</p>
              )}
            </div>
          )}
        </div>
      </div>
      {howTo && <EvaniHowToUpload projectId={pid} projectName={project.name} onClose={() => setHowTo(false)} />}
    </div>
  )
}
