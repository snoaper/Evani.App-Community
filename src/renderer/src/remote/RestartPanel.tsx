// Restart & update from the phone (docs/remote.md "Restart & update"; the rules in src/shared/remoteRestart.ts).
//   RestartNotice  the strip under the phone's top bar: a restart waits for your OK, work is pausing, the update is
//                  on hold. A tap opens the sheet. An update that is just ready shows only in RestartFooter.
//   RestartFooter  the foot of Projects: the PC sidebar's "⟳ Restart & update" row and "⏻ Pause all and quit".
//   RestartSheet   the PC's confirm window (RestartDialog.tsx), phase by phase, in the same words, full screen. Each
//                  button is the same main-process call as on the PC (update.* in src/main/remoteApiCore.ts). Starting
//                  something asks first, in the phone's own confirm step.
//   RestartOverlay "Restarting Evani.App on your PC… reconnecting" while the PC is away, then what happened. Kept in
//                  the phone's storage, so it survives the page reloading; the pairing is never touched.
// A view-only phone sees all of it; the buttons hide (the PC refuses them anyway).

import { useEffect, useState, useSyncExternalStore } from 'react'
import { sourceOf } from '../../../shared/askUser'
import { LIVE_UPDATE_LABEL } from '../../../shared/updateKind'
import { restartClosingNote, restartIntro, restartPausingNote } from '../../../shared/restartDialog'
import { KEEPS_GOING_LINE, KEEPS_GOING_STATE, KEEPS_GOING_TITLE, moreLine, shownKept } from '../../../shared/restartKeepsGoing'
import { DISRUPTIVE_TITLE } from '../../../shared/disruptiveUpdate'
import { SHIP_INTRO, phoneUpdateLabel } from '../../../shared/shipPipeline'
import { IconPower, IconUpdate, IconWait, IconWarn } from './PhoneIcons'
import type { UpdateSummary } from '../../../shared/updateSummary'
import {
  RESTARTING_KEY,
  confirmLabel,
  confirmWords,
  createResumeFollower,
  parseRestarting,
  phoneNotice,
  plural,
  restartOutcome,
  restartingFrom,
  waitingLabel,
  waitingNote,
  type ConfirmKind,
  type PhonePause,
  type PhoneStep,
  type PhoneUpdateStatus,
  type PhoneUpdateSummary,
  type PhoneWork,
  type RestartOutcome,
  type Restarting
} from '../../../shared/remoteRestart'
import { useAsks } from '../askStore'
import { errorText } from '../util'
import { UpdateBullets } from '../components/UpdateSummaryPanel'
import { ViewOnlyNote } from '../components/PhoneCards'
import { client } from './remoteApi'
import type { ClientStatus } from '../../../shared/remoteClient'

// ---- What the phone knows (one store for the whole page) ----

type SheetMode = 'auto' | 'update' | 'quit'
type Result = Extract<RestartOutcome, { state: 'done' }>

interface Store {
  status: PhoneUpdateStatus | null
  restarting: Restarting | null
  result: Result | null
  sheet: SheetMode | null
  hidden: boolean // "Hide" on the restarting overlay (it still reconnects)
}

const readKey = (): string | null => {
  try {
    return localStorage.getItem(RESTARTING_KEY)
  } catch {
    return null
  }
}
const saveKey = (r: Restarting | null): void => {
  try {
    if (r) localStorage.setItem(RESTARTING_KEY, JSON.stringify(r))
    else localStorage.removeItem(RESTARTING_KEY)
  } catch {
    /* private mode: it's forgotten when the page reloads */
  }
}

