// An existing app's review in App Studio (src/shared/appStudioApps.ts): its
// "before" (the live site, or a git ref) and its "after" (your working copy)
// side by side in two phone or tablet frames, or one frame you flip; then
//
//   What changed  the changes in plain words, grouped by screen, counted from
//                 the "before", and the threads that made them
//   Review        Approve / Request changes / Reject, with a comment and a
//                 marked-up screenshot of both frames; changes go to the
//                 orchestrator. A decision is for this version only: new
//                 changes make it "waiting for review" again
//   Ship          per target (web, Android): the project's own command, shown
//                 as a plan, confirmed twice, its output streamed. Off until
//                 this version is approved (or you confirm shipping anyway)
//   Settings      how the preview starts, the live site, what ships where
//
// The frames are web views of their own (src/main/appStudioPanes.ts) drawn
// over the placeholders here, hidden whenever something of Evani.App's covers
// them (a dialog, the mark-up window) or the tab isn't showing.
//
// What's compared is picked in the toolbar: the app's screens and devices
// from its preview settings (src/shared/previewManifest.ts; remembered per
// project and app), including, for an Android app, "Android phone (emulator)":
// the released build and a debug build of your working copy on two phones
// (PhoneScreen.tsx, src/main/appStudioAndroid.ts) instead of web views.

import { useEffect, useMemo, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import { DEFAULT_DEVICE, DEVICE_PRESETS, deviceViewport, devicePreset, matchDevice, type Orientation } from '../../../shared/appStudio'
import {
  FRAMEWORK_LABELS,
  STATUS_LABELS,
  TARGET_LABELS,
  hostOf,
  type AppReview,
  type AppShipPlan,
  type AppShipView,
  type BeforeOptions,
  type PaneSide,
  type PaneState,
  type ReleaseTarget,
  type ReviewChanges,
  type ReviewRun,
  type StudioApp,
  type StudioAppView
} from '../../../shared/appStudioApps'
import { ANDROID_DEVICE_ID, ANDROID_DEVICE_LABEL, PHONE_VIEWPORT, type PhoneSide, type PhoneState } from '../../../shared/androidPreview'
import { START_PAGE, isLocalUrl, panePrepFor, pickComparison, prepSteps, screenUrl, type Comparisons } from '../../../shared/previewManifest'
import { api, errorText } from '../util'
import { pageChangeCount, watchPageChanges } from '../viewSlot'
import Annotator from '../viewer/Annotator'
import { setStudioUi, type StudioCommand } from '../appStudioStore'
import { connectPhoneStream, disconnectPhoneStream, sendToPhones } from '../phoneStream'
import { AppSettings, previewWords } from './AppStudioApps'
import PhoneScreen from './PhoneScreen'
import '../appStudio.css'
import Dictate from './Dictate'
import { useImageAttach } from '../useImageAttach'
import { ImageBox, ImagePickButton } from './ImageAttach'

const HIDDEN_STOP_MS = 3 * 60_000
const SIDES: PaneSide[] = ['before', 'after']
type Zoom = 'fit' | 0.5 | 0.75 | 1
type SideTab = 'changes' | 'review' | 'ship' | 'settings'

// Evani.App's own overlays that may sit over the frames (as the Browser tab).
const OVERLAYS = '.modal-backdrop, .lightbox, .tess, .update-notice, .viewer-panel.expanded'
const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

function isCovered(el: HTMLElement, r: DOMRect): boolean {
  for (const o of document.querySelectorAll(OVERLAYS)) {
    const b = o.getBoundingClientRect()
    if (b.width && b.height && overlaps(b, r)) return true
  }
  for (const fx of [0.02, 0.5, 0.98]) {
    for (const fy of [0.02, 0.5, 0.98]) {
      const top = document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy)
      if (top && top !== el && !el.contains(top)) return true
    }
  }
  return false
}

