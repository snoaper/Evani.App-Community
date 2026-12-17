// The Evani Live tab (every project, after Evani.Motion; hideable in Tabs settings): a small,
// low-delay studio that streams a screen, window or game to YouTube Live. Main side:
// src/main/liveStream.ts; shapes and plain words: src/shared/liveStream.ts.
//
// Three tabs (the owner, 2026-12-07): Live Studio (per project: the preview, the controls, the scenes,
// This stream and Readiness, or while live Chat and Health: LiveStudio.tsx), Project Setup (saved for the
// project) and Computer Setup (one for every project on this computer: LiveSetup.tsx). Going live always
// goes through the Review stream step, and ending through a confirm; only the owner's click answers.
// The helpers here (Dynamic screen streaming, the stream size, the screen size, the YouTube sign-in and
// the streaming tool) are used by the setup tabs.

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import type { Project } from '../../../shared/types'
import {
  LATENCY_LABEL,
  LIVE_LATENCIES,
  LIVE_PRIVACIES,
  PRIVACY_HELP,
  PRIVACY_LABEL,
  PRIVACY_NAME,
  PRIVACY_ORDER,
  TAGLINE_MAX,
  TITLE_MAX,
  delayWords,
  phaseWords,
  uptimeWords,
  type LiveConfirm,
  type LiveLatency,
  type LiveLockView,
  type LivePrivacy,
  type LiveResult,
  type LiveScreenSize,
  type LiveSettings,
  type LiveSource,
  type LiveView
} from '../../../shared/liveStream'
import { api, errorText } from '../util'
import { MIC_DEFAULT_ACTION, MIC_MUTE_ACTION, TEST_ACTION, actionForCombo, comboOfKey } from '../../../shared/phoneCam'
import { hiddenCameraIds } from '../../../shared/liveHiddenCameras'
import { presetById } from '../../../shared/liveQuality'
import { startTour } from '../tourStore'
import { watchLinkText } from '../../../shared/liveWatchLink'
import { isLiveStep } from '../../../shared/liveGoLive'
import { isTypingTarget } from '../../../shared/liveDevices'
import { goToProject } from '../askStore'
import LiveSavePower from './LiveSavePower'
import LiveStudio, { EditDetails, EndConfirm, ReviewModal, clockWords, type Act, type Busy, type LiveTab } from './LiveStudio'
import { onDemand } from '../onDemand'
import { introCall } from './LiveIntroVideo'
import '../evaniDev.css'
import '../live.css'
import '../liveStudio.css'

// Setup uses several controls from this panel. Load it after the studio
// has initialized and only when a setup page is actually opened.
const setupPending = () => <p role="status" className="muted padded">Loading setup…</p>
const ProjectSetup = onDemand(async () => ({ default: (await import('./LiveSetup')).ProjectSetup }), setupPending)
const ComputerSetup = onDemand(async () => ({ default: (await import('./LiveSetup')).ComputerSetup }), setupPending)

/** The stream's watch address in the top bar: click opens the computer's default browser (main's shell.openExternal, never the in-app Browser tab); Copy link copies it. */
function LiveWatchLink({ url, onOpen }: { url: string; onOpen: () => void }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const text = watchLinkText(url) ?? url
  const copy = () => {
    navigator.clipboard.writeText(url).then(
      () => {
        setCopied(true)
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setCopied(false), 1500)
      },
      () => {}
    )
  }
  return (
    <span className="live-watch" data-test="live-watch-wrap">
      <button type="button" className="live-watch-link" onClick={onOpen} title={`${url}\nOpens in your web browser`} data-test="live-watch">
        {text}
      </button>
      <button type="button" className="text-button live-watch-copy" onClick={copy} data-test="live-watch-copy">
        {copied ? 'Copied' : 'Copy link'}
      </button>
    </span>
  )
}

let lastTab: LiveTab = 'studio' // the tab on show stays on show as projects are switched

const TABS: { id: LiveTab; label: string; icon: string }[] = [
  { id: 'studio', label: 'Live Studio', icon: '((•))' },
  { id: 'project', label: 'Project Setup', icon: '⚙' },
  { id: 'computer', label: 'Computer Setup', icon: '🖥' }
]

