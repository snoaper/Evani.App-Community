// The Live Stream tab's Layout panel (LiveStreamPanel.tsx puts it under What to share): where the
// shared screen, a camera spot and the banner sit on the stream, the screen's 3D tilt, the banner's
// template, options and live numbers, and the scenes that each keep a layout.
//
// The stage is the stream's picture in small, moving: drag a box to move it, its corner to size it.
// Every part is drawn from what the stream itself uses (src/shared/liveStagePreview.ts): the shared
// screen is a live feed of the same capture, placed and tilted with the same corner maths ffmpeg
// uses (src/shared/liveLayout.ts tiltPlan → quadMatrix3d); the camera spot is the camera's own
// decoded video (../phoneCamPreview.ts), fitted with black bars as the stream fits it; the banner is
// the banner page itself in an iframe; all stacked in the owner's order. So what this shows is what
// goes out. 60 frames a second, 30 while live, nothing while the tab is hidden; "Open bigger" shows
// the same stage over the whole window (Esc closes it). Main side: src/main/liveStream.ts
// (setLayout, sceneOp, setBanner, setStagePreview).

import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { LiveIntroStage } from './LiveIntroVideo'
import { createPortal } from 'react-dom'
import type { LiveResult, LiveSceneView, LiveView } from '../../../shared/liveStream'
import { BANNER_DOCKS, BANNER_SIZE_MAX, BANNER_SIZE_MIN, DOCK_LABEL, LAYER_LABEL, LAYOUT_PRESETS, PRESET_LABEL, TILT_MAX, TILT_MIN, cleanBox, cleanOrder, layoutPixels, moveInList, presetOf, quadMatrix3d, screenBounds, type LayerId, type LayoutBox, type LayoutPixels, type LiveLayout, type Rect } from '../../../shared/liveLayout'
import { isStreamingPhase, stageFps } from '../../../shared/liveStagePreview'
import { comboOfKey, isCameraSourceId } from '../../../shared/phoneCam'
import { openPreview, type PreviewStats } from '../phoneCamPreview'
import { openScreenFeed } from '../liveScreenFeed'
import { api, errorText } from '../util'
import Dictate from './Dictate'
import LiveBannerAi from './LiveBannerAi'
import LiveBannerGame from './LiveBannerGame'
import { ShortcutTools } from './LiveDevices'
import { SET_KEY_HELP } from '../../../shared/liveDevices'
import { stageMarks } from '../../../shared/liveGoLive'

type Act = (key: string, fn: () => Promise<LiveResult | { ok: boolean }>, ok?: string) => void
type Busy = Record<string, boolean>
type Part = 'screen' | 'camera' | 'banner'

const pct = (n: number) => `${(n * 100).toFixed(3)}%`
const STATE_WORD: Record<string, string> = { fresh: 'up to date', stale: 'last known', unavailable: 'Unavailable' }

function ago(at: number | null): string {
  if (!at) return ''
  const m = Math.round((Date.now() - at) / 60_000)
  return m < 1 ? 'just now' : m === 1 ? '1 min ago' : `${m} min ago`
}

