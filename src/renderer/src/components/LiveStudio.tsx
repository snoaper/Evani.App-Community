// Evani Live › Live Studio (the redesign's first tab, owner 2026-12-07; its mock-ups: on air, offline and
// the Review stream modal). Per project: the composed preview (the moving stage of LiveLayoutPanel.tsx,
// so what shows is what goes out), the controls under it (Share source, Mic, Camera, Audio mixer, Full
// screen), the scene strip (Intro, Screen + camera, Screen only, Camera only, Break, then the owner's own
// scenes), under it the music player (LiveMusicPlayer.tsx, two tiles' size) with the picture size and
// rate on the right, and beside it This stream and Readiness, or while live Chat and Health. Going live and ending
// always go through a review or a confirm step. Narrow (about 700 px): preview first, then the controls,
// then a scene strip that scrolls sideways; This stream, Chat and Health move into a drawer.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { LiveResult, LiveView, LivePrivacy, LiveSource } from '../../../shared/liveStream'
import { PRIVACY_HELP, PRIVACY_NAME, TITLE_MAX } from '../../../shared/liveStream'
import { readyChecks, wholeScreenId, type ReadyCheck } from '../../../shared/liveGoLive'
import { STANDARD_SCENES, isStandardScene } from '../../../shared/liveLayout'
import { bitrateSource, kbpsWords } from '../../../shared/liveBitrate'
import { watchLinkText } from '../../../shared/liveWatchLink'
import { api } from '../util'
import Dictate from './Dictate'
import LiveLayoutPanel from './LiveLayoutPanel'
import { LiveSoundMixer } from './LiveSoundMixer'
import { introCall, useIntro } from './LiveIntroVideo'
import { LiveBitrateRuler } from './LiveBitrateRuler'
import { ChatPane } from './LiveChat'
import { YT_CATEGORIES, cleanTags, scheduledPlanOf, todaysPlan } from '../../../shared/liveShow'
import { ScriptRunning } from './LiveScripts'
import { LiveMusicPlayer } from './LiveMusicPlayer'

export type Act = (key: string, fn: () => Promise<LiveResult | { ok: boolean }>, ok?: string) => void
export type Busy = Record<string, boolean>
export type LiveTab = 'studio' | 'project' | 'computer'

const TEST_ID = 'test:bars'
const PRIV_ORDER: LivePrivacy[] = ['public', 'unlisted', 'private']
const two = (n: number) => String(n).padStart(2, '0')
// The on-air timer: always hours, minutes and seconds ("00:18:42").
export const clockWords = (s: number): string => {
  const t = Math.max(0, Math.floor(s))
  return `${two(Math.floor(t / 3600))}:${two(Math.floor((t % 3600) / 60))}:${two(t % 60)}`
}
export const formatWords = (v: LiveView): { size: string; fps: string } => {
  const id = v.quality?.current ?? `${v.settings.height}p${v.settings.fps}`
  const m = /^(\d+)p(\d+)$/.exec(id)
  return m ? { size: `${m[1]}p`, fps: `${m[2]} fps` } : { size: `${v.settings.height}p`, fps: `${v.settings.fps} fps` }
}

function kindWord(s: LiveSource): string {
  if (s.kind === 'screen') return s.primary ? 'Main display' : 'Display'
  if (s.kind === 'game') return s.app ? `Game · ${s.app}` : 'Game'
  if (s.kind === 'window') return s.app ? `Window · ${s.app}` : 'Window'
  return 'Test picture'
}

// ---- A small menu under a control: closes on Esc or a click outside ----

function Pop({ open, onClose, children, label, wide, test }: { open: boolean; onClose: () => void; children: ReactNode; label: string; wide?: boolean; test: string }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (e.stopPropagation(), onClose())
    const down = (e: PointerEvent) => {
      const el = box.current
      if (el && !el.contains(e.target as Node) && !(e.target as HTMLElement).closest?.('[data-pop-anchor]')) onClose()
    }
    window.addEventListener('keydown', key, true)
    window.addEventListener('pointerdown', down, true)
    return () => {
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('pointerdown', down, true)
    }
  }, [open, onClose])
  if (!open) return null
  return (
    <div ref={box} className={`ls-pop${wide ? ' wide' : ''}`} role="dialog" aria-label={label} data-test={test}>
      {children}
    </div>
  )
}

// ---- The microphone's level, read in this window (only while a meter is on screen) ----

export function useMicLevel(name: string | null, on: boolean): number | null {
  const [level, setLevel] = useState<number | null>(null)
  useEffect(() => {
    if (!on || !navigator.mediaDevices?.getUserMedia) {
      setLevel(null)
      return
    }
    let stop = false
    let stream: MediaStream | null = null
    let ctx: AudioContext | null = null
    let raf = 0
    void (async () => {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices().catch(() => [] as MediaDeviceInfo[])
        const plain = (name ?? '').replace(/\s*\(default\)\s*$/i, '').toLowerCase()
        const match = plain ? devices.find((d) => d.kind === 'audioinput' && d.label && d.label.toLowerCase().includes(plain)) : undefined
        stream = await navigator.mediaDevices.getUserMedia({ audio: match ? { deviceId: { exact: match.deviceId } } : true, video: false })
        if (stop) return
        ctx = new AudioContext()
        const an = ctx.createAnalyser()
        an.fftSize = 512
        ctx.createMediaStreamSource(stream).connect(an)
        const buf = new Float32Array(an.fftSize)
        const tick = () => {
          an.getFloatTimeDomainData(buf)
          let sum = 0
          for (const x of buf) sum += x * x
          const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9)
          setLevel(Math.max(0, Math.min(1, (db + 60) / 60)))
          raf = requestAnimationFrame(tick)
        }
        tick()
      } catch {
        if (!stop) setLevel(null)
      }
    })()
    return () => {
      stop = true
      cancelAnimationFrame(raf)
      stream?.getTracks().forEach((t) => t.stop())
      void ctx?.close().catch(() => undefined)
    }
  }, [name, on])
  return level
}

