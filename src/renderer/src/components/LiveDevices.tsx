// The Evani.live page's first row (LiveStreamPanel.tsx): Cameras, and Mics to their right (under
// them when the page is narrow). Each camera and microphone is one row: its name, its shortcut with
// "Set" (press a key; Esc cancels; × removes it) and "Use" (makes it the one in use, marked "In
// use"). An unplugged one with a shortcut stays, marked "missing", and keeps its shortcut. There is
// no camera picture here: the camera shows in Layout, which also turns it on and off.
//
// The shortcut's × sits inside its chip, so it reads as "remove this shortcut", never "remove this
// device"; Set and Use keep fixed places on every row.
//
// Rows, names and which keys work from other apps: src/shared/liveDevices.ts. Shortcut rules and
// clashes (refused with the other's name): src/shared/phoneCam.ts setHotkey, main's setHotkeyFor.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { comboOfKey, isCameraSourceId, type CamSettings } from '../../../shared/phoneCam'
import { SET_KEY_HELP, cameraRows, micRows, otherKeyRows, shortcutHint, type DeviceRow } from '../../../shared/liveDevices'
import { hiddenEntries, identify, setHiddenCamera, type HiddenCamera } from '../../../shared/liveHiddenCameras'
import type { LiveResult, LiveSettings, LiveView } from '../../../shared/liveStream'
import { api } from '../util'
import LiveMacCameras from './LiveMacCameras'

type Act = (key: string, fn: () => Promise<LiveResult | { ok: boolean }>, ok?: string) => void
type Busy = Record<string, boolean>

// "Set": the next key combination becomes the shortcut. While waiting, every Evani.live key (scenes,
// cameras, microphones) lets go, so a key already in use can be pressed again.
function useKeyCapture(pid: string, holdable: boolean) {
  const [waiting, setWaiting] = useState<string | null>(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    if (!waiting) return
    if (holdable) void api.liveScene(pid, { op: 'hold', on: true }).catch(() => undefined)
    const onKey = (e: KeyboardEvent) => {
      if (['Control', 'Alt', 'Shift', 'Meta', 'AltGraph'].includes(e.key)) return
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') return setWaiting(null)
      const combo = comboOfKey(e)
      if (!combo) return setErr(SET_KEY_HELP)
      const action = waiting
      setWaiting(null)
      api.liveHotkey(pid, action, combo).then(
        (r) => setErr(r.ok ? '' : r.error),
        (e2: Error) => setErr(e2.message)
      )
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      if (holdable) void api.liveScene(pid, { op: 'hold', on: false }).catch(() => undefined)
    }
  }, [waiting, pid, holdable])
  const clear = (action: string) => {
    setErr('')
    api.liveHotkey(pid, action, null).then(
      (r) => setErr(r.ok ? '' : r.error),
      (e2: Error) => setErr(e2.message)
    )
  }
  const toggle = (action: string) => {
    setErr('')
    setWaiting((w) => (w === action ? null : action))
  }
  return { waiting, err, clear, toggle }
}

// A shortcut, the same everywhere on the page (cameras, mics, scenes): the chip with the keys and the
// × that removes only the shortcut inside it, then Set (Cancel while waiting for a key). Two pieces,
// so a device row's grid gives each its fixed column; elsewhere wrap them in .live-shortcut.
export function ShortcutTools({ combo, waiting, what, stays, test, onToggle, onClear }: { combo: string | null | undefined; waiting: boolean; what: string; stays: string; test: string; onToggle: () => void; onClear: () => void }) {
  return (
    <>
      <span className={`live-dev-keychip${combo || waiting ? '' : ' empty'}${waiting ? ' waiting' : ''}`} data-test={`${test}-keychip`}>
        <kbd className={`live-dev-key${combo || waiting ? '' : ' muted'}`} title={combo ?? undefined} data-test={`${test}-key`}>
          {waiting ? 'Press a key…' : (combo ?? 'No key')}
        </kbd>
        {combo && !waiting && (
          <button type="button" className="text-button small live-dev-clear" onClick={onClear} title={`Remove the shortcut ${combo} (the ${stays} stays)`} aria-label={`Remove the shortcut ${combo}`} data-test={`${test}-clear`}>
            ×
          </button>
        )}
      </span>
      <button type="button" className="small live-dev-set" onClick={onToggle} title={waiting ? 'Stop waiting for a key (Esc)' : `Set a shortcut for ${what}`} data-test={`${test}-set`}>
        {waiting ? 'Cancel' : 'Set'}
      </button>
    </>
  )
}