function ago(time: number): string {
  const s = Math.max(0, (Date.now() - time) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

const pathOf = (url: string) => {
  try {
    const u = new URL(url)
    return `${u.pathname}${u.search}${u.hash}`
  } catch {
    return url
  }
}

// Both frames' pictures in one, labelled (PNG, base64).
async function compose(shots: { label: string; png: string }[]): Promise<string | null> {
  const images = await Promise.all(
    shots
      .filter((s) => s.png)
      .map(
        (s) =>
          new Promise<{ label: string; img: HTMLImageElement } | null>((resolve) => {
            const img = new Image()
            img.onload = () => resolve({ label: s.label, img })
            img.onerror = () => resolve(null)
            img.src = `data:image/png;base64,${s.png}`
          })
      )
  )
  const ok = images.filter((x): x is { label: string; img: HTMLImageElement } => !!x)
  if (!ok.length) return null
  const gap = 16
  const bar = 30
  const width = ok.reduce((n, x) => n + x.img.naturalWidth, 0) + gap * (ok.length + 1)
  const height = Math.max(...ok.map((x) => x.img.naturalHeight)) + bar + gap
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#1b1b1b'
  ctx.fillRect(0, 0, width, height)
  let x = gap
  for (const { label, img } of ok) {
    ctx.fillStyle = '#e8e8e8'
    ctx.font = '600 15px system-ui, sans-serif'
    ctx.textBaseline = 'middle'
    ctx.fillText(label, x, bar / 2 + 2)
    ctx.drawImage(img, x, bar)
    x += img.naturalWidth + gap
  }
  return canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '')
}

export interface ReviewControls {
  command: (c: StudioCommand) => Promise<string>
}

interface Props {
  project: Project
  appId: string
  visible: boolean
  onBack: () => void
  controls: React.MutableRefObject<ReviewControls | null>
}

export default function AppStudioReview({ project, appId, visible, onBack, controls }: Props) {
  const key = (name: string) => `studio:${project.id}:app:${appId}:${name}`
  const [app, setApp] = useState<StudioAppView | null>(null)
  const [review, setReview] = useState<AppReview | null>(null)
  const [run, setRun] = useState<ReviewRun | null>(null)
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState('')
  const [lines, setLines] = useState<Record<PaneSide, string[]>>({ before: [], after: [] })
  const [panes, setPanes] = useState<Record<PaneSide, PaneState | null>>({ before: null, after: null })
  const [reload, setReload] = useState<Record<PaneSide, number>>({ before: 0, after: 0 })
  const [device, setDevice] = useState(() => localStorage.getItem(key('device')) ?? DEFAULT_DEVICE)
  const [orientation, setOrientation] = useState<Orientation>(() => (localStorage.getItem(key('orientation')) === 'landscape' ? 'landscape' : 'portrait'))
  const [zoom, setZoom] = useState<Zoom>(() => {
    const z = localStorage.getItem(key('zoom'))
    return z === '0.5' || z === '0.75' || z === '1' ? (Number(z) as Zoom) : 'fit'
  })
  const [layout, setLayout] = useState<'side' | 'flip'>(() => (localStorage.getItem(key('layout')) === 'flip' ? 'flip' : 'side'))
  const [shown, setShown] = useState<PaneSide>('after')
  const [sync, setSync] = useState(() => localStorage.getItem(key('sync')) !== 'off')
  const [fit, setFit] = useState(0.5)
  const [tab, setTab] = useState<SideTab>('changes')
  const [options, setOptions] = useState<BeforeOptions>({})
  const [otherRef, setOtherRef] = useState<string | null>(null)
  const [error, setError] = useState('')
  // What's compared: the app's screens and devices (its preview settings), the chosen screen.
  const [comparisons, setComparisons] = useState<Comparisons | null>(null)
  const [screen, setScreen] = useState(() => localStorage.getItem(key('screen')) ?? '')
  const [phones, setPhones] = useState<Record<PaneSide, PhoneState | null>>({ before: null, after: null })
  const phoneCanvases = useRef<Record<PaneSide, HTMLCanvasElement | null>>({ before: null, after: null })
  const stage = useRef<HTMLDivElement | null>(null)
  const slots = { before: useRef<HTMLDivElement | null>(null), after: useRef<HTMLDivElement | null>(null) }
  const latest = useRef({ device, orientation })
  latest.current = { device, orientation }

  const emulator = device === ANDROID_DEVICE_ID
  const view = emulator ? PHONE_VIEWPORT : deviceViewport(device, orientation)
  const preset = emulator ? { label: ANDROID_DEVICE_LABEL, kind: 'phone' as const } : devicePreset(device)
  const shape = emulator ? 'portrait' : orientation
  const scale = zoom === 'fit' ? fit : zoom
  const sides = layout === 'flip' ? [shown] : SIDES
  const screenObj = comparisons?.screens.find((s) => s.name === screen) ?? comparisons?.screens[0] ?? null
  const screenName = screenObj?.name ?? START_PAGE

  // Each web frame's address: the chosen screen on the preview (only its page on a live site).
  const frameUrl = (side: PaneSide): string | null => {
    const base = run?.[side].url
    if (!base) return null
    if (!comparisons?.found || comparisons.error || !screenObj) return base
    return isLocalUrl(base) ? screenUrl(base, screenObj) : screenUrl(base, { path: screenObj.path, query: {} })
  }
  const framePrep = (side: PaneSide) => {
    const url = frameUrl(side)
    return url && comparisons && screenObj ? panePrepFor(comparisons, screenObj, url) : null
  }

  // The device and screen are remembered only when you choose them: the app's own
  // first choice (the phones, for an Android app) isn't saved as yours.
  const chooseDevice = (id: string) => {
    setDevice(id)
    localStorage.setItem(key('device'), id)
  }
  const chooseScreen = (name: string) => {
    setScreen(name)
    localStorage.setItem(key('screen'), name)
  }
  useEffect(() => localStorage.setItem(key('orientation'), orientation), [orientation])
  useEffect(() => localStorage.setItem(key('zoom'), String(zoom)), [zoom])
  useEffect(() => localStorage.setItem(key('layout'), layout), [layout])
  useEffect(() => {
    localStorage.setItem(key('sync'), sync ? 'on' : 'off')
    void api.studioPaneSync(project.id, sync).catch(() => {})
  }, [sync])

  // ---- The app and its review ----
  const loadApp = async () => {
    const list = await api.studioApps(project.id)
    const found = list.find((a) => a.id === appId) ?? null
    setApp(found)
    return found
  }

  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        const found = await loadApp()
        if (!found) throw new Error('That app isn’t in App Studio any more.')
        const c = await api.studioComparisons(project.id, appId).catch(() => null)
        if (!live) return
        if (c) {
          // The remembered side-by-side if it's still one of the app's; else its first (the phones, for an Android app).
          const pick = pickComparison(c, { screen: localStorage.getItem(key('screen')), device: localStorage.getItem(key('device')) })
          setComparisons(c)
          setScreen(pick.screen)
          setDevice(pick.device)
        }
        const r = await api.studioOpenReview(project.id, appId)
        if (!live) return
        setReview(r)
        setOptions(await api.studioBeforeOptions(project.id, appId).catch(() => ({})))
      } catch (e) {
        if (live) setError(errorText(e))
      }
    })()
    return () => {
      live = false
    }
  }, [appId])

  useEffect(
    () =>
      api.onStudioAppsChanged((id) => {
        if (id !== project.id) return
        void loadApp().then((a) => {
          if (a?.review && a.review.id !== review?.id) {
            setReview(a.review)
            setRun(null)
          } else if (a?.review && review && a.review.updatedAt !== review.updatedAt) {
            const changedSource = JSON.stringify(a.review.before) !== JSON.stringify(review.before) || JSON.stringify(a.review.after) !== JSON.stringify(review.after)
            setReview(a.review)
            if (changedSource) setRun(null)
          }
        })
      }),
    [review?.id, review?.updatedAt]
  )

  // ---- The previews: on while you're here, off a while after you leave ----
  useEffect(() => {
    if (!review || emulator) return
    if (!visible) {
      const t = setTimeout(() => {
        setRun(null)
        void api.studioStopReview(project.id, review.id).catch(() => {})
      }, HIDDEN_STOP_MS)
      return () => clearTimeout(t)
    }
    if (run || startError) return
    let live = true
    setStarting(true)
    setLines({ before: [], after: [] })
    api
      .studioStartReview(project.id, review.id)
      .then((r) => live && setRun(r))
      .catch((e) => live && setStartError(errorText(e)))
      .finally(() => live && setStarting(false))
    return () => {
      live = false
    }
  }, [visible, review?.id, review?.updatedAt, run, startError, emulator])

  // ---- Or the two phones: on while you're here, off a while after you leave or when you switch away ----
  useEffect(() => {
    if (!review || !emulator) return
    if (!visible) {
      const t = setTimeout(() => {
        setPhones({ before: null, after: null })
        void api.studioPhoneStop(project.id).catch(() => {})
      }, HIDDEN_STOP_MS)
      return () => clearTimeout(t)
    }
    let live = true
    api
      .studioPhoneStart(project.id, review.id, { screen: screenName })
      .then((s) => live && setPhones(s))
      .catch((e) => live && setError(errorText(e)))
    connectPhoneStream(project.id)
    return () => {
      live = false
    }
  }, [visible, emulator, review?.id])
  useEffect(() => {
    if (!review || !emulator) return
    const id = project.id
    return () => {
      setPhones({ before: null, after: null })
      disconnectPhoneStream(id)
      void api.studioPhoneStop(id).catch(() => {})
    }
  }, [emulator, review?.id])
  // Another screen: both phones go there (they stay on).
  const firstScreen = useRef(true)
  useEffect(() => {
    if (firstScreen.current) {
      firstScreen.current = false
      return
    }
    if (emulator && review) void api.studioPhoneScreen(project.id, screenName).catch(() => {})
  }, [screenName])
  useEffect(() => api.onStudioPhone((id, side, state) => id === project.id && setPhones((p) => ({ ...p, [side]: state }))), [])

  // Leaving the review (back to the list): its previews stop and the frames close.
  useEffect(
    () => () => {
      void api.studioPaneClose(project.id).catch(() => {})
    },
    []
  )
  useEffect(() => {
    const id = review?.id
    return () => {
      if (id) void api.studioStopReview(project.id, id).catch(() => {})
    }
  }, [review?.id])

  useEffect(() => {
    const offProgress = api.onStudioReviewProgress((id, reviewId, p) => {
      if (id !== project.id || reviewId !== review?.id) return
      setLines((l) => ({ ...l, [p.side]: [...l[p.side], p.line].slice(-5) }))
    })
    const offServer = api.onStudioReviewServer((id, reviewId, side, info) => {
      if (id !== project.id || reviewId !== review?.id || info.running) return
      setRun(null)
      setStartError(`The ${side} preview stopped${info.log.length ? `: ${info.log.slice(-2).join(' ')}` : '.'}`)
    })
    const offPane = api.onStudioPane((id, side, state) => id === project.id && setPanes((p) => ({ ...p, [side]: state })))
    return () => {
      offProgress()
      offServer()
      offPane()
    }
  }, [review?.id])

  // ---- Fit both devices to the space ----
  useEffect(() => {
    const el = stage.current
    if (!el) return
    const measure = () => {
      const count = layout === 'flip' ? 1 : 2
      const bezel = 24
      const w = (el.clientWidth - 24 * (count + 1)) / count
      const h = el.clientHeight - 24 - 38 // the frame's header
      setFit(Math.max(0.25, Math.min(1, (w - bezel) / view.width, (h - bezel) / view.height)))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [view.width, view.height, layout])

  // ---- Keep each page over its frame (every frame; covered checks a few times a second) ----
  // The phones aren't web views: no address, so the views stay hidden.
  const paneTargets = { before: emulator ? null : frameUrl('before'), after: emulator ? null : frameUrl('after') }
  const panePreps = { before: emulator ? null : framePrep('before'), after: emulator ? null : framePrep('after') }
  const paneInputs = useRef({ urls: paneTargets, preps: panePreps, scale, view, kind: preset.kind, reload, sides, visible })
  paneInputs.current = { urls: paneTargets, preps: panePreps, scale, view, kind: preset.kind, reload, sides, visible }
  // Every frame while the tab shows; while it's hidden the views stay hidden
  // (no rect), so only a change in what's shown (a render) can change what's
  // sent, and the loop doesn't run.
  const paneSync = useRef({ projectId: project.id, last: { before: '', after: '' } as Record<PaneSide, string>, covered: { before: false, after: false } as Record<PaneSide, boolean> })
  const syncPanes = (check: boolean) => {
    const { projectId, last, covered } = paneSync.current
    const s = paneInputs.current
    for (const side of SIDES) {
      const url = s.urls[side]
      const el = slots[side].current
      let rect: { x: number; y: number; width: number; height: number } | null = null
      if (url && s.visible && s.sides.includes(side) && el && document.visibilityState === 'visible') {
        const r = el.getBoundingClientRect()
        if (r.width >= 2 && r.height >= 2) {
          if (check) covered[side] = isCovered(el, r)
          if (!covered[side]) rect = { x: r.left, y: r.top, width: r.width, height: r.height }
        }
      }
      const input = { url, reload: s.reload[side], rect, scale: s.scale, device: { width: s.view.width, height: s.view.height, kind: s.kind }, prep: s.preps[side] }
      const k = JSON.stringify({ ...input, rect: rect && [rect.x, rect.y, rect.width, rect.height].map((n) => n.toFixed(1)) })
      if (k !== last[side]) {
        last[side] = k
        void api.studioPaneSet(projectId, side, input).catch(() => {})
      }
    }
  }
  const syncPanesNow = useRef(syncPanes)
  syncPanesNow.current = syncPanes
  useEffect(() => {
    if (!visible) return
    let raf = 0
    let frame = 0
    let seen = pageChangeCount()
    const stopWatching = watchPageChanges() // the window's content changing (shared, viewSlot.ts)
    const tick = () => {
      if (seen !== pageChangeCount()) {
        seen = pageChangeCount()
        frame = 0 // something changed: check now
      }
      syncPanesNow.current(frame++ % 6 === 0)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      stopWatching()
    }
  }, [visible])
  // Hidden: send the hidden state now, and after any change while hidden.
  useEffect(() => {
    if (!visible) syncPanes(false)
  })
  useEffect(() => {
    const { projectId } = paneSync.current
    return () => {
      for (const side of SIDES) void api.studioPaneSet(projectId, side, { url: null, rect: null, scale: 1, device: { width: 1, height: 1, kind: 'phone' } }).catch(() => {})
    }
  }, [])

  // ---- EVANI AI ----
  useEffect(() => {
    setStudioUi({ open: visible, projectId: project.id, ...(app ? { review: app.name } : {}), device: preset.label, orientation })
  }, [visible, app?.name, preset.label, orientation])

  controls.current = {
    command: async (c) => {
      switch (c.kind) {
        case 'device': {
          const id = DEVICE_PRESETS.some((d) => d.id === c.device) ? c.device : matchDevice(c.device)
          if (!id) throw new Error(`There's no device called “${c.device}”.`)
          chooseDevice(id)
          return `Showing both on a ${devicePreset(id).label}.`
        }
        case 'rotate': {
          const next = c.orientation === 'portrait' || c.orientation === 'landscape' ? c.orientation : latest.current.orientation === 'portrait' ? 'landscape' : 'portrait'
          setOrientation(next)
          return next === 'landscape' ? 'Turned them sideways.' : 'Turned them upright.'
        }
        case 'open-review':
          return `Showing the before and after of ${app?.name ?? 'the app'}.`
        default:
          return 'That works on App Studio designs, not on an existing app’s review. Use the buttons here.'
      }
    }
  }

  // ---- Switching what's compared ----
  const setSource = async (o: { before?: string; after?: string }) => {
    if (!review) return
    setError('')
    try {
      const r = await api.studioSetReviewSource(project.id, review.id, o)
      setReview(r)
      setRun(null)
      setStartError('')
      setPanes({ before: null, after: null })
    } catch (e) {
      setError(errorText(e))
    }
  }

  const beforeValue = !review
    ? ''
    : review.before.kind === 'url'
      ? 'live'
      : review.before.label?.startsWith('before “')
        ? 'thread'
        : review.before.ref === 'HEAD'
          ? 'head'
          : review.before.ref === options.release ? 'release' : review.before.ref === options.main ? 'main' : 'other'

  const phoneLabel = (side: PaneSide) => phones[side]?.label ?? (side === 'before' ? 'The released app' : 'Your working copy (debug build)')
  const phoneWords = (st: PhoneState | null) =>
    !st ? '' : st.phase === 'ready' ? `On ${st.screen ?? screenName}` : st.phase === 'signin' ? 'Needs a sign-in' : st.phase === 'failed' ? 'Stopped: see the frame' : st.phase === 'stopped' ? 'Off' : 'Getting ready…'

  // A web frame getting ready (signed in, on the chosen screen): its steps, or why it didn't get there.
  const prepNote = (side: PaneSide) => {
    const p = panes[side]?.prep
    if (!p || p.phase === 'ready' || p.shown) return null
    const steps = prepSteps({ screen: screenName, ...(comparisons?.setupLabel ? { setupLabel: comparisons.setupLabel } : {}) })
    const at = Math.max(0, steps.indexOf(p.step))
    return (
      <div className="review-slot-note phone-note" style={{ transform: `scale(${1 / scale})`, transformOrigin: '0 0', width: view.width * scale, height: view.height * scale }}>
        {p.phase === 'failed' && (!p.screen || p.screen === screenName) ? (
          <div className="phone-error">
            <strong>Didn’t get to {p.screen ?? screenName}</strong>
            {p.shot && <img className="prep-shot" src={`data:image/jpeg;base64,${p.shot}`} alt={`What the frame showed instead of ${p.screen ?? screenName}`} />}
            <span className="prep-reason">{p.error}</span>
            <div className="row">
              <button className="primary" onClick={() => void api.studioPaneGo(project.id, side, 'retry')}>
                Try again
              </button>
              <button onClick={() => void api.studioPaneGo(project.id, side, 'reveal')} title="Show the page as it is">
                Show the page anyway
              </button>
            </div>
          </div>
        ) : (
          <div className="phone-steps">
            <ol>
              {steps.map((label, i) => (
                <li key={label} className={i < at ? 'done' : i === at ? 'doing' : 'todo'}>
                  <span className="phone-step-mark">{i < at ? '✓' : i === at ? <span className="spinner" /> : '·'}</span>
                  {label}
                </li>
              ))}
            </ol>
          </div>
        )}
      </div>
    )
  }

  const frame = (side: PaneSide) => {
    const info = run?.[side]
    const state = panes[side]
    const label = side === 'before' ? (info?.label ?? 'Before') : (info?.label ?? 'After')
    const phone = phones[side]
    const phoneLive = !!phone && (phone.phase === 'ready' || phone.phase === 'signin')
    return (
      <div className="review-frame" key={side}>
        <div className="review-frame-head">
          <strong>{side === 'before' ? 'Before' : 'After'}</strong>
          {emulator ? (
            <span className="muted small ellipsis" title={phoneLabel(side)}>
              {phoneLabel(side)}
            </span>
          ) : side === 'before' && review ? (
            <select
              value={beforeValue}
              title="What to compare against"
              onChange={(e) => {
                const v = e.target.value
                if (v === 'other') setOtherRef('')
                else void setSource({ before: v })
              }}
            >
              {options.live && <option value="live">The live site ({hostOf(options.live)})</option>}
              {options.thread && <option value="thread">Before the recent threads’ changes</option>}
              {options.head && <option value="head">The last commit ({options.head})</option>}
              {options.release && <option value="release">Release {options.release}</option>}
              {options.main && <option value="main">{options.main}</option>}
              <option value="other">{beforeValue === 'other' && review.before.kind === 'ref' ? review.before.ref : 'Another version…'}</option>
            </select>
          ) : (
            <span className="muted small ellipsis">{label}</span>
          )}
          <span className="spacer" />
          {emulator ? (
            <>
              <button className="icon-button small" title="The phone’s Back button (or Esc)" disabled={!phoneLive} onClick={() => sendToPhones({ type: 'input', side, input: { type: 'back' } })}>
                ‹
              </button>
              <button className="icon-button small" title={`Back to ${screenName}`} disabled={!phoneLive} onClick={() => void api.studioPhoneAction(project.id, side, 'screen')}>
                ⌂
              </button>
              <button className="icon-button small" title="Restart the app" disabled={!phoneLive} onClick={() => void api.studioPhoneAction(project.id, side, 'restart')}>
                ⟳
              </button>
            </>
          ) : (
            <>
              <button className="icon-button small" title="Back" disabled={!state?.canGoBack} onClick={() => void api.studioPaneGo(project.id, side, 'back')}>
                ‹
              </button>
              <button className="icon-button small" title="Forward" disabled={!state?.canGoForward} onClick={() => void api.studioPaneGo(project.id, side, 'forward')}>
                ›
              </button>
              <button className="icon-button small" title="Back to the start page" disabled={!info} onClick={() => void api.studioPaneGo(project.id, side, 'home')}>
                ⌂
              </button>
              <button className="icon-button small" title="Reload" disabled={!info} onClick={() => setReload((r) => ({ ...r, [side]: r[side] + 1 }))}>
                ⟳
              </button>
            </>
          )}
        </div>
        {emulator ? (
          <div className="review-frame-url muted small ellipsis">{phoneWords(phone)}</div>
        ) : (
          <div className="review-frame-url muted small ellipsis" title={state?.url || info?.url}>
            {state?.loading ? 'Loading… ' : ''}
            {state?.url || info?.url ? `${side === 'before' && review?.before.kind === 'url' ? hostOf(state?.url || info!.url) : ''}${pathOf(state?.url || info!.url)}` : ''}
            {state?.error && <span className="review-frame-error"> · {state.error}</span>}
          </div>
        )}
        <div className="device-wrap" style={{ width: (view.width + 24) * scale, height: (view.height + 24) * scale }}>
          <div className={`device ${preset.kind} ${shape}`} style={{ width: view.width + 24, height: view.height + 24, transform: `scale(${scale})` }}>
            <div className={`device-screen review-slot${emulator ? ' phone-slot' : ''}`} ref={slots[side]} style={{ width: view.width, height: view.height }}>
              {emulator ? (
                <PhoneScreen
                  side={side}
                  state={phone}
                  view={view}
                  scale={scale}
                  active={visible && sides.includes(side)}
                  onAction={(a) => void api.studioPhoneAction(project.id, side, a)}
                  canvasRef={(s, el) => (phoneCanvases.current[s] = el)}
                />
              ) : (
                <>
                  {!info && (
                    <div className="review-slot-note" style={{ transform: `scale(${1 / scale})`, transformOrigin: '0 0', width: view.width * scale, height: view.height * scale }}>
                      {startError ? (
                        <>
                          <span className="error-line">{startError}</span>
                          <button onClick={() => setStartError('')}>Try again</button>
                        </>
                      ) : (
                        <>
                          <p className="muted">{starting ? 'Starting the preview…' : visible ? 'Starting the preview…' : 'Paused while the tab is hidden.'}</p>
                          {lines[side].length > 0 && <pre className="studio-install">{lines[side].join('\n')}</pre>}
                        </>
                      )}
                    </div>
                  )}
                  {info && prepNote(side)}
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  if (error && !app) {
    return (
      <div className="studio-list">
        <button className="icon-button" onClick={onBack}>
          ←
        </button>
        <div className="error-line">{error}</div>
      </div>
    )
  }

  return (
    <div className="studio studio-review">
      <div className="studio-toolbar">
        <button className="icon-button" onClick={onBack} title="All apps and designs">
          ←
        </button>
        <span className="studio-name ellipsis" title={app ? `${app.rel || 'the project folder'} · ${FRAMEWORK_LABELS[app.framework]}` : ''}>
          {app?.name ?? 'Loading…'}
        </span>
        {app && <span className={`pill studio-status-pill ${app.state.status}`}>{STATUS_LABELS[app.state.status]}</span>}
        <span className="spacer" />
        {comparisons?.found && !comparisons.error && (
          <label className="review-pick" title="Which screen of the app both sides show">
            <span className="muted small">Screen</span>
            <select value={screenName} onChange={(e) => chooseScreen(e.target.value)}>
              {comparisons.screens.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="review-pick" title={comparisons?.android ? 'The real app on two Android phones, or the web version in device frames' : 'Device'}>
          {comparisons?.found && <span className="muted small">Device</span>}
          <select value={device} onChange={(e) => chooseDevice(e.target.value)} title="Device">
            {comparisons?.android ? (
              <>
                <optgroup label="The real app">
                  <option value={ANDROID_DEVICE_ID}>{ANDROID_DEVICE_LABEL}</option>
                </optgroup>
                <optgroup label="The web version">
                  {DEVICE_PRESETS.filter((d) => comparisons.devices.includes(d.id)).map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.label}
                    </option>
                  ))}
                </optgroup>
              </>
            ) : (
              DEVICE_PRESETS.filter((d) => !comparisons?.found || comparisons.devices.includes(d.id)).map((d) => (
                <option key={d.id} value={d.id}>
                  {d.label}
                </option>
              ))
            )}
          </select>
        </label>
        <button
          disabled={emulator}
          onClick={() => setOrientation(orientation === 'portrait' ? 'landscape' : 'portrait')}
          title={emulator ? 'The phones stay upright' : 'Turn the devices'}
        >
          {shape === 'portrait' ? '▯ Portrait' : '▭ Landscape'}
        </button>
        <select value={String(zoom)} onChange={(e) => setZoom(e.target.value === 'fit' ? 'fit' : (Number(e.target.value) as Zoom))} title="Zoom">
          <option value="fit">Fit</option>
          <option value="0.5">50%</option>
          <option value="0.75">75%</option>
          <option value="1">100%</option>
        </select>
        <span className="seg-group">
          <button className={layout === 'side' ? 'seg active' : 'seg'} onClick={() => setLayout('side')} title="Before and after side by side">
            Side by side
          </button>
          <button className={layout === 'flip' ? 'seg active' : 'seg'} onClick={() => setLayout('flip')} title="One frame: flip between before and after">
            Flip
          </button>
        </span>
        {layout === 'flip' && (
          <button className="primary" onClick={() => setShown(shown === 'before' ? 'after' : 'before')} title="Show the other version in the same frame">
            ⇄ Show {shown === 'before' ? 'after' : 'before'}
          </button>
        )}
        {!emulator && (
          <label className="checkbox small" title="When you go to another page in one, the other follows (best effort)">
            <input type="checkbox" checked={sync} onChange={(e) => setSync(e.target.checked)} />
            Same page in both
          </label>
        )}
      </div>
      {(!!error || !!run?.notes.length) && (
        <div className="studio-status info">
          <span className="ellipsis">{error || run?.notes.join(' ')}</span>
        </div>
      )}
      {otherRef !== null && (
        <div className="studio-status">
          <span className="small">Compare against:</span>
          <Dictate>
            <input
              className="review-ref-input"
              autoFocus
              value={otherRef}
              placeholder="a tag, branch or commit (e.g. v1.2, main~3), or https://…"
              onChange={(e) => setOtherRef(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && otherRef.trim()) {
                  void setSource({ before: otherRef.trim() })
                  setOtherRef(null)
                }
                if (e.key === 'Escape') setOtherRef(null)
              }}
            />
          </Dictate>
          <button
            disabled={!otherRef.trim()}
            onClick={() => {
              void setSource({ before: otherRef.trim() })
              setOtherRef(null)
            }}
          >
            Show it
          </button>
          <button onClick={() => setOtherRef(null)}>Cancel</button>
        </div>
      )}

      <div className="studio-main">
        <div className="studio-stage-area review-stage" ref={stage}>
          {sides.map((s) => frame(s))}
        </div>

        <div className="studio-side">
          <div className="studio-side-tabs">
            {(['changes', 'review', 'ship', 'settings'] as const).map((t) => (
              <button key={t} className={tab === t ? 'tab active' : 'tab'} onClick={() => setTab(t)}>
                {t === 'changes' ? 'What changed' : t === 'review' ? 'Review' : t === 'ship' ? 'Ship' : 'Settings'}
              </button>
            ))}
          </div>
          <div className="studio-side-body" hidden={tab !== 'changes'}>
            {review && <ChangesPanel project={project} review={review} visible={visible && tab === 'changes'} />}
          </div>
          <div className="studio-side-body" hidden={tab !== 'review'}>
            {review && app && (
              <DecisionPanel
                project={project}
                app={app}
                review={review}
                run={run}
                layout={layout}
                shown={shown}
                panes={panes}
                onDecided={() => void loadApp()}
                {...(emulator
                  ? {
                      shots: {
                        ready: !!phones.before || !!phones.after,
                        label: (side: PaneSide) => phoneLabel(side),
                        capture: (side: PaneSide) => api.studioPhoneCapture(project.id, side)
                      }
                    }
                  : {})}
              />
            )}
          </div>
          <div className="studio-side-body" hidden={tab !== 'ship'}>
            {app && <ShipPanel project={project} app={app} visible={visible && tab === 'ship'} onReview={() => setTab('review')} />}
          </div>
          <div className="studio-side-body" hidden={tab !== 'settings'}>
            {app && (
              <>
                <AppSettings
                  key={app.id}
                  project={project}
                  app={app}
                  onSaved={() => {
                    void loadApp()
                    setRun(null)
                    setStartError('')
                    void api.studioBeforeOptions(project.id, appId).then(setOptions).catch(() => {})
                    void api.studioComparisons(project.id, appId).then(setComparisons).catch(() => {})
                    if (review) void api.studioStopReview(project.id, review.id).catch(() => {})
                  }}
                  onRemoved={onBack}
                />
                <div className="studio-settings-foot">
                  <p className="muted small">Preview: {previewWords(app.preview)}.</p>
                  {comparisons?.file && (
                    <p className="muted small" title={comparisons.file}>
                      Screens{comparisons.setupLabel ? ' and the demo sign-in' : ''}{comparisons.android ? ' and the Android builds' : ''}: the app’s preview settings file (.vibedeck/preview.json).
                      {comparisons.error ? ` It couldn’t be read: ${comparisons.error}` : ''}
                    </p>
                  )}
                  {comparisons?.warnings.map((w, i) => (
                    <p key={i} className="muted small">
                      {w}
                    </p>
                  ))}
                  {review && (
                    <button
                      title="Stops the previews and deletes the temporary copy of the earlier version"
                      onClick={async () => {
                        await api.studioCloseReview(project.id, review.id).catch(() => {})
                        onBack()
                      }}
                    >
                      Close this review
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// ---- What changed ----

function ChangesPanel({ project, review, visible }: { project: Project; review: AppReview; visible: boolean }) {
  const [changes, setChanges] = useState<ReviewChanges | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [showFiles, setShowFiles] = useState(false)
  const loadedFor = useRef('')

  const load = async (make = true) => {
    setBusy(true)
    setError('')
    try {
      setChanges(await api.studioReviewChanges(project.id, review.id, make))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    const k = `${review.id}:${review.updatedAt}`
    if (!visible || loadedFor.current === k) return
    loadedFor.current = k
    void load()
  }, [visible, review.id, review.updatedAt])

  const s = changes?.summary
  return (
    <div className="review-changes">
      <div className="row">
        <span className="muted small grow">{changes ? `Counted from ${changes.base}.` : busy ? 'Working out what changed…' : ''}</span>
        <button className="icon-button small" title="Look again" disabled={busy} onClick={() => void load()}>
          ⟳
        </button>
      </div>
      {error && <div className="error-line">{error}</div>}
      {busy && !s && <p className="muted small">Reading the changes and writing them up in plain words…</p>}
      {changes?.noGit && <p className="muted small">This app isn’t in git, so Evani.App can’t list what changed. Compare the two frames.</p>}
      {s && s.source === 'none' && <p className="muted small">Nothing has changed in the app since then.</p>}
      {s &&
        s.groups.map((g, i) => (
          <div key={i} className="review-group">
            <div className="review-group-title">{g.screen}</div>
            <ul>
              {g.changes.map((c, j) => (
                <li key={j}>{c}</li>
              ))}
            </ul>
          </div>
        ))}
      {s?.source === 'fallback' && <p className="muted small">(The plain-words summary isn’t available right now; this is the raw list.)</p>}

      {!!changes?.threads.length && (
        <div className="review-threads">
          <div className="review-group-title">Made by</div>
          {changes.threads.map((t) => (
            <div key={t.agentId} className="row review-thread">
              <span className="ellipsis grow" title={t.task}>
                {t.task}
              </span>
              <span className="muted small">
                {t.files} file{t.files === 1 ? '' : 's'}
                {t.endedAt ? ` · ${ago(t.endedAt)}` : ''}
              </span>
              <button
                className="text-button small"
                onClick={() => window.dispatchEvent(new CustomEvent('vibedeck:show-thread', { detail: { projectId: project.id, agentId: t.agentId } }))}
              >
                Open
              </button>
            </div>
          ))}
        </div>
      )}

      {!!changes?.files.length && (
        <div className="review-files">
          <button className="text-button small" onClick={() => setShowFiles(!showFiles)}>
            {changes.files.length} file{changes.files.length === 1 ? '' : 's'} changed {showFiles ? '▾' : '▸'}
          </button>
          {showFiles && (
            <ul className="small">
              {changes.files.map((f) => (
                <li key={f.path}>
                  <code>{f.status === '?' ? 'new' : f.status === 'A' ? 'added' : f.status === 'D' ? 'deleted' : 'changed'}</code> {f.path}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

// ---- Approve / Request changes / Reject ----

function DecisionPanel(props: {
  project: Project
  app: StudioAppView
  review: AppReview
  run: ReviewRun | null
  // The phones instead of the web frames: their labels and pictures.
  shots?: { ready: boolean; label: (side: PaneSide) => string; capture: (side: PaneSide) => Promise<string> }
  layout: 'side' | 'flip'
  shown: PaneSide
  panes: Record<PaneSide, PaneState | null>
  onDecided: () => void
}) {
  const { project, app, review, run } = props
  const [comment, setComment] = useState('')
  const [shot, setShot] = useState<string | null>(null)
  const [attach, setAttach] = useState(true)
  const [annotating, setAnnotating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [big, setBig] = useState(false)
  // Your own pictures, sent after the screenshot with Request changes or Reject.
  const pics = useImageAttach()

  const take = async () => {
    setError('')
    const sides: PaneSide[] = props.layout === 'flip' ? [props.shown] : ['before', 'after']
    const shots = await Promise.all(
      sides.map(async (s) => ({
        label: `${s === 'before' ? 'Before' : 'After'}: ${props.shots ? props.shots.label(s) : (run?.[s].label ?? '')}`,
        png: await (props.shots ? props.shots.capture(s) : api.studioPaneCapture(project.id, s)).catch(() => '')
      }))
    )
    const png = await compose(shots)
    if (!png) setError('No picture: the previews aren’t showing yet.')
    setShot(png)
    setAttach(!!png)
  }

  const decide = async (status: 'approved' | 'changes' | 'rejected') => {
    if (status === 'changes' && !comment.trim()) {
      setError('Say what needs to change.')
      return
    }
    setBusy(true)
    setError('')
    setInfo('')
    try {
      const page = props.panes.after?.url ? pathOf(props.panes.after.url) : undefined
      const r = await api.studioDecide(project.id, review.id, {
        status,
        ...(comment.trim() ? { comment: comment.trim() } : {}),
        ...(shot && attach && status !== 'approved' ? { screenshot: shot } : {}),
        ...(page ? { page } : {}),
        ...(status !== 'approved' && pics.images.length ? { images: pics.payload() } : {})
      })
      setInfo(
        status === 'approved'
          ? 'Approved. This version can ship now (Ship). New changes will need another look.'
          : r.sent
            ? `${status === 'rejected' ? 'Rejected' : 'Changes requested'} and sent to the orchestrator${r.queued ? ' (it waits until the current turn ends)' : ''}.`
            : status === 'rejected'
              ? 'Rejected.'
              : 'Changes requested.'
      )
      // Approve sends no message, so your pictures stay here rather than vanish.
      if (status === 'approved' && pics.images.length) pics.setError('Your pictures weren’t sent: Approve doesn’t send a message. Use Request changes to send them.')
      else pics.clear()
      setComment('')
      setShot(null)
      props.onDecided()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const d = app.state.decision
  return (
    <div className="review-decide">
      <div className="row">
        <span className={`pill studio-status-pill ${app.state.status}`}>{STATUS_LABELS[app.state.status]}</span>
        {d && <span className="muted small">{ago(d.at)}</span>}
      </div>
      {d?.comment && <div className="review-last-comment small">“{d.comment}”</div>}
      {app.state.changedSince && app.state.status === 'pending' && (
        <p className="muted small">
          It changed since your last decision ({STATUS_LABELS[app.state.changedSince.status as 'approved' | 'changes' | 'rejected'] ?? app.state.changedSince.status}, {ago(app.state.changedSince.at)}), so it needs another look.
        </p>
      )}
      <ImageBox attach={pics}>
        <Dictate>
          <textarea data-slash="" rows={4} value={comment} placeholder="What should change? (needed for Request changes; optional otherwise)" onPaste={pics.onPaste} onChange={(e) => setComment(e.target.value)} />
        </Dictate>
      </ImageBox>
      <div className="row wrap">
        <ImagePickButton attach={pics} />
        {shot ? (
          <>
            <img className="review-shot" src={`data:image/png;base64,${shot}`} alt="" title="Click to see it bigger" onClick={() => setBig(true)} />
            <label className="checkbox small">
              <input type="checkbox" checked={attach} onChange={(e) => setAttach(e.target.checked)} />
              Attach
            </label>
            <button onClick={() => setAnnotating(true)}>Mark up…</button>
            <button onClick={() => void take()}>Retake</button>
          </>
        ) : (
          <button onClick={() => void take()} disabled={props.shots ? !props.shots.ready : !run} title="A picture of both frames, to mark up and send with your comment">
            Take a screenshot
          </button>
        )}
      </div>
      <div className="row review-decide-buttons">
        <button className="review-approve" disabled={busy} onClick={() => void decide('approved')} title="This version is good to ship">
          Approve
        </button>
        <button className="review-changes" disabled={busy || pics.adding} onClick={() => void decide('changes')} title="Send your comment (and the screenshot) to the orchestrator">
          Request changes
        </button>
        <button className="review-reject" disabled={busy || pics.adding} onClick={() => void decide('rejected')} title="Not this; the orchestrator is told why">
          Reject
        </button>
      </div>
      {error && <div className="error-line">{error}</div>}
      {info && <div className="info-line">{info}</div>}
      <p className="muted small">
        A decision is for this exact version of {app.name}. Request changes and Reject go to the project’s orchestrator as a message (queued if it’s busy), with the
        screenshot and any pictures you add (paste, drop or +).
      </p>
      {annotating && shot && (
        <Annotator
          image={shot}
          onCancel={() => setAnnotating(false)}
          onDone={(png) => {
            setShot(png)
            setAttach(true)
            setAnnotating(false)
          }}
        />
      )}
      {big && shot && (
        <div className="modal-backdrop" onMouseDown={() => setBig(false)}>
          <img className="review-shot-big" src={`data:image/png;base64,${shot}`} alt="" />
        </div>
      )}
    </div>
  )
}

// ---- Ship ----

function ShipPanel({ project, app, visible, onReview }: { project: Project; app: StudioApp; visible: boolean; onReview: () => void }) {
  const [view, setView] = useState<AppShipView | null>(null)
  const [error, setError] = useState('')
  const [override, setOverride] = useState(false)
  const [step, setStep] = useState<{ target: ReleaseTarget; phase: 'plan' | 'confirm'; ticket?: string; confirm?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [log, setLog] = useState<string[]>([])
  const logEl = useRef<HTMLPreElement | null>(null)

  const load = async () => {
    try {
      const v = await api.studioAppShipView(project.id, app.id)
      setView(v)
      setLog(v.log)
      setError('')
    } catch (e) {
      setError(errorText(e))
    }
  }

  useEffect(() => {
    if (visible) void load()
  }, [visible, app.id])

  useEffect(() => {
    const offState = api.onStudioAppShip((id, appId, state) => {
      if (id !== project.id || appId !== app.id) return
      setView((v) => (v ? { ...v, run: state } : v))
      if (state.phase !== 'running') void load()
    })
    const offLog = api.onStudioAppShipLog((id, appId, lines) => {
      if (id !== project.id || appId !== app.id) return
      setLog((l) => [...l, ...lines].slice(-800))
    })
    const offApps = api.onStudioAppsChanged((id) => id === project.id && visible && void load())
    return () => {
      offState()
      offLog()
      offApps()
    }
  }, [app.id, visible])

  useEffect(() => {
    if (logEl.current) logEl.current.scrollTop = logEl.current.scrollHeight
  }, [log])

  const plans = useMemo(() => [view?.web, view?.android].filter((p): p is AppShipPlan => !!p), [view])
  const running = view?.run?.phase === 'running'
  const approved = view?.gate.allowed ?? false
  const mayShip = approved || override

  const prepare = async (target: ReleaseTarget) => {
    setBusy(true)
    setError('')
    try {
      const r = await api.studioAppShipPrepare(project.id, app.id, target, !approved && override)
      setStep({ target, phase: 'confirm', ticket: r.ticket, confirm: r.confirm })
    } catch (e) {
      setError(errorText(e))
      setStep(null)
    } finally {
      setBusy(false)
    }
  }

  const go = async () => {
    if (!step?.ticket) return
    setBusy(true)
    setError('')
    try {
      const state = await api.studioAppShip(step.ticket)
      setView((v) => (v ? { ...v, run: state } : v))
      setLog([])
      setStep(null)
    } catch (e) {
      setError(errorText(e))
      setStep(null)
    } finally {
      setBusy(false)
    }
  }

  if (!view) return error ? <div className="error-line">{error}</div> : <p className="muted small">Loading…</p>

  return (
    <div className="review-ship">
      <div className={`banner small ${approved ? 'review-ok' : ''}`}>
        <span>{view.gate.reason}</span>
        {!approved && (
          <button className="text-button" onClick={onReview}>
            Review it
          </button>
        )}
      </div>
      {!approved && (
        <label className="checkbox small review-override">
          <input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} />
          Ship without approval (I’m sure: it’s logged)
        </label>
      )}
      {!plans.length && <p className="muted small">This app doesn’t ship anywhere yet: pick Web and/or Android in Settings.</p>}
      {plans.map((plan) => (
        <div key={plan.target} className="review-ship-card">
          <div className="row">
            <strong>{plan.target === 'web' ? 'Publish the web version' : 'Build the Android app'}</strong>
            <span className="muted small">{TARGET_LABELS[plan.target]}</span>
          </div>
          {!plan.available ? (
            <p className="muted small">{plan.missing}</p>
          ) : (
            <>
              <ol className="small">
                {plan.steps.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
              {plan.notes.map((n, i) => (
                <p key={i} className="muted small">
                  {n}
                </p>
              ))}
              {step?.target === plan.target && step.phase === 'plan' && (
                <div className="review-confirm">
                  <p className="small">{plan.question}</p>
                  <div className="row end">
                    <button onClick={() => setStep(null)}>Cancel</button>
                    <button className="primary" disabled={busy} onClick={() => void prepare(plan.target)}>
                      Yes, continue
                    </button>
                  </div>
                </div>
              )}
              {step?.target === plan.target && step.phase === 'confirm' && (
                <div className="review-confirm danger">
                  <p className="small">
                    <strong>{step.confirm}</strong>
                  </p>
                  <div className="row end">
                    <button onClick={() => setStep(null)}>Cancel</button>
                    <button className="danger" disabled={busy} onClick={() => void go()}>
                      {plan.target === 'web' ? 'Publish now' : 'Build now'}
                    </button>
                  </div>
                </div>
              )}
              {step?.target !== plan.target && (
                <div className="row end">
                  <button
                    className="primary"
                    disabled={!mayShip || running || busy}
                    title={!mayShip ? 'Approve this version first (Review), or tick “Ship without approval”' : running ? 'Something is already running' : ''}
                    onClick={() => setStep({ target: plan.target, phase: 'plan' })}
                  >
                    {plan.target === 'web' ? 'Publish web version…' : 'Build Android app…'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      ))}
      {error && <div className="error-line">{error}</div>}
      {view.run && (
        <div className="review-ship-run">
          <div className="row">
            <strong className="small">
              {view.run.target === 'web' ? 'Publishing' : 'Android build'}:{' '}
              {view.run.phase === 'running' ? view.run.step : view.run.phase === 'done' ? 'done' : view.run.phase === 'cancelled' ? 'cancelled' : 'failed'}
            </strong>
            <span className="spacer" />
            {running && <button onClick={() => void api.studioAppShipCancel(project.id, app.id)}>Stop</button>}
          </div>
          {view.run.override && <p className="muted small">Shipped without approval (you confirmed).</p>}
          {view.run.failure && (
            <div className="error-line">
              {view.run.failure.summary}
              {view.run.failure.detail && <pre className="small">{view.run.failure.detail}</pre>}
            </div>
          )}
          {view.run.artifact && <p className="small">The APK: {view.run.artifact}</p>}
          {log.length > 0 && (
            <pre className="studio-build-log" ref={logEl}>
              {log.join('\n')}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}