// The window itself on screen (not minimised, not behind a hidden tab of the browser).
function usePageVisible(): boolean {
  const [on, setOn] = useState(() => typeof document === 'undefined' || document.visibilityState !== 'hidden')
  useEffect(() => {
    const f = () => setOn(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', f)
    return () => document.removeEventListener('visibilitychange', f)
  }, [])
  return on
}

// mode 'stage': only the moving preview (the Live numbers and Go live steps show the same picture);
// 'full': the preview with every layout and banner control (the Banner step).
export default function LiveLayoutPanel({ view, pid, visible = true, busy, act, mode = 'full', bigOpen, onBig, overlay }: { view: LiveView; pid: string; visible?: boolean; busy: Busy; act: Act; mode?: 'full' | 'stage' | 'studio'; bigOpen?: boolean; onBig?: (on: boolean) => void; overlay?: ReactNode }) {
  const sc = view.scene
  const [drag, setDrag] = useState<{ part: Part; box: LayoutBox } | null>(null)
  const [error, setError] = useState('')
  const [said, setSaid] = useState('')
  const [naming, setNaming] = useState<string | null>(null)
  const [listOrder, setListOrder] = useState<LayerId[] | null>(null) // the order while a row is being dragged
  const [bigOwn, setBigOwn] = useState(false)
  // 'studio' (the Live Studio's preview): its Full screen button is outside, so the bigger view is driven from there
  const big = bigOpen ?? bigOwn
  const setBig = (on: boolean) => (onBig ? onBig(on) : setBigOwn(on))
  const bigButton = useRef<HTMLButtonElement>(null)

  // How often the preview draws: 60 a second, 30 while a stream goes out, none while hidden.
  const pageVisible = usePageVisible()
  const fps = stageFps({ streaming: isStreamingPhase(view.phase), tabVisible: visible, pageVisible })
  const fpsRef = useRef(fps)
  fpsRef.current = fps
  const running = fps > 0 && !!sc
  // Main runs the screen's feed (and the camera's preview) only while this asks for it.
  const [feedUrl, setFeedUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!running) return
    let on = true
    api.liveStagePreview(pid, true, big).then(
      (r) => on && setFeedUrl(r?.ok ? r.url : null),
      () => undefined
    )
    return () => {
      on = false
      void api.liveStagePreview(pid, false, false).catch(() => undefined)
    }
  }, [pid, running, big])

  if (!sc) return null
  const layout = sc.layout

  // Every change goes to main; its answer (a note for what waits for the next stream) shows here.
  const send = (key: string, patch: Record<string, unknown>) =>
    act(key, async () => {
      setError('')
      setSaid('')
      const r = await api.liveSetLayout(pid, patch)
      if (!r.ok) setError(r.error)
      else if (r.words) setSaid(r.words)
      return { ok: true }
    })
  const set = (key: string, layoutPatch: Record<string, unknown>) => send(key, { layout: layoutPatch })
  const banner = (key: string, patch: Parameters<typeof api.liveBanner>[1]) =>
    act(key, async () => {
      setError('')
      const r = await api.liveBanner(pid, patch)
      if (!r.ok) setError(r.error)
      else if (r.words) setSaid(r.words)
      return { ok: true }
    })
  const scene = (key: string, op: Parameters<typeof api.liveScene>[1]) =>
    act(key, async () => {
      setError('')
      const r = await api.liveScene(pid, op)
      if (!r.ok) setError(r.error)
      return { ok: true }
    })

  // What the stage draws: the layout as saved, with the box being dragged in its new place.
  const shown: LiveLayout = drag
    ? {
        ...layout,
        ...(drag.part === 'screen' ? { screen: { ...layout.screen, box: drag.box } } : {}),
        ...(drag.part === 'camera' ? { camera: { ...layout.camera, box: drag.box } } : {}),
        ...(drag.part === 'banner' ? { banner: { ...layout.banner, dock: 'free' as const, box: drag.box } } : {})
      }
    : layout
  const arranged = presetOf(layout) // the Arrange choice in use, or null when placed by hand
  const savedOrder = cleanOrder(layout.order) // a layout from before the order existed has none: the default
  const order = listOrder ?? savedOrder
  const W = sc.canvas.width
  const H = sc.canvas.height
  const px = layoutPixels({ layout: shown, width: W, height: H, screenAspect: sc.screenAspect, cameraAspect: sc.cameraAspect })
  const seen = screenBounds(px) // the visible screen's edges: its box has no padding around it

  // Drag to move, drag the corner to size; boxes stay on the picture (in the Layout box or the
  // bigger view: the stage the box sits on is measured).
  const startDrag = (part: Part, mode: 'move' | 'size', e: ReactPointerEvent<HTMLElement>) => {
    const stageEl = (e.currentTarget as HTMLElement).closest('.live-stage')
    if (e.button !== 0 || !stageEl) return
    e.preventDefault()
    e.stopPropagation()
    const rect = stageEl.getBoundingClientRect()
    const from =
      part === 'screen'
        ? { x: seen.x / W, y: seen.y / H, w: seen.w / W, h: seen.h / H } // the box is the visible screen, so a drag starts from its edges
        : part === 'camera'
          ? layout.camera.box
          : layout.banner.dock === 'free'
            ? layout.banner.box
            : { x: (px.banner?.x ?? 0) / W, y: (px.banner?.y ?? 0) / H, w: (px.banner?.w ?? W) / W, h: (px.banner?.h ?? H * 0.13) / H }
    const x0 = e.clientX
    const y0 = e.clientY
    const target = e.currentTarget
    try {
      target.setPointerCapture(e.pointerId) // keeps the drag even off the box (released on up, and by the browser on blur)
    } catch {
      // a pointer the browser doesn't know (synthetic): the drag still follows it over the box
    }
    let last = from
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - x0) / rect.width
      const dy = (ev.clientY - y0) / rect.height
      last = cleanBox(mode === 'move' ? { ...from, x: from.x + dx, y: from.y + dy } : { ...from, w: from.w + dx, h: from.h + dy }, from)
      setDrag({ part, box: last })
    }
    const up = () => {
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', up)
      target.removeEventListener('pointercancel', up)
      setDrag(null)
      if (last === from) return
      if (part === 'screen') set('layout:screen', { screen: { box: last } })
      else if (part === 'camera') set('layout:camera', { camera: { box: last } })
      else set('layout:banner', { banner: { dock: 'free', box: last } })
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', up)
    target.addEventListener('pointercancel', up)
  }

  // The camera the stream shows: the camera spot's. With nothing shared it is the whole picture (it
  // fills the frame, the screen layer is hidden). Its live picture is the camera's own preview.
  const camId = layout.camera.on && layout.camera.sourceId && isCameraSourceId(layout.camera.sourceId) ? layout.camera.sourceId : null
  const mainCam = !view.sourceId && !!camId
  const session = view.camera?.session ?? null
  const camUrl = camId && session && session.sourceId === camId ? session.previewUrl : null
  const camTitle = sc.cameras.find((c) => c.id === layout.camera.sourceId)?.title ?? 'Camera'
  const camWords = !camId ? 'Pick a camera for the spot' : !sc.cameras.some((c) => c.id === camId) && !mainCam ? 'The camera isn’t plugged in' : 'Waiting for the picture…'
  const stageProps: StageProps = {
    sc,
    layout,
    px,
    order,
    W,
    H,
    startDrag,
    feedUrl: running ? feedUrl : null,
    camUrl: running ? camUrl : null,
    camTurn: view.settings.cam.turn,
    mainCam,
    camTitle,
    camWords,
    fps: fpsRef,
    sourceWords: view.sourceId ? 'Shared screen' : 'Pick what to share',
    // while live: the LIVE tag stays, and a Be right back card replaces only the shared picture
    marks: stageMarks({ phase: view.phase, health: view.health ?? null, lost: view.lost ?? null })
  }
  const picked = sc.templates.find((t) => t.id === layout.banner.templateId) ?? null
  const bigView = big
    ? createPortal(
        <BigView
          onClose={() => {
            setBig(false)
            bigButton.current?.focus({ preventScroll: true })
          }}
        >
          <Stage {...stageProps} live big note={null} />
        </BigView>,
        document.body
      )
    : null

  if (mode === 'studio')
    return (
      <div className="live-studio-stage" data-test="live-preview">
        <Stage {...stageProps} live={!big} note={big ? 'Shown full screen' : null} />
        {overlay}
        {bigView}
      </div>
    )

  if (mode === 'stage')
    return (
      <section className="live-section live-layout live-preview-only" aria-label="The stream picture" data-test="live-preview">
        <div className="live-section-head">
          <h3>What viewers see</h3>
          <span className="spacer" />
          <button ref={bigButton} className="text-button small" onClick={() => setBig(true)} aria-haspopup="dialog" title="See the whole stream picture bigger (Esc closes it)" data-test="live-stage-open-big">
            Open bigger
          </button>
        </div>
        <Stage {...stageProps} live={!big} note={big ? 'Shown in the bigger view' : null} />
        {bigView}
      </section>
    )

  return (
    <section className="live-section live-layout" aria-label="Screen layout" data-test="live-layout">
      <div className="live-section-head">
        <h3>Layout</h3>
        {/* the camera on or off, right by the picture it shows in (no separate camera viewer) */}
        <label className="row small live-layout-camtoggle" title={layout.camera.on ? 'The camera is on the stream. Untick to turn it off.' : 'Turn the camera on: it shows in its spot on the stream.'}>
          <input type="checkbox" checked={layout.camera.on} onChange={(e) => set('layout:cameraOn', { camera: { on: e.target.checked } })} data-test="live-camera-on" />
          Camera on
        </label>
        <button ref={bigButton} className="text-button small" onClick={() => setBig(true)} aria-haspopup="dialog" title="See the whole stream picture bigger (Esc closes it)" data-test="live-stage-open-big">
          Open bigger
        </button>
      </div>
      <SceneBar sc={sc} pid={pid} busy={busy} scene={scene} onRename={() => setNaming(sc.scenes.find((s) => s.id === sc.sceneId)?.name ?? '')} setError={setError} setSaid={setSaid} />
      {naming !== null && (
        <form
          className="row live-layout-rename"
          onSubmit={(e) => {
            e.preventDefault()
            scene('scene', { op: 'rename', id: sc.sceneId, name: naming })
            setNaming(null)
          }}
        >
          <Dictate projectId={pid}>
            <input value={naming} maxLength={40} autoFocus onChange={(e) => setNaming(e.target.value)} aria-label="Scene name" />
          </Dictate>
          <button type="submit">Save</button>
          <button type="button" onClick={() => setNaming(null)}>
            Cancel
          </button>
        </form>
      )}

      <Stage {...stageProps} live={!big} note={big ? 'Shown in the bigger view' : null} />
      {bigView}

      {error && (
        <p className="error-line live-msg" role="alert">
          {error}
        </p>
      )}
      {said && !error && <p className="info-line live-msg">{said}</p>}
      {sc.liveNote && <p className="muted small">{sc.liveNote}</p>}

      <div className="live-layout-controls">
        <LayerList
          order={order}
          on={{ camera: layout.camera.on, screen: true, banner: layout.banner.on }}
          onPreview={setListOrder}
          onCommit={(next) => {
            setListOrder(null)
            if (next.join() !== savedOrder.join()) set('layout:order', { order: next })
          }}
        />
        <div className="live-layout-row" role="group" aria-label="Arrange" data-tour="live-arrange">
          <span className="small muted">Arrange</span>
          {/* the arrangement in use is shown picked (presetOf); boxes dragged by hand pick none */}
          <span className="live-seg live-arrange" data-test="live-arrange">
            {LAYOUT_PRESETS.map((p) => (
              <button key={p} type="button" className={`small${arranged === p ? ' primary' : ''}`} aria-pressed={arranged === p} disabled={busy['layout:preset']} onClick={() => arranged !== p && send('layout:preset', { preset: p })} data-test={`live-arrange-${p}`}>
                {PRESET_LABEL[p]}
              </button>
            ))}
          </span>
          {!arranged && <span className="small muted">Your own arrangement</span>}
        </div>

        <div className="live-layout-row">
          <label className="row small">
            <input type="checkbox" checked={layout.screen.tilt.on} onChange={(e) => set('layout:tilt', { screen: { tilt: { on: e.target.checked } } })} data-test="live-tilt" />
            3D tilt
          </label>
          <input
            type="range"
            min={TILT_MIN}
            max={TILT_MAX}
            step={1}
            value={layout.screen.tilt.deg}
            disabled={!layout.screen.tilt.on}
            onChange={(e) => set('layout:tiltDeg', { screen: { tilt: { deg: Number(e.target.value) } } })}
            aria-label="How far the screen turns"
            className="live-layout-slider"
            data-test="live-tilt-deg"
          />
          <span className="small muted live-layout-num">{layout.screen.tilt.on ? `${layout.screen.tilt.deg}°` : 'off'}</span>
        </div>

        <div className="live-layout-row">
          <span className="small muted">Camera</span>
          <select value={layout.camera.sourceId ?? ''} disabled={!layout.camera.on || !sc.cameras.length} onChange={(e) => set('layout:cameraId', { camera: { sourceId: e.target.value || null } })} aria-label="The camera" title={sc.cameras.find((c) => c.id === layout.camera.sourceId)?.title}>
            {!sc.cameras.length && <option value="">No camera plugged in</option>}
            {sc.cameras.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
        </div>

        <div className="live-layout-row">
          <label className="row small" data-tour="live-banner">
            <input type="checkbox" checked={layout.banner.on} onChange={(e) => set('layout:bannerOn', { banner: { on: e.target.checked } })} data-test="live-banner-on" />
            Banner
          </label>
          <select value={layout.banner.templateId ?? ''} disabled={!layout.banner.on} onChange={(e) => set('layout:template', { banner: { templateId: e.target.value } })} aria-label="The banner’s template" title={picked?.description || picked?.name} data-test="live-template">
            {sc.templates.map((t) => (
              <option key={t.id} value={t.id} disabled={!t.ok}>
                {t.name}
                {t.source === 'project' ? ' (this project)' : ''}
                {t.interactive ? (t.interactive.say ? ' · reads and can post in chat' : ' · reads chat') : ''}
                {t.ok ? '' : ' — can’t be used'}
              </option>
            ))}
          </select>
          <button
            className="small"
            disabled={busy.bannerImport}
            onClick={() =>
              act('bannerImport', async () => {
                setError('')
                const r = await api.liveBannerImport(pid).catch((e) => ({ ok: false as const, error: errorText(e) }))
                if (!r.ok && r.error !== 'No template picked.') setError(r.error)
                else if (r.ok) setSaid(r.words)
                return { ok: true }
              })
            }
          >
            Load a template…
          </button>
        </div>
        <LiveBannerAi sc={sc} pid={pid} busy={busy} act={act} setError={setError} setSaid={setSaid} />
        {layout.banner.on && <LiveBannerGame sc={sc} banner={banner} busy={busy} />}

        {layout.banner.on && (
          <>
            <div className="live-layout-row" role="group" aria-label="Where the banner sits">
              <span className="small muted">Edge</span>
              {BANNER_DOCKS.map((d) => (
                <button key={d} className={`small${layout.banner.dock === d ? ' primary' : ''}`} aria-pressed={layout.banner.dock === d} onClick={() => set('layout:dock', { banner: { dock: d } })} data-test={`live-dock-${d}`}>
                  {DOCK_LABEL[d]}
                </button>
              ))}
            </div>
            {layout.banner.dock !== 'free' && (
              <div className="live-layout-row">
                <span className="small muted">Size</span>
                <input type="range" min={BANNER_SIZE_MIN} max={BANNER_SIZE_MAX} step={0.005} value={layout.banner.size} onChange={(e) => set('layout:bannerSize', { banner: { size: Number(e.target.value) } })} aria-label="The banner’s size" className="live-layout-slider" />
                <label className="row small">
                  <input type="checkbox" checked={layout.banner.makeRoom} onChange={(e) => set('layout:makeRoom', { banner: { makeRoom: e.target.checked } })} />
                  Keep the screen clear of it
                </label>
              </div>
            )}
            {sc.bannerProblems.length > 0 && <p className="error-line small">{sc.bannerProblems[0]}</p>}
            {sc.options.length > 0 && (
              <div className="live-layout-options" role="group" aria-label="The banner’s options">
                {sc.options.map((o) => (
                  <label key={o.name} className="small" title={o.label}>
                    <span className="muted ellipsis">{o.label}</span>
                    {o.type === 'color' ? (
                      <input type="color" value={String(o.value).slice(0, 7)} onChange={(e) => layout.banner.templateId && banner(`opt:${o.name}`, { templateId: layout.banner.templateId, options: { [o.name]: e.target.value } })} />
                    ) : o.type === 'number' ? (
                      <input type="number" defaultValue={String(o.value)} onBlur={(e) => layout.banner.templateId && banner(`opt:${o.name}`, { templateId: layout.banner.templateId, options: { [o.name]: Number(e.target.value) } })} />
                    ) : (
                      <Dictate projectId={pid}>
                        <input type="text" defaultValue={String(o.value)} maxLength={o.max ?? 80} onBlur={(e) => layout.banner.templateId && banner(`opt:${o.name}`, { templateId: layout.banner.templateId, options: { [o.name]: e.target.value } })} />
                      </Dictate>
                    )}
                  </label>
                ))}
              </div>
            )}
            <div className="live-layout-row">
              <label className="row small">
                <input type="checkbox" checked={sc.optIn.subscribers} onChange={(e) => banner('optIn:subs', { optIn: { subscribers: e.target.checked } })} data-test="live-optin-subs" />
                Show subscribers
              </label>
              <label className="row small">
                <input type="checkbox" checked={sc.optIn.viewers} onChange={(e) => banner('optIn:viewers', { optIn: { viewers: e.target.checked } })} data-test="live-optin-viewers" />
                Show live viewers
              </label>
            </div>
            {sc.data.length > 0 && (
              <ul className="live-layout-data small" aria-label="The banner’s live numbers" data-test="live-banner-data">
                {sc.data.map((d) => (
                  <li key={d.key} title={d.why ?? ''}>
                    <span className="ellipsis">{d.label}</span>
                    <b className={d.state === 'unavailable' ? 'muted' : ''}>{d.state === 'unavailable' ? 'Unavailable' : d.words}</b>
                    <span className="muted ellipsis">{d.state === 'unavailable' ? (d.why ?? '') : `${STATE_WORD[d.state]}${d.at ? `, ${ago(d.at)}` : ''}`}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  )
}

// ---- Scenes: a whole setup each, one click or one key away ----
//
// Each scene keeps what is shared, the camera (on or off, which one), the banner (on or off, its
// template) and the whole arrangement. Its key (Ctrl+Alt+1…9 by default; not Ctrl+1…9, which
// browsers use to switch tabs) works from any app while this tab is open or the stream is live.

type SceneOp = Parameters<typeof api.liveScene>[1]

function SceneBar({ sc, pid, busy, scene, onRename, setError, setSaid }: { sc: LiveSceneView; pid: string; busy: Busy; scene: (key: string, op: SceneOp) => void; onRename: () => void; setError: (s: string) => void; setSaid: (s: string) => void }) {
  const [keying, setKeying] = useState(false)
  const [sure, setSure] = useState(false) // Delete asks once more
  const cur = sc.scenes.find((s) => s.id === sc.sceneId) ?? sc.scenes[0]
  const full = sc.scenes.length >= 9

  // Setting a key: the scene keys pause meanwhile (else pressing another scene's key would switch to it).
  useEffect(() => {
    if (!keying) return
    void api.liveScene(pid, { op: 'hold', on: true }).catch(() => undefined)
    const onKey = (e: KeyboardEvent) => {
      if (['Control', 'Alt', 'Shift', 'Meta', 'AltGraph'].includes(e.key)) return
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') return setKeying(false)
      const combo = comboOfKey(e)
      if (!combo) return setError(SET_KEY_HELP)
      setKeying(false)
      void api.liveScene(pid, { op: 'key', id: sc.sceneId, key: combo }).then((r) => (r.ok ? (setError(''), setSaid(r.words)) : setError(r.error)), (e2: Error) => setError(e2.message))
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      void api.liveScene(pid, { op: 'hold', on: false }).catch(() => undefined)
    }
  }, [keying, pid, sc.sceneId])
  useEffect(() => setSure(false), [sc.sceneId])

  return (
    <div className="live-scenes" role="group" aria-label="Scenes" data-tour="live-scenes" data-test="live-scenes">
      <div className="live-scene-list" data-test="live-scene">
        {sc.scenes.map((s) => {
          const on = s.id === sc.sceneId
          const tip = [s.name, s.hotkey ? `Key: ${s.hotkey}` : 'No key', s.share ? `Shares ${s.share}` : ''].filter(Boolean).join(' · ')
          return (
            <button key={s.id} className={`live-scene-chip${on ? ' on' : ''}`} aria-pressed={on} title={tip} onClick={() => !on && scene('scene', { op: 'pick', id: s.id })} data-test="live-scene-chip" data-id={s.id}>
              <span className="ellipsis">{s.name}</span>
              {s.hotkey && <kbd className="live-scene-key">{s.hotkey}</kbd>}
            </button>
          )
        })}
      </div>
      <div className="live-scene-tools">
        {/* the scene's key: the same chip (× inside) and Set as every camera and mic (LiveDevices.tsx) */}
        {cur && (
          <span className="live-shortcut" title={`The key for “${cur.name}”`} data-test="live-scene-shortcut">
            <ShortcutTools combo={cur.hotkey} waiting={keying} what={`“${cur.name}”`} stays="scene" test="live-scene" onToggle={() => (setError(''), setKeying(!keying))} onClear={() => scene('scene', { op: 'key', id: sc.sceneId, key: null })} />
          </span>
        )}
        <button className="small" disabled={busy.scene || full} onClick={() => scene('scene', { op: 'add' })} title={full ? 'Nine scenes at most: delete one first' : 'A new scene with this setup and the next free key'} data-test="live-scene-new">
          New
        </button>
        <button className="small" onClick={onRename} title={`Rename “${cur?.name ?? ''}”`}>
          Rename
        </button>
        {sc.scenes.length > 1 &&
          (sure ? (
            <button className="small danger-text" disabled={busy.scene} onClick={() => (setSure(false), scene('scene', { op: 'remove', id: sc.sceneId }))} data-test="live-scene-delete-sure">
              Delete “{cur?.name}”?
            </button>
          ) : (
            <button className="small" disabled={busy.scene} onClick={() => setSure(true)} title={`Delete “${cur?.name ?? ''}”`} data-test="live-scene-delete">
              Delete
            </button>
          ))}
      </div>
      {sc.keyProblems.map((p) => (
        <p key={p} className="error-line small live-scene-note" role="alert" data-test="live-scene-key-problem">
          {p}
        </p>
      ))}
    </div>
  )
}

// ---- The stage: the stream's picture, moving, with the boxes to drag on top ----

// Dynamic screen streaming: the still thumbnail is of the whole screen, so it is drawn larger than its
// box by the crop's shares and only its top-left part (what the stream shows) is inside.
function thumbCrop(c: LiveSceneView['screenCrop']): { className?: string; style?: CSSProperties } {
  if (!c || !(c.w > 0 && c.w <= 1 && c.h > 0 && c.h <= 1) || (c.w === 1 && c.h === 1)) return {}
  return { className: 'cropped', style: { width: `${100 / c.w}%`, height: `${100 / c.h}%` } }
}

interface StageProps {
  sc: LiveSceneView
  layout: LiveLayout // as saved (a drag shows in px)
  px: LayoutPixels // where the stream puts each part (with a box being dragged in its new place)
  order: LayerId[] // back to front
  W: number
  H: number
  startDrag: (part: Part, mode: 'move' | 'size', e: ReactPointerEvent<HTMLElement>) => void
  feedUrl: string | null // the screen's live feed
  camUrl: string | null // the camera's live picture
  camTurn: boolean
  mainCam: boolean // a camera is the main picture: it fills the frame, the screen layer is hidden
  camTitle: string
  camWords: string // what the camera spot says before its picture arrives
  fps: { current: number }
  sourceWords: string
  marks: { liveTag: boolean; brb: boolean; greyed: boolean }
}

function Stage(p: StageProps & { live: boolean; big?: boolean; note: string | null }) {
  const { sc, layout, px, order, W, H } = p
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const screenCanvas = useRef<HTMLCanvasElement>(null)
  const camCanvas = useRef<HTMLCanvasElement>(null)
  const [screenLive, setScreenLive] = useState(false)
  const [feedNote, setFeedNote] = useState<string | null>(null) // why there is no picture (main's plain line)
  const [camLive, setCamLive] = useState(false)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight })
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    measure()
    return () => ro.disconnect()
  }, [])

  // The shared screen's live pictures (only while this stage is the one on show).
  const feed = p.live ? p.feedUrl : null
  useEffect(() => {
    const c = screenCanvas.current
    if (!feed || !c) return
    let first = true
    const h = openScreenFeed(
      feed,
      c,
      () => p.fps.current,
      () => {
        if (!first) return
        first = false
        setScreenLive(true)
      },
      setFeedNote
    )
    return () => {
      h.close()
      setFeedNote(null)
    }
  }, [feed])

  // The camera's own decoded video, fitted with black bars as the stream fits it.
  const cam = p.live ? p.camUrl : null
  useEffect(() => {
    const c = camCanvas.current
    if (!cam || !c) return
    setCamLive(false)
    const h = openPreview(cam, c, (s: PreviewStats) => setCamLive(s.decoded > 0), () => undefined, { maxFps: () => p.fps.current })
    return () => h.close()
  }, [cam])

  const scale = size.w / W
  const scaleY = size.h / H // the stage has a border, so its inside is a hair off the stream's shape: each way scaled by its own size
  const seen = screenBounds(px)
  const fr = (r: Rect) => ({ left: pct(r.x / W), top: pct(r.y / H), width: pct(r.w / W), height: pct(r.h / H) })
  const tilt = px.tilt
  const screenStyle = tilt && scale > 0 && scaleY > 0 ? { left: 0, top: 0, width: `${tilt.content.w * scale}px`, height: `${tilt.content.h * scaleY}px`, transform: quadMatrix3d(tilt.content.w * scale, tilt.content.h * scaleY, tilt.quad.map(([x, y]) => [x * scale, y * scaleY] as [number, number])) } : fr(px.screen)
  // The pictures stack in the owner's order (the back one first); the boxes to grab sit above them
  // all, the smaller ones on top so a covered layer can still be reached.
  const zOf = (id: LayerId) => (order.indexOf(id) + 1) * 2
  const hits = [
    { id: 'screen', area: seen.w * seen.h },
    ...(px.camera ? [{ id: 'camera', area: px.camera.w * px.camera.h }] : []),
    ...(px.banner ? [{ id: 'banner', area: px.banner.w * px.banner.h }] : [])
  ].sort((a, b) => b.area - a.area)
  const hitZ = (id: string) => 10 + hits.findIndex((h) => h.id === id)
  const handle = (part: Part) => <span className="live-stage-size" onPointerDown={(e) => p.startDrag(part, 'size', e)} title="Drag to size" aria-hidden="true" />
  // where the camera's picture goes: the whole frame (the main picture) or the camera spot
  const camPlace = p.mainCam ? { left: 0, top: 0, width: '100%', height: '100%', zIndex: 1 } : px.camera ? { ...fr(px.camera), zIndex: zOf('camera') } : null
  const camWaiting = !p.camUrl || !camLive

  return (
    <div
      className={`live-stage${p.big ? ' live-stage-big' : ''}`}
      ref={ref}
      style={{ background: layout.background, aspectRatio: `${W} / ${H}`, ['--stage-aspect' as string]: String(W / H) }}
      data-test={p.big ? 'live-stage-big' : 'live-stage'}
      data-live={p.live && (!!feed || !!cam) ? 'on' : 'off'}
    >
      <div className={`live-stage-box live-stage-screen${layout.screen.box ? ' placed' : ''}`} style={{ ...fr(seen), zIndex: hitZ('screen') }} onPointerDown={(e) => p.startDrag('screen', 'move', e)} title="The shared screen: drag to move, drag the corner to size" data-test="live-stage-screen">
        {handle('screen')}
      </div>
      <div className={`live-stage-picture${p.marks.greyed ? ' greyed' : ''}`} style={{ ...screenStyle, zIndex: zOf('screen'), ...(p.mainCam ? { visibility: 'hidden' as const } : {}) }} aria-hidden="true" data-test="live-stage-picture">
        {sc.screenThumb ? <img src={sc.screenThumb} alt="" draggable={false} {...thumbCrop(sc.screenCrop)} /> : <span className="muted small">{p.sourceWords}</span>}
        <canvas ref={screenCanvas} className={`live-stage-feed${screenLive ? ' on' : ''}`} data-test="live-stage-feed" />
      </div>
      {p.marks.brb && (
        // the card viewers see instead of the shared picture: its words appear here, once
        <div className="live-stage-brb" style={{ ...(p.mainCam ? { left: 0, top: 0, width: '100%', height: '100%' } : fr(seen)), zIndex: (p.mainCam ? 1 : zOf('screen')) + 1 }} data-test="live-stage-brb">
          <div>
            <span className="live-wordmark" aria-label="Evani">
              <span className="e">E</span>
              <span className="v">v</span>
              <span className="a">a</span>
              <span className="n">n</span>
              <span className="i">i</span>
            </span>
            <p>Be right back</p>
            <small>The stream is still on. Stay tuned.</small>
          </div>
        </div>
      )}
      <LiveIntroStage />
      {p.marks.liveTag && (
        <span className="live-stage-livetag" aria-label="Live" data-test="live-stage-livetag">
          LIVE
        </span>
      )}
      {feedNote && !p.mainCam && !p.marks.brb && (
        <div className="live-stage-feed-note small" style={{ ...fr(seen), zIndex: zOf('screen') + 1 }} role="status" title={feedNote} data-test="live-stage-feed-note">
          <span>{feedNote}</span>
        </div>
      )}
      {camPlace && (
        <div className={`live-stage-camera${camWaiting ? ' waiting' : ''}${p.mainCam ? ' main' : ''}`} style={camPlace} aria-hidden="true" data-test="live-stage-camera-picture" title={p.camTitle}>
          <canvas ref={camCanvas} className={p.camTurn ? 'turned' : ''} data-test="live-stage-camera-video" />
          {camWaiting && <span className="live-stage-wait ellipsis small">{p.mainCam || px.camera ? p.camWords : ''}</span>}
        </div>
      )}
      {px.camera && (
        <div className="live-stage-box live-stage-camera-hit" style={{ ...fr(px.camera), zIndex: hitZ('camera') }} onPointerDown={(e) => p.startDrag('camera', 'move', e)} title={`${p.camTitle}: drag to move, drag the corner to size`} data-test="live-stage-camera">
          {handle('camera')}
        </div>
      )}
      {px.banner && (
        <div className="live-stage-banner" style={{ ...fr(px.banner), zIndex: zOf('banner') }} data-test="live-stage-banner">
          {sc.bannerPreview ? <iframe src={sc.bannerPreview} title="The banner" tabIndex={-1} /> : <span className="muted small">{sc.bannerProblems[0] ?? 'Banner'}</span>}
          <div className="live-stage-box live-stage-banner-grip" style={{ zIndex: hitZ('banner') }} onPointerDown={(e) => p.startDrag('banner', 'move', e)} title="The banner: drag to place it anywhere">
            {layout.banner.dock === 'free' && handle('banner')}
          </div>
        </div>
      )}
      {p.note && (
        <span className="live-stage-note small" data-test="live-stage-note">
          {p.note}
        </span>
      )}
    </div>
  )
}

// "Open bigger": the same stage over the whole window, the stream's shape kept (bars around it, never
// cut off). Esc, Close or a click beside the picture closes it.
function BigView({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const close = useRef<HTMLButtonElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => {
    close.current?.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      onCloseRef.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
  return (
    <div className="live-big" role="dialog" aria-modal="true" aria-label="The stream picture, bigger" data-test="live-stage-big-view" onPointerDown={(e) => e.target === e.currentTarget && onCloseRef.current()}>
      <div className="live-big-head">
        <b>Stream preview</b>
        <span className="small live-big-hint ellipsis" title="What goes out: the shared screen, the camera and the banner. Drag the boxes to move them. Esc closes.">
          What goes out: the shared screen, the camera and the banner. Drag the boxes to move them. Esc closes.
        </span>
        <button ref={close} className="small" onClick={() => onCloseRef.current()} data-test="live-stage-close-big">
          Close
        </button>
      </div>
      <div className="live-big-fit" onPointerDown={(e) => e.target === e.currentTarget && onCloseRef.current()}>
        {children}
      </div>
    </div>
  )
}

// The layers as a small list, the front one on top. Drag a row up or down (the stage shows it as you
// go), or focus a row and press Alt+Up / Alt+Down. Saved with the layout; a stream that is live
// re-stacks at once.
const LAYER_HINT: Record<LayerId, string> = { camera: 'the camera spot', screen: 'what you share', banner: 'the banner strip' }

function LayerList({ order, on, onPreview, onCommit }: { order: LayerId[]; on: Record<LayerId, boolean>; onPreview: (o: LayerId[] | null) => void; onCommit: (o: LayerId[]) => void }) {
  const list = useRef<HTMLUListElement>(null)
  const [dragging, setDragging] = useState<LayerId | null>(null)
  const front = [...order].reverse() // the list: front first
  const nudge = (id: LayerId, by: number) => {
    const at = front.indexOf(id)
    const to = Math.max(0, Math.min(front.length - 1, at + by))
    if (to !== at) onCommit(moveInList(order, id, to))
  }
  const start = (id: LayerId, e: ReactPointerEvent<HTMLLIElement>) => {
    if (e.button !== 0 || !list.current) return
    e.preventDefault()
    const target = e.currentTarget
    target.focus({ preventScroll: true })
    try {
      target.setPointerCapture(e.pointerId)
    } catch {
      // a pointer the browser doesn't know (synthetic): the drag still follows it over the row
    }
    const base = order
    let latest = base
    setDragging(id)
    const move = (ev: PointerEvent) => {
      const box = list.current?.getBoundingClientRect()
      if (!box || box.height <= 0) return
      const row = box.height / base.length
      const to = Math.max(0, Math.min(base.length - 1, Math.floor((ev.clientY - box.top) / row)))
      latest = moveInList(base, id, to)
      onPreview(latest)
    }
    const end = () => {
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', end)
      target.removeEventListener('pointercancel', end)
      setDragging(null)
      onCommit(latest)
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', end)
    target.addEventListener('pointercancel', end)
  }
  return (
    <div className="live-layout-row live-layers" role="group" aria-label="Layer order" data-test="live-layers" data-tour="live-layers">
      <span className="small muted live-layers-label">Layers</span>
      <ul className="live-layer-list" ref={list} data-test="live-layer-list">
        {front.map((id, i) => (
          <li
            key={id}
            className={`live-layer-row${dragging === id ? ' dragging' : ''}${on[id] ? '' : ' off'}`}
            tabIndex={0}
            data-test={`live-layer-${id}`}
            aria-label={`${LAYER_LABEL[id]}, ${i === 0 ? 'front' : i === front.length - 1 ? 'back' : 'middle'} layer. Alt plus Up or Down moves it.`}
            title={`${LAYER_LABEL[id]}: drag up or down, or press Alt+Up / Alt+Down`}
            onPointerDown={(e) => start(id, e)}
            onKeyDown={(e) => {
              if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return
              e.preventDefault()
              nudge(id, e.key === 'ArrowUp' ? -1 : 1)
            }}
          >
            <span className="live-layer-grip" aria-hidden="true">
              ⋮⋮
            </span>
            <span className="live-layer-name ellipsis">{LAYER_LABEL[id]}</span>
            <span className="live-layer-hint small muted ellipsis">{on[id] ? (i === 0 ? 'front' : i === front.length - 1 ? 'back' : LAYER_HINT[id]) : 'off'}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
