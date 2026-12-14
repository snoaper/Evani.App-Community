// The App Studio tab: design a mobile app in a phone or tablet frame and
// change it by voice or text; the same source ships as an Android build. And
// the review-before-release stage for apps that already exist in the project
// (AppStudioApps.tsx, AppStudioReview.tsx): their live version and the changed
// one side by side, approve, then publish the web version or build Android.
//
//   Apps        existing apps attached to App Studio, and ones found in the project
//   Designs     the project's designs (default <project>/apps/<name>/); New app
//   Studio      the device frame (presets, portrait/landscape, zoom) showing the
//               design's own dev server in a sandboxed frame (no Evani.App
//               access; localhost only), a screen switcher, and a status line
//               ("Applying: make the button green…", then "Done · 4.2 s")
//   Change      what to change (type or dictate; EVANI AI too), Undo / Redo
//   History     every edit, with a small picture; go back to any of them
//   Ship        see AppStudioShip.tsx
// The dev server starts when you open a design here and stops when you leave
// it (or the tab stays hidden for a few minutes, or you switch project).

import { useEffect, useMemo, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import {
  DEFAULT_DEVICE,
  DEVICE_PRESETS,
  STAGE_LABELS,
  deviceViewport,
  devicePreset,
  matchDevice,
  seconds,
  type EditStatus,
  type Orientation,
  type StudioDesign,
  type StudioHistory,
  type StudioList,
  type StudioScreen
} from '../../../shared/appStudio'
import { api, errorText } from '../util'
import DictationButton from './DictationButton'
import AppStudioShip, { type ShipControls } from './AppStudioShip'
import { OPEN_REVIEW_EVENT, clearStudioUi, registerStudioHandler, setStudioUi, takeReviewRequest, type StudioCommand } from '../appStudioStore'
import { AppsSection } from './AppStudioApps'
import AppStudioReview, { type ReviewControls } from './AppStudioReview'
import { matchApp } from '../../../shared/appStudioApps'
import '../appStudio.css'
import Dictate from './Dictate'
import { useImageAttach } from '../useImageAttach'
import { ImageBox, ImagePickButton } from './ImageAttach'
import type { ImageAttachment } from '../../../shared/types'

interface Props {
  project: Project
  visible: boolean
}

const HIDDEN_STOP_MS = 3 * 60_000
type Zoom = 'fit' | 0.5 | 0.75 | 1

function ago(time: number): string {
  const s = Math.max(0, (Date.now() - time) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

const money = (usd?: number) => (usd === undefined ? '' : usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`)

// ---- One design open in the studio ----

interface StudioControls {
  command: (c: StudioCommand) => Promise<string>
}

function Studio(props: {
  project: Project
  design: StudioDesign
  visible: boolean
  designs: string[]
  onBack: () => void
  onDesign: (d: StudioDesign) => void
  controls: React.MutableRefObject<StudioControls | null>
}) {
  const { project, design, visible, onBack, onDesign } = props
  const key = (name: string) => `studio:${project.id}:${design.id}:${name}`
  const [url, setUrl] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState('')
  const [installLines, setInstallLines] = useState<string[]>([])
  const [device, setDevice] = useState(() => localStorage.getItem(key('device')) ?? DEFAULT_DEVICE)
  const [orientation, setOrientation] = useState<Orientation>(() => (localStorage.getItem(key('orientation')) === 'landscape' ? 'landscape' : 'portrait'))
  const [zoom, setZoom] = useState<Zoom>(() => {
    const z = localStorage.getItem(key('zoom'))
    return z === '0.5' || z === '0.75' || z === '1' ? (Number(z) as Zoom) : 'fit'
  })
  const [fit, setFit] = useState(1)
  const [screens, setScreens] = useState<StudioScreen[]>([])
  const [screen, setScreen] = useState<string | null>(() => localStorage.getItem(key('screen')))
  const [status, setStatus] = useState<EditStatus | null>(null)
  const [history, setHistory] = useState<StudioHistory | null>(null)
  const [text, setText] = useState('')
  const [appError, setAppError] = useState('')
  const [side, setSide] = useState<'change' | 'history' | 'ship'>('change')
  const [note, setNote] = useState('')
  const [reload, setReload] = useState(0)
  // For EVANI AI's ship plan: is there a signing key, are Play uploads set up.
  const [shipFacts, setShipFacts] = useState<{ signing: boolean; play: boolean }>({ signing: false, play: false })
  const frame = useRef<HTMLIFrameElement | null>(null)
  const screenEl = useRef<HTMLDivElement | null>(null)
  const stage = useRef<HTMLDivElement | null>(null)
  const box = useRef<HTMLTextAreaElement | null>(null)
  const attach = useImageAttach()
  const ship = useRef<ShipControls | null>(null)
  const latest = useRef({ screens, screen, device, orientation, status })
  latest.current = { screens, screen, device, orientation, status }

  const view = deviceViewport(device, orientation)
  const preset = devicePreset(device)
  const scale = zoom === 'fit' ? fit : zoom
  const origin = useMemo(() => (url ? new URL(url).origin : ''), [url])
  // The frame's address is set once per server (later screens go by message, without reloading).
  const src = useMemo(() => (url ? `${url}${latest.current.screen ? `#/${encodeURIComponent(latest.current.screen)}` : ''}` : ''), [url, reload])
  const editing = status?.phase === 'applying' || status?.phase === 'queued'
  const currentTitle = screens.find((s) => s.id === screen)?.title

  useEffect(() => localStorage.setItem(key('device'), device), [device])
  useEffect(() => localStorage.setItem(key('orientation'), orientation), [orientation])
  useEffect(() => localStorage.setItem(key('zoom'), String(zoom)), [zoom])
  useEffect(() => {
    if (screen) localStorage.setItem(key('screen'), screen)
  }, [screen])

  // ---- The dev server: on while you're here, off when you leave ----
  useEffect(() => {
    if (!visible) {
      const t = setTimeout(() => {
        setUrl(null)
        api.studioClose(project.id, design.id).catch(() => {})
      }, HIDDEN_STOP_MS)
      return () => clearTimeout(t)
    }
    // Not again by itself after it stopped: Try again does that.
    if (url || startError) return
    let live = true
    setStarting(true)
    setStartError('')
    api
      .studioOpen(project.id, design.id)
      .then((r) => {
        if (!live) return
        setUrl(r.url)
        onDesign(r.design)
      })
      .catch((e) => live && setStartError(errorText(e)))
      .finally(() => live && setStarting(false))
    return () => {
      live = false
    }
  }, [visible, url, startError, design.id])

  useEffect(() => () => void api.studioClose(project.id, design.id).catch(() => {}), [design.id])

  useEffect(() => {
    const offInstall = api.onStudioInstall((id, designId, p) => {
      if (id !== project.id || designId !== design.id) return
      setInstallLines((lines) => [...lines, p.line].slice(-6))
    })
    const offServer = api.onStudioServer((id, designId, info) => {
      if (id !== project.id || designId !== design.id || info.running) return
      setUrl(null)
      setStartError(`The preview stopped${info.log.length ? `: ${info.log.slice(-2).join(' ')}` : '.'}`)
    })
    const offEdit = api.onStudioEdit((id, designId, s) => {
      if (id !== project.id || designId !== design.id) return
      setStatus(s)
      if (s.phase === 'done' && s.entryId) captureThumb(s.entryId)
    })
    const offHistory = api.onStudioHistory((id, designId, h) => id === project.id && designId === design.id && setHistory(h))
    api.studioHistory(project.id, design.id).then(setHistory).catch(() => {})
    return () => {
      offInstall()
      offServer()
      offEdit()
      offHistory()
    }
  }, [design.id])

  // ---- Talking to the app in the frame (studio-bridge.js in the design) ----
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow || e.origin !== origin) return
      const m = e.data
      if (!m || m.source !== 'vibedeck-app') return
      if ((m.type === 'screens' || m.type === 'screen') && Array.isArray(m.screens)) {
        setScreens(m.screens.filter((s: any) => typeof s?.id === 'string').map((s: any) => ({ id: String(s.id), title: String(s.title ?? s.id) })).slice(0, 60))
      }
      if (m.type === 'screens' && typeof m.current === 'string') setScreen(m.current)
      if (m.type === 'screen' && typeof m.id === 'string') {
        setScreen(m.id)
        setAppError('')
      }
      if (m.type === 'error' && typeof m.message === 'string') setAppError(m.message.slice(0, 300))
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [origin])

  const go = (id: string) => {
    setScreen(id)
    frame.current?.contentWindow?.postMessage({ source: 'vibedeck-studio', type: 'go', screen: id }, origin)
  }

  // ---- Fit the device to the space ----
  useEffect(() => {
    const el = stage.current
    if (!el) return
    const measure = () => {
      const w = el.clientWidth - 40
      const h = el.clientHeight - 40
      const bezel = 24
      setFit(Math.max(0.2, Math.min(1, w / (view.width + bezel), h / (view.height + bezel))))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [view.width, view.height])

  // ---- A small picture of the preview for the history ----
  const captureThumb = (entryId: string) => {
    setTimeout(async () => {
      const el = screenEl.current
      if (!el || !visible) return
      const r = el.getBoundingClientRect()
      if (r.width < 10 || r.height < 10) return
      try {
        const png = await api.viewerCapture({ x: r.left, y: r.top, width: r.width, height: r.height })
        await api.studioSaveThumb(project.id, design.id, entryId, png)
        setHistory(await api.studioHistory(project.id, design.id))
      } catch {
        // No picture this time.
      }
    }, 900)
  }

  // ---- Edits ----
  const apply = async (request: string, source: 'box' | 'tess' | 'dictation' = 'box', images: ImageAttachment[] = []): Promise<EditStatus> => {
    const s = latest.current
    const current = s.screens.find((x) => x.id === s.screen)
    const r = await api.studioEdit(project.id, design.id, {
      text: request,
      ...(current ? { screen: current } : {}),
      screens: s.screens,
      device: s.device,
      orientation: s.orientation,
      source,
      ...(images.length ? { images } : {})
    })
    setStatus(r)
    return r
  }

  const submit = async () => {
    const t = text.trim()
    if (!t || attach.adding) return
    setNote('')
    try {
      await apply(t, 'box', attach.payload())
      setText('')
      attach.clear()
    } catch (e) {
      setNote(errorText(e))
    }
  }

  const undo = async (): Promise<string> => {
    const r = await api.studioUndo(project.id, design.id)
    setHistory(r.history)
    setStatus(null)
    return r.label ? `Undid “${r.label}”.` : 'There’s nothing to undo.'
  }
  const redo = async (): Promise<string> => {
    const r = await api.studioRedo(project.id, design.id)
    setHistory(r.history)
    setStatus(null)
    return r.label ? `Redid “${r.label}”.` : 'There’s nothing to redo.'
  }
  const act = (fn: () => Promise<string>) => async () => {
    try {
      setNote(await fn())
    } catch (e) {
      setNote(errorText(e))
    }
  }

  // ---- EVANI AI ----
  props.controls.current = {
    command: async (c) => {
      switch (c.kind) {
        case 'device': {
          const id = DEVICE_PRESETS.some((d) => d.id === c.device) ? c.device : matchDevice(c.device)
          if (!id) throw new Error(`There's no device called “${c.device}”.`)
          setDevice(id)
          return `Showing it on a ${devicePreset(id).label}.`
        }
        case 'rotate': {
          const next = c.orientation === 'portrait' || c.orientation === 'landscape' ? c.orientation : latest.current.orientation === 'portrait' ? 'landscape' : 'portrait'
          setOrientation(next)
          return next === 'landscape' ? 'Turned it sideways.' : 'Turned it upright.'
        }
        case 'edit': {
          const r = await apply(c.text, 'tess')
          return r.phase === 'queued' && r.waiting ? 'Queued after the change in progress.' : 'Applying that now.'
        }
        case 'undo':
          return undo()
        case 'redo':
          return redo()
        case 'ship':
          setSide('ship')
          return (await ship.current?.ship(c.build)) ?? 'Opened the Ship panel.'
        case 'publish':
          setSide('ship')
          return (await ship.current?.askUpload(c.track)) ?? 'Opened the Ship panel.'
        default:
          return 'Done.'
      }
    }
  }

  useEffect(() => {
    Promise.all([api.studioSigning(project.id, design.id), api.studioPlay()])
      .then(([k, pl]) => setShipFacts({ signing: k.exists, play: pl.configured }))
      .catch(() => {})
  }, [design.id, side])

  // What EVANI AI is told.
  useEffect(() => {
    setStudioUi({
      open: visible,
      projectId: project.id,
      design: design.id,
      designName: design.name,
      ...(currentTitle ? { screen: currentTitle } : {}),
      device: preset.label,
      orientation,
      stage: design.stage,
      editing,
      designs: props.designs,
      android: design.android,
      signing: shipFacts.signing,
      play: shipFacts.play
    })
  }, [visible, design, currentTitle, preset.label, orientation, editing, props.designs, shipFacts])

  const statusLine = (() => {
    if (!status) return null
    const t = `“${status.text.length > 70 ? `${status.text.slice(0, 69)}…` : status.text}”`
    switch (status.phase) {
      case 'queued':
        return { tone: 'busy', text: `Waiting: ${t}` }
      case 'applying':
        return { tone: 'busy', text: `Applying: ${t}…${status.doing ? ` · ${status.doing}` : ''}${status.waiting ? ` · ${status.waiting} more waiting` : ''}` }
      case 'done':
        return { tone: 'ok', text: `Done · ${seconds(status.ms)}${status.firstChangeMs ? ` (preview updated at ${seconds(status.firstChangeMs)})` : ''} · ${money(status.costUsd)}` }
      case 'nothing':
        return { tone: 'info', text: `Nothing needed changing · ${seconds(status.ms)}` }
      case 'cancelled':
        return { tone: 'info', text: 'Cancelled.' }
      case 'failed':
        return { tone: 'error', text: `Couldn’t do ${t}: ${status.error ?? 'it didn’t work.'}` }
    }
  })()

  return (
    <div className="studio">
      <div className="studio-toolbar">
        <button className="icon-button" onClick={onBack} title="All designs">
          ←
        </button>
        <span className="studio-name ellipsis" title={`${design.rel} · ${design.appId}`}>
          {design.name}
        </span>
        <span className={`pill studio-stage ${design.stage}`} title={STAGE_LABELS[design.stage].detail}>
          {STAGE_LABELS[design.stage].title}
        </span>
        <span className="spacer" />
        <select value={device} onChange={(e) => setDevice(e.target.value)} title="Device">
          {DEVICE_PRESETS.map((d) => (
            <option key={d.id} value={d.id}>
              {d.label}
            </option>
          ))}
        </select>
        <button onClick={() => setOrientation(orientation === 'portrait' ? 'landscape' : 'portrait')} title="Turn the device">
          {orientation === 'portrait' ? '▯ Portrait' : '▭ Landscape'}
        </button>
        <select value={String(zoom)} onChange={(e) => setZoom(e.target.value === 'fit' ? 'fit' : (Number(e.target.value) as Zoom))} title="Zoom">
          <option value="fit">Fit</option>
          <option value="0.5">50%</option>
          <option value="0.75">75%</option>
          <option value="1">100%</option>
        </select>
        <select value={screen ?? ''} onChange={(e) => go(e.target.value)} disabled={!screens.length} title="Screen">
          {!screens.length && <option value="">Screens…</option>}
          {screens.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
        <button className="icon-button" title="Reload the preview" onClick={() => setReload((n) => n + 1)} disabled={!url}>
          ⟳
        </button>
      </div>

      <div className={`studio-status ${statusLine?.tone ?? 'idle'}`}>
        {statusLine ? (
          <>
            <span className="ellipsis" title={status?.text}>
              {statusLine.text}
            </span>
            {editing && (
              <button className="text-button" onClick={() => api.studioCancelEdits(project.id, design.id).catch(() => {})}>
                Cancel
              </button>
            )}
          </>
        ) : (
          <span className="muted">Say or type what to change, e.g. “make the button green” or “add a settings screen”.</span>
        )}
      </div>
      {status?.summary && (status.phase === 'done' || status.phase === 'nothing' || status.phase === 'failed') && <div className="studio-summary muted">{status.summary}</div>}

      <div className="studio-main">
        <div className="studio-stage-area" ref={stage}>
          {url ? (
            <div className="device-wrap" style={{ width: (view.width + 24) * scale, height: (view.height + 24) * scale }}>
              <div className={`device ${preset.kind} ${orientation}`} style={{ width: view.width + 24, height: view.height + 24, transform: `scale(${scale})` }}>
                <div className="device-screen" ref={screenEl} style={{ width: view.width, height: view.height }}>
                  <iframe
                    key={`${url}#${reload}`}
                    ref={frame}
                    src={src}
                    title={`${design.name} preview`}
                    sandbox="allow-scripts allow-same-origin allow-forms"
                    referrerPolicy="no-referrer"
                    onLoad={() => frame.current?.contentWindow?.postMessage({ source: 'vibedeck-studio', type: 'hello' }, origin)}
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="studio-starting">
              {startError ? (
                <>
                  <div className="error-line">{startError}</div>
                  <button onClick={() => setStartError('')}>Try again</button>
                </>
              ) : (
                <>
                  <p className="muted">{starting ? 'Starting the preview…' : visible ? 'Starting the preview…' : 'The preview is paused while the tab is hidden.'}</p>
                  {installLines.length > 0 && <pre className="studio-install">{installLines.join('\n')}</pre>}
                </>
              )}
            </div>
          )}
        </div>

        <div className="studio-side">
          <div className="studio-side-tabs">
            {(['change', 'history', 'ship'] as const).map((t) => (
              <button key={t} className={side === t ? 'tab active' : 'tab'} onClick={() => setSide(t)}>
                {t === 'change' ? 'Change' : t === 'history' ? `History${history?.entries.length ? ` (${history.position})` : ''}` : 'Ship'}
              </button>
            ))}
          </div>

          <div className="studio-side-body" hidden={side !== 'change'}>
            <ImageBox attach={attach} className="studio-change">
              <textarea
                ref={box}
                data-slash=""
                onPaste={attach.onPaste}
                value={text}
                rows={3}
                placeholder="What should change? e.g. make the button green"
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void submit()
                  }
                }}
              />
              <div className="row">
                <DictationButton target={box} projectId={project.id} onChange={setText} className="compact" />
                <ImagePickButton attach={attach} />
                <span className="spacer" />
                <button className="primary" onClick={submit} disabled={!text.trim() || attach.adding}>
                  Change it
                </button>
              </div>
            </ImageBox>
            <div className="row studio-undo">
              <button onClick={act(undo)} disabled={!history?.canUndo || editing} title="Put back how it was before the last change">
                ↶ Undo
              </button>
              <button onClick={act(redo)} disabled={!history?.canRedo || editing} title="Do the undone change again">
                ↷ Redo
              </button>
            </div>
            {note && <div className="info-line">{note}</div>}
            {appError && (
              <div className="error-line">
                The app shows an error: {appError}
                <div className="row end">
                  <button
                    onClick={() => {
                      setAppError('')
                      void apply(`Fix this error the app shows: ${appError}`).catch((e) => setNote(errorText(e)))
                    }}
                  >
                    Ask the agent to fix it
                  </button>
                </div>
              </div>
            )}
            <p className="muted small studio-hint">
              Changes are made by {`Claude (Sonnet 5.5)`} in this design’s folder only, and show in the frame as soon as they’re saved. Each one is a thread in
              Threads. You can also say “Hey Evani, make the title bigger”.
            </p>
          </div>

          <div className="studio-side-body" hidden={side !== 'history'}>
            {!history?.entries.length ? (
              <p className="muted small">No changes yet. Every change is saved here, so you can go back to any of them.</p>
            ) : (
              <div className="studio-history">
                <button
                  className={history.position === 0 ? 'studio-entry current' : 'studio-entry'}
                  onClick={act(async () => {
                    setHistory(await api.studioGoTo(project.id, design.id, null))
                    return 'Back to how it started.'
                  })}
                  disabled={editing}
                >
                  <span className="studio-thumb empty" />
                  <span className="studio-entry-text">The start</span>
                </button>
                {history.entries.map((e, i) => (
                  <button
                    key={e.id}
                    className={`studio-entry${i === history.position - 1 ? ' current' : ''}${i >= history.position ? ' undone' : ''}`}
                    title={`${e.label}\n${e.changed.join(', ')}`}
                    disabled={editing}
                    onClick={act(async () => {
                      setHistory(await api.studioGoTo(project.id, design.id, e.id))
                      return `Back to “${e.label}”.`
                    })}
                  >
                    {e.thumb ? <img className="studio-thumb" src={e.thumb} alt="" /> : <span className="studio-thumb empty" />}
                    <span className="studio-entry-text">
                      <span className="ellipsis">{e.label}</span>
                      <span className="muted small">
                        {ago(e.at)}
                        {e.ms ? ` · ${seconds(e.ms)}` : ''}
                        {e.costUsd ? ` · ${money(e.costUsd)}` : ''}
                        {i >= history.position ? ' · undone' : ''}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="studio-side-body" hidden={side !== 'ship'}>
            <AppStudioShip project={project} design={design} visible={visible && side === 'ship'} onDesign={onDesign} controls={ship} />
          </div>
        </div>
      </div>
    </div>
  )
}

// ---- The designs ----

export default function AppStudioPanel({ project, visible }: Props) {
  const [list, setList] = useState<StudioList | null>(null)
  const [error, setError] = useState('')
  const [openId, setOpenId] = useState<string | null>(() => localStorage.getItem(`studio:${project.id}:open`))
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [installLines, setInstallLines] = useState<string[]>([])
  const [folderEdit, setFolderEdit] = useState<string | null>(null)
  const controls = useRef<StudioControls | null>(null)
  const pendingEdit = useRef<{ designId: string; text: string } | null>(null)
  // An existing app's review (instead of a design) when set.
  const [reviewApp, setReviewApp] = useState<string | null>(() => localStorage.getItem(`studio:${project.id}:review`))
  const reviewControls = useRef<ReviewControls | null>(null)

  useEffect(() => {
    if (reviewApp) localStorage.setItem(`studio:${project.id}:review`, reviewApp)
    else localStorage.removeItem(`studio:${project.id}:review`)
  }, [reviewApp])

  // "Open in App Studio" (a chat card, a ready-to-check card): show that app's review.
  useEffect(() => {
    const take = () => {
      const r = takeReviewRequest(project.id)
      if (!r) return
      void (async () => {
        let appId = r.appId
        if (!appId && r.reviewId) appId = (await api.studioApps(project.id)).find((a) => a.review?.id === r.reviewId)?.id
        if (!appId) return
        setOpenId(null)
        setReviewApp(appId)
      })()
    }
    take()
    const onOpen = (e: Event) => (e as CustomEvent<{ projectId: string }>).detail?.projectId === project.id && take()
    window.addEventListener(OPEN_REVIEW_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_REVIEW_EVENT, onOpen)
  }, [project.id])

  const load = () =>
    api
      .studioList(project.id)
      .then((l) => {
        setList(l)
        setError('')
      })
      .catch((e) => setError(errorText(e)))

  useEffect(() => {
    if (visible) void load()
  }, [visible])

  useEffect(() => {
    if (openId) localStorage.setItem(`studio:${project.id}:open`, openId)
    else localStorage.removeItem(`studio:${project.id}:open`)
  }, [openId])

  useEffect(() => {
    const off = api.onStudioInstall((id, _designId, p) => id === project.id && setInstallLines((lines) => [...lines, p.line].slice(-5)))
    return off
  }, [])

  const open = list?.designs.find((d) => d.id === openId) ?? null
  const designNames = useMemo(() => list?.designs.map((d) => d.name) ?? [], [list])

  // The list view, for EVANI AI.
  useEffect(() => {
    if (!open && !reviewApp) setStudioUi({ open: visible, projectId: project.id, designs: designNames })
  }, [open, visible, designNames, reviewApp])
  useEffect(() => () => clearStudioUi(project.id), [])

  // EVANI AI's commands for this project's studio.
  useEffect(
    () =>
      registerStudioHandler(project.id, async (c) => {
        if (c.kind === 'open-review') {
          const apps = await api.studioApps(project.id)
          let target = c.app ? matchApp(apps, c.app) : (apps.find((a) => a.review && a.state.status === 'pending') ?? (apps.length === 1 ? apps[0] : null))
          if (!target && !apps.length) {
            // Nothing attached yet: the one app the project has, if it's clear which.
            const found = await api.studioSuggestApps(project.id, true)
            const pick = c.app ? found.find((f) => f.name.toLowerCase() === c.app!.toLowerCase() || f.rel === c.app) : found.length === 1 ? found[0] : undefined
            if (pick?.preview) {
              const attached = await api.studioAttachApp(project.id, pick.rel)
              setOpenId(null)
              setReviewApp(attached.id)
              return `Added ${attached.name} to App Studio. Here's its before and after.`
            }
          }
          if (!target) {
            if (!apps.length) return 'There is no app to review here yet. Add one in App Studio.'
            throw new Error(`Which app? ${apps.map((a) => a.name).join(' or ')}.`)
          }
          setOpenId(null)
          setReviewApp(target.id)
          return `Here's the before and after of ${target.name}.`
        }
        if (reviewApp && (c.kind === 'device' || c.kind === 'rotate')) {
          const deadline = Date.now() + 3000
          while (!reviewControls.current && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
          if (reviewControls.current) return reviewControls.current.command(c)
        }
        if (c.kind === 'open-design') {
          setReviewApp(null)
          const l = list ?? (await api.studioList(project.id))
          if (!c.design) {
            if (!l.designs.length) return 'There are no designs yet. Make one with New app.'
            setOpenId(null)
            return 'Here are the designs.'
          }
          const wanted = c.design.toLowerCase().replace(/[^a-z0-9]/g, '')
          const found =
            l.designs.find((d) => d.id === c.design || d.name.toLowerCase() === c.design!.toLowerCase()) ??
            l.designs.find((d) => d.name.toLowerCase().replace(/[^a-z0-9]/g, '').includes(wanted) || d.id.replace(/-/g, '').includes(wanted))
          if (!found) throw new Error(`There's no design called “${c.design}”.`)
          setOpenId(found.id)
          return `Opened ${found.name}.`
        }
        const deadline = Date.now() + 3000
        while (!controls.current && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
        if (!controls.current) throw new Error('Open a design in App Studio first.')
        return controls.current.command(c)
      }),
    [list, reviewApp]
  )

  useEffect(() => {
    if (!open) controls.current = null
  }, [open])

  const create = async () => {
    if (!name.trim()) return
    setBusy(true)
    setError('')
    setInstallLines([])
    try {
      const d = await api.studioCreate(project.id, { name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}) })
      await load()
      if (description.trim()) pendingEdit.current = { designId: d.id, text: `Design the first version of this app: ${description.trim()}. Replace the starter screens with the app's real screens.` }
      setCreating(false)
      setName('')
      setDescription('')
      setOpenId(d.id)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  // A new design with a description: its first version is the first edit, once the studio is open.
  useEffect(() => {
    const p = pendingEdit.current
    if (!p || !open || p.designId !== open.id) return
    const t = setInterval(() => {
      if (!controls.current) return
      clearInterval(t)
      pendingEdit.current = null
      controls.current.command({ kind: 'edit', text: p.text }).catch(() => {})
    }, 300)
    return () => clearInterval(t)
  }, [open?.id])

  if (reviewApp) {
    return (
      <AppStudioReview
        key={reviewApp}
        project={project}
        appId={reviewApp}
        visible={visible}
        controls={reviewControls}
        onBack={() => {
          reviewControls.current = null
          setReviewApp(null)
          void load()
        }}
      />
    )
  }

  if (open) {
    return (
      <Studio
        key={open.id}
        project={project}
        design={open}
        visible={visible}
        designs={designNames}
        controls={controls}
        onBack={() => {
          setOpenId(null)
          void load()
        }}
        onDesign={(d) => setList((l) => (l ? { ...l, designs: l.designs.map((x) => (x.id === d.id ? d : x)) } : l))}
      />
    )
  }

  return (
    <div className="studio-list">
      <AppsSection
        project={project}
        visible={visible}
        onOpen={(appId) => {
          setOpenId(null)
          setReviewApp(appId)
        }}
      />
      <div className="row studio-designs-head">
        <h3 className="studio-title">Designs</h3>
        <span className="spacer" />
        <button className="primary" onClick={() => setCreating(true)} disabled={creating}>
          New app
        </button>
      </div>
      <p className="muted small">
        Design a mobile app in a phone or tablet frame and change it by talking (“make the button green”, “add a settings screen”). The same app is what you
        install on Android when you say “ship it”.
      </p>
      {error && <div className="error-line">{error}</div>}

      {creating && (
        <div className="studio-create">
          <label>
            <span className="small muted">Name</span>
            <Dictate>
              <input value={name} autoFocus maxLength={60} placeholder="e.g. Coffee Timer" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && create()} />
            </Dictate>
          </label>
          <label>
            <span className="small muted">What should it do? (optional: the agent designs the first version from this)</span>
            <Dictate>
              <textarea value={description} rows={3} placeholder="e.g. A timer for brewing coffee, with presets for espresso, pour-over and French press" onChange={(e) => setDescription(e.target.value)} />
            </Dictate>
          </label>
          <div className="row end">
            <button onClick={() => setCreating(false)} disabled={busy}>
              Cancel
            </button>
            <button className="primary" onClick={create} disabled={busy || !name.trim()}>
              {busy ? 'Setting it up…' : 'Create'}
            </button>
          </div>
          {busy && installLines.length > 0 && <pre className="studio-install">{installLines.join('\n')}</pre>}
        </div>
      )}

      {list && !list.designs.length && !creating && <p className="muted studio-empty">No new app designs yet. (Apps that already exist in the project are above.)</p>}
      <div className="studio-cards">
        {list?.designs.map((d) => (
          <button key={d.id} className="studio-card" onClick={() => setOpenId(d.id)} title={`${d.rel}\n${d.appId}`}>
            <span className="studio-card-name">{d.name}</span>
            <span className={`pill studio-stage ${d.stage}`}>{STAGE_LABELS[d.stage].title}</span>
            <span className="muted small">
              {d.rel} · version {d.version}
              {d.createdAt ? ` · made ${ago(d.createdAt)}` : ''}
            </span>
          </button>
        ))}
      </div>

      {list && (
        <div className="studio-folder small muted">
          {folderEdit === null ? (
            <>
              Designs are kept in <code>{list.folder}/</code> in this project.{' '}
              <button className="text-button" onClick={() => setFolderEdit(list.folder)}>
                Change
              </button>
            </>
          ) : (
            <span className="row">
              <Dictate>
                <input value={folderEdit} onChange={(e) => setFolderEdit(e.target.value)} />
              </Dictate>
              <button
                onClick={async () => {
                  try {
                    setList(await api.studioSetFolder(project.id, folderEdit))
                    setFolderEdit(null)
                  } catch (e) {
                    setError(errorText(e))
                  }
                }}
              >
                Save
              </button>
              <button onClick={() => setFolderEdit(null)}>Cancel</button>
            </span>
          )}
        </div>
      )}
    </div>
  )
}