let store: Store = { status: null, restarting: parseRestarting(readKey(), Date.now()), result: null, sheet: null, hidden: false }
const listeners = new Set<() => void>()
const set = (patch: Partial<Store>): void => {
  store = { ...store, ...patch }
  for (const fn of listeners) fn()
}
const subscribe = (fn: () => void) => {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
const useStore = (): Store => useSyncExternalStore(subscribe, () => store)

const isStatus = (v: unknown): v is PhoneUpdateStatus => !!v && typeof v === 'object' && 'pause' in v && 'pending' in v

// "Resume work anyway" once the PC accepted it stays hidden until the hold ends (shared/remoteRestart.ts).
const resumeFollower = createResumeFollower()
const followResume = resumeFollower.follow
const noteResumeAccepted = (): void => resumeFollower.accepted(store.status)

// A fresh status from the PC (it is talking to us): start or end "Restarting…".
// The sheet closes when the PC starts closing (the overlay takes over), so after the result's OK the phone is back
// on its normal screen.
function setStatus(raw: PhoneUpdateStatus): void {
  const s = followResume(raw)
  let { restarting, result, hidden, sheet } = store
  if (!restarting) {
    const r = restartingFrom(s, Date.now())
    if (r) {
      restarting = r
      hidden = false
      sheet = null
      saveKey(r)
    }
  } else {
    const o = restartOutcome(restarting, s, true)
    if (o.state !== 'waiting') {
      if (o.state === 'done') {
        result = o
        sheet = null
      }
      restarting = null
      saveKey(null)
    }
  }
  set({ status: s, restarting, result, hidden, sheet })
}

export async function refreshRestart(): Promise<void> {
  try {
    const s = await client.call('update.status')
    if (isStatus(s)) setStatus(s)
  } catch {
    /* not connected: the next connection asks again */
  }
}

let soonTimer: ReturnType<typeof setTimeout> | null = null
const refreshSoon = (ms = 400) => {
  if (soonTimer) return
  soonTimer = setTimeout(() => {
    soonTimer = null
    void refreshRestart()
  }, ms)
}

let watching = false
// Once per page: each (re)connection and each change on the PC asks for the status again.
export function useRestartWatch(): void {
  useEffect(() => {
    if (watching) return
    watching = true
    client.on('remote:ready', () => void refreshRestart())
    client.on('update:pauseState', (p) => {
      if (store.status && p && typeof p === 'object') setStatus({ ...store.status, pause: p as PhonePause })
      refreshSoon()
    })
    client.on('update:pending', () => refreshSoon())
    client.on('update:liveState', () => refreshSoon())
    client.on('ask:update', () => refreshSoon(800)) // a restart card came or went
    if (client.status().kind === 'ready') void refreshRestart()
  }, [])
}

export const openRestartSheet = (mode: SheetMode = 'auto'): void => set({ sheet: mode })
const closeSheet = (): void => set({ sheet: null })

// One of the PC confirm window's buttons: the same call the PC makes (remoteApiCore.ts update.*).
async function updateCall(method: string, args: unknown[] = []): Promise<void> {
  const s = await client.call(method, args)
  if (method === 'update.resumeHeld') noteResumeAccepted()
  if (isStatus(s)) setStatus(s)
  else if (method === 'update.resumeHeld') set({ status: store.status ? followResume(store.status) : null })
}

const useRestartCards = (): number => useAsks().filter((a) => sourceOf(a) === 'restart' && a.state === 'pending').length

// ---- The strip under the top bar ----

export function RestartNotice() {
  const { status } = useStore()
  const cards = useRestartCards()
  const notice = phoneNotice(status, cards)
  if (!notice) return null
  return (
    <button type="button" className={`rs-notice ${notice.tone}`} data-remote="restart-notice" onClick={() => openRestartSheet()}>
      {notice.tone === 'busy' && <span className="pause-spinner" />}
      <span className="rs-notice-text">{notice.text}</span>
      <span className="rs-notice-go" aria-hidden="true">
        ›
      </span>
    </button>
  )
}

// ---- The foot of Projects (the PC sidebar's update row and its ⏻ button) ----

export function RestartFooter({ canAct }: { canAct: boolean }) {
  const { status } = useStore()
  if (!status) return null
  const p = status.pause
  const liveRunning = status.live.phase === 'running'
  let row: React.ReactNode = null
  // Icons drawn inline (PhoneIcons.tsx): a symbol character shows as an empty box on a phone without that glyph.
  if (p.phase === 'held') row = <><IconWarn /> {p.step || 'Update on hold'}</>
  else if (p.phase === 'waiting' || p.phase === 'pausing' || p.phase === 'stuck') row = <>{p.phase === 'stuck' ? <IconWarn /> : <IconWait />} {p.phase === 'waiting' ? waitingLabel(p.summary ?? status.work) : p.step || 'Pausing…'}</>
  else if (p.phase === 'updating') row = <><IconUpdate /> {p.step || 'Updating…'}</>
  else if (liveRunning) row = <><IconUpdate /> {status.live.step || 'Updating the window…'}</>
  else if (status.pending.pending && status.pending.live) row = <><IconUpdate /> {LIVE_UPDATE_LABEL}</>
  else if (status.pending.pending) row = <><IconUpdate /> {phoneUpdateLabel(status.shipFirst)}</>
  const quit = canAct && p.phase === 'none' && !liveRunning
  if (!row && !quit) return null
  return (
    <div className="rs-footer" data-remote="restart-footer">
      {row && (
        <button type="button" className="rs-footer-row" data-remote="restart-open" title="Restarts Evani.App on your computer to install its update" onClick={() => openRestartSheet('update')} disabled={liveRunning || p.phase === 'updating'}>
          <span className="rs-footer-text">{row}</span>
        </button>
      )}
      {quit && (
        <button type="button" className="rs-footer-quit" data-remote="quit-open" onClick={() => openRestartSheet('quit')}>
          <IconPower /> Pause all and quit
        </button>
      )}
    </div>
  )
}

// ---- The sheet: the PC's confirm window ----

// "Don't worry, your work keeps going": the helpers that carry on through the restart (as on the PC's window,
// RestartDialog.tsx KeepsGoingPanel). Hidden when there are none.
function KeepsGoing({ work }: { work: PhoneWork | null | undefined }) {
  const kept = work?.keepsRunning
  if (!kept?.length) return null
  const { rows, more } = shownKept(kept)
  return (
    <section className="keeps-going rs-keeps-going" data-test="keeps-going" aria-label={KEEPS_GOING_TITLE}>
      <h3>{KEEPS_GOING_TITLE}</h3>
      <p className="small">{KEEPS_GOING_LINE}</p>
      <ul className="keeps-going-list">
        {rows.map((k, i) => (
          <li key={i}>
            <span className="keeps-going-name">
              <span className="ellipsis">{k.task}</span>
              <span className="muted small ellipsis">{k.projectName}</span>
            </span>
            <span className="keeps-going-state">{KEEPS_GOING_STATE}</span>
          </li>
        ))}
        {more > 0 && (
          <li className="keeps-going-more muted small" data-test="keeps-going-more">
            {moreLine(more)}
          </li>
        )}
      </ul>
    </section>
  )
}

function WorkList({ work }: { work: PhoneWork | null | undefined }) {
  if (!work) return <p className="muted small">Checking what's running…</p>
  if (!work.projects.length)
    return <p className="muted small">{work.keepsRunning?.length ? 'Nothing else is running, so nothing needs to stop.' : 'Nothing is running right now.'}</p>
  return (
    <div className="work-list rs-work">
      {work.projects.map((p) => (
        <div key={p.projectId} className="work-project">
          <div>
            <strong>{p.name}</strong>
            <span className="muted small">
              {[p.orchestratorBusy && 'orchestrator replying', p.agents.length > 0 && `${plural(p.agents.length, 'agent')} working`, p.held > 0 && `${plural(p.held, 'message')} held`]
                .filter(Boolean)
                .map((t) => ` · ${t}`)}
            </span>
          </div>
          {p.agents.map((a, i) => (
            <div key={i} className="work-agent small">
              {a.task} <span className="muted">{a.worker}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

function useNow(): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  return now
}

const ago = (since: number, now: number) => {
  const s = Math.max(0, Math.round((now - since) / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

function StepList({ steps }: { steps: PhoneStep[] }) {
  const now = useNow()
  if (!steps.length) return null
  return (
    <div className="work-list rs-work">
      {steps.map((s, i) => (
        <div key={i} className="rs-step">
          <span>
            <strong>{s.projectName}</strong> › {s.who}
          </span>
          <span className="rs-step-what">{s.what}</span>
          <span className="muted small">{ago(s.since, now)}</span>
        </div>
      ))}
    </div>
  )
}

function Summary({ status }: { status: PhoneUpdateStatus }) {
  const [view, setView] = useState<PhoneUpdateSummary | null>(null)
  const [error, setError] = useState('')
  const packaged = status.pending.packaged
  useEffect(() => {
    if (packaged) return
    let live = true
    client.call('update.summary').then(
      (v) => live && setView(v as PhoneUpdateSummary),
      (e) => live && setError(errorText(e))
    )
    return () => {
      live = false
    }
  }, [packaged])
  if (packaged)
    return (
      <p className="muted small" data-test="packaged-update">
        {status.pending.reason}
      </p>
    )
  return (
    <div className="update-summary rs-summary" data-test="update-summary">
      <h3>What's in this update</h3>
      {view?.warning && (
        <div className="update-warning">
          {view.warning} {status.pending.disruptive ? 'Better to wait until it’s finished: choose “Wait for running work to finish”.' : 'Better to restart once it’s finished.'}
        </div>
      )}
      {error ? (
        <div className="error-line">Couldn't list the changes: {error}</div>
      ) : !view ? (
        <div className="update-loading muted small">
          <span className="pause-spinner" />
          <span>Reading what's changed…</span>
        </div>
      ) : view.source === 'none' && !view.finished.length ? (
        <p className="muted small">No new commits or unsaved changes since the running version (it may just be a rebuild).</p>
      ) : (
        <>
          <UpdateBullets summary={{ committed: view.committed, uncommitted: view.uncommitted, source: view.source } as UpdateSummary} finished={view.finished} />
          {view.source === 'fallback' && <p className="muted small">{view.committed.length ? "Couldn't summarise in plain words, so these are the commit titles." : "Couldn't describe these in plain words."}</p>}
        </>
      )}
    </div>
  )
}

interface Confirm {
  kind: ConfirmKind
  run: () => Promise<void>
}

export function RestartSheet({ canAct }: { canAct: boolean }) {
  const { status, sheet } = useStore()
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // The pause mode picked (only a disruptive update offers one); unpicked: its Recommended wait.
  const [picked, setMode] = useState<'now' | 'idle' | null>(null)
  const mode: 'now' | 'idle' = picked ?? (status?.pending?.disruptive ? 'idle' : 'now')
  const [resumeWork, setResumeWork] = useState(true)
  const open = sheet !== null
  // Keep the work list current while it's open (as the PC's window does).
  useEffect(() => {
    if (!open) return
    void refreshRestart()
    const t = setInterval(() => void refreshRestart(), 2000)
    return () => clearInterval(t)
  }, [open])
  useEffect(() => {
    if (open) return
    setConfirm(null)
    setError('')
    setBusy(false)
    setMode(null)
    setResumeWork(true)
  }, [open])
  if (!open || !status) return null

  const p = status.pause
  const req = status.request
  const quit = p.phase === 'none' ? sheet === 'quit' || (sheet === 'auto' && !!req?.quit) : p.purpose === 'shutdown'
  const run = async (fn: () => Promise<void>, close = false) => {
    setBusy(true)
    setError('')
    try {
      await fn()
      setConfirm(null)
      if (close) closeSheet()
    } catch (e) {
      setError(errorText(e))
      setConfirm(null)
    } finally {
      setBusy(false)
    }
  }
  const ask = (kind: ConfirmKind, fn: () => Promise<void>) => setConfirm({ kind, run: fn })
  const begin = (m: 'now' | 'idle') => () => updateCall('update.begin', [m, resumeWork])

  const resumeBox = (
    <label className="checkbox rs-check phone-act">
      <input type="checkbox" checked={resumeWork} onChange={(e) => setResumeWork(e.target.checked)} disabled={!canAct} />
      <span>{quit ? 'Resume this work next time Evani.App starts' : 'Carry on with paused work after the restart'}</span>
    </label>
  )
  const startedOnPhone = p.startedOn === 'phone' && <p className="info-line">Started from your phone.</p>

  let title: string
  let body: React.ReactNode
  let actions: React.ReactNode = null
  let closeLabel = 'Close'

  if (p.phase === 'updating') {
    title = quit ? 'Pause all and quit' : phoneUpdateLabel(status.shipFirst)
    body = (
      <>
        {startedOnPhone}
        {!quit && <KeepsGoing work={status?.work} />}
        <div className="pause-progress">
          <span className="pause-spinner" />
          <span>{p.step || (quit ? 'Closing Evani.App…' : 'Closing for the update…')}</span>
        </div>
        {quit ? (
          <p className="muted small">
            Your work is saved and Evani.App is closing. You can shut down the PC once this window has gone.
            {p.resumeWork === false ? '' : ' The paused work carries on next time you start Evani.App.'}
          </p>
        ) : (
          <p className="muted small">{restartClosingNote({ packaged: !!status?.pending?.packaged })}</p>
        )}
      </>
    )
  } else if (p.phase === 'held') {
    title = 'Update on hold'
    body = (
      <>
        <p>{p.step}</p>
        <p className="muted small">
          The orchestrator for {p.hold?.ownerName ?? 'Evani.App'} has been told what went wrong and is fixing it. Once it is fixed, Evani.App restarts to update and the paused work carries on. You can also carry on now, without the update.
        </p>
        {p.hold?.error && (
          <details className="small">
            <summary>Details</summary>
            <pre className="rs-pre">{p.hold.error}</pre>
          </details>
        )}
      </>
    )
    actions = (
      <>
        <button type="button" data-test="resume-held" disabled={busy} onClick={() => void run(() => updateCall('update.resumeHeld'), true)}>
          Resume work anyway
        </button>
        <button type="button" className="primary" disabled={busy} onClick={() => ask('now', begin('now'))}>
          Try the update now
        </button>
      </>
    )
  } else if (p.phase === 'pausing' || p.phase === 'stuck') {
    const stuck = p.phase === 'stuck'
    const steps = p.inFlight ?? []
    title = stuck ? 'Some work hasn’t stopped yet' : quit ? 'Pausing work before closing' : 'Updating Evani.App'
    closeLabel = 'Hide'
    body = (
      <>
        {startedOnPhone}
        {!quit && <KeepsGoing work={status?.work} />}
        <div className="pause-progress">
          {!stuck && <span className="pause-spinner" />}
          <span>{p.step || 'Pausing…'}</span>
        </div>
        {stuck ? (
          <p className="small">
            {steps.length === 1 ? 'This has' : 'These have'} been running for over {Math.round((p.timeoutMs ?? 60_000) / 1000)} seconds. You can keep waiting, stop now (
            <strong>{quit ? 'Force quit' : 'Force update'}</strong>: a step still running is cut off, and its job carries on {quit ? 'next time Evani.App starts' : 'after the restart'}, starting with that step), or cancel {quit ? 'and' : 'the update and'} carry on working.
          </p>
        ) : (
          <p className="muted small">{restartPausingNote({ quit })}</p>
        )}
        {(p.waitingFor ?? []).length > 0 ? (
          <>
            <div className="muted small">Still waiting for:</div>
            <div className="work-list pause-wait-list" data-test="pause-waiting-for">
              {(p.waitingFor ?? []).map((r) => (
                <div key={r.projectId} className="pause-wait-row" title={`${r.name} · ${r.doing} · ${r.eta}`}>
                  <strong className="ellipsis pause-wait-name">{r.name}</strong>
                  <span className="ellipsis pause-wait-doing">{r.doing}</span>
                  <span className="ellipsis muted pause-wait-eta">{r.eta}</span>
                  {r.stopping ? (
                    <span className="muted small pause-wait-act">Stopping…</span>
                  ) : r.canStopNow ? (
                    <button type="button" className="small pause-wait-act" data-test="pause-stop-now" disabled={busy} onClick={() => void run(() => updateCall('update.stopNow', [r.projectId]))}>
                      Stop now
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          </>
        ) : (
          <>
            {steps.length > 0 && <div className="muted small">Still finishing:</div>}
            <StepList steps={steps} />
          </>
        )}
      </>
    )
    actions = (
      <>
        <button type="button" disabled={busy} onClick={() => void run(() => updateCall('update.cancel'), true)}>
          {quit ? 'Cancel' : 'Cancel update'}
        </button>
        {stuck && (
          <button type="button" disabled={busy} onClick={() => void run(() => updateCall('update.keepWaiting'))}>
            Keep waiting
          </button>
        )}
        <button type="button" className={stuck ? 'primary danger' : ''} data-test="force-update" disabled={busy} onClick={() => void run(() => updateCall('update.force'))}>
          {quit ? 'Force quit' : 'Force update'}
        </button>
      </>
    )
  } else if (p.phase === 'waiting') {
    title = waitingLabel(p.summary ?? status.work)
    body = (
      <>
        {startedOnPhone}
        <p className="muted small">{waitingNote(p)}</p>
        <WorkList work={status.work ?? p.summary} />
        {resumeBox}
      </>
    )
    actions = (
      <>
        <button type="button" disabled={busy} onClick={() => void run(() => updateCall('update.cancel'), true)}>
          Cancel update
        </button>
        <button type="button" disabled={busy} onClick={() => ask('now', begin('now'))}>
          Pause safely now
        </button>
      </>
    )
  } else {
    const work = status.work
    const nothingRunning = !!work && work.busyOrchestrators === 0 && work.workingAgents === 0
    const agents = work ? work.busyOrchestrators + work.workingAgents : 0
    const liveRunning = status.live.phase === 'running'
    const canLive = status.pending.pending && status.pending.live && !liveRunning
    const somethingToDo = status.pending.pending || !!req
    const cancel = (
      <button type="button" data-test="cancel-restart" disabled={busy} onClick={() => (req ? void run(() => updateCall('update.cancel'), true) : closeSheet())}>
        Cancel
      </button>
    )
    if (quit) {
      title = 'Pause all and quit'
      body = (
        <>
          {req?.projectName && req.quit && (
            <p className="info-line">
              Asked for by {req.projectName}
              {req.reason ? `: ${req.reason}` : '.'}
            </p>
          )}
          <p>Running jobs pause at a safe point: each finishes the step it's on and nothing new starts. Then Evani.App saves everything and closes, so you can shut down the PC. The jobs carry on where they left off next time you start Evani.App.</p>
          <div className="muted small">Running now, across all projects:</div>
          <WorkList work={work} />
          {resumeBox}
        </>
      )
      actions = (
        <>
          {cancel}
          <button type="button" className="primary" data-test="confirm-quit" disabled={busy} onClick={() => ask('quit', () => updateCall('update.quit', [resumeWork]))}>
            {confirmLabel({ quit: true, nothingRunning, canLive, mode, agents })}
          </button>
        </>
      )
    } else {
      title = phoneUpdateLabel(status.shipFirst)
      // Only a disruptive update pauses or waits for work (REPO-16, src/shared/disruptiveUpdate.ts).
      const disruptive = status.pending.disruptive
      const m = nothingRunning || !disruptive ? 'now' : mode
      body = (
        <>
          {req?.projectName && !req.quit && (
            <p className="info-line">
              The orchestrator for {req.projectName} asked for this{req.reason ? `: ${req.reason}` : '.'}
            </p>
          )}
          {canLive && (
            <div className="live-option rs-live" data-test="live-option">
              <p>
                <strong>No pause needed.</strong> Only Evani.App's window changed, so it can update without stopping anything: Evani.App builds and test-starts the new window, then reloads it (about a minute). Agents and chats keep running, and what you've typed stays.
              </p>
              <div className="rs-actions phone-act">
                <button type="button" className="primary" data-test="confirm-live" disabled={busy || !canAct} onClick={() => ask('live', () => updateCall('update.live'))}>
                  Update without pausing
                </button>
              </div>
            </div>
          )}
          {liveRunning && (
            <p className="info-line" data-test="live-running">
              Evani.App's window is being updated (no pause needed): {status.live.step || 'working…'} Restart &amp; update can start once it has finished.
            </p>
          )}
          {disruptive ? (
            <p className="info-line" data-test="disruptive-update">
              <strong>{DISRUPTIVE_TITLE}.</strong>
            </p>
          ) : (
            <KeepsGoing work={work} />
          )}
          {status.shipFirst && <p data-test="ship-intro">{SHIP_INTRO}</p>}
          <p>{restartIntro({ packaged: !!status.pending.packaged, canLive: !!canLive, ...(disruptive ? { disruptive } : {}) })}</p>
          <div className="muted small">Running now, across all projects:</div>
          <WorkList work={work} />
          {!nothingRunning && disruptive && (
            <div className="pause-modes rs-modes phone-act">
              <label className="checkbox rs-check">
                <input type="radio" name="rs-pause-mode" checked={mode === 'now'} onChange={() => setMode('now')} disabled={!canAct} />
                <span>
                  <strong>Pause safely now</strong>
                  <span className="muted small"> · every job, helpers included, stops at a safe point and picks up after the restart</span>
                </span>
              </label>
              <label className="checkbox rs-check">
                <input type="radio" name="rs-pause-mode" checked={mode === 'idle'} onChange={() => setMode('idle')} disabled={!canAct} />
                <span>
                  <strong>Wait for running work to finish</strong>
                  <span className="muted small"> · nothing new starts; up to 10 minutes, then it pauses safely (recommended for this update)</span>
                </span>
              </label>
            </div>
          )}
          {resumeBox}
          {somethingToDo ? <Summary status={status} /> : <p className="muted small">Nothing to update right now.</p>}
          {status.unavailable && <div className="error-line">{status.unavailable}</div>}
        </>
      )
      actions = (
        <>
          {cancel}
          <button
            type="button"
            className={canLive ? '' : 'primary'}
            data-test="confirm-restart"
            disabled={busy || !!status.unavailable || liveRunning || !somethingToDo}
            onClick={() => ask(m === 'idle' ? 'idle' : 'now', begin(m))}
          >
            {confirmLabel({ quit: false, nothingRunning, canLive, mode, agents, disruptive: !!disruptive, shipFirst: status.shipFirst })}
          </button>
        </>
      )
    }
  }

  const words = confirm ? confirmWords(confirm.kind, confirm.kind === 'now' && !!status.shipFirst) : null
  return (
    <div className="rs-sheet" role="dialog" aria-modal="true" aria-label={title} data-remote="restart-sheet" data-phase={p.phase}>
      <div className="rs-sheet-head">
        <h2>{title}</h2>
        <button type="button" className="rs-sheet-close" onClick={closeSheet} aria-label={closeLabel}>
          {closeLabel}
        </button>
      </div>
      <div className="rs-sheet-body">{body}</div>
      {/* The buttons and the confirm step stay put at the foot (only the words above scroll). */}
      {(actions || error || (words && confirm)) && (
        <div className="rs-sheet-foot" data-remote="restart-sheet-foot">
          {error && <div className="error-line">{error}</div>}
          {words && confirm ? (
            <div className="phone-confirm rs-confirm phone-act" role="group" aria-label="Confirm" data-remote="restart-confirm">
              <div className="phone-confirm-title">{words.title}</div>
              <div className="phone-confirm-body">{words.body}</div>
              <div className="rs-actions">
                <button type="button" disabled={busy} onClick={() => setConfirm(null)}>
                  Back
                </button>
                <button type="button" className="primary" data-remote="restart-yes" disabled={busy} onClick={() => void run(confirm.run)}>
                  {busy ? 'Starting…' : words.yes}
                </button>
              </div>
            </div>
          ) : (
            actions && <div className="rs-actions phone-act">{actions}</div>
          )}
          {actions && !canAct && <ViewOnlyNote />}
        </div>
      )}
    </div>
  )
}

// ---- While the PC restarts, and after ----

export function RestartOverlay({ status }: { status: ClientStatus }) {
  const { restarting, result, hidden, status: s } = useStore()
  const away = status.kind === 'connecting' || status.kind === 'offline'
  if (result) {
    return (
      <div className="rs-overlay" role="status" data-remote="restart-result" data-tone={result.tone}>
        <div className="rs-overlay-card">
          <div className={`rs-mark ${result.tone}`} aria-hidden="true">
            {result.tone === 'ok' ? '✓' : '!'}
          </div>
          <h2>{result.title}</h2>
          <p>{result.text}</p>
          <button type="button" className="remote-gate-button primary" onClick={() => set({ result: null })}>
            OK
          </button>
        </div>
      </div>
    )
  }
  if (!restarting || hidden) return null
  if (!(away || (status.kind === 'ready' && s?.pause.phase === 'updating'))) return null
  const quit = restarting.kind === 'quit'
  return (
    <div className="rs-overlay" role="status" data-remote="restarting">
      <div className="rs-overlay-card">
        <span className="pause-spinner rs-big-spinner" aria-hidden="true" />
        <h2>{quit ? 'Closing Evani.App on your PC…' : 'Restarting Evani.App on your PC… reconnecting'}</h2>
        <p className="muted">
          {quit
            ? 'Your work is saved. Start Evani.App on your PC again when you want it: this phone reconnects by itself and stays paired.'
            : 'It opens again by itself in a minute or two. This phone reconnects by itself and stays paired, then says how it went.'}
        </p>
        <button type="button" className="remote-gate-button" onClick={() => set({ hidden: true })}>
          Hide
        </button>
      </div>
    </div>
  )
}