export default function LiveStreamPanel({ project, visible }: { project: Project; visible: boolean }) {
  const pid = project.id
  const [view, setView] = useState<LiveView | null>(null)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [said, setSaid] = useState('')
  const [busy, setBusy] = useState<Busy>({})
  const got = useRef(Date.now()) // when the last view arrived (the uptime counts on from it)
  const [, tick] = useState(0)
  const [tab, setTabState] = useState<LiveTab>(lastTab)
  const setTab = (t: LiveTab) => {
    lastTab = t
    setTabState(t)
  }
  const [review, setReview] = useState(false)
  const [ending, setEnding] = useState(false)
  const [details, setDetails] = useState(false)
  const [previewBreak, setPreviewBreak] = useState(false)
  const [ask, setAsk] = useState<{ what: 'share' | 'mic'; n: number } | undefined>(undefined)
  const [narrow, setNarrow] = useState(false)
  // The sticky bar's own height, handed to the panel as --live-head-h (live.css scroll-padding-top / scroll-margin-top): on a
  // narrow panel the bar wraps to several rows, and a button focused or scrolled to must come out from under it, not
  // stay hidden behind it. Measured from the bar itself (it changes with the panel's width and what the bar shows).
  const headWatch = useRef<ResizeObserver | null>(null)
  const headRef = useCallback((head: HTMLElement | null) => {
    headWatch.current?.disconnect()
    headWatch.current = null
    const panel = head?.parentElement
    if (!head || !panel) return
    const set = () => panel.style.setProperty('--live-head-h', `${Math.ceil(head.getBoundingClientRect().height)}px`)
    set()
    headWatch.current = new ResizeObserver(set)
    headWatch.current.observe(head)
  }, [])
  // Narrow (a half-snapped window, about 700 px): sized by the panel's own width, not the window's.
  const panelWatch = useRef<ResizeObserver | null>(null)
  const panelRef = useCallback((el: HTMLDivElement | null) => {
    panelWatch.current?.disconnect()
    panelWatch.current = null
    if (!el) return
    const set = () => setNarrow(el.clientWidth < 900)
    set()
    panelWatch.current = new ResizeObserver(set)
    panelWatch.current.observe(el)
  }, [])
  useEffect(() => setPreviewBreak(false), [pid])
  // The "How to set up" tour points into the Live Studio.
  useEffect(() => {
    const on = (e: Event) => {
      if (isLiveStep((e as CustomEvent).detail)) setTab('studio')
    }
    window.addEventListener('evani:live-step', on)
    return () => window.removeEventListener('evani:live-step', on)
  }, [])

  useEffect(() => {
    let on = true
    setView(null)
    setLoadError('')
    api.liveView(pid).then(
      (v) => {
        if (!on) return
        got.current = Date.now()
        setView(v)
      },
      (e) => on && setLoadError(errorText(e))
    )
    const off = api.onLiveStreamUpdate((v) => {
      if (v.projectId !== pid) return
      got.current = Date.now()
      setView(v)
    })
    return () => {
      on = false
      off()
    }
  }, [pid])

  // The picker's live thumbnails refresh only while this tab is on screen (main stops them after a
  // minute without a visible tab).
  useEffect(() => {
    let on = true
    void api.liveVisible(pid, visible).catch(() => undefined)
    if (visible)
      api.liveRefresh(pid).then(
        (v) => {
          if (!on) return
          got.current = Date.now()
          setView(v)
        },
        () => undefined
      )
    return () => {
      on = false
      void api.liveVisible(pid, false).catch(() => undefined)
    }
  }, [pid, visible])

  const live = view?.phase === 'live'
  useEffect(() => {
    if (!live || !visible) return
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [live, visible])

  // One action at a time per button; a refusal shows its plain words, success may say a line.
  const act = (key: string, fn: () => Promise<LiveResult | { ok: boolean }>, ok?: string) => {
    if (busy[key]) return
    setBusy((b) => ({ ...b, [key]: true }))
    setError('')
    setSaid('')
    fn()
      .then(
        (r) => {
          if (!r.ok) setError('error' in r && typeof r.error === 'string' ? r.error : 'That didn’t work.')
          else if (ok) setSaid(ok)
          // a step that says what it did (the planner's YouTube steps: "Scheduled on YouTube for …")
          else if ('words' in r && typeof r.words === 'string' && r.words) setSaid(r.words)
        },
        (e) => setError(errorText(e))
      )
      .finally(() => setBusy((b) => ({ ...b, [key]: false })))
  }

  // Hotkeys (set in Computer Setup › Devices): while this tab is on screen, or while this project is live.
  const latest = useRef<{ view: LiveView | null; visible: boolean }>({ view: null, visible })
  latest.current = { view, visible }
  // Scene keys are Windows-wide (main takes them while this tab is open or live); here only when main
  // couldn't (a test copy), so they still work inside the window.
  const hotkeyCount = view ? Object.keys(view.settings.hotkeys).length + (view.scene && !view.scene.keysOn ? view.scene.scenes.filter((x) => x.hotkey).length : 0) : 0
  useEffect(() => {
    if (!hotkeyCount) return
    const onKey = (e: KeyboardEvent) => {
      const { view: v, visible: vis } = latest.current
      if (!v || v.lockedBy || (!vis && v.phase !== 'live')) return
      if (isTypingTarget(document.activeElement as HTMLElement | null)) return // typing: never a shortcut
      const combo = comboOfKey(e)
      const sceneHit = v.scene && !v.scene.keysOn && combo ? v.scene.scenes.find((x) => x.hotkey === combo) : null
      if (sceneHit) {
        e.preventDefault()
        if (sceneHit.id !== v.scene?.sceneId) act('scene', () => api.liveScene(pid, { op: 'pick', id: sceneHit.id }), `Scene: ${sceneHit.name}.`)
        return
      }
      const action = actionForCombo(v.settings.hotkeys, combo)
      if (!action) return
      e.preventDefault()
      if (action.startsWith('cam:')) {
        const id = action.slice(4)
        const spot = v.scene?.layout.camera
        if (hiddenCameraIds(v.camera?.choices ?? [], v.settings.hiddenCameras).has(id)) return // a hidden camera's key does nothing until it is unhidden
        if (!(spot?.on && spot.sourceId === id)) act('camera', () => api.liveSetSource(pid, id), `Hotkey: ${v.camera?.choices.find((c) => c.id === id)?.title ?? 'camera'}.`)
      } else if (action === MIC_MUTE_ACTION) act('set:mic', () => api.liveSetSettings(pid, { mic: !v.settings.mic }), v.settings.mic ? 'Hotkey: microphone off.' : 'Hotkey: microphone on.')
      else if (action === MIC_DEFAULT_ACTION) act('set:mic', () => api.liveSetSettings(pid, { mic: true, micId: null }), 'Hotkey: the default microphone.')
      else if (action.startsWith('mic:')) {
        const id = action.slice(4)
        act('set:mic', () => api.liveSetSettings(pid, { mic: true, micId: id }), `Hotkey: ${v.mics.find((m) => m.id === id)?.name ?? 'microphone'}.`)
      } else if (action === TEST_ACTION) act('camTest', () => api.liveCamTest(pid, 10))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hotkeyCount, pid])

  // While live the camera and microphone keys work from any app (main takes them from Windows); it
  // is told when a text box here has the keyboard, so typing never switches a camera.
  const streamingNow = view?.phase === 'live' || view?.phase === 'starting'
  useEffect(() => {
    if (!streamingNow) return
    let was = false
    const check = () => {
      const now = document.hasFocus() && isTypingTarget(document.activeElement as HTMLElement | null)
      if (now === was) return
      was = now
      void api.liveTyping(now).catch(() => undefined)
    }
    check()
    document.addEventListener('focusin', check)
    document.addEventListener('focusout', check)
    window.addEventListener('focus', check)
    window.addEventListener('blur', check)
    return () => {
      document.removeEventListener('focusin', check)
      document.removeEventListener('focusout', check)
      window.removeEventListener('focus', check)
      window.removeEventListener('blur', check)
      if (was) void api.liveTyping(false).catch(() => undefined)
    }
  }, [streamingNow])

  if (loadError) return <p className="error-line padded">{loadError}</p>
  if (!view) return <p className="muted padded">Loading Evani Live…</p>

  const phase = view.phase
  const streaming = phase === 'live' || phase === 'starting'
  const uptime = live ? view.stats.uptimeS + Math.max(0, Math.floor((Date.now() - got.current) / 1000)) : 0
  // Another project is live (or recording a test video): this project's Live Studio is switched off. It
  // opens no camera, preview or feed, so it can never take the stream's camera away.
  const locked = view.lockedBy ?? null
  const lockLive = !!locked && locked.note.startsWith('Live')
  // a loaded plan (Live Studio › Today's plan) opens on its own scene; otherwise Project Setup's starting scene
  const planId = view.show?.extras.planId
  const planScene = planId ? (view.show?.plans.find((x) => x.id === planId)?.scene ?? null) : null
  const startScene = planScene ?? view.settings.startScene ?? ''
  const status = phase === 'starting' ? { word: 'Connecting', tone: 'connecting' } : live ? { word: `LIVE ${clockWords(uptime)}`, tone: 'live' } : phase === 'stopping' ? { word: 'Ending…', tone: 'connecting' } : phase === 'error' ? { word: 'Stopped', tone: 'offline' } : { word: 'Offline', tone: 'offline' }
  // Review & go live: the starting scene goes on first (Project Setup › Show setup), then the review asks main.
  const openReview = (sceneFor?: string) => {
    const first = sceneFor ?? startScene
    setTab('studio')
    act('review', async () => {
      if (first === 'intro') await introCall({ kind: 'play' }).catch(() => undefined)
      else if (first && view.scene?.scenes.some((x) => x.id === first) && first !== view.scene.sceneId) await api.liveScene(pid, { op: 'pick', id: first }).catch(() => undefined)
      setReview(true)
      return { ok: true }
    })
  }
  const reviewOpen = !locked && (review || view.confirm?.kind === 'goLive')
  const onFix = (what: 'share' | 'mic' | 'youtube') => {
    if (what === 'youtube') return setTab('computer')
    setTab('studio')
    setAsk((a) => ({ what, n: (a?.n ?? 0) + 1 }))
  }

  return (
    <div className={`live-panel live-v3${narrow ? ' ls-narrow' : ''}`} data-test="live-panel" data-phase={phase} data-tab={tab} ref={panelRef}>
      <header className="live-head live-v3-head" data-test="live-head" ref={headRef}>
        <button type="button" className="live-help" onClick={() => startTour('live', true)} title="How to set up: a short tour of this tab" aria-label="How to set up the live stream: a short tour" data-test="live-help" data-tour="live-help">
          <span aria-hidden="true">?</span>
        </button>
        <span className={`live-dot ${phase}`} aria-hidden="true" />
        <h2 className="live-v3-title ellipsis" title={`Evani Live · ${project.name}`} data-test="live-title">
          Evani Live · {project.name}
        </h2>
        <span className={`live-v3-status ${status.tone}`} data-test="live-phase">
          {status.tone === 'live' && <span className="live-v3-status-dot" aria-hidden="true" />}
          {status.word}
        </span>
        {streaming && view.watchUrl && watchLinkText(view.watchUrl) && <LiveWatchLink url={view.watchUrl} onOpen={() => act('watch', () => api.liveOpen(pid, 'watch'))} />}
        {view.protect?.on && (
          <span className="live-protect" data-test="live-protect" title={view.protect.held.length ? `Waiting until the stream ends: ${view.protect.held.join(', ')}` : 'Evani.App’s own heavy work waits while you’re live.'}>
            Stream protected
          </span>
        )}
        <span className="spacer" />
        {/* Reset dynamic display (the owner, 2026-12-08: "Fix itself, and also give me a button"): the side
            panel kept and opened again and the stream showing the part beside it; the stream goes on. */}
        {streaming && view.strip?.resettable && (
          <button
            type="button"
            className={`live-v3-reset${view.strip.missing ? ' warn' : ''}`}
            disabled={!!busy['strip:reset'] || !!view.strip.healing}
            onClick={() => act('strip:reset', () => api.liveStripReset(pid))}
            title="Puts the side panel back, keeps its space beside the stream and makes the stream show the part beside it again. The stream keeps going."
            aria-label="Reset dynamic display"
            data-test="live-strip-reset"
          >
            <span aria-hidden="true">↻</span>
            {view.strip.healing || busy['strip:reset'] ? 'Resetting…' : narrow ? 'Reset display' : 'Reset dynamic display'}
          </button>
        )}
        {streaming || phase === 'stopping' ? (
          <button type="button" className="live-v3-end" disabled={phase === 'stopping' || busy.stop} onClick={() => setEnding(true)} data-test="live-stop">
            <span className="live-v3-end-sq" aria-hidden="true" />
            End stream
          </button>
        ) : (
          <button type="button" className="primary live-v3-go" disabled={!!locked || busy.review} onClick={() => openReview()} data-test="live-head-go" data-tour="live-go">
            <span aria-hidden="true">▶</span> Review &amp; go live
          </button>
        )}
      </header>

      <nav className="live-v3-tabs" role="tablist" aria-label="Evani Live">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={`live-v3-tab${tab === t.id ? ' on' : ''}`} onClick={() => setTab(t.id)} data-test={`live-tab-${t.id}`}>
            <span className="live-v3-tab-ico" aria-hidden="true">
              {t.icon}
            </span>
            <span className="ellipsis">{t.label}</span>
          </button>
        ))}
        {lockLive && locked && (
          <button type="button" className="live-v3-onair" onClick={() => void goToProject(locked.projectId)} title={`Go to ${locked.name}’s stream`} data-test="live-onair-indicator">
            <span className="live-v3-status-dot" aria-hidden="true" />
            <span className="ellipsis">Live · {locked.name}</span>
          </button>
        )}
        {streaming && tab !== 'studio' && (
          <button type="button" className="live-v3-onair" onClick={() => setTab('studio')} title="Back to the stream’s controls" data-test="live-onair-indicator">
            <span className="live-v3-status-dot" aria-hidden="true" />
            <span className="ellipsis">Live · {project.name}</span>
          </button>
        )}
      </nav>

      {view.cameraStale && (
        <p className="live-cam-stale" role="status" data-test="live-cam-stale" title="No new camera picture for a few seconds. Evani.App is asking the camera for a fresh picture; the stream keeps going.">
          <span aria-hidden="true">⚠</span>
          <span className="ellipsis">Camera picture stopped updating. Getting it back…</span>
        </p>
      )}
      {streaming && view.strip?.missing && (
        <p className="live-cam-stale" role="status" data-test="live-strip-missing" title={`${view.strip.missing} The stream keeps going.`}>
          <span aria-hidden="true">⚠</span>
          <span className="ellipsis">
            Dynamic display missing. {view.strip.healing ? 'Putting it back…' : view.strip.problem ? 'Press Reset dynamic display.' : 'Putting it back in a moment…'}
          </span>
        </p>
      )}
      {(view.soundWarnings ?? []).map((w) => (
        <p key={w} className="live-cam-stale" role="status" data-test="live-sound-warning" title={w}>
          <span aria-hidden="true">⚠</span>
          <span className="ellipsis">{w}</span>
        </p>
      ))}
      {view.confirm && view.confirm.kind !== 'goLive' && view.confirm.kind !== 'endStream' && <ConfirmCard confirm={view.confirm} busy={!!busy.answer} onAnswer={(yes) => act('answer', () => api.liveAnswer(pid, view.confirm!.id, yes))} />}
      {error && (
        <p className="error-line live-msg" role="alert" data-test="live-error">
          {error}
        </p>
      )}
      {said && !error && <p className="info-line live-msg">{said}</p>}
      {view.phaseNote && !view.ended && streaming && <p className="muted small live-msg">{view.phaseNote}</p>}

      <div className="live-v3-body" role="tabpanel" data-test={`live-body-${tab}`}>
        {tab === 'studio' &&
          (locked ? (
            <LiveLockedNote lock={locked} />
          ) : (
            <LiveStudio
              view={view}
              pid={pid}
              projectName={project.name}
              visible={visible && tab === 'studio'}
              busy={busy}
              act={act}
              narrow={narrow}
              uptime={uptime}
              previewBreak={previewBreak}
              setPreviewBreak={setPreviewBreak}
              onReview={openReview}
              onEnd={() => setEnding(true)}
              setTab={setTab}
              onEditDetails={() => setDetails(true)}
              ask={ask}
            />
          ))}
        {tab === 'project' && <ProjectSetup view={view} pid={pid} projectName={project.name} visible={visible} busy={busy} act={act} setTab={setTab} />}
        {tab === 'computer' && <ComputerSetup view={view} pid={pid} visible={visible && tab === 'computer'} busy={busy} act={act} savePower={<LiveSavePower />} />}
      </div>

      {reviewOpen && <ReviewModal view={view} pid={pid} act={act} busy={busy} onClose={() => setReview(false)} onFix={onFix} startScene={startScene} />}
      {/* End stream: the tab's own button, or the phone deck's / a script's (asked from main as an endStream
          confirm): the same confirm, and only its End stream click ends the stream */}
      {(ending || view.confirm?.kind === 'endStream') && (
        <EndConfirm
          view={view}
          uptime={uptime}
          onNo={() => {
            setEnding(false)
            if (view.confirm?.kind === 'endStream') act('answer', () => api.liveAnswer(pid, view.confirm!.id, false))
          }}
          onYes={() => {
            setEnding(false)
            if (view.confirm?.kind === 'endStream') act('answer', () => api.liveAnswer(pid, view.confirm!.id, true))
            else act('stop', () => api.liveStop(pid))
          }}
        />
      )}
      {details && <EditDetails view={view} pid={pid} act={act} busy={busy} onClose={() => setDetails(false)} />}
    </div>
  )
}