export function LevelMeter({ level, test }: { level: number | null; test: string }) {
  const bars = 16
  const lit = level === null ? 0 : Math.round(level * bars)
  return (
    <span className={`ls-meter${level === null ? ' off' : ''}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((level ?? 0) * 100)} aria-label="Microphone level" title={level === null ? 'No level yet: the microphone isn’t open here' : 'Microphone level'} data-test={test}>
      {Array.from({ length: bars }, (_, i) => (
        <span key={i} className={i < lit ? (i >= bars - 3 ? 'on hot' : 'on') : ''} />
      ))}
    </span>
  )
}

// ---- The scene strip ----

type StripItem = { id: string; name: string; kind: 'intro' | 'scene' | 'break'; icon: string; key?: string | null; missing?: boolean }

function stripItems(v: LiveView): StripItem[] {
  const sc = v.scene
  const scenes = sc?.scenes ?? []
  const std: StripItem[] = STANDARD_SCENES.map((s) => {
    const have = scenes.find((x) => x.id === s.id)
    return { id: s.id, name: s.name, kind: 'scene', icon: s.id === 'screen-camera' ? '▣◉' : s.id === 'screen-only' ? '▣' : '◉', key: have?.hotkey ?? null, missing: !have }
  })
  const own: StripItem[] = scenes.filter((x) => !isStandardScene(x.id)).map((x) => ({ id: x.id, name: x.name, kind: 'scene', icon: '◆', key: x.hotkey }))
  return [{ id: 'intro', name: 'Intro', kind: 'intro', icon: '▶' }, ...std, { id: 'break', name: 'Break', kind: 'break', icon: '☕' }, ...own]
}

// ---- Live Studio ----

export interface StudioProps {
  view: LiveView
  pid: string
  projectName: string
  visible: boolean
  busy: Busy
  act: Act
  narrow: boolean
  uptime: number
  previewBreak: boolean
  setPreviewBreak: (on: boolean) => void
  onReview: (scene?: string) => void // scene: the opening scene to use (a loaded plan's)
  onEnd: () => void
  setTab: (t: LiveTab) => void
  onEditDetails: () => void
  ask?: { what: 'share' | 'mic'; n: number } // a fix elsewhere (the review's checks) opens a picker here
}

export default function LiveStudio(p: StudioProps) {
  const { view, pid, busy, act, narrow } = p
  const phase = view.phase
  const live = phase === 'live'
  const streaming = live || phase === 'starting'
  const [pop, setPop] = useState<null | 'share' | 'mic' | 'camera' | 'mixer'>(null)
  const [full, setFull] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const [side, setSide] = useState<'chat' | 'health'>('health')
  const tiles = useRef<HTMLDivElement>(null)
  const root = useRef<HTMLDivElement>(null)
  // while live the right column (the chat) ends where the scene tiles end (owner, 2026-12-08)
  const [sideH, setSideH] = useState<number | null>(null)
  useLayoutEffect(() => {
    const t = tiles.current
    const r = root.current
    if (!t || !r || narrow || !(phase === 'live' || phase === 'starting')) return setSideH(null)
    const measure = () => setSideH(Math.round(t.getBoundingClientRect().bottom - r.getBoundingClientRect().top))
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(t)
    ro.observe(r)
    return () => ro.disconnect()
  }, [narrow, phase])
  const intro = useIntro()
  const sc = view.scene
  const layout = sc?.layout
  useEffect(() => {
    if (p.ask) setPop(p.ask.what)
  }, [p.ask?.n]) // eslint-disable-line react-hooks/exhaustive-deps

  // the three standard scenes are made once, from the layout on show (the owner's own scenes stay)
  const missing = !!sc && STANDARD_SCENES.some((s) => !sc.scenes.some((x) => x.id === s.id))
  const asked = useRef<string | null>(null)
  useEffect(() => {
    if (!missing || !p.visible || asked.current === pid) return
    asked.current = pid
    void api.liveScene(pid, { op: 'standard' }).catch(() => undefined)
  }, [missing, pid, p.visible])

  // the intro ends: the scene picked for after it (Project Setup › Show setup), while live
  const wasPlaying = useRef(false)
  useEffect(() => {
    const playing = !!intro?.playing
    if (wasPlaying.current && !playing && live) {
      const to = view.settings.introThen ?? view.settings.startScene
      if (to && to !== 'intro' && sc?.scenes.some((x) => x.id === to) && to !== sc.sceneId) act('scene', () => api.liveScene(pid, { op: 'pick', id: to }))
    }
    wasPlaying.current = playing
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intro?.playing])

  const lostCard = live && view.lost?.shows === 'card'
  const onBreak = !!view.onBreak
  const introOn = !!intro && (intro.playing || intro.armed)
  const current = introOn ? 'intro' : onBreak || p.previewBreak || lostCard ? 'break' : (sc?.sceneId ?? '')

  const pick = (it: StripItem) => {
    if (it.kind === 'intro') {
      if (!intro?.file) {
        p.setTab('project')
        return
      }
      act('intro', async () => {
        const r = await introCall({ kind: introOn ? 'stop' : 'play' })
        return r.ok ? { ok: true } : r
      })
      return
    }
    if (it.kind === 'break') {
      if (live) act('break', () => api.liveBreak(pid, !onBreak), onBreak ? 'Back from the break.' : 'Break: viewers see the Be right back card.')
      else p.setPreviewBreak(!p.previewBreak)
      return
    }
    if (it.missing) {
      act('scene', async () => api.liveScene(pid, { op: 'standard' }))
      return
    }
    act('scene', async () => {
      if (onBreak) await api.liveBreak(pid, false)
      p.setPreviewBreak(false)
      if (introOn) await introCall({ kind: 'stop' })
      return api.liveScene(pid, { op: 'pick', id: it.id })
    })
  }

  // ---- what the preview says over the picture ----
  const src = view.sourceId ? view.sources.find((s) => s.id === view.sourceId) : undefined
  const closed = !!view.sourceId && !src && view.sourceId !== TEST_ID && view.sources.length > 0 && !view.sourceId.startsWith('link:') && !view.sourceId.startsWith('webcam:') && !view.sourceId.startsWith('phone:')
  const overlay = (
    <>
      {live && (
        <span className="ls-onair" data-test="ls-onair">
          <span className="ls-onair-dot" aria-hidden="true" />
          On air
        </span>
      )}
      {(p.previewBreak || onBreak) && !lostCard && (
        <div className="ls-brb" data-test="ls-brb">
          <b>Be right back</b>
          <small>{onBreak ? 'Viewers see this card. The stream is still on.' : 'Preview of the Break scene.'}</small>
        </div>
      )}
      {closed && !live && (
        <div className="ls-closed" role="status" data-test="ls-window-closed">
          <span>Window closed</span>
          <span aria-hidden="true">·</span>
          <button type="button" className="text-button" onClick={() => setPop('share')} data-test="ls-window-closed-pick">
            Choose another source
          </button>
        </div>
      )}
    </>
  )

  const items = stripItems(view)
  const fmt = formatWords(view)
  const dev = streamDevicesOf(view)
  const panel = streaming ? <LivePanel {...p} side={side} setSide={setSide} /> : <OfflinePanel {...p} onShare={() => setPop('share')} onMic={() => setPop('mic')} />

  return (
    <div ref={root} className={`ls${narrow ? ' ls-narrow' : ''}${streaming ? ' ls-streaming' : ''}`} style={sideH ? ({ '--ls-side-h': `${sideH}px` } as CSSProperties) : undefined} data-test="live-studio">
      <div className="ls-main">
        {streaming && <StatusBar view={view} />}
        <div className="ls-preview">
          {sc ? (
            <LiveLayoutPanel view={view} pid={pid} visible={p.visible} busy={busy} act={act} mode="studio" bigOpen={full} onBig={setFull} overlay={overlay} />
          ) : (
            <div className="ls-preview-empty muted">Loading the preview…</div>
          )}
        </div>

        <div className="ls-controls" role="toolbar" aria-label="Stream controls" data-test="ls-controls">
          <span className="ls-ctl-wrap">
            <button type="button" className="ls-ctl" data-pop-anchor aria-expanded={pop === 'share'} onClick={() => setPop(pop === 'share' ? null : 'share')} data-test="ls-share" data-tour="live-share" title={src ? `Sharing ${src.title}` : 'Pick what to share'}>
              <span className="ls-ico" aria-hidden="true">▭</span>
              <span className="ellipsis">Share source</span>
              <span className="ls-caret" aria-hidden="true">▾</span>
            </button>
            <Pop open={pop === 'share'} onClose={() => setPop(null)} label="Share source" wide test="ls-share-pop">
              <SharePicker view={view} pid={pid} busy={busy} act={act} onDone={() => setPop(null)} />
            </Pop>
          </span>
          <DeviceToggle
            kind="mic"
            on={view.settings.mic}
            label={view.settings.mic ? 'Mic on' : 'Mic off'}
            overridden={dev.mic.overridden ? dev.mic.name : null}
            onToggle={() => act('set:mic', () => api.liveSetSettings(pid, { mic: !view.settings.mic }), view.settings.mic ? 'Microphone off.' : 'Microphone on.')}
            menuOpen={pop === 'mic'}
            onMenu={() => setPop(pop === 'mic' ? null : 'mic')}
            onClose={() => setPop(null)}
            menu={
              <DeviceMenu
                title="Microphone for this stream only"
                note="Computer Setup stays the default for every stream."
                rows={[{ id: 'computer', name: `Computer Setup’s: ${dev.mic.computerName}` }, { id: '', name: 'The default microphone' }, ...view.mics.map((m) => ({ id: m.id, name: m.name }))]}
                current={dev.mic.overridden ? (view.show?.extras.mic?.id ?? '') : 'computer'}
                onPick={(id) => (setPop(null), act('device:mic', () => api.liveShow(pid, { op: 'device', value: { which: 'mic', id } }), id === 'computer' ? 'Back to Computer Setup’s microphone.' : 'Microphone picked for this stream only.'))}
                test="ls-mic-menu"
              />
            }
          />
          <DeviceToggle
            kind="camera"
            on={!!layout?.camera.on}
            label={layout?.camera.on ? 'Camera on' : 'Camera off'}
            overridden={dev.camera.overridden ? dev.camera.name : null}
            disabled={!sc}
            onToggle={() => act('layout:cameraOn', async () => api.liveSetLayout(pid, { layout: { camera: { on: !layout?.camera.on } } }))}
            menuOpen={pop === 'camera'}
            onMenu={() => setPop(pop === 'camera' ? null : 'camera')}
            onClose={() => setPop(null)}
            menu={
              <DeviceMenu
                title="Camera for this stream only"
                note="Computer Setup stays the default for every stream."
                rows={[{ id: 'computer', name: `Computer Setup’s: ${dev.camera.computerName}` }, ...(sc?.cameras ?? []).map((c) => ({ id: c.id, name: c.title }))]}
                current={dev.camera.overridden ? (view.show?.extras.camera?.id ?? '') : 'computer'}
                empty="No camera plugged in"
                onPick={(id) => (setPop(null), act('device:camera', () => api.liveShow(pid, { op: 'device', value: { which: 'camera', id } }), id === 'computer' ? 'Back to Computer Setup’s camera.' : 'Camera picked for this stream only.'))}
                test="ls-camera-menu"
              />
            }
          />
          <label className="ls-ctl ls-banner-toggle">
            <input
              type="checkbox"
              checked={!!layout?.banner.on}
              disabled={!sc}
              onChange={(e) => {
                const on = e.currentTarget.checked
                act('layout:bannerOn', () => api.liveSetLayout(pid, { layout: { banner: { on } } }))
              }}
              data-test="ls-banner-on"
            />
            <span className="ellipsis">Show banner</span>
          </label>
          <span className="ls-ctl-wrap">
            <button type="button" className="ls-ctl" data-pop-anchor aria-expanded={pop === 'mixer'} onClick={() => setPop(pop === 'mixer' ? null : 'mixer')} data-test="ls-mixer">
              <span className="ls-ico" aria-hidden="true">≡</span>
              <span className="ellipsis">Audio mixer</span>
            </button>
            <Pop open={pop === 'mixer'} onClose={() => setPop(null)} label="Audio mixer" wide test="ls-mixer-pop">
              <MixerPop view={view} pid={pid} act={act} />
            </Pop>
          </span>
          <button type="button" className="ls-ctl" onClick={() => setFull(true)} title="See the preview full screen (Esc returns)" data-test="ls-fullscreen" disabled={!sc}>
            <span className="ls-ico" aria-hidden="true">⛶</span>
            <span className="ellipsis">Full screen</span>
          </button>
        </div>

        <div className="ls-scenes-wrap" data-scroll-x>
          <div ref={tiles} className="ls-scenes" role="group" aria-label="Scenes" data-test="ls-scenes" data-tour="live-scenes">
            {items.map((it) => {
              const on = it.id === current
              const title = it.kind === 'intro' ? (intro?.file ? `Intro: ${intro.name ?? 'your intro video'}${live ? '' : ' (offline: previews it, then plays as you go live)'}` : 'Pick an intro video in Project Setup') : it.kind === 'break' ? 'Be right back card' : it.missing ? 'Make this scene from the layout on show' : `${it.name}${it.key ? ` · ${it.key}` : ''}`
              return (
                <button key={it.id} type="button" className={`ls-scene${on ? ' on' : ''}${it.kind !== 'scene' || isStandardScene(it.id) ? '' : ' own'}`} aria-pressed={on} title={title} disabled={busy.scene || busy.break || busy.intro} onClick={() => pick(it)} data-test="ls-scene" data-id={it.id}>
                  <span className="ls-scene-ico" aria-hidden="true">
                    {it.icon}
                  </span>
                  <span className="ls-scene-name ellipsis">{it.name}</span>
                </button>
              )
            })}
          </div>
        </div>
        <div className="ls-under" data-test="ls-under">
          <LiveMusicPlayer view={view} pid={pid} act={act} tiles={tiles} />
          <div className="ls-format small muted" data-test="ls-format">
            {fmt.size} · {fmt.fps}
          </div>
        </div>
      </div>

      {narrow ? (
        <>
          <button type="button" className="ls-drawer-btn" aria-expanded={drawer} onClick={() => setDrawer(!drawer)} data-test="ls-drawer-open">
            {streaming ? 'Chat and health' : 'This stream and readiness'}
            <span aria-hidden="true">{drawer ? '▴' : '▾'}</span>
          </button>
          {drawer && (
            <div className="ls-drawer" role="dialog" aria-label="Stream panel" data-test="ls-drawer">
              <div className="ls-drawer-head">
                <b>{streaming ? 'Chat and health' : 'This stream'}</b>
                <span className="spacer" />
                <button type="button" className="small" onClick={() => setDrawer(false)} data-test="ls-drawer-close">
                  Close
                </button>
              </div>
              {panel}
            </div>
          )}
        </>
      ) : (
        <aside className="ls-side" data-test="ls-side">
          {panel}
        </aside>
      )}
    </div>
  )
}

// ---- Mic and Camera: a toggle that acts at once, an arrow for this stream's device ----

// Which microphone and camera this stream uses, and whether it is this stream's own pick (Live Studio's arrows)
// or Computer Setup's default.
export function streamDevicesOf(view: LiveView): { mic: { overridden: boolean; name: string; computerName: string }; camera: { overridden: boolean; name: string; computerName: string } } {
  const ex = view.show?.extras
  const micName = (id: string | null) => (id ? (view.mics.find((m) => m.id === id)?.name ?? 'A microphone that isn’t plugged in') : 'the default microphone')
  const camName = (id: string | null | undefined) => (id ? (view.scene?.cameras.find((c) => c.id === id)?.title ?? 'A camera that isn’t plugged in') : 'none picked')
  const computerCam = view.settings.cameraId ?? null
  return {
    mic: { overridden: !!ex?.mic, name: ex?.mic ? micName(ex.mic.id) : micName(view.settings.micId), computerName: micName(view.settings.micId) },
    camera: { overridden: !!ex?.camera, name: ex?.camera ? camName(ex.camera.id) : camName(computerCam), computerName: camName(computerCam) }
  }
}

function DeviceToggle(p: { kind: 'mic' | 'camera'; on: boolean; label: string; overridden?: string | null; disabled?: boolean; onToggle: () => void; menuOpen: boolean; onMenu: () => void; onClose: () => void; menu: ReactNode }) {
  return (
    <span className={`ls-ctl-wrap ls-dev${p.on ? '' : ' off'}${p.overridden ? ' over' : ''}`} data-tour={p.kind === 'mic' ? 'live-mic' : 'live-camera'}>
      <button type="button" className="ls-ctl ls-dev-main" aria-pressed={p.on} disabled={p.disabled} onClick={p.onToggle} title={p.overridden ? `This stream only: ${p.overridden}` : undefined} data-test={`ls-${p.kind}`}>
        <span className="ls-ico" aria-hidden="true">
          {p.kind === 'mic' ? '🎙' : '🎥'}
        </span>
        <span className="ellipsis">{p.label}</span>
        {p.overridden && (
          <span className="ls-over-dot" role="img" aria-label="Changed for this stream only" data-test={`ls-${p.kind}-overridden`} />
        )}
      </button>
      <button type="button" className="ls-ctl ls-dev-arrow" data-pop-anchor aria-expanded={p.menuOpen} aria-label={p.kind === 'mic' ? 'Pick another microphone' : 'Pick another camera'} disabled={p.disabled} onClick={p.onMenu} data-test={`ls-${p.kind}-pick`}>
        ▾
      </button>
      <Pop open={p.menuOpen} onClose={p.onClose} label={p.kind === 'mic' ? 'Microphone' : 'Camera'} test={`ls-${p.kind}-pop`}>
        {p.menu}
      </Pop>
    </span>
  )
}

function DeviceMenu({ title, note, rows, current, onPick, empty, test }: { title: string; note?: string; rows: { id: string; name: string }[]; current: string; onPick: (id: string) => void; empty?: string; test: string }) {
  return (
    <div className="ls-menu" data-test={test}>
      <b className="small">{title}</b>
      {note && <span className="small muted">{note}</span>}
      {rows.length <= 1 && <p className="small muted">{empty ?? 'None found'}</p>}
      {rows.map((r) => (
        <button key={r.id || 'default'} type="button" className={`ls-menu-row${r.id === current ? ' on' : ''}`} aria-pressed={r.id === current} onClick={() => onPick(r.id)} title={r.name}>
          <span className="ls-menu-tick" aria-hidden="true">
            {r.id === current ? '✓' : ''}
          </span>
          <span className="ellipsis">{r.name}</span>
        </button>
      ))}
    </div>
  )
}

// ---- Share source: thumbnails of displays, windows and linked displays; click to preview, then Use ----

function SharePicker({ view, pid, busy, act, onDone }: { view: LiveView; pid: string; busy: Busy; act: Act; onDone: () => void }) {
  const [sel, setSel] = useState<string | null>(view.sourceId)
  const shown = view.sources.filter((s) => s.kind !== 'test')
  const groups: { name: string; rows: { id: string; title: string; sub: string; thumb?: string }[] }[] = [
    { name: 'Displays', rows: shown.filter((s) => s.kind === 'screen').map((s) => ({ id: s.id, title: s.title, sub: kindWord(s), thumb: s.thumb })) },
    { name: 'Windows', rows: shown.filter((s) => s.kind === 'window' || s.kind === 'game').map((s) => ({ id: s.id, title: s.title, sub: kindWord(s), thumb: s.thumb })) },
    { name: 'Linked displays', rows: (view.link?.sources ?? []).map((s) => ({ id: s.id, title: s.name, sub: `Evani.Link · ${s.width} × ${s.height}` })) }
  ]
  const all = groups.flatMap((g) => g.rows)
  const picked = all.find((r) => r.id === sel) ?? null
  return (
    <div className="ls-share" data-test="ls-share-picker">
      <div className="ls-share-list">
        {groups.map((g) => (
          <div key={g.name} className="ls-share-group">
            <b className="small muted">{g.name}</b>
            {g.rows.length === 0 ? (
              <p className="small muted">{g.name === 'Linked displays' ? 'No linked PC is sharing its screen.' : 'None found.'}</p>
            ) : (
              <div className="ls-share-grid" role="listbox" aria-label={g.name}>
                {g.rows.map((r) => (
                  <button key={r.id} type="button" role="option" aria-selected={r.id === sel} className={`ls-share-item${r.id === sel ? ' on' : ''}${r.id === view.sourceId ? ' current' : ''}`} onClick={() => setSel(r.id)} title={r.title} data-test="ls-share-item" data-id={r.id}>
                    <span className="ls-share-thumb">{r.thumb ? <img src={r.thumb} alt="" draggable={false} /> : <span className="small muted">No picture</span>}</span>
                    <span className="ls-share-title ellipsis">{r.title}</span>
                    <span className="ls-share-sub small muted ellipsis">{r.id === view.sourceId ? 'In use' : r.sub}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
      <div className="ls-share-foot">
        <span className="ls-share-big">{picked && 'thumb' in picked && picked.thumb ? <img src={picked.thumb} alt="" draggable={false} /> : <span className="small muted">{picked ? picked.title : 'Click a source to preview it'}</span>}</span>
        <div className="ls-share-actions">
          <span className="small ellipsis" title={picked?.title}>
            {picked ? picked.title : 'Nothing picked'}
          </span>
          <button type="button" className="text-button small" disabled={busy.refresh} onClick={() => act('refresh', async () => ({ ok: !!(await api.liveRefresh(pid)) }))}>
            Refresh
          </button>
          <button type="button" className="primary" disabled={!sel || sel === view.sourceId || busy.source} onClick={() => (onDone(), act('source', () => api.liveSetSource(pid, sel as string), `Sharing ${picked?.title ?? 'it'}.`))} data-test="ls-share-use">
            Use source
          </button>
        </div>
      </div>
    </div>
  )
}

// ---- Audio mixer: mic, desktop, intro and soundtrack (the existing mixer, with the intro's channel) ----

function MixerPop({ view, pid, act }: { view: LiveView; pid: string; act: Act }) {
  const intro = useIntro()
  const level = useMicLevel(view.mics.find((m) => m.id === view.settings.micId)?.name ?? null, view.settings.mic)
  const [vol, setVol] = useState<number | null>(null)
  useEffect(() => {
    void introCall({ kind: 'get' })
  }, [])
  const shown = vol ?? Math.round((intro?.volume ?? 1) * 100)
  return (
    <div className="ls-mixer" data-test="ls-mixer-body">
      <div className="ls-mix-meter">
        <span className="small">Microphone level</span>
        <LevelMeter level={view.settings.mic ? level : null} test="ls-mix-mic-meter" />
      </div>
      <LiveSoundMixer view={view} pid={pid} act={act} />
      <div className="ls-mix-intro" data-test="ls-mix-intro">
        <strong>Intro</strong>
        <span className="small muted ellipsis" title={intro?.file ?? ''}>
          {intro?.name ?? 'No intro video'}
        </span>
        <input type="range" min={0} max={200} step={5} value={shown} disabled={!intro?.file} onChange={(e) => setVol(Number(e.target.value))} onPointerUp={() => vol !== null && void introCall({ kind: 'volume', volume: vol / 100 }).then(() => setVol(null))} onKeyUp={() => vol !== null && void introCall({ kind: 'volume', volume: vol / 100 }).then(() => setVol(null))} aria-label="Intro volume" />
        <span className="small">{shown}%</span>
        <button type="button" className="small" disabled={!intro?.file} onClick={() => void introCall({ kind: 'volume', volume: shown === 0 ? 1 : 0 })}>
          {shown === 0 ? 'Unmute' : 'Mute'}
        </button>
      </div>
    </div>
  )
}

// ---- While live: the status bar over the preview ----

function viewersWords(v: LiveView): string {
  const d = v.scene?.data.find((x) => x.key === 'youtube.liveViewers')
  return d && d.state !== 'unavailable' && d.words ? `${d.words} watching` : 'Viewers: Unavailable'
}

function connectionWords(v: LiveView): { words: string; tone: string } {
  const h = v.health
  if (v.phase === 'starting') return { words: 'Connecting…', tone: 'warn' }
  if (!h) return { words: 'Connection: Unavailable', tone: 'off' }
  if (h.word === 'Reconnecting') return { words: 'Reconnecting', tone: 'warn' }
  if (h.word === 'Offline') return { words: 'Offline', tone: 'bad' }
  if (h.word === 'Poor') return { words: 'Connection poor', tone: 'warn' }
  return { words: 'Connection good', tone: 'good' }
}

function StatusBar({ view }: { view: LiveView }) {
  const c = connectionWords(view)
  const f = formatWords(view)
  return (
    <div className="ls-status" role="status" data-test="ls-status">
      <span className="ellipsis" data-test="ls-viewers">
        {viewersWords(view)}
      </span>
      <span className={`ls-conn ${c.tone}`} data-test="ls-connection">
        <span className="ls-conn-dot" aria-hidden="true" />
        <span className="ellipsis">{c.words}</span>
      </span>
      <span>{f.size}</span>
      <span>{f.fps}</span>
    </div>
  )
}

// ---- Offline: This stream and Readiness ----

function OfflinePanel(p: StudioProps & { onShare: () => void; onMic: () => void }) {
  const { view, pid, act, busy } = p
  const [title, setTitle] = useState(view.meta.title)
  useEffect(() => setTitle(view.meta.title), [view.meta.title])
  const y = view.youtube
  const priv = view.settings.privacy
  return (
    <>
      {view.ended && <EndedSummary view={view} pid={pid} act={act} />}
      <section className="ls-card" aria-label="This stream" data-test="ls-this-stream">
        <h3>This stream</h3>
        <div className="ls-field">
          <span className="ls-label small muted">Channel</span>
          <span className="ls-channel ellipsis" data-test="ls-channel" title={y.channel ?? ''}>
            <span className="ls-yt" aria-hidden="true">▶</span> {y.signedIn ? `YouTube · ${y.channel ?? 'your channel'}` : 'YouTube · not connected'}
          </span>
        </div>
        <label className="ls-field" data-tour="live-privacy">
          <span className="ls-label small muted">Visibility</span>
          <select value={priv} disabled={busy.privacy} onChange={(e) => act('privacy', () => api.liveSetSettings(pid, { privacy: e.target.value as LivePrivacy }), `Who can watch: ${PRIVACY_NAME[e.target.value as LivePrivacy]}.`)} data-test="ls-visibility">
            {PRIV_ORDER.map((x) => (
              <option key={x} value={x}>
                {PRIVACY_NAME[x]}
              </option>
            ))}
          </select>
        </label>
        <p className={`small ls-priv-help${priv === 'public' ? ' public' : ' muted'}`} data-test="ls-visibility-help">
          {PRIVACY_HELP[priv]}
        </p>
        <label className="ls-field">
          <span className="ls-label small muted">Title</span>
          <Dictate projectId={pid}>
            <input value={title} maxLength={TITLE_MAX} placeholder="What the stream is called on YouTube" onChange={(e) => setTitle(e.target.value)} onBlur={() => title !== view.meta.title && act('meta', () => api.liveSetMeta(pid, { title }), 'Title saved.')} onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} data-test="ls-title" />
          </Dictate>
        </label>
        <OverriddenLine view={view} pid={pid} act={act} />
        <button type="button" className="ls-edit-details" onClick={p.onEditDetails} data-test="ls-edit-details" data-tour="live-more">
          ✎ Edit details
        </button>
      </section>
      <TodaysPlan {...p} />
      <Readiness {...p} />
      <ScriptCard view={view} pid={pid} act={act} busy={busy} />
      <StudioAi view={view} pid={pid} act={act} busy={busy} />
    </>
  )
}

// "This stream" uses its own microphone or camera (the Mic and Camera arrows): say so, with the way back.
function OverriddenLine({ view, pid, act }: { view: LiveView; pid: string; act: Act }) {
  const dev = streamDevicesOf(view)
  const over = [dev.mic.overridden && `mic: ${dev.mic.name}`, dev.camera.overridden && `camera: ${dev.camera.name}`].filter(Boolean) as string[]
  if (!over.length) return null
  const back = async () => {
    for (const which of ['mic', 'camera'] as const) {
      if (!(which === 'mic' ? dev.mic.overridden : dev.camera.overridden)) continue
      const r = await api.liveShow(pid, { op: 'device', value: { which, id: 'computer' } })
      if (!r.ok) return r
    }
    return { ok: true }
  }
  return (
    <div className="ls-over-line small" data-test="ls-overridden">
      <span className="ls-over-dot" aria-hidden="true" />
      <span className="ellipsis" title={`This stream only: ${over.join(', ')}`}>
        This stream only: {over.join(' · ')}
      </span>
      <button type="button" className="text-button small" onClick={() => act('device:back', back, 'Back to Computer Setup’s devices.')} data-test="ls-overridden-back">
        Use Computer Setup’s
      </button>
    </div>
  )
}

// On the day: the planned stream (Project Setup › Planner) fills This stream, then the usual Review & go live.
function TodaysPlan(p: StudioProps) {
  const { view, pid, act, busy } = p
  const plans = view.show?.plans ?? []
  const plan = todaysPlan(plans, Date.now())
  if (!plan) return null
  const loaded = view.show?.extras.planId === plan.id
  const time = new Date(plan.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const load = () =>
    act('loadPlan', async () => {
      const r = await api.liveShow(pid, { op: 'loadPlan', planId: plan.id })
      if (r.ok) p.onReview(plan.scene ?? undefined)
      return r
    })
  return (
    <section className="ls-card ls-plan" aria-label="Today’s plan" data-test="ls-todays-plan">
      <div className="ls-card-head">
        <h3>Today’s plan</h3>
        <span className="spacer" />
        <span className="small muted">{time}</span>
      </div>
      <b className="ellipsis" title={plan.title}>
        {plan.title || 'Untitled stream'}
      </b>
      {plan.tagline && <span className="small muted ellipsis">{plan.tagline}</span>}
      <span className="small muted">{[plan.broadcastId ? 'Scheduled on YouTube' : null, plan.scriptId ? 'Has a script' : null, plan.tags.length ? `${plan.tags.length} tags` : null].filter(Boolean).join(' · ') || 'Title, description and tags ready'}</span>
      <button type="button" className="primary" disabled={busy.loadPlan || busy.review} onClick={load} data-test="ls-load-plan">
        {loaded ? 'Loaded: review & go live' : 'Load today’s plan'}
      </button>
    </section>
  )
}

// Run one of this project's scripts from Live Studio; a running one shows with Stop.
function ScriptCard({ view, pid, act, busy, compact }: { view: LiveView; pid: string; act: Act; busy: Busy; compact?: boolean }) {
  const scripts = view.show?.scripts ?? []
  const [pick, setPick] = useState('')
  const id = scripts.some((s) => s.id === pick) ? pick : (scripts[0]?.id ?? '')
  const running = view.show?.running ?? null
  if (!scripts.length && !running) return null
  return (
    <section className={`ls-card ls-scripts${compact ? ' compact' : ''}`} aria-label="Scripts" data-test="ls-scripts">
      {!compact && <h3>Scripts</h3>}
      <ScriptRunning view={view} pid={pid} act={act} />
      {!running && (
        <div className="ls-script-run">
          <select value={id} onChange={(e) => setPick(e.target.value)} aria-label="Script" data-test="ls-script-pick">
            {scripts.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <button type="button" className="small" disabled={!id || busy.script} onClick={() => act('script', () => api.liveShow(pid, { op: 'runScript', scriptId: id, from: 'Live Studio' }), 'Script started.')} data-test="ls-script-run">
            ▶ Run script
          </button>
        </div>
      )}
    </section>
  )
}

// The readiness lines: source, camera, mic, YouTube and encoder, each problem with its fix.
interface ReadyLine {
  id: string
  name: string
  state: 'ok' | 'bad' | 'run' | 'off'
  words: string
  fix?: { label: string; run: () => void }
}

export function readinessOf(view: LiveView, pid: string, act: Act, go: { share: () => void; mic: () => void; youtube: () => void }): ReadyLine[] {
  const checks = readyChecks(view)
  const by = (id: ReadyCheck['id']) => checks.find((c) => c.id === id)
  const out: ReadyLine[] = []
  const share = by('share')
  if (share) {
    const fix = share.state === 'bad' ? (share.fix?.action === 'wholeScreen' && wholeScreenId(view) ? { label: 'Use whole screen', run: () => act('source', () => api.liveSetSource(pid, wholeScreenId(view) as string)) } : { label: 'Choose another source', run: go.share }) : undefined
    out.push({ id: 'source', name: 'Source', state: share.state === 'info' ? 'ok' : share.state, words: share.state === 'bad' && /closed/.test(share.words) ? 'Window closed' : share.words, fix })
  }
  const cam = view.scene?.layout.camera
  if (cam && !cam.on) out.push({ id: 'camera', name: 'Camera', state: 'off', words: 'Off' })
  else {
    const c = by('camera')
    if (c) out.push({ id: 'camera', name: 'Camera', state: c.state === 'info' ? 'ok' : c.state, words: c.words, fix: c.state === 'bad' ? { label: 'Choose another camera', run: go.share } : undefined })
  }
  const mic = by('mic')
  if (!view.settings.mic) out.push({ id: 'mic', name: 'Mic', state: 'off', words: 'Off' })
  else if (mic) out.push({ id: 'mic', name: 'Mic', state: mic.state === 'info' ? 'ok' : mic.state, words: mic.words, fix: mic.state === 'bad' ? { label: 'Switch mic', run: go.mic } : undefined })
  const yt = by('youtube')
  if (yt) {
    const signIn = view.youtube.hasClient && (yt.fix?.action === 'signIn' || view.youtube.expired)
    out.push({ id: 'youtube', name: 'YouTube', state: yt.state === 'info' ? 'ok' : yt.state, words: yt.state === 'ok' ? 'Connected' : yt.words, fix: yt.state === 'bad' ? { label: 'Reconnect YouTube', run: signIn ? () => act('signIn', () => api.liveSignIn()) : go.youtube } : undefined })
  }
  const tool = by('tool')
  if (tool) {
    const enc = view.quality?.encoder ?? view.stats.encoder
    const fix = tool.state === 'bad' ? (view.tool.state === 'missing' ? { label: 'Download it', run: () => act('download', () => api.liveDownloadTool()) } : { label: 'Check again', run: () => act('check', () => api.liveCheckTool()) }) : undefined
    out.push({ id: 'encoder', name: 'Encoder', state: tool.state === 'info' ? 'ok' : tool.state, words: tool.state === 'ok' ? (enc ? `${enc} ready` : 'Ready') : tool.words, fix })
  }
  return out
}

export function ReadyList({ lines, test }: { lines: ReadyLine[]; test: string }) {
  return (
    <ul className="ls-ready" data-test={test}>
      {lines.map((l) => (
        <li key={l.id} data-state={l.state} data-test={`${test}-${l.id}`}>
          <span className={`ls-tick ${l.state}`} aria-label={l.state === 'ok' ? 'Ready' : l.state === 'off' ? 'Off' : l.state === 'run' ? 'Checking' : 'Needs you'}>
            {l.state === 'ok' ? '✓' : l.state === 'bad' ? '!' : l.state === 'off' ? '–' : '…'}
          </span>
          <span className="ls-ready-what">
            <b>{l.name}</b>
            <span className="ellipsis small" title={l.words}>
              {l.words}
            </span>
          </span>
          {l.fix && (
            <button type="button" className="small" onClick={l.fix.run} data-test={`${test}-fix-${l.id}`}>
              {l.fix.label}
            </button>
          )}
        </li>
      ))}
    </ul>
  )
}

function Readiness(p: StudioProps & { onShare: () => void; onMic: () => void }) {
  const lines = readinessOf(p.view, p.pid, p.act, { share: p.onShare, mic: p.onMic, youtube: () => p.setTab('computer') })
  return (
    <section className="ls-card" aria-label="Readiness" data-test="ls-readiness">
      <div className="ls-card-head">
        <h3>Readiness</h3>
        <span className="spacer" />
        <button type="button" className="text-button small" disabled={p.busy.recheck} onClick={() => p.act('recheck', async () => ({ ok: !!(await api.liveRefresh(p.pid)) }))}>
          Check again
        </button>
      </div>
      <ReadyList lines={lines} test="ls-ready" />
    </section>
  )
}

// The studio's AI (kept from the one-page tab), folded away by default.
function StudioAi({ view, pid, act, busy }: { view: LiveView; pid: string; act: Act; busy: Busy }) {
  const [text, setText] = useState('')
  const send = () => {
    const body = text.trim()
    if (!body || busy.send) return
    act('send', async () => {
      const r = await api.liveSend(pid, body, null)
      if (r.ok) setText('')
      return r
    })
  }
  return (
    <details className="ls-card ls-ai" data-test="live-ai">
      <summary>
        <b>Studio AI</b> <span className="small muted">ask it to share, write a title, make a thumbnail…</span>
      </summary>
      <div className="ls-ai-lines small" data-test="live-ai-lines">
        {view.ai.note && <p className="muted">{view.ai.note}</p>}
        {view.ai.lines.slice(-6).map((l) => (
          <p key={l.id} className={l.bad ? 'bad' : ''}>
            <b>{l.who === 'you' ? 'You' : l.who === 'ai' ? 'Studio AI' : 'Note'}</b> {l.text}
          </p>
        ))}
        {view.ai.busy && <p className="muted">{view.ai.doing ? `Studio AI is ${view.ai.doing}…` : 'Studio AI is working on it…'}</p>}
      </div>
      {!view.ai.note && (
        <form
          className="ls-ai-form"
          onSubmit={(e) => {
            e.preventDefault()
            send()
          }}
        >
          <Dictate projectId={pid}>
            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Tell the studio what to do…" aria-label="Message to the studio AI" data-test="live-ai-input" />
          </Dictate>
          <button type="submit" className="small" disabled={!text.trim() || busy.send}>
            Send
          </button>
        </form>
      )}
    </details>
  )
}

// ---- While live: Chat and Health ----

function LivePanel(p: StudioProps & { side: 'chat' | 'health'; setSide: (s: 'chat' | 'health') => void }) {
  const { view, pid, act } = p
  return (
    <section className="ls-card ls-live-panel" data-test="ls-live-panel">
      <div className="ls-tabs" role="tablist" aria-label="Chat and health">
        <button type="button" role="tab" aria-selected={p.side === 'chat'} className={p.side === 'chat' ? 'on' : ''} onClick={() => p.setSide('chat')} data-test="ls-tab-chat">
          💬 Chat
        </button>
        <button type="button" role="tab" aria-selected={p.side === 'health'} className={p.side === 'health' ? 'on' : ''} onClick={() => p.setSide('health')} data-test="ls-tab-health">
          ∿ Health
        </button>
      </div>
      {p.side === 'chat' ? <ChatPane view={view} pid={pid} act={act} busy={p.busy} /> : <HealthPane view={view} />}
      <ScriptCard view={view} pid={pid} act={act} busy={p.busy} compact />
      <div className="ls-live-links">
        <button type="button" className="small" disabled={!view.watchUrl} onClick={() => act('watch', () => api.liveOpen(pid, 'watch'))} data-test="ls-open-youtube">
          ▶ Open on YouTube
        </button>
        <CopyLink url={view.watchUrl} />
      </div>
    </section>
  )
}

export function CopyLink({ url }: { url: string | null }) {
  const [copied, setCopied] = useState(false)
  const t = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(t.current), [])
  return (
    <button
      type="button"
      className="small"
      disabled={!url}
      title={url ? (watchLinkText(url) ?? url) : 'The link shows once YouTube has made the stream'}
      onClick={() =>
        url &&
        navigator.clipboard.writeText(url).then(
          () => {
            setCopied(true)
            window.clearTimeout(t.current)
            t.current = window.setTimeout(() => setCopied(false), 1500)
          },
          () => undefined
        )
      }
      data-test="ls-copy-link"
    >
      {copied ? 'Copied' : 'Copy link'}
    </button>
  )
}

// Health: bitrate (what goes out against what the encoder was given), dropped frames, encoder, source,
// YouTube connection; "Unavailable" for anything not known yet.
function HealthPane({ view }: { view: LiveView }) {
  const h = view.health
  const st = view.stats
  const target = view.quality?.kbps ?? view.settings.kbps
  const reconnecting = h?.word === 'Reconnecting'
  const src = view.sourceId ? (view.sources.find((s) => s.id === view.sourceId)?.title ?? view.link?.sources.find((s) => s.id === view.sourceId)?.name ?? 'Picked') : 'Nothing shared'
  const chain = view.gpu?.chain ?? []
  const rows: { k: string; label: string; value: string; tone?: string }[] = [
    { k: 'bitrate', label: 'Bitrate', value: view.phase === 'live' && st.kbps > 0 ? `${kbpsWords(st.kbps)} out · target ${kbpsWords(target)}` : `Unavailable · target ${kbpsWords(target)}` },
    { k: 'dropped', label: 'Dropped frames', value: view.phase === 'live' ? String(st.dropped) : 'Unavailable', tone: st.dropped > 0 ? 'warn' : undefined },
    { k: 'encoder', label: 'Encoder', value: `${st.encoder ?? view.quality?.encoder ?? 'Unavailable'}${chain.length > 1 ? ` · then ${chain.filter((c) => c.state !== 'now').slice(0, 2).map((c) => c.label).join(', ')}` : ''}` },
    { k: 'source', label: 'Source', value: view.lost ? view.lost.headline : view.onBreak ? `${src} (on a break)` : src, tone: view.lost ? 'warn' : undefined },
    { k: 'youtube', label: 'YouTube', value: reconnecting ? 'Reconnecting' : st.health ? `Connected · ${st.health === 'good' ? 'good' : st.health === 'ok' ? 'OK' : st.health === 'bad' ? 'poor' : 'no data yet'}` : view.phase === 'starting' ? 'Connecting…' : 'Unavailable', tone: reconnecting ? 'warn' : undefined }
  ]
  return (
    <div className="ls-health" data-test="ls-health">
      {h && (
        <div className="ls-health-word" data-tone={h.tone} data-test="ls-health-word">
          <span className="ls-health-light" aria-hidden="true" />
          <div>
            <b>{h.word}</b>
            <p className="small muted">{h.say}</p>
          </div>
        </div>
      )}
      <dl className="ls-health-rows">
        {rows.map((r) => (
          <div key={r.k} data-test={`ls-health-${r.k}`} data-tone={r.tone}>
            <dt className="small muted">{r.label}</dt>
            <dd className="ellipsis" title={r.value}>
              {r.value}
            </dd>
          </div>
        ))}
      </dl>
      <p className="small muted" data-test="ls-health-bitrate-source">
        Bitrate set by {bitrateSource(view.settings) === 'override' ? 'this stream’s override (Edit details)' : bitrateSource(view.settings) === 'computer' ? 'the ruler in Computer Setup' : 'YouTube’s recommendation'}.
      </p>
      {view.healthIssues && view.healthIssues.length > 0 && (
        <ul className="ls-issues small" data-test="ls-health-issues">
          {view.healthIssues.map((i) => (
            <li key={i.type}>{i.words}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

// ---- After a stream: how long it ran, the replay and YouTube Studio ----

function EndedSummary({ view, pid, act }: { view: LiveView; pid: string; act: Act }) {
  const e = view.ended
  if (!e) return null
  return (
    <section className="ls-card ls-ended" aria-label="Stream ended" data-test="ls-ended">
      <h3>Stream ended</h3>
      <p className="small" data-test="ls-ended-words">
        {e.uptimeS > 0 ? `It ran for ${clockWords(e.uptimeS)}. ` : ''}
        {e.words}
      </p>
      <div className="row wrap">
        {view.watchUrl && (
          <button type="button" className="small" onClick={() => act('watch', () => api.liveOpen(pid, 'watch'))} data-test="ls-replay">
            Watch the replay
          </button>
        )}
        {view.studioUrl && (
          <button type="button" className="small" onClick={() => act('studio', () => api.liveOpen(pid, 'studio'))} data-test="ls-yt-studio">
            Open YouTube Studio
          </button>
        )}
      </div>
    </section>
  )
}

// ---- Review & go live ----

export function ReviewModal({ view, pid, act, busy, onClose, onFix, startScene }: { view: LiveView; pid: string; act: Act; busy: Busy; onClose: () => void; onFix: (what: 'share' | 'mic' | 'youtube') => void; startScene: string }) {
  const [refused, setRefused] = useState<string | null>(null)
  const asked = useRef(false)
  const confirm = view.confirm?.kind === 'goLive' ? view.confirm : null
  // Opening the review asks main to prepare the stream: the plan it shows is exactly what Yes starts.
  useEffect(() => {
    if (asked.current || confirm) return
    asked.current = true
    void api.liveGoLive(pid).then(
      (r) => setRefused(r.ok ? null : r.error),
      (e: Error) => setRefused(e.message)
    )
  }, [pid, confirm])
  const close = () => {
    if (confirm) void api.liveAnswer(pid, confirm.id, false).catch(() => undefined)
    onClose()
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (e.stopPropagation(), close())
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirm?.id])
  const lines = readinessOf(view, pid, act, { share: () => (close(), onFix('share')), mic: () => (close(), onFix('mic')), youtube: () => (close(), onFix('youtube')) })
  const ok = lines.every((l) => l.state === 'ok' || l.state === 'off')
  const sc = view.scene
  const opening = startScene === 'intro' ? 'Intro' : (sc?.scenes.find((x) => x.id === startScene)?.name ?? sc?.scenes.find((x) => x.id === sc.sceneId)?.name ?? 'The scene on show')
  const src = view.sourceId ? (view.sources.find((s) => s.id === view.sourceId)?.title ?? view.link?.sources.find((s) => s.id === view.sourceId)?.name ?? 'Picked') : 'Nothing picked'
  // going live on a planned stream scheduled on YouTube: that same event (main binds it), with the privacy it was scheduled with
  const schedPlan = view.show ? scheduledPlanOf(view.show) : null
  const useEvent = view.show?.extras.useBroadcast ?? null
  const priv = schedPlan?.yt?.privacy ?? view.settings.privacy
  const thumb = sc?.screenThumb ?? view.thumbPreview
  return (
    <div className="ls-modal-back" data-test="ls-review-back" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="ls-modal" role="dialog" aria-modal="true" aria-labelledby="ls-review-title" data-test="ls-review">
        <div className="ls-modal-head">
          <h2 id="ls-review-title">Review stream</h2>
          <button type="button" className="ls-x" aria-label="Close and go back to the studio" onClick={close} data-test="ls-review-x">
            ×
          </button>
        </div>
        <div className="ls-review-body">
          <div className="ls-review-pic" data-test="ls-review-preview">
            {thumb ? <img src={thumb} alt="The opening picture" draggable={false} /> : <span className="small muted">The opening picture shows here</span>}
            <span className="ls-review-pic-tag small">{opening}</span>
          </div>
          <dl className="ls-review-rows">
            <div data-test="ls-review-channel">
              <dt>Channel</dt>
              <dd className="ellipsis">
                <span className="ls-yt" aria-hidden="true">▶</span> YouTube · {view.youtube.channel ?? 'not connected'}
              </dd>
            </div>
            <div data-test="ls-review-visibility" className={priv === 'public' ? 'public' : ''}>
              <dt>Visibility</dt>
              <dd>
                <b>{PRIVACY_NAME[priv]}</b>
                <span className="small muted"> {PRIVACY_HELP[priv]}</span>
              </dd>
            </div>
            {useEvent && (
              <div data-test="ls-review-event">
                <dt>YouTube event</dt>
                <dd>
                  Your scheduled event{useEvent.title ? ` “${useEvent.title}”` : ''}
                  <span className="small muted"> goes live. No second event is made.</span>
                </dd>
              </div>
            )}
            <div data-test="ls-review-title-row">
              <dt>Title</dt>
              <dd className="ellipsis" title={view.meta.title}>
                {view.meta.title || 'Live (no title yet)'}
              </dd>
            </div>
            <div data-test="ls-review-scene">
              <dt>Opening scene</dt>
              <dd>{opening}</dd>
            </div>
            <div data-test="ls-review-source">
              <dt>Share source</dt>
              <dd className="ellipsis" title={src}>
                {src}
              </dd>
            </div>
            <div data-test="ls-review-checks">
              <dt>Checks</dt>
              <dd>
                {ok && !refused ? <span className="ls-checks-ok">✓ Screen, microphone and encoder ready.</span> : <ReadyList lines={lines.filter((l) => l.state === 'bad' || l.state === 'run')} test="ls-review-ready" />}
                {refused && (
                  <p className="error-line small" role="alert" data-test="ls-review-refused">
                    {refused}
                  </p>
                )}
              </dd>
            </div>
          </dl>
        </div>
        <div className="ls-modal-foot">
          <button type="button" onClick={close} data-test="ls-review-back-btn">
            Back
          </button>
          <span className="spacer" />
          <button
            type="button"
            className="primary ls-go"
            disabled={!confirm || !ok || busy.answer}
            title={!confirm ? (refused ?? 'Getting the stream ready…') : undefined}
            onClick={() => {
              if (!confirm) return
              act('answer', () => api.liveAnswer(pid, confirm.id, true))
              onClose()
            }}
            data-test="ls-go-live"
          >
            Go live on YouTube
          </button>
        </div>
      </div>
    </div>
  )
}

// ---- End stream: always asks ----

export function EndConfirm({ view, onYes, onNo, uptime }: { view: LiveView; onYes: () => void; onNo: () => void; uptime: number }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (e.stopPropagation(), onNo())
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [onNo])
  return (
    <div className="ls-modal-back" onPointerDown={(e) => e.target === e.currentTarget && onNo()}>
      <div className="ls-modal ls-modal-small" role="alertdialog" aria-modal="true" aria-labelledby="ls-end-title" data-test="ls-end-confirm">
        <h2 id="ls-end-title">End the stream?</h2>
        <p>
          Viewers see the stream end{uptime > 0 ? ` after ${clockWords(uptime)}` : ''}. {view.settings.record === false ? 'No replay is kept on YouTube.' : 'The replay stays on YouTube.'}
        </p>
        <div className="ls-modal-foot">
          <button type="button" onClick={onNo} autoFocus data-test="ls-end-no">
            Keep streaming
          </button>
          <span className="spacer" />
          <button type="button" className="danger" onClick={onYes} data-test="ls-end-yes">
            End stream
          </button>
        </div>
      </div>
    </div>
  )
}

// ---- Edit details: title, description, thumbnail, audience, and this stream's bitrate ----

export function EditDetails({ view, pid, act, busy, onClose }: { view: LiveView; pid: string; act: Act; busy: Busy; onClose: () => void }) {
  const [title, setTitle] = useState(view.meta.title)
  const [description, setDescription] = useState(view.meta.description)
  const [kids, setKids] = useState(!!view.settings.madeForKids)
  const [override, setOverride] = useState<number | null>(view.settings.kbpsOverride ?? null)
  const [useOverride, setUseOverride] = useState(view.settings.kbpsOverride != null)
  const live = view.phase === 'live' || view.phase === 'starting'
  // step 2: category, tags, the schedule and a scheduled broadcast to use (src/shared/liveShow.ts StreamExtras)
  const ex = view.show?.extras
  const two = (n: number) => String(n).padStart(2, '0')
  const local = (t: number | null | undefined) => {
    if (!t) return ''
    const d = new Date(t)
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`
  }
  const [category, setCategory] = useState(ex?.categoryId ?? '')
  const [tags, setTags] = useState((ex?.tags ?? []).join(', '))
  const [when, setWhen] = useState(local(ex?.scheduledAt))
  const [useId, setUseId] = useState(ex?.useBroadcast?.id ?? '')
  const saveExtras = () => {
    const pickFrom = view.show?.upcoming ?? (ex?.useBroadcast ? [ex.useBroadcast] : [])
    const use = useId ? (pickFrom.find((b) => b.id === useId) ?? null) : null
    return api.liveShow(pid, { op: 'extras', value: { categoryId: category || null, tags: cleanTags(tags), scheduledAt: when ? new Date(when).getTime() : null, useBroadcast: use } })
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (e.stopPropagation(), onClose())
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [onClose])
  const fit = useMemo(() => formatWords(view), [view])
  const save = () => {
    act(
      'details',
      async () => {
        const m = await api.liveSetMeta(pid, { title, description })
        if (!m.ok) return m
        const x = await saveExtras()
        if (!x.ok) return x
        return api.liveSetSettings(pid, { madeForKids: kids, kbpsOverride: useOverride ? (override ?? view.settings.bitrateKbps ?? view.settings.kbps) : null })
      },
      live ? 'Saved. A new title or description waits for your Yes.' : 'Details saved.'
    )
    onClose()
  }
  return (
    <div className="ls-modal-back" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="ls-modal" role="dialog" aria-modal="true" aria-labelledby="ls-details-title" data-test="ls-details">
        <div className="ls-modal-head">
          <h2 id="ls-details-title">Edit details</h2>
          <button type="button" className="ls-x" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="ls-details-body">
          <label className="ls-field">
            <span className="ls-label small muted">Title</span>
            <Dictate projectId={pid}>
              <input value={title} maxLength={TITLE_MAX} onChange={(e) => setTitle(e.target.value)} data-test="ls-details-title-input" />
            </Dictate>
          </label>
          <label className="ls-field top">
            <span className="ls-label small muted">Description</span>
            <Dictate projectId={pid}>
              <textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
            </Dictate>
          </label>
          <div className="ls-field">
            <span className="ls-label small muted">Thumbnail</span>
            <span className="ls-thumb">{view.thumbPreview ? <img src={view.thumbPreview} alt="The thumbnail" /> : <span className="small muted">None yet</span>}</span>
            <button type="button" className="small" disabled={busy.thumb} onClick={() => act('thumb', () => api.livePickThumbnail(pid))}>
              Replace
            </button>
          </div>
          <label className="ls-field">
            <span className="ls-label small muted">Audience</span>
            <select value={kids ? 'kids' : 'not'} onChange={(e) => setKids(e.target.value === 'kids')} data-test="ls-details-audience">
              <option value="not">Not made for kids</option>
              <option value="kids">Made for kids</option>
            </select>
          </label>
          <label className="ls-field">
            <span className="ls-label small muted">Category</span>
            <select value={category} onChange={(e) => setCategory(e.target.value)} data-test="ls-details-category">
              <option value="">YouTube’s default</option>
              {YT_CATEGORIES.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="ls-field">
            <span className="ls-label small muted">Tags</span>
            <Dictate projectId={pid}><input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="game dev, holly hell, indie" data-test="ls-details-tags" /></Dictate>
          </label>
          <div className="ls-field top">
            <span className="ls-label small muted">Schedule</span>
            <div className="ls-sched" data-test="ls-schedule">
              <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} aria-label="When the stream starts" data-test="ls-schedule-when" />
              <button type="button" className="small" disabled={!when || live || busy.schedule} title="Makes an upcoming broadcast on your channel now" onClick={() => (saveExtras(), act('schedule', () => api.liveShow(pid, { op: 'schedule', value: { at: new Date(when).getTime() } }), 'Scheduled on YouTube.'))} data-test="ls-schedule-yt">
                Schedule on YouTube
              </button>
              <span className="small muted">Only this click puts it on your channel as an upcoming stream.</span>
            </div>
          </div>
          <div className="ls-field top">
            <span className="ls-label small muted">Use scheduled stream</span>
            <div className="ls-sched" data-test="ls-use-scheduled">
              <select value={useId} disabled={live} onChange={(e) => setUseId(e.target.value)} data-test="ls-use-scheduled-pick">
                <option value="">No: make a new broadcast</option>
                {(view.show?.upcoming ?? (ex?.useBroadcast ? [ex.useBroadcast] : [])).map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.title}
                    {b.at ? ` · ${new Date(b.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}` : ''}
                  </option>
                ))}
              </select>
              <button type="button" className="small" disabled={busy.upcoming || live} onClick={() => act('upcoming', () => api.liveShow(pid, { op: 'upcoming' }))} data-test="ls-use-scheduled-load">
                {view.show?.upcoming ? 'Look again' : 'Find my upcoming streams'}
              </button>
            </div>
          </div>
          <div className="ls-override" data-test="ls-override">
            <label className="row small">
              <input type="checkbox" checked={useOverride} onChange={(e) => setUseOverride(e.target.checked)} data-test="ls-override-on" />
              Use a different bitrate for this stream only
            </label>
            {useOverride && <LiveBitrateRuler height={view.settings.height} fps={view.settings.fps} value={override ?? view.settings.bitrateKbps ?? null} onChange={setOverride} test="ls-override-ruler" label={`This stream (${fit.size} · ${fit.fps})`} />}
            {!useOverride && <p className="small muted">This stream uses {kbpsWords(view.settings.bitrateKbps ?? view.quality?.kbps ?? view.settings.kbps)} from Computer Setup.</p>}
          </div>
        </div>
        <div className="ls-modal-foot">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <span className="spacer" />
          <button type="button" className="primary" onClick={save} data-test="ls-details-save">
            Save details
          </button>
        </div>
      </div>
    </div>
  )
}
