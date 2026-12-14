// The sidebar's Devices section: the phones and tablets plugged into this
// computer over USB that were added to Evani.App, each with its planner (who
// has it and for what, who's waiting, recent turns). Projects check a device
// out with a plan through Evani.App's tools and give it back when done; the
// Release and Remove buttons are the user's override for a stuck project.
// While the section is open, adb is re-read every few seconds to see what's
// plugged in (src/main/devices.ts); closed, nothing is asked.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { DetectedDevice, DeviceKind, DeviceView } from '../../../shared/devices'
import { DEVICE_PERMISSION_CHOICES, DEVICE_PIN_MAX, devicePermissionShort, devicePinProblem, deviceStatusLine, QUEST_LABEL, QUEST_SETUP_STEPS, questCheckLine, questLink, questLinkLine } from '../../../shared/devices'
import { addDevice, checkQuest, clearDevicePin, refreshDevices, releaseDevice, removeDeviceRequest, resetDeviceApprovals, setDevicePermission, setDevicePin, useDevices } from '../deviceStore'
import { errorText } from '../util'
import Dictate from './Dictate'
import { useRailTooltip } from './RailTooltip'
import { useFloatTip } from './FloatTip'
import { SIDEBAR_TIPS } from '../../../shared/quickChats'
import '../devices.css'
import { isInsideBox } from '../../../shared/domTarget'

const OPEN_KEY = 'vibedeck.devicesOpen'
const REFRESH_MS = 10_000