export function ConfirmCard({ confirm, busy, onAnswer }: { confirm: LiveConfirm; busy: boolean; onAnswer: (yes: boolean) => void }) {
  return (
    <section className="live-confirm" role="alertdialog" aria-labelledby="live-confirm-q" data-test="live-confirm" data-kind={confirm.kind}>
      {confirm.image && <img className="live-confirm-img" src={confirm.image} alt="The thumbnail" />}
      <div className="live-confirm-body">
        <h3 id="live-confirm-q">{confirm.question}</h3>
        {confirm.detail.length > 0 && (
          <ul>
            {confirm.detail.map((d, i) => (
              <li key={i}>{d}</li>
            ))}
          </ul>
        )}
        <div className="row wrap">
          <button className="primary" disabled={busy} onClick={() => onAnswer(true)} data-test="live-confirm-yes">
            {confirm.yes}
          </button>
          <button disabled={busy} onClick={() => onAnswer(false)} data-test="live-confirm-no">
            {confirm.no}
          </button>
        </div>
      </div>
    </section>
  )
}


// "Dynamic screen streaming" (Windows, a screen wider than 16:9: src/main/liveStripCore.ts; stored as
// `strip`, once called "Panels beside the stream"): while live the screen keeps its size, its
// right-hand strip is kept for the chat, the mentions and the stream deck, and only the 16:9 part on
// the left is streamed. The Layout preview shows that part as soon as it is ticked (liveScreenCrop.ts).
export function StripRow({ view, pid, busy, act, quality = true }: { view: LiveView; pid: string; busy: Busy; act: Act; quality?: boolean }) {
  const z = view.strip
  const want = view.settings.strip
  const [name, setName] = useState(want?.name ?? '')
  useEffect(() => setName(want?.name ?? ''), [want?.name])
  if (!z || !want)
    return view.quality && quality ? (
      <div className="live-strip" data-test="live-strip">
        <QualityRow view={view} pid={pid} busy={busy} act={act} />
      </div>
    ) : null
  const set = (patch: Partial<LiveView['settings']['strip']>) => act('set:strip', () => api.liveSetSettings(pid, { strip: { ...want, ...patch } }))
  const streaming = view.phase === 'live' || view.phase === 'starting'
  const size = (s: { width: number; height: number } | null) => (s ? `${s.width} × ${s.height}` : '')
  // the stream's own size (while live: what is really sent), so the strip's screen area isn't taken for it
  const streamSize = /^\d+p\d+$/.test(view.quality?.current ?? '') ? (view.quality?.current ?? '').replace(/^(\d+p)(\d+)$/, '$1 · $2 fps') : ''
  let line: string
  if (!z.possible) line = z.screen ? `This screen (${size(z.screen)}) has no room beside a 16:9 picture, so the panels’ strip isn’t used here.` : 'Pick a screen or window to share to use this.'
  else if (z.held) line = z.words
  else if (!want.on) line = 'Off: going live shares the whole screen, and the screen size option below applies.'
  else line = `When you go live, the right ${z.stripWidth} px of your ${size(z.screen)} screen is kept for your panels: mentions along the top, your stream deck in the corner and the chat down the side. Maximised windows fill the ${size(z.region)} part on the left, which is all the stream shows${streamSize ? `, scaled to the stream’s ${streamSize}` : ''}. Your screen’s size never changes, and the strip comes back when the stream ends.`
  const who = want.name || z.channel || ''
  return (
    <div className="live-strip" data-test="live-strip">
      <div className="live-strip-row">
        <label className="row small live-strip-on">
          <input type="checkbox" checked={want.on} disabled={busy['set:strip'] || !z.possible} onChange={(e) => set({ on: e.target.checked })} data-test="live-strip-on" />
          Dynamic screen streaming
        </label>
        {z.possible && want.on && (
          <label className="live-strip-name small">
            <span className="muted">Mentions of</span>
            <input
              type="text"
              value={name}
              placeholder={z.channel ?? 'your chat name'}
              maxLength={60}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => name.trim() !== want.name && set({ name: name.trim() })}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              data-test="live-strip-name"
            />
          </label>
        )}
      </div>
      {quality && <QualityRow view={view} pid={pid} busy={busy} act={act} />}
      <p className="small muted live-strip-line" title={line}>
        {line}
        {z.possible && want.on && !z.held && who ? ` Messages with “@${who.replace(/^@+/, '')}” show at the top.` : ''}
        {streaming && !z.held && want.on && z.possible ? ' Applies from the next stream.' : ''}
      </p>
      {z.fullscreen && (
        <p className="small live-strip-warn" role="status" data-test="live-strip-fullscreen">
          A full-screen app is running. Full-screen games cover the whole screen, panels included, and ignore the strip. Play in a window (maximised) to keep the panels beside it; the stream still shows only the left part.
        </p>
      )}
      {z.problem && <p className="small live-strip-warn">{z.problem}</p>}
      {(z.held || z.leftover) && (
        <div className="row small">
          <button type="button" className="ghost small" disabled={busy['strip:restore']} onClick={() => act('strip:restore', () => api.liveStripRestore(pid))} data-test="live-strip-restore">
            Restore my screen
          </button>
          <span className="muted">{z.held ? 'Gives the strip back now; the stream goes on, showing your whole screen.' : 'Part of your screen may still be kept from an earlier stream.'}</span>
        </div>
      )}
      {!z.ready && z.possible && want.on && <p className="small muted">This copy of Evani.App doesn’t have the strip program yet; it arrives with the next update.</p>}
    </div>
  )
}