// Every row's group tag ("This PC") shows only when all of them fit whole beside their names, so the
// rows of one list always look alike. Measured from the words' own widths, so tucking them away
// doesn't change the answer.
function useTagsFit(rows: DeviceRow[]) {
  const ref = useRef<HTMLUListElement>(null)
  const [fit, setFit] = useState(true)
  useLayoutEffect(() => {
    const ul = ref.current
    if (!ul) return
    const measure = () => {
      const ok = [...ul.querySelectorAll<HTMLElement>('.live-dev-title')].every((t) => {
        const group = t.querySelector<HTMLElement>('.live-dev-group')
        if (!group) return true
        const name = t.querySelector<HTMLElement>('.ellipsis')
        const missing = t.querySelector<HTMLElement>('.live-dev-missing')
        const tick = t.querySelector<HTMLElement>('.live-dev-side')
        return (tick ? tick.offsetWidth + 8 : 0) + (name?.scrollWidth ?? 0) + (missing ? missing.offsetWidth + 8 : 0) + 8 + group.scrollWidth <= t.clientWidth + 1
      })
      setFit(ok)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(ul)
    return () => ro.disconnect()
  }, [rows])
  return { ref, fit }
}

// The Cameras list's "side panel" tick (owner 2026-11-19: "add a tick box for which ones show"): only
// which cameras the stream deck in the side panels shows while dynamic screen streaming; the camera in
// use always shows there, so its tick stays on.
interface SideTicks {
  hidden: readonly string[]
  onToggle: (id: string, show: boolean) => void
}

// The Cameras list's "Hide" (owner 2026-11-20): a camera never used leaves the list, the side panel
// and the shortcuts, and stays hidden (src/shared/liveHiddenCameras.ts). `can` says whether this row's
// camera may be hidden (a row with no camera now, or the only one left to show, can't) and, if not, why.
interface HideTool {
  can: (r: DeviceRow) => string | null // null: it can; otherwise the reason it can't
  onHide: (r: DeviceRow) => void
}

function DeviceList({ rows, kind, capture, onUse, busy, side, hide }: { rows: DeviceRow[]; kind: 'cam' | 'mic'; capture: ReturnType<typeof useKeyCapture>; onUse: (r: DeviceRow) => void; busy: boolean; side?: SideTicks; hide?: HideTool }) {
  const tags = useTagsFit(rows)
  return (
    <ul ref={tags.ref} className={`live-dev-list${tags.fit ? '' : ' tags-off'}`} data-test={`live-${kind}-list`}>
      {rows.map((r) => {
        const waiting = capture.waiting === r.action
        const title = [r.name, r.group].filter(Boolean).join(' · ')
        const whyNot = hide && !r.missing ? hide.can(r) : null
        return (
          <li key={r.action} className={`live-dev${r.active ? ' on' : ''}${r.missing ? ' missing' : ''}${hide ? ' has-hide' : ''}`} aria-current={r.active ? 'true' : undefined} data-test={`live-${kind}-row`} data-action={r.action} data-active={r.active ? '1' : '0'} data-missing={r.missing ? '1' : '0'}>
            {/* the name, "missing" and its group on one line; the shortcut chip (its × inside), Set
                and Use, each in a fixed column so they line up on every row (live.css .live-dev) */}
            <span className="live-dev-name" title={title}>
              <span className="live-dev-title">
                {side && r.id && (
                  <input
                    type="checkbox"
                    className="live-dev-side"
                    checked={r.active || !side.hidden.includes(r.id)}
                    disabled={r.active}
                    onChange={(e) => side.onToggle(r.id as string, e.target.checked)}
                    title={r.active ? 'The camera in use always shows in the side panel' : 'Show this camera in the side panel while dynamic streaming'}
                    aria-label={`Show ${r.name} in the side panel`}
                    data-test="live-cam-side"
                  />
                )}
                <span className="ellipsis" title={title}>
                  {r.name}
                </span>
                {r.missing && (
                  <span className="live-dev-missing small" title="Not plugged in. Its shortcut is kept for when it’s back.">
                    missing
                  </span>
                )}
                {r.group && <span className="live-dev-group muted small ellipsis">{r.group}</span>}
              </span>
            </span>
            <ShortcutTools combo={r.key} waiting={waiting} what={r.name} stays={kind === 'cam' ? 'camera' : 'mic'} test={`live-${kind}`} onToggle={() => capture.toggle(r.action)} onClear={() => capture.clear(r.action)} />
            {hide && (
              <span className="live-dev-hideslot">
                {!r.missing && (
                  <button type="button" className="small live-dev-hide" disabled={busy || !!whyNot} onClick={() => hide.onHide(r)} title={whyNot ?? `Hide ${r.name}: it leaves this list, the side panel and the shortcuts. Unhide it under Hidden cameras.`} aria-label={`Hide ${r.name}`} data-test="live-cam-hide">
                    Hide
                  </button>
                )}
              </span>
            )}
            <span className="live-dev-useslot">
              {r.active ? (
                <span className="live-dev-inuse small" data-test={`live-${kind}-inuse`}>
                  In use
                </span>
              ) : (
                <button type="button" className="small primary" disabled={busy || r.missing} onClick={() => onUse(r)} title={r.missing ? 'Not plugged in' : `Use ${r.name}`} data-test={`live-${kind}-use`}>
                  Use
                </button>
              )}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

const KeyError = ({ err }: { err: string }) =>
  err ? (
    <p className="error-line small" role="alert" data-test="live-hotkey-error">
      {err}
    </p>
  ) : null

// The first row of the page: Cameras, Mics beside them (under them when narrow: live.css), and one
// line under both about where the shortcuts work. On a Mac the Cameras place shows the Mac's own
// camera panel (LiveMacCameras.tsx: Allow camera, the blocked words with Open System Settings,
// Refresh cameras); until main has answered, and on every other computer, the list below.
export function DevicesRow({ view, pid, visible, busy, act }: { view: LiveView; pid: string; visible: boolean; busy: Busy; act: Act }) {
  const live = view.phase === 'live' || view.phase === 'starting'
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
  const macPanel: ReactNode = mac ? <LiveMacCameras visible={visible} /> : undefined
  return (
    <div className="live-devices" data-test="live-devices">
      <div className="live-devices-cols">
        <CamerasSection view={view} pid={pid} busy={busy} act={act} macPanel={macPanel} />
        <MicsSection view={view} pid={pid} busy={busy} act={act} />
      </div>
      {(view.deviceKeys?.problems ?? []).map((p) => (
        <p key={p} className="error-line small" role="alert" data-test="live-device-key-problem">
          {p}
        </p>
      ))}
      <p className="muted small live-dev-note" data-test="live-dev-note">
        {shortcutHint(live)}
      </p>
    </div>
  )
}

// ---- Cameras ----

export function CamerasSection({ view, pid, busy, act, macPanel }: { view: LiveView; pid: string; busy: Busy; act: Act; macPanel?: ReactNode }) {
  const capture = useKeyCapture(pid, !!view.scene)
  const cam = view.camera
  // On a Mac the cameras come from the window itself (its own panel: access, list, Refresh).
  if (macPanel) return <>{macPanel}</>
  if (!cam) return null
  const s = view.settings
  const spot = view.scene?.layout.camera
  const activeId = spot?.on && spot.sourceId && isCameraSourceId(spot.sourceId) ? spot.sourceId : null
  const rows = cameraRows({ choices: cam.choices, activeId, hotkeys: s.hotkeys, names: s.deviceNames, hidden: s.hiddenCameras })
  // Hide / Unhide: kept by the device and the camera's label (liveHiddenCameras.ts), so it survives an
  // unplug, a reconnect and a restart; the camera in use is switched for the next visible one by main.
  const who = new Map(identify(cam.choices).map((c) => [c.id, c.hidden]))
  const setHidden = (entry: HiddenCamera, hide: boolean, label: string) => act('cam-hide', () => api.liveSetSettings(pid, { hiddenCameras: setHiddenCamera(s.hiddenCameras, entry, hide) }), hide ? `${label} is hidden. Unhide it under Hidden cameras.` : `${label} is back in the list.`)
  const shown = rows.filter((r) => !r.missing).length
  const hideTool: HideTool = {
    can: (r) => (r.id && who.has(r.id) ? (r.active && shown < 2 ? 'It is the only camera left to show, so it can’t be hidden.' : null) : 'Not plugged in'),
    onHide: (r) => r.id && who.has(r.id) && setHidden(who.get(r.id) as HiddenCamera, true, r.name)
  }
  const hiddenList = hiddenEntries(cam.choices, s.hiddenCameras)
  const picked = cam.choices.find((c) => c.id === activeId) ?? null
  const session = cam.session && cam.session.sourceId === activeId ? cam.session : null
  const stopped = activeId && !session ? (cam.stopped ?? '') : ''
  // The side panel's ticks: only where dynamic screen streaming can be used (Windows: view.strip).
  const hidden = s.strip?.hidden ?? []
  const sideTicks: SideTicks | undefined =
    view.strip
      ? {
          hidden,
          onToggle: (id, show) => {
            const next = show ? hidden.filter((x) => x !== id) : [...hidden.filter((x) => x !== id), id]
            act('cam-side', () => api.liveSetSettings(pid, { strip: { ...s.strip, hidden: next } }))
          }
        }
      : undefined
  return (
    <section className="live-section live-devices-col live-camera" aria-label="Cameras" data-test="live-camera" data-tour="live-camera">
      <div className="live-section-head">
        <h3>Cameras</h3>
      </div>
      {cam.note && (
        <p className="muted small live-cam-note" data-test="live-cam-note">
          {cam.note}
        </p>
      )}
      {rows.length === 0 ? (
        <p className="muted small" data-test="live-cam-none">
          {hiddenList.length ? 'Every camera is hidden. Unhide one below to use it.' : 'No camera found. Plug one in; it shows up here by itself.'}
        </p>
      ) : (
        <DeviceList rows={rows} kind="cam" capture={capture} busy={!!busy.camera || !!busy['cam-hide']} onUse={(r) => r.id && act('camera', () => api.liveSetSource(pid, r.id as string), `Camera: ${r.name}.`)} side={sideTicks} hide={hideTool} />
      )}
      {hiddenList.length > 0 && (
        <details className="live-cam-hidden" data-test="live-cam-hidden">
          <summary className="small">Hidden cameras ({hiddenList.length})</summary>
          <ul className="live-cam-hidden-list">
            {hiddenList.map(({ entry, camera }) => (
              <li key={`${entry.group}|${entry.title}|${entry.n ?? 1}`} className="live-cam-hidden-row" data-test="live-cam-hidden-row" data-connected={camera ? '1' : '0'}>
                <span className="live-cam-hidden-name" title={[entry.title, entry.group, camera ? '' : 'not plugged in now'].filter(Boolean).join(' · ')}>
                  <span className="ellipsis">{entry.title}</span>
                  {entry.group && <span className="muted small ellipsis">{entry.group}</span>}
                  {!camera && <span className="live-dev-missing small">not plugged in</span>}
                </span>
                <button type="button" className="small" disabled={!!busy['cam-hide']} onClick={() => setHidden(entry, false, entry.title)} aria-label={`Unhide ${entry.title}`} data-test="live-cam-unhide">
                  Unhide
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
      {sideTicks && (
        <p className="muted small live-cam-side-note" data-test="live-cam-side-note">
          Ticked cameras show in the side panel while dynamic streaming.
        </p>
      )}
      {stopped && (
        <div className="live-cam-problem small" role="status" data-test="live-cam-stopped">
          <span>{stopped}</span>
          <button type="button" className="small" disabled={busy['cam-retry']} data-test="live-cam-retry" onClick={() => act('cam-retry', () => api.liveCamPreview(pid, false))}>
            Try again
          </button>
        </div>
      )}
      {picked && session && (
        <p className="muted small live-cam-stats" data-test="live-cam-stats" title={session.phoneEncodes ? 'The phone captures and compresses the picture; this PC only shows it.' : undefined}>
          {[session.width && session.height ? `${session.width}×${session.height}` : '', session.fpsNow ? `${session.fpsNow} fps` : `${session.fps} fps`, session.phoneEncodes ? 'compressed on the phone' : ''].filter(Boolean).join(' · ')}
        </p>
      )}
      {picked && <CameraSettings view={view} pid={pid} act={act} phone={picked.kind === 'phone'} fps={picked.fps} />}
      <OtherKeys view={view} capture={capture} />
      <KeyError err={capture.err} />
      {cam.phones.length > 0 && (
        <details className="live-cam-phones">
          <summary className="small">What {cam.phones.length > 1 ? 'these phones' : 'this phone'} can do</summary>
          {cam.phones.map((p) => (
            <div key={p.serial} className="live-cam-phone small" data-test="live-cam-phone" data-state={p.state}>
              <b>{p.name}</b>
              {p.note && <p className={p.state === 'error' || p.state === 'unsupported' ? 'error-line' : 'muted'}>{p.note}</p>}
              {p.summary.length > 0 && (
                <ul>
                  {p.summary.map((l, i) => (
                    <li key={i}>{l}</li>
                  ))}
                </ul>
              )}
              {(p.state === 'ready' || p.state === 'error' || p.state === 'unsupported') && (
                <button className="text-button small" onClick={() => act(`recheck:${p.serial}`, () => api.liveCamRecheck(p.serial))}>
                  Check the phone again
                </button>
              )}
            </div>
          ))}
        </details>
      )}
    </section>
  )
}

// The camera in use's own settings (folded away): turn it over, and a phone's frames, quality and controls.
function CameraSettings({ view, pid, act, phone, fps }: { view: LiveView; pid: string; act: Act; phone: boolean; fps: number[] }) {
  const s = view.settings
  const ctl = view.camera?.controls ?? null
  const setCam = (patch: Partial<CamSettings>) => act(`cam:${Object.keys(patch).join(',')}`, () => api.liveSetSettings(pid, { cam: { ...s.cam, ...patch } } as Partial<LiveSettings>))
  const fpsChoices = fps.length ? fps : [30]
  const fpsNow = fpsChoices.includes(s.cam.fps) ? s.cam.fps : Math.min(...fpsChoices)
  return (
    <details className="live-cam-settings" data-test="live-cam-settings">
      <summary className="small">Camera settings</summary>
      <div className="live-cam-row">
        {phone && (
          <label>
            <span className="small muted">Frames</span>
            <select value={fpsNow} onChange={(e) => setCam({ fps: Number(e.target.value) === 60 ? 60 : 30 })} data-test="live-cam-fps">
              {fpsChoices.map((f) => (
                <option key={f} value={f}>
                  {f} fps
                </option>
              ))}
            </select>
          </label>
        )}
        {phone && (
          <label>
            <span className="small muted">Quality</span>
            <select value={s.cam.quality} onChange={(e) => setCam({ quality: e.target.value === 'standard' ? 'standard' : 'high' })}>
              <option value="high">High</option>
              <option value="standard">Standard</option>
            </select>
          </label>
        )}
        <label className="row small live-cam-check">
          <input type="checkbox" checked={s.cam.turn} onChange={(e) => setCam({ turn: e.target.checked })} />
          Turn upside down
        </label>
      </div>
      {phone && ctl && (
        <div className="live-cam-controls" data-test="live-cam-controls">
          {ctl.zoom && (
            <label className="live-cam-slider">
              <span className="small muted">Zoom {(s.cam.zoom ?? 1).toFixed(1)}×</span>
              <input type="range" min={ctl.zoom[0]} max={Math.min(ctl.zoom[1], 10)} step={0.1} value={s.cam.zoom ?? 1} onChange={(e) => setCam({ zoom: Number(e.target.value) })} />
            </label>
          )}
          {ctl.ev && (
            <label className="live-cam-slider">
              <span className="small muted">
                Brightness {s.cam.ev > 0 ? '+' : ''}
                {(s.cam.ev * ctl.evStep).toFixed(1)}
              </span>
              <input type="range" min={ctl.ev[0]} max={ctl.ev[1]} step={1} value={s.cam.ev} onChange={(e) => setCam({ ev: Number(e.target.value) })} />
            </label>
          )}
          <div className="row wrap small">
            {ctl.stabilise && (
              <label className="row">
                <input type="checkbox" checked={s.cam.stabilise} onChange={(e) => setCam({ stabilise: e.target.checked })} />
                Steady picture
              </label>
            )}
            {ctl.torch && (
              <label className="row">
                <input type="checkbox" checked={s.cam.torch} onChange={(e) => setCam({ torch: e.target.checked })} />
                Torch
              </label>
            )}
            {ctl.focusLock && (
              <span className="row live-cam-focus">
                Focus
                <button className="small" onClick={() => act('focus', () => api.liveCamControl(pid, { focus: 'auto' }))}>
                  Auto
                </button>
                <button className="small" onClick={() => act('focus', () => api.liveCamControl(pid, { focus: 'locked' }))}>
                  Lock
                </button>
              </span>
            )}
            {s.cam.zoom !== null && (
              <button className="text-button small" onClick={() => setCam({ zoom: null })}>
                Reset zoom
              </button>
            )}
          </div>
          {ctl.whiteBalance.length > 1 && (
            <label className="live-cam-field">
              <span className="small muted">Colour (white balance)</span>
              <select defaultValue={1} onChange={(e) => act('awb', () => api.liveCamControl(pid, { awb: Number(e.target.value) }))}>
                {ctl.whiteBalance.map((w) => (
                  <option key={w.mode} value={w.mode}>
                    {w.label}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}
    </details>
  )
}

// Keys from before the single page (microphone on or off, the test video): only while one is set,
// so it can be removed.
function OtherKeys({ view, capture }: { view: LiveView; capture: ReturnType<typeof useKeyCapture> }) {
  const rows = otherKeyRows(view.settings.hotkeys)
  if (!rows.length) return null
  return (
    <p className="muted small live-dev-other" data-test="live-other-keys">
      Other shortcuts:{' '}
      {rows.map((r) => (
        <span key={r.action} className="live-dev-other-key">
          {r.name} <kbd>{r.key}</kbd>
          <button type="button" className="text-button small live-dev-clear" onClick={() => capture.clear(r.action)} aria-label={`Remove the shortcut for ${r.name}`} title={`Remove ${r.key}`}>
            ×
          </button>
        </span>
      ))}
    </p>
  )
}

// ---- Mics ----

export function MicsSection({ view, pid, busy, act }: { view: LiveView; pid: string; busy: Busy; act: Act }) {
  const capture = useKeyCapture(pid, !!view.scene)
  const s = view.settings
  const rows = micRows({ mics: view.mics, on: s.mic, micId: s.micId, hotkeys: s.hotkeys, names: s.deviceNames })
  const live = view.phase === 'live' || view.phase === 'starting'
  return (
    <section className="live-section live-devices-col live-mics" aria-label="Mics" data-test="live-mics" data-tour="live-mic">
      <div className="live-section-head">
        <h3>Mics</h3>
        <span className="spacer" />
        <label className="row small" title="What your viewers hear from your microphone">
          <input type="checkbox" checked={s.mic} disabled={busy['set:mic']} onChange={(e) => act('set:mic', () => api.liveSetSettings(pid, { mic: e.target.checked }))} data-test="live-mic-on" />
          Microphone on
        </label>
      </div>
      <DeviceList rows={rows} kind="mic" capture={capture} busy={!!busy['set:mic']} onUse={(r) => act('set:mic', () => api.liveSetSettings(pid, { mic: true, micId: r.id }), `Microphone: ${r.name}.`)} />
      {!s.mic && <p className="muted small">The microphone is off. Use one to turn it on.</p>}
      {live && <p className="muted small">Changes apply straight away (a phone’s microphone joins at the next stream).</p>}
      <KeyError err={capture.err} />
    </section>
  )
}
