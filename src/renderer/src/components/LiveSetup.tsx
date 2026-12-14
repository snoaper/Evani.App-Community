// Evani Live › Project Setup and Computer Setup (the redesign's second and third tabs, owner 2026-12-07).
//
// Project Setup is saved for the project on show ("Saved for <project>"): stream defaults (channel, title,
// description, visibility, audience, thumbnail), Playback settings (size, frame rate, bitrate, delay,
// viewer rewind, replay and chat), Show setup (intro video, starting scene) and the entry rows for Edit
// scenes (the existing scene editor), Edit branding and Edit stream deck. Save project defaults keeps it
// all, and a fresh start opens like it.
//
// Computer Setup is one for every project on this computer ("Used by every project on this computer";
// kept by src/main/liveStream.ts in computer.json): devices with a live level meter and a test recording,
// performance (drawing card, encoder with its fallbacks, the linked computer, the bitrate ruler, Dynamic
// screen streaming), linked displays, shortcuts and the YouTube connection.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { LiveLatency, LivePrivacy, LiveSettings, LiveView } from '../../../shared/liveStream'
import { LATENCY_LABEL, LIVE_LATENCIES, PRIVACY_HELP, PRIVACY_NAME, TITLE_MAX } from '../../../shared/liveStream'
import { LIVE_HEIGHTS, ULTRA_LOW_MAX_HEIGHT, presetOf } from '../../../shared/liveQuality'
import { kbpsWords, recommendedKbps, effectiveKbps } from '../../../shared/liveBitrate'
import { liveApplyWords } from '../../../shared/liveCameraFollow'
import { MIC_DEFAULT_ACTION, MIC_MUTE_ACTION, TEST_ACTION, comboOfKey, actionForCombo, cameraNoteOf, type CameraView } from '../../../shared/phoneCam'
import { MAC_CAMERA_WORDS } from '../../../shared/macCamera'
import { api } from '../util'
import { fetchTestClip } from '../phoneCamPreview'
import { useMacCameras } from './LiveMacCameras'
import Dictate from './Dictate'
import LiveLayoutPanel from './LiveLayoutPanel'
import LiveDeckEditor from './LiveDeckEditor'
import LiveBrandingEditor from './LiveBranding'
import LivePlanner from './LivePlanner'
import LiveScripts from './LiveScripts'
import { DevicesRow } from './LiveDevices'
import { GpuCard } from './LiveSteps'
import { introCall, useIntro } from './LiveIntroVideo'
import { LiveBitrateRuler } from './LiveBitrateRuler'
import { LevelMeter, useMicLevel, type Act, type Busy, type LiveTab } from './LiveStudio'
import { ScreenSizeRow, StripRow, ToolCard, YouTubeConnect } from './LiveStreamPanel'

const PRIV_ORDER: LivePrivacy[] = ['public', 'unlisted', 'private']