// The stream's size: one YouTube preset (360p30 … 1440p60; the screen is scaled to it) and its bitrate, which
// follows by itself. What this PC or the delay mode can't carry is greyed out, with why. While live a new
// size restarts the stream for a second or two (src/main/liveStream.ts applyQualityNow). Viewer rewind
// (DVR) is chosen here too: YouTube won't change it on a live broadcast, so it is greyed while live.
export function QualityRow({ view, pid, busy, act }: { view: LiveView; pid: string; busy: Busy; act: Act }) {
  const q = view.quality
  if (!q) return null
  const streaming = view.phase === 'live' || view.phase === 'starting'
  const pick = (id: string) => {
    const pr = presetById(id)
    if (pr) act('set:quality', () => api.liveSetSettings(pid, { height: pr.height, fps: pr.fps }))
  }
  const why = [...new Set(q.choices.filter((c) => !c.enabled && c.why).map((c) => c.why as string))]
  return (
    <div className="live-quality" data-test="live-quality">
      <div className="live-quality-row">
        <label className="live-quality-size small">
          <span className="muted">Stream size</span>
          <select value={q.current} disabled={busy['set:quality']} title={q.words} onChange={(e) => pick(e.target.value)} data-test="live-quality-size">
            {q.choices.map((c) => (
              <option key={c.id} value={c.id} disabled={!c.enabled} title={c.why ?? undefined}>
                {c.label}
                {c.enabled ? '' : ' (not available)'}
              </option>
            ))}
          </select>
        </label>
        <label className="row small live-quality-dvr" title={q.dvrWords ?? 'Viewers can pause and rewind the live stream'}>
          <input type="checkbox" checked={q.dvr} disabled={q.dvrLocked || busy['set:dvr']} onChange={(e) => act('set:dvr', () => api.liveSetSettings(pid, { dvr: e.target.checked }))} data-test="live-dvr" />
          Let viewers rewind (DVR)
        </label>
      </div>
      <p className="small muted live-quality-line" data-test="live-quality-line">
        {q.applying ?? q.words}
        {streaming && !q.applying ? ' A new size restarts the stream for a second or two.' : ''}
      </p>
      {q.dvrWords && (
        <p className="small muted live-quality-line" data-test="live-dvr-note">
          {q.dvrWords}
        </p>
      )}
      {why.map((w) => (
        <p key={w} className="small muted live-quality-line" data-test="live-quality-why">
          Greyed out: {w}
        </p>
      ))}
    </div>
  )
}