export function DeviceIcon({ kind, size = 16 }: { kind: DeviceKind; size?: number }) {
  // A Meta Quest: a headset seen from the front (visor and strap).
  if (kind === 'quest')
    return (
      <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" className="device-icon">
        <path d="M2.2 5.2h11.6a1 1 0 0 1 1 1v3.9a1 1 0 0 1-1 1h-3.1L8.9 9.4a1.2 1.2 0 0 0-1.8 0l-1.8 1.7H2.2a1 1 0 0 1-1-1V6.2a1 1 0 0 1 1-1z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
        <path d="M4.4 5.2c.5-1.3 1.9-2 3.6-2s3.1.7 3.6 2" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      </svg>
    )
  return kind === 'tablet' ? (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" className="device-icon">
      <rect x="1.5" y="3" width="13" height="10" rx="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="12.6" cy="8" r="0.7" fill="currentColor" />
    </svg>
  ) : (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" className="device-icon">
      <rect x="4.2" y="1.5" width="7.6" height="13" rx="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M7 12.6h2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

function forHow(ms: number, now: number): string {
  const m = Math.max(0, Math.round((now - ms) / 60_000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h} h ${m % 60 ? `${m % 60} min` : ''}`.trim()
  return `${Math.floor(h / 24)} days`
}

function dayAndTime(ms: number, now: number): string {
  const d = new Date(ms)
  return d.toDateString() === new Date(now).toDateString() ? clock(ms) : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${clock(ms)}`
}

function Planner({ d, now }: { d: DeviceView; now: number }) {
  const [error, setError] = useState('')
  const act = (p: Promise<unknown>) => p.then(() => setError(''), (e) => setError(errorText(e)))
  return (
    <div className="device-planner" data-test="device-planner">
      {d.holder ? (
        <div className="device-holder" data-test="device-holder">
          <div className="device-planner-head">
            <span className="device-label">Using it</span>
            <button
              className="device-small-button"
              data-test="device-release"
              title="Take the device back from this project (its project is told to stop using it)"
              onClick={() => {
                if (confirm(`Release ${d.name} from ${d.holder!.projectName}? Its project is told to stop using it, and the next one waiting gets it.`)) act(releaseDevice(d.serial))
              }}
            >
              Release
            </button>
          </div>
          <div className="device-project">{d.holder.projectName}</div>
          <div className="device-plan">{d.holder.plan}</div>
          <div className="device-when">
            Since {dayAndTime(d.holder.since, now)} ({forHow(d.holder.since, now)})
          </div>
        </div>
      ) : (
        <div className="device-free muted">Free. Projects ask for it with a plan and give it back when they're done.</div>
      )}
      {d.queue.length > 0 && (
        <div className="device-block">
          <div className="device-label">Waiting</div>
          <ol className="device-queue" data-test="device-queue">
            {d.queue.map((q) => (
              <li key={q.projectId} data-test="device-queued" data-project={q.projectId}>
                <div className="device-queue-head">
                  <span className="device-pos">{q.position}</span>
                  <span className="device-project">{q.projectName}</span>
                  <button
                    className="device-small-button"
                    data-test="device-remove"
                    title="Take this request off the queue (its project is told)"
                    onClick={() => act(removeDeviceRequest(d.serial, q.projectId))}
                  >
                    Remove
                  </button>
                </div>
                <span className="device-plan">{q.plan}</span>
                <span className="device-when">Asked {dayAndTime(q.at, now)}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {d.history.length > 0 && (
        <div className="device-block">
          <div className="device-label">Recent</div>
          <ul className="device-history" data-test="device-history">
            {d.history.map((h, i) => (
              <li key={`${h.projectId}-${h.until}-${i}`}>
                <span className="device-project">{h.projectName}</span>
                <span className="device-when">
                  {dayAndTime(h.since, now)} to {clock(h.until)}
                  {h.byUser ? ', released by you' : ''}
                </span>
                <span className="device-plan">{h.plan}</span>
                {h.note && <span className="device-note">{h.note}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}

// Right-click › Set PIN… / Change PIN…: the device's lock-screen PIN, typed twice, masked. It goes
// straight to Evani.App, which keeps it encrypted on this computer; it's never shown again. No
// dictation here: a PIN is never spoken to a transcription service.
function PinDialog({ d, onClose }: { d: DeviceView; onClose: () => void }) {
  const [pin, setPin] = useState('')
  const [again, setAgain] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && !busy && onClose()
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [busy, onClose])
  const save = () => {
    const problem = devicePinProblem(pin)
    if (problem) return setError(problem)
    if (pin !== again) return setError('The two don’t match. Type the same PIN twice.')
    setBusy(true)
    setDevicePin(d.serial, pin).then(
      () => onClose(),
      (e) => {
        setBusy(false)
        setError(errorText(e))
      }
    )
  }
  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && onClose()}>
      <form
        className="modal device-pin-dialog"
        data-test="device-pin-dialog"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <h2>
          {d.hasPin ? 'Change' : 'Set'} the PIN for {d.name}
        </h2>
        <p>The PIN or password that unlocks its lock screen. AI agents can then ask Evani.App to unlock it while they use it; they never see the PIN.</p>
        <label>
          PIN or password
          <input
            type="password"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            maxLength={DEVICE_PIN_MAX}
            value={pin}
            data-test="device-pin-input"
            onChange={(e) => {
              setPin(e.target.value)
              setError('')
            }}
          />
        </label>
        <label>
          Type it again
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            maxLength={DEVICE_PIN_MAX}
            value={again}
            data-test="device-pin-again"
            onChange={(e) => {
              setAgain(e.target.value)
              setError('')
            }}
          />
        </label>
        <p className="muted small">Kept encrypted on this computer only. The first time each project wants to unlock it, you're asked once. A pattern lock can't be used.</p>
        {error && <div className="error-line">{error}</div>}
        <div className="row end">
          <button type="button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary" data-test="device-pin-save" disabled={busy || !pin || !again}>
            Save
          </button>
        </div>
      </form>
    </div>
  )
}

function FoundRow({ f }: { f: DetectedDevice }) {
  const [name, setName] = useState(f.name ?? f.model)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <li className="device-found" data-test="device-found">
      <div className="muted small">Plugged in, not added yet</div>
      <div className="device-found-line">
        <DeviceIcon kind={f.kind} />
        <Dictate>
          <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Name for this device" title="A name for this device (you can change it)" />
        </Dictate>
      </div>
      {f.ready ? (
        <button
          className="primary device-add"
          data-test="device-add"
          disabled={busy || !name.trim()}
          onClick={() => {
            setBusy(true)
            addDevice(f.serial, name).then(
              () => setError(''),
              (e) => {
                setBusy(false)
                setError(errorText(e))
              }
            )
          }}
        >
          Add to Evani.App
        </button>
      ) : (
        <div className="muted small">Plugged in but {f.state}: allow USB debugging on the device, then it can be added.</div>
      )}
      {error && <div className="error-line">{error}</div>}
    </li>
  )
}

// How a device's connection reads in its row: a Meta Quest has its own states (waiting for the
// question inside the headset, asleep, battery); phones and tablets read as before.
function connectionLine(d: DeviceView): string {
  if (d.kind === 'quest') return questLinkLine(questLink(d.state, d.connected), d)
  return d.connected ? 'Connected' : d.state ? `Plugged in but ${d.state}` : 'Not connected'
}

// Meta Quest, listed with the other devices while no headset is added or plugged in: one row with a
// clear "Not connected"; a click opens the short set-up guide (the app's own dialog: the sidebar's
// Devices list is too small to read five steps in) with "Try again", which re-reads what's plugged
// in and says, in plain words, what this computer can see.
function QuestEntry({ adb, waiting }: { adb: 'ok' | 'missing' | 'error' | 'unknown'; waiting: boolean }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState('')
  const toggle = () => setOpen(!open)
  useEffect(() => {
    if (!open) return
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [open])
  const again = () => {
    setBusy(true)
    setSaid('')
    checkQuest().then(
      (usb) => {
        setBusy(false)
        setSaid(questCheckLine(usb, { adb, waiting, found: false }) ?? '')
      },
      (e) => {
        setBusy(false)
        setSaid(errorText(e))
      }
    )
  }
  const status = waiting ? 'Something is plugged in and waiting' : 'Not connected'
  return (
    <li className="device-item" data-test="quest-entry">
      <div className={`project device-row${open ? ' open' : ''}`} data-test="quest-row" role="button" tabIndex={0} aria-haspopup="dialog" onClick={toggle} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle())} title={`${QUEST_LABEL}\n${status}\nClick for how to set it up`}>
        <span className="dot" title="Not connected" />
        <DeviceIcon kind="quest" />
        <span className="project-text">
          <span className="project-name">{QUEST_LABEL}</span>
          <span className="project-path" data-test="quest-status">
            {status} · Set-up steps
          </span>
        </span>
      </div>
      {open && (
        <div className="modal-backdrop" onMouseDown={() => setOpen(false)}>
          <div className="modal quest-guide" data-test="quest-guide" role="dialog" aria-label={`Set up a ${QUEST_LABEL}`} onMouseDown={(e) => e.stopPropagation()}>
            <h2>Set up a {QUEST_LABEL}</h2>
            <p>
              Test your projects and games in VR on a Quest 2, 3 or 3S, over a cable. {status === 'Not connected' ? 'No headset is connected yet.' : `${status}.`} You set it up once:
            </p>
            <ol className="quest-steps">
              {QUEST_SETUP_STEPS.map((s) => (
                <li key={s.title}>
                  <span className="device-project">{s.title}</span>
                  <span className="device-plan">{s.text}</span>
                </li>
              ))}
            </ol>
            <p className="muted small">Then your project’s preview opens in the headset’s browser. You put the headset on and press “Enter VR” yourself: a page can’t start VR by itself.</p>
            {said && (
              <div className="quest-check" data-test="quest-check" role="status">
                {said}
              </div>
            )}
            <div className="row end">
              <button type="button" data-test="quest-close" onClick={() => setOpen(false)}>
                Close
              </button>
              <button type="button" className="primary" data-test="quest-try-again" disabled={busy} onClick={again}>
                {busy ? 'Looking…' : 'Try again'}
              </button>
            </div>
          </div>
        </div>
      )}
    </li>
  )
}

export default function DevicesSection({ compact = false, onExpandSidebar }: { compact?: boolean; onExpandSidebar?: () => void }) {
  const railTip = useRailTooltip(compact)
  const devicesTip = useFloatTip(SIDEBAR_TIPS.devices)
  const v = useDevices()
  const [open, setOpen] = useState(() => localStorage.getItem(OPEN_KEY) !== '0')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [now, setNow] = useState(() => Date.now())
  // Right-click menu on a device: its Permission setting.
  const [menu, setMenu] = useState<{ x: number; y: number; serial: string } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menu) return
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !isInsideBox(menuRef.current, e.target)) setMenu(null)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
      window.removeEventListener('blur', close)
    }
  }, [menu])
  useLayoutEffect(() => {
    const el = menuRef.current
    if (!menu || !el) return
    const r = el.getBoundingClientRect()
    if (r.bottom > window.innerHeight - 8) el.style.top = `${Math.max(8, window.innerHeight - 8 - r.height)}px`
    if (r.right > window.innerWidth - 8) el.style.left = `${Math.max(8, window.innerWidth - 8 - r.width)}px`
  }, [menu])
  const menuDevice = menu ? v.devices.find((x) => x.serial === menu.serial) : undefined
  // Right-click › Set PIN…: the device whose PIN dialog is open.
  const [pinFor, setPinFor] = useState<string | null>(null)
  const pinDevice = pinFor ? v.devices.find((x) => x.serial === pinFor) : undefined

  // While open: re-read what's plugged in now and every few seconds (only while the window is shown).
  useEffect(() => {
    localStorage.setItem(OPEN_KEY, open ? '1' : '0')
    if (!open) return
    const tick = () => {
      if (document.visibilityState !== 'visible') return
      setNow(Date.now())
      void refreshDevices()
    }
    tick()
    const timer = setInterval(tick, REFRESH_MS)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [open])

  const toggle = (serial: string) =>
    setExpanded((s) => {
      const n = new Set(s)
      if (n.has(serial)) n.delete(serial)
      else n.add(serial)
      return n
    })
  const waitingTotal = v.devices.reduce((n, d) => n + d.queue.length, 0)

  // The rail uses the same devices and opens their existing planner. Revealing
  // one is an explicit action; merely collapsing never changes section folds.
  if (compact) return (
    <div className="devices-section" data-test="devices-section">
      <ul className="project-list devices-list" aria-label="Devices">
        {v.devices.map((d) => (
          <li key={d.serial} className="device-item">
            <button type="button" className={`project device-row${expanded.has(d.serial) ? ' open' : ''}`}
              data-test="device-row" data-serial={d.serial}
              {...railTip.bind(`${d.name}: ${deviceStatusLine(d)}`)}
              aria-label={`${d.name}: ${deviceStatusLine(d)}`}
              onClick={() => {
                railTip.hide()
                setExpanded((s) => new Set(s).add(d.serial))
                setOpen(true)
                onExpandSidebar?.()
              }}>
              <DeviceIcon kind={d.kind} />
            </button>
          </li>
        ))}
      </ul>
      {railTip.tooltip}
    </div>
  )

  return (
    <div className="devices-section" data-test="devices-section">
      <div className="sidebar-header lobby-header devices-header" data-test="devices-header" data-tour="sidebar-devices" onClick={() => setOpen(!open)} aria-label={open ? 'Hide the test devices' : 'Show the test devices'}>
        {/* The hover line (src/shared/quickChats.ts SIDEBAR_TIPS), like Projects and Chats. */}
        <span className="sb-section-name" data-test="devices-name" tabIndex={0} {...devicesTip.bind}>
          <span className={open ? 'devices-chevron open' : 'devices-chevron'}>›</span> Devices{devicesTip.node}
        </span>
        {!open && v.devices.length > 0 && (
          <span className="devices-summary">
            {v.devices.length} {v.devices.length === 1 ? 'device' : 'devices'}
            {waitingTotal > 0 && <span className="count-pill waiting" title={`${waitingTotal} waiting`}>{waitingTotal}</span>}
          </span>
        )}
      </div>
      {open && (
        <ul className="project-list devices-list" data-test="devices-list">
          {v.devices.map((d) => {
            const isOpen = expanded.has(d.serial)
            const status = deviceStatusLine(d)
            const waiting = d.holder ? d.queue.length : 0
            return (
              <li key={d.serial} className="device-item">
                <div
                  className={`project device-row${isOpen ? ' open' : ''}`}
                  data-test="device-row"
                  data-serial={d.serial}
                  onClick={() => toggle(d.serial)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    setMenu({ x: Math.min(e.clientX, window.innerWidth - 250), y: Math.min(e.clientY, window.innerHeight - 200), serial: d.serial })
                  }}
                  title={`${d.name}\n${connectionLine(d)} · ${status}\nPermission: ${devicePermissionShort(d.permission)}\nClick for its planner, right-click to change who may use it${d.kind === 'quest' ? '' : ' or set its unlock PIN'}`}
                >
                  <span className={d.connected ? 'dot live' : 'dot'} title={d.connected ? 'Connected' : 'Not connected'} />
                  <DeviceIcon kind={d.kind} />
                  <span className="project-text">
                    <span className="project-name">{d.name}</span>
                    <span className="project-path" data-test="device-line">
                      {connectionLine(d)}
                      {' · '}
                      {status}
                      <span className="device-perm" data-test="device-perm">
                        {' · '}
                        {devicePermissionShort(d.permission)}
                      </span>
                    </span>
                  </span>
                  {waiting > 0 && (
                    <span className="count-pill waiting" title={`${waiting} waiting`}>
                      {waiting}
                    </span>
                  )}
                </div>
                {isOpen && <Planner d={d} now={now} />}
              </li>
            )
          })}
          {v.found.map((f) => (
            <FoundRow key={f.serial} f={f} />
          ))}
          {!v.devices.length && !v.found.length && (
            <li className="muted small devices-empty">
              {v.adb === 'missing'
                ? 'adb (Android platform tools) isn’t installed, so Evani.App can’t see phones or tablets.'
                : 'Plug in a phone or tablet over USB, with USB debugging on, to add it here.'}
            </li>
          )}
          {/* Meta Quest is always listed: as its own row once a headset is added or plugged in, as this entry with its set-up guide until then. */}
          {!v.devices.some((d) => d.kind === 'quest') && !v.found.some((f) => f.kind === 'quest') && <QuestEntry adb={v.adb} waiting={v.found.some((f) => !f.ready && f.state === 'unauthorized')} />}
        </ul>
      )}
      {menu && menuDevice && (
        <div className="context-menu device-menu" data-test="device-menu" ref={menuRef} style={{ left: menu.x, top: menu.y }}>
          <div className="context-menu-path device-menu-title">Permission to use {menuDevice.name}</div>
          {DEVICE_PERMISSION_CHOICES.map((c) => (
            <button
              key={c.value}
              data-test={`device-perm-${c.value}`}
              role="menuitemradio"
              aria-checked={menuDevice.permission === c.value}
              title={c.hint}
              onClick={() => {
                setMenu(null)
                void setDevicePermission(menuDevice.serial, c.value).catch((e) => alert(errorText(e)))
              }}
            >
              <span className="device-menu-check">{menuDevice.permission === c.value ? '✓' : ''}</span>
              {c.label}
            </button>
          ))}
          {menuDevice.approvedProjects.length > 0 && (
            <>
              <div className="context-menu-sep" />
              <button
                data-test="device-perm-reset"
                title="Every project is asked again the next time it wants to use this device"
                onClick={() => {
                  setMenu(null)
                  void resetDeviceApprovals(menuDevice.serial).catch((e) => alert(errorText(e)))
                }}
              >
                <span className="device-menu-check" />
                Reset approvals ({menuDevice.approvedProjects.length})
              </button>
            </>
          )}
          {/* A Meta Quest has no lock screen: no PIN to set. */}
          {menuDevice.kind !== 'quest' && <div className="context-menu-sep" />}
          {menuDevice.kind !== 'quest' && <button
            data-test="device-pin-set"
            title="The PIN or password that unlocks it, so AI agents can ask Evani.App to unlock it (they never see the PIN)"
            onClick={() => {
              setMenu(null)
              setPinFor(menuDevice.serial)
            }}
          >
            <span className="device-menu-check" />
            {menuDevice.hasPin ? 'Change PIN…' : 'Set PIN…'}
          </button>}
          {menuDevice.kind !== 'quest' && menuDevice.hasPin && (
            <button
              data-test="device-pin-clear"
              title="Forget the saved PIN; projects are asked again if one is saved later"
              onClick={() => {
                setMenu(null)
                if (confirm(`Clear the saved PIN for ${menuDevice.name}? AI agents won't be able to unlock it until you set one again.`))
                  void clearDevicePin(menuDevice.serial).catch((e) => alert(errorText(e)))
              }}
            >
              <span className="device-menu-check" />
              Clear PIN
            </button>
          )}
        </div>
      )}
      {pinDevice && <PinDialog d={pinDevice} onClose={() => setPinFor(null)} />}
    </div>
  )
}