function Sheet({ title, onClose, children, test, wide }: { title: string; onClose: () => void; children: ReactNode; test: string; wide?: boolean }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (e.stopPropagation(), onClose())
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [onClose])
  return (
    <div className="ls-modal-back" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`ls-modal${wide ? ' ls-modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} data-test={test}>
        <div className="ls-modal-head">
          <h2>{title}</h2>
          <button type="button" className="ls-x" aria-label="Close" onClick={onClose} data-test={`${test}-close`}>
            ×
          </button>
        </div>
        <div className="ls-sheet-body">{children}</div>
      </div>
    </div>
  )
}

function SaveBar({ dirty, busy, onSave, onDiscard, save, test }: { dirty: boolean; busy: boolean; onSave: () => void; onDiscard: () => void; save: string; test: string }) {
  return (
    <div className="lsu-savebar" data-test={`${test}-bar`}>
      <button type="button" className="primary" disabled={!dirty || busy} onClick={onSave} data-test={`${test}-save`}>
        💾 {save}
      </button>
      <button type="button" disabled={!dirty || busy} onClick={onDiscard} data-test={`${test}-discard`}>
        Discard changes
      </button>
      <span className="small muted" data-test={`${test}-state`}>
        {dirty ? 'Not saved yet.' : 'All saved.'}
      </span>
    </div>
  )
}

// ---- Project Setup ----

interface ProjectDraft {
  title: string
  description: string
  privacy: LivePrivacy
  madeForKids: boolean
  height: LiveSettings['height']
  fps: 30 | 60
  latency: LiveLatency
  dvr: boolean
  record: boolean
  showTagline: boolean
  clock: boolean
  startScene: string
  introThen: string
}

const projectDraftOf = (v: LiveView): ProjectDraft => ({
  title: v.meta.title,
  description: v.meta.description,
  privacy: v.settings.privacy,
  madeForKids: !!v.settings.madeForKids,
  height: v.settings.height,
  fps: v.settings.fps,
  latency: v.settings.latency,
  dvr: v.settings.dvr,
  record: v.settings.record !== false,
  showTagline: v.settings.showTagline,
  clock: v.settings.clock,
  startScene: v.settings.startScene ?? '',
  introThen: v.settings.introThen ?? ''
})

// A draft kept per project while the tab is switched, so a half-done edit isn't lost by a look elsewhere.
const projectDrafts = new Map<string, ProjectDraft>()

// Project Setup's own views (inside the one Project Setup tab: the tab bar keeps exactly three tabs)
export type SetupView = 'setup' | 'planner' | 'scripts'
const SETUP_VIEWS: { id: SetupView; label: string }[] = [
  { id: 'setup', label: 'Stream setup' },
  { id: 'planner', label: 'Planner' },
  { id: 'scripts', label: 'Scripts' }
]
const setupViews = new Map<string, SetupView>() // per project, kept while the tab is switched

export function ProjectSetup(p: { view: LiveView; pid: string; projectName: string; visible: boolean; busy: Busy; act: Act; setTab: (t: LiveTab) => void; sub?: SetupView; sheet?: 'branding' | 'deck' }) {
  const [sub, setSubState] = useState<SetupView>(() => p.sub ?? setupViews.get(p.pid) ?? 'setup')
  useEffect(() => setSubState(p.sub ?? setupViews.get(p.pid) ?? 'setup'), [p.pid, p.sub])
  const setSub = (v: SetupView) => (setupViews.set(p.pid, v), setSubState(v))
  return (
    <div className="lsu" data-test="live-project-setup">
      <div className="lsu-head lsu-head-row">
        <div className="lsu-head-words">
          <h2>Project Setup</h2>
          <p className="muted" data-test="lsu-project-saved-for">
            Saved for {p.projectName}.
          </p>
        </div>
        <div className="lsu-seg" role="tablist" aria-label="Project Setup" data-test="lsu-sub">
          {SETUP_VIEWS.map((v) => (
            <button key={v.id} type="button" role="tab" aria-selected={sub === v.id} className={sub === v.id ? 'on' : ''} onClick={() => setSub(v.id)} data-test={`lsu-sub-${v.id}`}>
              {v.label}
            </button>
          ))}
        </div>
      </div>
      {sub === 'setup' && <StreamSetup {...p} />}
      {sub === 'planner' && <LivePlanner view={p.view} pid={p.pid} act={p.act} busy={p.busy} />}
      {sub === 'scripts' && <LiveScripts view={p.view} pid={p.pid} act={p.act} busy={p.busy} />}
    </div>
  )
}

function StreamSetup({ view, pid, projectName, visible, busy, act, setTab, sheet: openSheet }: { view: LiveView; pid: string; projectName: string; visible: boolean; busy: Busy; act: Act; setTab: (t: LiveTab) => void; sheet?: 'branding' | 'deck' }) {
  const base = useMemo(() => projectDraftOf(view), [view])
  const [draft, setDraftState] = useState<ProjectDraft>(() => projectDrafts.get(pid) ?? base)
  const [sheet, setSheet] = useState<null | 'scenes' | 'branding' | 'deck' | 'intro'>(openSheet ?? null)
  const dirty = JSON.stringify(draft) !== JSON.stringify(base)
  useEffect(() => setDraftState(projectDrafts.get(pid) ?? projectDraftOf(view)), [pid]) // eslint-disable-line react-hooks/exhaustive-deps
  // what was saved comes back from main: the draft follows when nothing is being edited
  useEffect(() => {
    if (!projectDrafts.has(pid)) setDraftState(base)
  }, [base, pid])
  const set = (patch: Partial<ProjectDraft>) =>
    setDraftState((d) => {
      const next = { ...d, ...patch }
      projectDrafts.set(pid, next)
      return next
    })
  const discard = () => {
    projectDrafts.delete(pid)
    setDraftState(base)
  }
  const save = () => {
    const d = draft
    act(
      'project:save',
      async () => {
        const m = await api.liveSetMeta(pid, { title: d.title, description: d.description })
        if (!m.ok) return m
        const r = await api.liveSetSettings(pid, {
          privacy: d.privacy,
          madeForKids: d.madeForKids,
          height: d.height,
          fps: d.fps,
          latency: d.latency,
          dvr: d.dvr,
          record: d.record,
          showTagline: d.showTagline,
          clock: d.clock,
          startScene: d.startScene || null,
          introThen: d.introThen || null
        })
        if (!r.ok) return r
        projectDrafts.delete(pid)
        // a fresh start opens like this (the old "Save as default")
        const k = await api.liveDefaults(pid, 'save')
        return k.ok ? { ok: true } : k
      },
      `Saved for ${projectName}.`
    )
  }
  const y = view.youtube
  const choice = (view.quality?.choices ?? []).find((c) => c.id === `${draft.height}p${draft.fps}`)
  const sizeWhy = choice && !choice.enabled ? choice.why : draft.latency === 'ultraLow' && draft.height > ULTRA_LOW_MAX_HEIGHT ? 'The lowest delay goes up to 1080p: pick Low or Normal delay for this size.' : null
  const rec = recommendedKbps(draft.height, draft.fps)
  const sending = effectiveKbps({ height: draft.height, fps: draft.fps, bitrateKbps: view.settings.bitrateKbps })
  const scenes = view.scene?.scenes ?? []
  const intro = useIntro()
  useEffect(() => {
    void introCall({ kind: 'get' })
  }, [])
  const [vol, setVol] = useState<number | null>(null)
  const shownVol = vol ?? Math.round((intro?.volume ?? 1) * 100)

  return (
    <>
      <div className="lsu-cols">
        <section className="lsu-card" aria-label="Stream defaults" data-test="lsu-stream-defaults">
          <h3>Stream defaults</h3>
          <label className="lsu-row">
            <span className="lsu-label">YouTube channel</span>
            <select value={y.channel ?? ''} disabled={!y.signedIn} onChange={() => undefined} data-test="lsu-channel">
              {y.signedIn ? <option value={y.channel ?? ''}>{y.channel ?? 'Your channel'}</option> : <option value="">Not connected (Computer Setup › YouTube)</option>}
            </select>
          </label>
          <label className="lsu-row">
            <span className="lsu-label">Title</span>
            <Dictate projectId={pid}>
              <input value={draft.title} maxLength={TITLE_MAX} onChange={(e) => set({ title: e.target.value })} placeholder="What the stream is called on YouTube" data-test="lsu-title" />
            </Dictate>
          </label>
          <label className="lsu-row top">
            <span className="lsu-label">Description</span>
            <Dictate projectId={pid}>
              <textarea rows={3} value={draft.description} onChange={(e) => set({ description: e.target.value })} placeholder="What it’s about, links, schedule…" data-test="lsu-description" />
            </Dictate>
          </label>
          <label className="lsu-row">
            <span className="lsu-label">Visibility</span>
            <select value={draft.privacy} onChange={(e) => set({ privacy: e.target.value as LivePrivacy })} data-test="lsu-visibility">
              {PRIV_ORDER.map((x) => (
                <option key={x} value={x}>
                  {PRIVACY_NAME[x]}
                </option>
              ))}
            </select>
          </label>
          <p className={`lsu-hint small${draft.privacy === 'public' ? ' public' : ' muted'}`}>{PRIVACY_HELP[draft.privacy]}</p>
          <label className="lsu-row">
            <span className="lsu-label">Audience</span>
            <select value={draft.madeForKids ? 'kids' : 'not'} onChange={(e) => set({ madeForKids: e.target.value === 'kids' })} data-test="lsu-audience">
              <option value="not">Not made for kids</option>
              <option value="kids">Made for kids</option>
            </select>
          </label>
          <div className="lsu-row">
            <span className="lsu-label">Thumbnail</span>
            <span className="lsu-thumb">{view.thumbPreview ? <img src={view.thumbPreview} alt="The stream’s thumbnail" /> : <span className="small muted">None yet</span>}</span>
            <button type="button" className="small" disabled={busy.thumb} onClick={() => act('thumb', () => api.livePickThumbnail(pid))} data-test="lsu-thumb-replace">
              Replace
            </button>
          </div>
          <details className="lsu-playback" data-test="lsu-playback">
            <summary>Playback settings</summary>
            <div className="lsu-playback-body">
              <label className="lsu-row">
                <span className="lsu-label">Resolution</span>
                <select value={draft.height} onChange={(e) => set({ height: Number(e.target.value) as LiveSettings['height'] })} data-test="lsu-height">
                  {LIVE_HEIGHTS.map((h) => (
                    <option key={h} value={h}>
                      {h}p
                    </option>
                  ))}
                </select>
                <span className={`lsu-compat small${sizeWhy ? ' warn' : ''}`} data-test="lsu-height-compat">
                  {sizeWhy ? sizeWhy : presetOf(draft.height, draft.fps) ? 'Works on this computer.' : ''}
                </span>
              </label>
              <label className="lsu-row">
                <span className="lsu-label">Frame rate</span>
                <select value={draft.fps} onChange={(e) => set({ fps: Number(e.target.value) as 30 | 60 })} data-test="lsu-fps">
                  <option value={30}>30 fps</option>
                  <option value={60}>60 fps</option>
                </select>
                <span className={`lsu-compat small${choice && !choice.enabled && draft.fps === 60 ? ' warn' : ''}`}>{draft.fps === 60 ? (choice && !choice.enabled ? 'Needs a video card encoder.' : 'Smooth for games; needs more upload.') : 'Fine for most streams.'}</span>
              </label>
              <div className="lsu-row">
                <span className="lsu-label">Bitrate</span>
                <span className="small" data-test="lsu-bitrate">
                  Recommended {kbpsWords(rec)} · this computer sends {kbpsWords(sending)}
                </span>
                <button type="button" className="text-button small" onClick={() => setTab('computer')} data-test="lsu-bitrate-go">
                  Change in Computer Setup
                </button>
              </div>
              <label className="lsu-row">
                <span className="lsu-label">Stream delay</span>
                <select value={draft.latency} onChange={(e) => set({ latency: e.target.value as LiveLatency })} data-test="lsu-latency">
                  {LIVE_LATENCIES.map((l) => (
                    <option key={l} value={l}>
                      {LATENCY_LABEL[l]}
                    </option>
                  ))}
                </select>
                <span className={`lsu-compat small${draft.latency === 'ultraLow' && draft.height > ULTRA_LOW_MAX_HEIGHT ? ' warn' : ''}`}>{draft.latency === 'ultraLow' ? (draft.height > ULTRA_LOW_MAX_HEIGHT ? 'Not with 1440p.' : 'Best for talking with chat.') : 'Smoother for viewers on slow internet.'}</span>
              </label>
              <label className="lsu-row lsu-check">
                <input type="checkbox" checked={draft.dvr} onChange={(e) => set({ dvr: e.target.checked })} data-test="lsu-dvr" />
                <span>Viewers can rewind (DVR)</span>
                <span className="lsu-compat small">{view.phase === 'live' ? 'Applies to the next stream.' : 'Set when the stream starts.'}</span>
              </label>
              <label className="lsu-row lsu-check">
                <input type="checkbox" checked={draft.record} onChange={(e) => set({ record: e.target.checked })} data-test="lsu-record" />
                <span>Keep a replay on YouTube</span>
              </label>
              <label className="lsu-row lsu-check">
                <input type="checkbox" checked={draft.showTagline} onChange={(e) => set({ showTagline: e.target.checked })} />
                <span>Show the tagline across the bottom</span>
              </label>
              <label className="lsu-row lsu-check">
                <input type="checkbox" checked={draft.clock} onChange={(e) => set({ clock: e.target.checked })} />
                <span>Show a small clock in the corner</span>
              </label>
              <div className="lsu-row">
                <span className="lsu-label">Live chat</span>
                <span className="small muted">On, as YouTube sets it. Chat options come with the next update.</span>
              </div>
            </div>
          </details>
        </section>

        <section className="lsu-card" aria-label="Show setup" data-test="lsu-show-setup">
          <h3>Show setup</h3>
          <div className="lsu-row">
            <span className="lsu-label">Intro video</span>
            <span className="lsu-file ellipsis" title={intro?.file ?? ''} data-test="lsu-intro-name">
              🎞 {intro?.name ?? 'None picked'}
            </span>
            <button type="button" className="small" disabled={!intro?.file} onClick={() => setSheet('intro')} data-test="lsu-intro-preview">
              ▷ Preview
            </button>
            <button type="button" className="small" onClick={() => void introCall({ kind: 'pick' })} data-test="lsu-intro-replace">
              {intro?.file ? 'Replace' : 'Pick…'}
            </button>
          </div>
          <label className="lsu-row">
            <span className="lsu-label">Intro volume</span>
            <input type="range" min={0} max={200} step={5} value={shownVol} disabled={!intro?.file} onChange={(e) => setVol(Number(e.target.value))} onPointerUp={() => vol !== null && void introCall({ kind: 'volume', volume: vol / 100 }).then(() => setVol(null))} onKeyUp={() => vol !== null && void introCall({ kind: 'volume', volume: vol / 100 }).then(() => setVol(null))} data-test="lsu-intro-volume" />
            <span className="small">{shownVol}%</span>
          </label>
          <label className="lsu-row">
            <span className="lsu-label">When the intro ends</span>
            <select value={draft.introThen} onChange={(e) => set({ introThen: e.target.value })} data-test="lsu-intro-then">
              <option value="">The starting scene</option>
              {scenes.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className="lsu-row">
            <span className="lsu-label">Starting scene</span>
            <select value={draft.startScene} onChange={(e) => set({ startScene: e.target.value })} data-test="lsu-start-scene">
              <option value="">The scene on show</option>
              <option value="intro" disabled={!intro?.file}>
                Intro
              </option>
              {scenes.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <div className="lsu-entries">
            <button type="button" className="lsu-entry" onClick={() => setSheet('scenes')} data-test="lsu-edit-scenes">
              <span className="lsu-entry-ico" aria-hidden="true">🖥</span>
              <b>Edit scenes</b>
              <span className="small muted ellipsis">Layout, camera spot, banner and keys</span>
              <span aria-hidden="true">›</span>
            </button>
            <button type="button" className="lsu-entry" onClick={() => setSheet('branding')} data-test="lsu-edit-branding">
              <span className="lsu-entry-ico" aria-hidden="true">🖼</span>
              <b>Edit branding</b>
              <span className="small muted ellipsis">{view.show?.branding.on ? 'On in every scene' : 'Logo, colours, tagline, clock and counters'}</span>
              <span aria-hidden="true">›</span>
            </button>
            <button type="button" className="lsu-entry" onClick={() => setSheet('deck')} data-test="lsu-edit-deck">
              <span className="lsu-entry-ico" aria-hidden="true">▦</span>
              <b>Edit stream deck</b>
              <span className="small muted ellipsis">Your phone’s buttons</span>
              <span aria-hidden="true">›</span>
            </button>
          </div>
        </section>
      </div>
      <SaveBar dirty={dirty} busy={!!busy['project:save']} onSave={save} onDiscard={discard} save="Save project defaults" test="lsu-project" />

      {sheet === 'scenes' && (
        <Sheet title="Edit scenes" onClose={() => setSheet(null)} test="lsu-scenes-sheet" wide>
          {view.scene ? <LiveLayoutPanel view={view} pid={pid} visible={visible} busy={busy} act={act} /> : <p className="muted">Loading the scenes…</p>}
        </Sheet>
      )}
      {sheet === 'branding' && (
        <Sheet title="Edit branding" onClose={() => setSheet(null)} test="lsu-branding-sheet" wide>
          <LiveBrandingEditor view={view} pid={pid} projectName={projectName} act={act} busy={busy} onDone={() => setSheet(null)} />
        </Sheet>
      )}
      {sheet === 'deck' && (
        <Sheet title="Edit stream deck" onClose={() => setSheet(null)} test="lsu-deck-sheet" wide>
          <LiveDeckEditor view={view} />
        </Sheet>
      )}
      {sheet === 'intro' && (
        <Sheet title="Intro video" onClose={() => setSheet(null)} test="lsu-intro-sheet">
          {intro?.url ? <video className="lsu-intro-video" src={intro.url} controls muted playsInline /> : <p className="muted">The preview can’t be shown here. Pick Intro in the Live Studio’s scenes to see it in the preview.</p>}
        </Sheet>
      )}
    </>
  )
}

// ---- Computer Setup ----

interface ComputerDraft {
  cameraId: string
  micId: string
  desktopAudio: boolean
  draw: string
  encode: string
  bitrateKbps: number | null
  linkProcess: boolean
}

const computerDraftOf = (v: LiveView): ComputerDraft => ({
  cameraId: v.settings.cameraId ?? v.scene?.layout.camera.sourceId ?? '',
  micId: v.settings.micId ?? '',
  desktopAudio: v.settings.desktopAudio,
  draw: v.settings.gpu.draw,
  encode: v.settings.gpu.encode,
  bitrateKbps: v.settings.bitrateKbps ?? null,
  linkProcess: !!v.settings.linkProcess
})

let computerDraft: ComputerDraft | null = null // one for the computer: it stays as projects are switched

export function ComputerSetup({ view, pid, visible, busy, act, savePower }: { view: LiveView; pid: string; visible: boolean; busy: Busy; act: Act; savePower?: ReactNode }) {
  const base = useMemo(() => computerDraftOf(view), [view])
  const [draft, setDraftState] = useState<ComputerDraft>(() => computerDraft ?? base)
  useEffect(() => {
    if (!computerDraft) setDraftState(base)
  }, [base])
  const dirty = JSON.stringify(draft) !== JSON.stringify(base)
  const set = (patch: Partial<ComputerDraft>) =>
    setDraftState((d) => {
      const next = { ...d, ...patch }
      computerDraft = next
      return next
    })
  const discard = () => {
    computerDraft = null
    setDraftState(base)
  }
  const save = () => {
    const d = draft
    const camChanged = d.cameraId !== base.cameraId
    act(
      'computer:save',
      async () => {
        const r = await api.liveSetSettings(pid, {
          cameraId: d.cameraId || null,
          micId: d.micId || null,
          desktopAudio: d.desktopAudio,
          gpu: { ...view.settings.gpu, draw: d.draw as LiveSettings['gpu']['draw'], encode: d.encode as LiveSettings['gpu']['encode'] },
          bitrateKbps: d.bitrateKbps,
          linkProcess: d.linkProcess
        })
        if (!r.ok) return r
        computerDraft = null
        if (camChanged && d.cameraId) return api.liveSetSource(pid, d.cameraId)
        return { ok: true }
      },
      'Saved for every project on this computer.'
    )
  }
  const locked = !!view.lockedBy
  const micName = view.mics.find((m) => m.id === draft.micId)?.name ?? view.mics.find((m) => /\(default\)/i.test(m.name))?.name ?? null
  const level = useMicLevel(micName, visible && !locked)
  const cams = view.scene?.cameras ?? view.camera?.choices.map((c) => ({ id: c.id, title: c.title })) ?? []
  // On a Mac the cameras come from macOS through the window (LiveMacCameras.tsx useMacCameras: it asks
  // for camera access first); everywhere else from main's list (DirectShow on Windows: phoneCam.ts).
  const [mac, setMac] = useState(false)
  useEffect(() => {
    let on = true
    api.liveMacCamera('status').then(
      (s) => on && setMac(!!s?.mac),
      () => undefined
    )
    return () => {
      on = false
    }
  }, [])
  const macCams = useMacCameras(mac)
  const camNote = cameraNoteOf(view.camera, cams.length, draft.cameraId && draft.cameraId === base.cameraId ? view.camera?.stopped : '')
  const g = view.gpu
  const now = view.quality?.encoder ?? view.stats.encoder
  const streaming = view.phase === 'live' || view.phase === 'starting'
  // the stream's size as it really is (while live: what the encoder sends; else what the next stream starts with)
  const sizeNow = /^(\d+)p(\d+)$/.exec(view.quality?.current ?? '')
  const sizeWords = sizeNow ? `${sizeNow[1]}p · ${sizeNow[2]} fps` : `${view.settings.height}p · ${view.settings.fps} fps`
  return (
    <div className="lsu" data-test="live-computer-setup">
      <div className="lsu-head">
        <h2>Computer Setup</h2>
        <p className="muted" data-test="lsu-computer-used-by">
          Used by every project on this computer.
        </p>
      </div>
      <div className="lsu-cols">
        <section className="lsu-card" aria-label="Devices" data-test="lsu-devices">
          <h3>Devices</h3>
          {mac ? (
            <MacCameraRow cams={macCams} />
          ) : (
            <label className="lsu-row">
              <span className="lsu-label">Camera</span>
              <select value={draft.cameraId} onChange={(e) => set({ cameraId: e.target.value })} data-test="lsu-camera">
                <option value="">None picked</option>
                {draft.cameraId && !cams.some((c) => c.id === draft.cameraId) && <option value={draft.cameraId}>A camera that isn’t plugged in</option>}
                {cams.map((c) => (
                  <option key={c.id} value={c.id} title={c.title}>
                    {c.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!mac && camNote && (
            <div className="lsu-row">
              <span className="lsu-label" />
              <span className={`small lsu-cam-note ${camNote.problem ? 'error-line' : 'muted'}`} role="status" data-test="lsu-camera-note" data-state={camNote.state}>
                {camNote.text}
              </span>
            </div>
          )}
          <p className="lsu-hint small muted" data-test="lsu-camera-hint">
            Every scene in every project uses this camera{streaming ? '; saving changes it on air now' : ''}.
          </p>
          <label className="lsu-row">
            <span className="lsu-label">Microphone</span>
            <select value={draft.micId} onChange={(e) => set({ micId: e.target.value })} data-test="lsu-mic">
              <option value="">The default microphone</option>
              {view.mics.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
          <div className="lsu-row">
            <span className="lsu-label" />
            <LevelMeter level={level} test="lsu-mic-meter" />
          </div>
          <label className="lsu-row lsu-check">
            <span className="lsu-label">Desktop audio</span>
            <input type="checkbox" className="lsu-switch" role="switch" checked={draft.desktopAudio} onChange={(e) => set({ desktopAudio: e.target.checked })} data-test="lsu-desktop-audio" />
            <span className="small">{draft.desktopAudio ? 'On' : 'Off'}</span>
          </label>
          <TestRecording pid={pid} micName={micName} disabled={locked} cameraId={mac ? null : draft.cameraId || null} camera={view.camera} macCameraId={mac && macCams.access === 'granted' ? macCams.id : null} />
          <details className="lsu-more">
            <summary>All cameras and microphones (keys, hide, camera settings)</summary>
            {locked ? <p className="small muted">Another project is using the cameras right now.</p> : <DevicesRow view={view} pid={pid} visible={visible} busy={busy} act={act} />}
          </details>
        </section>

        <section className="lsu-card" aria-label="Performance" data-test="lsu-performance">
          <h3>Performance</h3>
          <label className="lsu-row">
            <span className="lsu-label">Drawing</span>
            <select value={draft.draw} disabled={!g} onChange={(e) => set({ draw: e.target.value })} data-test="lsu-draw">
              {(g?.draw.rows ?? [{ value: 'auto', title: 'Automatic', disabled: false }]).map((r) => (
                <option key={r.value} value={r.value} disabled={r.disabled}>
                  {r.title}
                </option>
              ))}
            </select>
          </label>
          <label className="lsu-row">
            <span className="lsu-label">Encoder</span>
            <select value={draft.encode} disabled={!g} onChange={(e) => set({ encode: e.target.value })} data-test="lsu-encode">
              {(g?.encode.rows ?? [{ value: 'auto', title: 'Automatic', disabled: false }]).map((r) => (
                <option key={r.value} value={r.value} disabled={r.disabled}>
                  {r.title}
                </option>
              ))}
            </select>
          </label>
          <p className="lsu-hint small" data-test="lsu-encoder-now">
            In use: <b>{now ?? 'Unavailable'}</b>
            {g && g.chain.length > 1 ? ` · if it stops: ${g.chain.filter((c) => c.state !== 'now').map((c) => c.label).join(', then ')}` : ''}
          </p>
          <label className="lsu-row lsu-check">
            <span className="lsu-label">Use linked computer for processing</span>
            <input type="checkbox" className="lsu-switch" role="switch" checked={draft.linkProcess} onChange={(e) => set({ linkProcess: e.target.checked })} data-test="lsu-link-process" />
            <span className="small">{draft.linkProcess ? 'On' : 'Off'}</span>
          </label>
          {draft.linkProcess && <p className="lsu-hint small muted">Kept for when Evani.Link can take over the encoding; this computer still does it for now.</p>}
          {savePower}
          <div className="lsu-ruler" data-test="lsu-bitrate">
            <LiveBitrateRuler height={view.settings.height} fps={view.settings.fps} value={draft.bitrateKbps} onChange={(v) => set({ bitrateKbps: v })} test="lsu-ruler" label="Bitrate" />
            <p className="small muted" data-test="lsu-stream-size">
              {streaming ? 'Streaming now at' : 'Stream size'} {sizeWords} (set in Project Setup › Playback, or the size picker in the Live Studio). The range follows it: up to 3× YouTube’s recommendation.
            </p>
          </div>
          <details className="lsu-more" open data-test="lsu-dynamic">
            <summary>Dynamic screen</summary>
            <StripRow view={view} pid={pid} busy={busy} act={act} quality={false} />
            {!(view.strip?.possible && view.settings.strip?.on !== false) && <ScreenSizeRow view={view} pid={pid} busy={busy} act={act} />}
            <p className="small muted">Zoom on the mouse while live: Audio mixer › Zoom in the Live Studio.</p>
          </details>
          <details className="lsu-more">
            <summary>Graphics cards, the streaming tool and the delay check</summary>
            <GpuCard view={view} pid={pid} busy={busy} act={act} />
            <ToolCard view={view} pid={pid} busy={busy} act={act} />
          </details>
        </section>
      </div>

      <section className="lsu-card lsu-wide" aria-label="Linked Displays" data-test="lsu-linked">
        <h3>Linked Displays</h3>
        <div className="lsu-linked">
          <ul className="lsu-linked-list">
            {(view.link?.sources ?? []).length === 0 && <li className="small muted">{view.link?.text || 'No linked computer is sharing its screen right now.'}</li>}
            {(view.link?.sources ?? []).map((s) => (
              <li key={s.id}>
                <span className="lsu-linked-ico" aria-hidden="true">🖥</span>
                <span className="lsu-linked-text">
                  <b className="ellipsis" title={s.name}>
                    {s.name}
                  </b>
                  <span className="small muted">Available as a share source · {s.width} × {s.height}</span>
                </span>
              </li>
            ))}
          </ul>
          <button type="button" className="primary" onClick={() => window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'plus', setting: 'evaniLink' } }))} data-test="lsu-manage-link">
            ↗ Manage Evani.Link
          </button>
        </div>
      </section>

      <Shortcuts view={view} />

      <section className="lsu-card lsu-wide" aria-label="YouTube connections" data-test="lsu-youtube">
        <h3>YouTube connections</h3>
        <p className="small" data-test="lsu-youtube-channels">
          Channels: {view.youtube.signedIn ? <b>{view.youtube.channel ?? 'your channel'}</b> : 'none yet: sign in with Google below.'}
        </p>
        <YouTubeConnect view={view} pid={pid} busy={busy} act={act} />
      </section>

      {streaming && (
        <p className="lsu-hint small muted" data-test="lsu-live-apply">
          {liveApplyWords()}
        </p>
      )}
      <SaveBar dirty={dirty} busy={!!busy['computer:save']} onSave={save} onDiscard={discard} save="Save computer defaults" test="lsu-computer" />
    </div>
  )
}

// Computer Setup's Camera picker on a Mac: the same cameras the "All cameras" panel lists, after
// macOS's own camera permission (Allow camera asks for it; blocked: the words and System Settings).
function MacCameraRow({ cams }: { cams: ReturnType<typeof useMacCameras> }) {
  const [busy, setBusy] = useState(false)
  const run = async (action: 'ask' | 'settings') => {
    setBusy(true)
    try {
      await api.liveMacCamera(action)
    } finally {
      setBusy(false)
      void cams.refresh()
    }
  }
  const a = cams.access
  return (
    <>
      <label className="lsu-row">
        <span className="lsu-label">Camera</span>
        <select value={cams.id ?? ''} onChange={(e) => cams.pick(e.target.value)} disabled={a !== 'granted'} data-test="lsu-camera" data-mac-camera={a ?? 'checking'}>
          <option value="">None picked</option>
          {cams.cams.map((c) => (
            <option key={c.id} value={c.id} title={c.label}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      {a !== null && (a !== 'granted' || !cams.cams.length) && (
        <div className="lsu-row">
          <span className="lsu-label" />
          <span className={`small lsu-cam-note ${a === 'granted' ? 'muted' : ''}`} role="status" data-test="lsu-camera-note">
            {a === 'granted' ? MAC_CAMERA_WORDS.none : a === 'denied' ? MAC_CAMERA_WORDS.blocked : a === 'restricted' ? MAC_CAMERA_WORDS.restricted : MAC_CAMERA_WORDS.ask}{' '}
            {a === 'denied' && (
              <button type="button" className="small" disabled={busy} onClick={() => void run('settings')}>
                Open System Settings
              </button>
            )}
            {(a === 'not-determined' || a === 'unknown') && (
              <button type="button" className="small" disabled={busy} onClick={() => void run('ask')} data-test="lsu-mac-allow">
                Allow camera
              </button>
            )}
          </span>
        </div>
      )}
    </>
  )
}

// A short local recording, played back here; nothing leaves the PC. With a camera picked: that camera
// and the microphone (Windows: main records it with the streaming tool, phoneCam.ts recordTest, and the
// clip comes back over the camera's local preview socket; a Mac: the window records it). Without one:
// the microphone only, as before.
function TestRecording({ pid, micName, disabled, cameraId, camera, macCameraId }: { pid: string; micName: string | null; disabled: boolean; cameraId: string | null; camera: CameraView | undefined; macCameraId: string | null }) {
  const [state, setState] = useState<'idle' | 'recording' | 'done' | 'failed'>('idle')
  const [url, setUrl] = useState<string | null>(null)
  const [video, setVideo] = useState(false)
  const [problem, setProblem] = useState('')
  const [left, setLeft] = useState(0)
  const [waitClip, setWaitClip] = useState<{ before: string | null } | null>(null)
  const timer = useRef<number | undefined>(undefined)
  useEffect(
    () => () => {
      window.clearInterval(timer.current)
      if (url) URL.revokeObjectURL(url)
    },
    [url]
  )
  const countdown = () => {
    setState('recording')
    setProblem('')
    setLeft(5)
    window.clearInterval(timer.current)
    timer.current = window.setInterval(() => setLeft((n) => n - 1), 1000)
  }
  const show = (blob: Blob, isVideo: boolean) => {
    window.clearInterval(timer.current)
    setUrl(URL.createObjectURL(blob))
    setVideo(isVideo)
    setState('done')
  }
  const failed = (words: string) => {
    window.clearInterval(timer.current)
    setProblem(words)
    setState('failed')
  }
  // Windows: the clip's id arrives with a view once main has made it (never the one shown before).
  const test = camera?.test
  useEffect(() => {
    if (!waitClip) return
    if (test?.state === 'ready' && test.clipId && test.clipId !== waitClip.before && camera?.clipsUrl) {
      setWaitClip(null)
      fetchTestClip(camera.clipsUrl, test.clipId).then(
        (b) => show(b, true),
        (e: unknown) => failed(e instanceof Error ? e.message : String(e))
      )
    } else if (test?.state === 'error') {
      setWaitClip(null)
      failed(test.note)
    }
  }, [waitClip, test?.state, test?.clipId, test?.note, camera?.clipsUrl])
  // Recorded in the window: the microphone, and on a Mac the picked camera.
  const recordHere = async (withVideo: MediaTrackConstraints | false) => {
    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => [] as MediaDeviceInfo[])
    const plain = (micName ?? '').replace(/\s*\(default\)\s*$/i, '').toLowerCase()
    const match = plain ? devices.find((d) => d.kind === 'audioinput' && d.label.toLowerCase().includes(plain)) : undefined
    const stream = await navigator.mediaDevices.getUserMedia({ audio: match ? { deviceId: { exact: match.deviceId } } : true, video: withVideo })
    const rec = new MediaRecorder(stream)
    const parts: Blob[] = []
    rec.ondataavailable = (e) => e.data.size && parts.push(e.data)
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop())
      show(new Blob(parts, { type: rec.mimeType || (withVideo ? 'video/webm' : 'audio/webm') }), !!withVideo)
    }
    rec.start()
    countdown()
    window.setTimeout(() => {
      if (rec.state !== 'inactive') rec.stop()
    }, 5000)
  }
  const start = async () => {
    if (cameraId) {
      const before = test?.clipId ?? null
      countdown()
      const r = await api.liveCamTest(pid, 5, cameraId).catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }))
      if (!r.ok) return failed(r.error)
      setWaitClip({ before })
      return
    }
    try {
      await recordHere(macCameraId ? { deviceId: { exact: macCameraId } } : false)
    } catch (e) {
      const name = (e as { name?: string })?.name ?? ''
      if (!macCameraId) return failed('The microphone couldn’t be opened here.')
      failed(name === 'NotReadableError' || name === 'AbortError' ? 'This camera is in use by another app. Close it there, then try again.' : 'The camera couldn’t be opened here.')
    }
  }
  const go = () => void start()
  return (
    <div className="lsu-test-rec" data-test="lsu-test-recording">
      <button type="button" className="primary" disabled={disabled || state === 'recording' || !!waitClip} onClick={go} data-test="lsu-test-rec-go">
        ● {state === 'recording' ? `Recording… ${Math.max(0, left)} s` : 'Test recording'}
      </button>
      {state === 'done' && url && (video ? <video src={url} controls playsInline className="lsu-test-video" data-test="lsu-test-rec-play" /> : <audio src={url} controls className="lsu-test-audio" data-test="lsu-test-rec-play" />)}
      {state === 'failed' && (
        <span className="small muted" role="status" data-test="lsu-test-rec-problem">
          {problem || 'The microphone couldn’t be opened here.'}
        </span>
      )}
      {state === 'idle' && <span className="small muted">Records 5 seconds here and plays it back. Nothing goes online.</span>}
    </div>
  )
}

// Shortcuts: every key in one list, its clashes, and a box to test a key.
function Shortcuts({ view }: { view: LiveView }) {
  const [tested, setTested] = useState<string | null>(null)
  const nameOf = (action: string): string => {
    const id = action.replace(/^(cam|mic):/, '')
    if (action === MIC_MUTE_ACTION) return 'Microphone on or off'
    if (action === MIC_DEFAULT_ACTION) return 'The default microphone'
    if (action === TEST_ACTION) return 'Test video'
    if (action.startsWith('cam:')) return view.camera?.choices.find((c) => c.id === id)?.title ?? view.settings.deviceNames?.[action] ?? 'A camera'
    if (action.startsWith('mic:')) return view.mics.find((m) => m.id === id)?.name ?? view.settings.deviceNames?.[action] ?? 'A microphone'
    return action
  }
  const rows: { what: string; key: string; kind: string }[] = [
    ...Object.entries(view.settings.hotkeys).map(([a, k]) => ({ what: nameOf(a), key: k, kind: a.startsWith('cam:') ? 'Camera' : a.startsWith('mic') ? 'Microphone' : 'Studio' })),
    ...(view.scene?.scenes ?? []).filter((s) => s.hotkey).map((s) => ({ what: s.name, key: s.hotkey as string, kind: 'Scene' }))
  ]
  const count = new Map<string, number>()
  for (const r of rows) count.set(r.key, (count.get(r.key) ?? 0) + 1)
  const problems = [...(view.deviceKeys?.problems ?? []), ...(view.scene?.keyProblems ?? []), ...[...count].filter(([, n]) => n > 1).map(([k]) => `${k} is set for more than one thing.`)]
  return (
    <section className="lsu-card lsu-wide" aria-label="Shortcuts" data-test="lsu-shortcuts">
      <details>
        <summary>
          <h3>Shortcuts</h3>
          <span className="small muted">
            {rows.length} key{rows.length === 1 ? '' : 's'}
            {problems.length ? ` · ${problems.length} clash${problems.length === 1 ? '' : 'es'}` : ''}
          </span>
        </summary>
        <table className="lsu-keys">
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.kind}:${r.what}:${r.key}`} className={(count.get(r.key) ?? 0) > 1 ? 'clash' : ''}>
                <td className="small muted">{r.kind}</td>
                <td className="ellipsis" title={r.what}>
                  {r.what}
                </td>
                <td>
                  <kbd>{r.key}</kbd>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {problems.map((p) => (
          <p key={p} className="error-line small" role="alert" data-test="lsu-key-problem">
            {p}
          </p>
        ))}
        <label className="lsu-row">
          <span className="lsu-label">Test a key</span>
          <input
            readOnly
            placeholder="Click here, then press the keys"
            value={tested ?? ''}
            onKeyDown={(e) => {
              if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return
              e.preventDefault()
              const combo = comboOfKey(e.nativeEvent)
              if (!combo) return setTested('That key can’t be a shortcut.')
              const action = actionForCombo(view.settings.hotkeys, combo)
              const scene = view.scene?.scenes.find((s) => s.hotkey === combo)
              setTested(`${combo}: ${action ? nameOf(action) : scene ? `scene “${scene.name}”` : 'not used yet'}`)
            }}
            data-test="lsu-key-test"
          />
        </label>
        <p className="small muted">Set a camera’s or microphone’s key under Devices › All cameras and microphones; a scene’s key in Project Setup › Edit scenes.</p>
      </details>
    </section>
  )
}