// "Screen size while live" (Windows only): the shared screen, or the screen the shared window is
// on, switched to the picked size while live and put back when the stream ends (src/main/liveDisplayCore.ts).
// Only the fallback now: shown with the panels' strip off, or on a screen with no room for one.
const RECOMMENDED_SIZE = { width: 2560, height: 1440 }
const sizeText = (s: { width: number; height: number }) => `${s.width} × ${s.height}`
export function ScreenSizeRow({ view, pid, busy, act }: { view: LiveView; pid: string; busy: Busy; act: Act }) {
  const z = view.screenSize
  if (!z) return null
  const want = view.settings.screenSize
  const same = (a: { width: number; height: number }, b: { width: number; height: number }) => a.width === b.width && a.height === b.height
  const offered = z.sizes.some((s) => same(s, want))
  const set = (patch: Partial<LiveScreenSize>) => act('set:screenSize', () => api.liveSetSettings(pid, { screenSize: { ...want, ...patch } }))
  const streaming = view.phase === 'live' || view.phase === 'starting'
  const now = z.current ? ` (now ${sizeText(z.current)}${z.current.hz > 1 ? `, ${z.current.hz} Hz` : ''})` : ''
  let line: string
  if (!z.monitor) line = 'Pick a screen or window to share to use this.'
  else if (z.changed) line = `${z.monitor} is at ${sizeText(want)} while you’re live; it goes back when the stream ends.`
  else if (want.on && z.sizes.length && !offered) line = `${z.monitor} doesn’t offer ${sizeText(want)}, so it stays as it is. Pick another size.`
  else {
    const which = z.viaWindow ? `${z.monitor}, the screen the shared window is on` : z.monitor
    line = `${want.on ? 'Switches' : 'When ticked, switches'} ${which}${now} when you go live. Its own size comes back when the stream ends.${streaming && want.on ? ' Applies from the next stream.' : ''}`
  }
  return (
    <div className="live-screensize" data-test="live-screensize">
      <div className="live-screensize-row">
        <label className="live-screensize-pick">
          <span className="small muted">Screen size while live</span>
          <select
            value={sizeText(want)}
            disabled={busy['set:screenSize']}
            onChange={(e) => {
              const [w, h] = e.target.value.split(' × ').map(Number)
              if (w > 0 && h > 0) set({ on: true, width: w, height: h })
            }}
            data-test="live-screensize-pick"
          >
            {!offered && <option value={sizeText(want)}>{sizeText(want)}{z.sizes.length ? ' (not offered by this screen)' : ''}</option>}
            {z.sizes.map((s) => (
              <option key={sizeText(s)} value={sizeText(s)}>
                {sizeText(s)}
                {same(s, RECOMMENDED_SIZE) ? ' (16:9, recommended)' : ''}
                {z.current && same(s, z.current) ? ' (now)' : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="row small live-screensize-on">
          <input type="checkbox" checked={want.on} disabled={busy['set:screenSize']} onChange={(e) => set({ on: e.target.checked })} data-test="live-screensize-on" />
          Switch to it when I go live
        </label>
      </div>
      <p className="small muted">{line}</p>
    </div>
  )
}

// Quick connect: the owner pastes a Google API key; main checks it with YouTube and keeps it
// encrypted (src/main/youtubeApiKeyCore.ts). The box is emptied as soon as the key is sent, and only a
// masked hint ever comes back. "How to get your key" puts a fixed guide in the project's chat (no AI).
function YouTubeKey({ view, pid }: { view: LiveView; pid: string }) {
  const y = view.youtube
  const [key, setKey] = useState('')
  const [replacing, setReplacing] = useState(false)
  const [problem, setProblem] = useState('')
  const [enable, setEnable] = useState(false)
  const [said, setSaid] = useState('')
  const [checking, setChecking] = useState(false)
  const [guideBusy, setGuideBusy] = useState(false)
  const busy = checking || y.keyBusy
  const showForm = !y.apiKey || replacing

  const connect = (e: FormEvent) => {
    e.preventDefault()
    const sent = key
    if (!sent.trim() || busy) return
    setKey('') // never kept in the window once sent
    setProblem('')
    setEnable(false)
    setSaid('')
    setChecking(true)
    api
      .liveApiKeyConnect(sent)
      .then(
        (r) => {
          if (r.ok) {
            setReplacing(false)
            setSaid('Connected. Google accepted the key.')
          } else {
            setProblem(r.error)
            setEnable(!!r.enable)
          }
        },
        (err) => setProblem(errorText(err))
      )
      .finally(() => setChecking(false))
  }
  const remove = () => {
    setProblem('')
    setSaid('')
    api.liveApiKeyRemove().then(
      (r) => (r.ok ? setReplacing(false) : setProblem(r.error)),
      (err) => setProblem(errorText(err))
    )
  }
  const guide = () => {
    if (guideBusy) return
    setGuideBusy(true)
    setProblem('')
    setSaid('')
    api
      .liveApiKeyGuide(pid)
      .then(
        (r) => (r.ok ? setSaid('The step-by-step guide is in this project’s chat.') : setProblem(r.error)),
        (err) => setProblem(errorText(err))
      )
      .finally(() => setGuideBusy(false))
  }
  const guideButton = (
    <button type="button" onClick={guide} disabled={guideBusy} title="Puts a step-by-step guide in this project’s chat (no AI is used)">
      How to get your key
    </button>
  )

  return (
    <div className="live-key" data-test="live-yt-key">
      <h5 className="live-yt-sub">Quick connect: paste your Google API key</h5>
      {y.apiKey && !replacing ? (
        <>
          <div className="live-key-row">
            <span className="live-key-hint" title={`Saved key: ${y.apiKey}`} data-test="live-yt-key-hint">
              {y.apiKey}
            </span>
            <button type="button" onClick={() => setReplacing(true)}>
              Replace
            </button>
            <button type="button" onClick={remove}>
              Remove
            </button>
            {guideButton}
          </div>
          {y.keyStatus && <p className="small" data-test="live-yt-key-status">{y.keyStatus}</p>}
        </>
      ) : null}
      {showForm && (
        <form className="live-key-row" onSubmit={connect}>
          <input
            type="password"
            className="live-key-input"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="AIza…"
            aria-label="Google API key"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            data-test="live-yt-key-input"
          />
          <button type="submit" className="primary" disabled={busy || !key.trim()}>
            {busy ? 'Checking…' : 'Check & connect'}
          </button>
          {replacing ? (
            <button type="button" onClick={() => setReplacing(false)} disabled={busy}>
              Cancel
            </button>
          ) : (
            guideButton
          )}
        </form>
      )}
      {!y.apiKey && <p className="muted small">Reads the live chat and viewer counts. Checked with YouTube before it’s kept, then stored encrypted on this computer for Evani.App only.</p>}
      {problem && (
        <p className="error-line small" role="alert" data-test="live-yt-key-error">
          {problem}{' '}
          {enable && (
            <button type="button" className="live-key-enable" onClick={() => void api.liveOpen(pid, 'enableApi').catch(() => undefined)}>
              Turn it on
            </button>
          )}
        </p>
      )}
      {said && <p className="muted small">{said}</p>}
    </div>
  )
}

// Computer Setup › YouTube connections: the quick-connect key and the Google sign-in (from the old Details).
export function YouTubeConnect({ view, pid, busy, act }: { view: LiveView; pid: string; busy: Busy; act: Act }) {
  const y = view.youtube
  const live = view.phase === 'live' || view.phase === 'starting'
  return (
      <div className="live-block" data-test="live-youtube">
        <h4>YouTube</h4>
        <YouTubeKey view={view} pid={pid} />
        <h5 className="live-yt-sub">To go live, sign in with Google</h5>
        {y.signedIn && y.expired ? (
          <p className="error-line small" role="alert" data-test="live-yt-expired">
            The sign-in{y.channel ? ` to ${y.channel}` : ''} has run out. Sign in again to go live.
          </p>
        ) : y.signedIn ? (
          <p className="small">Signed in{y.channel ? ` to ${y.channel}` : ''}.</p>
        ) : (
          <>
            {!y.hasClient && (
              <ol className="live-steps small">
                <li>In Google Cloud, make a project and turn on “YouTube Data API v3”.</li>
                <li>Make an OAuth client of type “Desktop app”, and add yourself as a test user on its consent screen.</li>
                <li>Download the client’s key file (JSON) and pick it here.</li>
              </ol>
            )}
            <p className="muted small">You sign in on Google’s own page in your browser; Evani.App never sees your password. The sign-in and the stream key stay encrypted on this computer for Evani.App only; no project or agent can be given them.</p>
          </>
        )}
        <div className="row wrap">
          {!y.signedIn && (
            <button onClick={() => act('setup', () => api.liveOpen(pid, 'setup'))} disabled={busy.setup}>
              Open Google Cloud
            </button>
          )}
          {!y.signedIn && (
            <button onClick={() => act('client', () => api.livePickClient())} disabled={busy.client || y.busy}>
              {y.hasClient ? 'Pick another key file…' : 'Pick the key file…'}
            </button>
          )}
          {y.hasClient && (!y.signedIn || y.expired) && (
            <button className="primary" data-test="live-yt-signin" onClick={() => act('signIn', () => api.liveSignIn())} disabled={busy.signIn || y.busy}>
              {y.expired ? 'Sign in again' : 'Sign in'}
            </button>
          )}
          {y.signedIn && (
            <button onClick={() => act('signOut', () => api.liveSignOut())} disabled={busy.signOut || y.busy || live}>
              Sign out
            </button>
          )}
        </div>
        {y.note && <p className="muted small">{y.note}</p>}
      </div>

  )
}

// Computer Setup › the streaming tool and the local delay check (from the old Details).
export function ToolCard({ view, pid, busy, act }: { view: LiveView; pid: string; busy: Busy; act: Act }) {
  const t = view.tool
  const live = view.phase === 'live' || view.phase === 'starting'
  return (
    <>
      <div className="live-block" data-test="live-tool">
        <h4>Streaming tool</h4>
        <p className="small">{t.note}</p>
        {t.state === 'downloading' && <progress className="live-progress" value={t.progress ?? 0} max={1} />}
        <div className="row wrap">
          {(t.state === 'missing' || t.state === 'error') && (
            <button className="primary" disabled={busy.download} onClick={() => act('download', () => api.liveDownloadTool())}>
              Download it
            </button>
          )}
          <button disabled={busy.check || t.state === 'downloading' || t.state === 'checking'} onClick={() => act('check', () => api.liveCheckTool())}>
            Check again
          </button>
        </div>
        <p className="muted small">FFmpeg, the LGPL build from BtbN’s FFmpeg-Builds, checked before use and kept in Evani.App’s own folder.</p>
      </div>

      <div className="live-block" data-test="live-delay">
        <h4>Delay</h4>
        <p className="small">
          Last local check: <b>{delayWords(view.stats.delayMs)}</b>
          {view.stats.encoder ? ` · encoder: ${view.stats.encoder}` : ''}
        </p>
        <p className="muted small">A short test on this computer only (nothing goes online): a clock goes into the encoder and is read back out. YouTube adds its own delay on top (see Delay above).</p>
        <button disabled={busy.delay || live || t.state !== 'ready'} onClick={() => act('delay', () => api.liveCheckDelay(pid))}>
          {busy.delay ? 'Measuring…' : 'Measure delay'}
        </button>
      </div>

    </>
  )
}

// Another project holds the cameras (it is live, or recording a test video): this tab is blank but
// for where the stream is, and a button to go there (the owner's rule: one live project at a time).
function LiveLockedNote({ lock }: { lock: LiveLockView }) {
  const name = lock.name || 'another project'
  const live = lock.note.startsWith('Live')
  return (
    <div className="live-locked" data-test="live-locked" data-holder={lock.projectId}>
      <div className="live-locked-card" role="status">
        <span className="live-locked-dot" aria-hidden="true" />
        <h3 className="live-locked-title ellipsis" title={lock.note}>
          {lock.note}
        </h3>
        <p className="muted live-locked-words">
          {live ? `You’re live with ${name} right now. ` : `${name} is recording a test video. `}
          Only one project’s Evani.live tab can use the camera at a time, so this one is switched off until {live ? 'the stream ends' : 'it has finished'}.
        </p>
        <button type="button" className="primary live-locked-go" onClick={() => void goToProject(lock.projectId)} title={`Open ${name}`} data-test="live-locked-go">
          <span className="ellipsis">Go to {name}</span>
        </button>
      </div>
    </div>
  )
}
