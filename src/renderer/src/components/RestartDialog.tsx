// Restart & update: confirm, then watch the work pause and Evani.App close.
// Opened from the sidebar button, or when Evani.App's own orchestrator asks
// (its restart_and_update tool). While the work pauses, the same dialog shows
// what's still finishing; if something won't stop within a minute it offers
// Force, Keep waiting and Cancel (see src/main/pause.ts). Before it starts, the
// right-hand column lists "What's in this update" (UpdateSummaryPanel).
//
// The same dialog does "Pause all and quit" (request.quit; the tray, the
// sidebar's power menu, EVANI AI): the same safe pause, then Evani.App saves a
// resume plan and closes instead of updating. The next start carries on.
//
// When only Evani.App's window changed (src/shared/updateKind.ts), it offers
// "Update without pausing" first: the window is rebuilt, checked and reloaded
// while every agent keeps running (src/main/liveUpdate.ts).

import { useEffect, useRef, useState } from 'react'
import type { InFlightStep, PauseMode, PauseState, Project, RestartRequest, WorkSummary } from '../../../shared/types'
import { api, errorText } from '../util'
import { sourceOf } from '../../../shared/askUser'
import { waitingNote } from '../../../shared/remoteRestart'
import { useAsks } from '../askStore'
import { DRAFTS_KEY } from './ChatPanel'
import UpdateSummaryPanel from './UpdateSummaryPanel'
import { useUpdatePending } from '../updatePendingStore'
import { startLiveUpdate, useLiveUpdate } from '../liveUpdateStore'
import { mergeCheckLine, restartClosingNote, restartIntro, restartPausingNote, restartUnavailable } from '../../../shared/restartDialog'
import { waitDoing, waitLine, type PauseWaitRow } from '../../../shared/pauseSteps'
import { KEEPS_GOING_LINE, KEEPS_GOING_STATE, KEEPS_GOING_TITLE, moreLine, shownKept, type KeptHelper } from '../../../shared/restartKeepsGoing'
import { DISRUPTIVE_TITLE } from '../../../shared/disruptiveUpdate'
import { PLAIN_BUTTON, PLAIN_TITLE, SHIP_BUILDING_NOTE, SHIP_BUTTON, SHIP_INTRO, SHIP_TITLE, TRY_AGAIN, type ShipPlan } from '../../../shared/shipPipeline'
import ShipSteps, { LooseChanges } from './ShipSteps'

interface Props {
  request: RestartRequest
  pause: PauseState
  projects: Project[]
  unavailable?: string // UpdateStatus.unavailable as the window last read it (asked again while open)
  onClose: () => void
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// Projects with text typed but not sent (kept across the restart).
function unsentDrafts(projects: Project[]): string[] {
  try {
    const drafts: Record<string, string> = JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}')
    return projects.filter((p) => drafts[p.id]?.trim()).map((p) => p.name)
  } catch {
    return []
  }
}

export function waitingLabel(summary?: WorkSummary): string {
  const n = (summary?.busyOrchestrators ?? 0) + (summary?.workingAgents ?? 0)
  return `Waiting for ${plural(n, 'agent')}…`
}

function WorkList({ summary }: { summary: WorkSummary | null }) {
  if (!summary) return <p className="muted small">Checking what's running…</p>
  if (!summary.projects.length)
    return <p className="muted small">{summary.keepsRunning?.length ? 'Nothing else is running, so nothing needs to stop.' : 'Nothing is running right now.'}</p>
  return (
    <div className="work-list">
      {summary.projects.map((p) => (
        <div key={p.projectId} className="work-project">
          <div>
            <strong>{p.name}</strong>
            <span className="muted small">
              {[
                p.orchestratorBusy && 'orchestrator replying',
                p.agents.length > 0 && `${plural(p.agents.length, 'agent')} working`,
                p.held > 0 && `${plural(p.held, 'message')} held`
              ]
                .filter(Boolean)
                .map((t) => ` · ${t}`)}
            </span>
          </div>
          {p.agents.map((a) => (
            <div key={a.id} className="work-agent small ellipsis" title={`${a.task} (${a.worker}, ${a.id})`}>
              {a.task} <span className="muted">{a.worker}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

// "Don't worry, your work keeps going": the helpers that carry on through the restart, on the helper host
// (src/shared/restartKeepsGoing.ts). Hidden when there are none (and on a disruptive update, where they pause too).
// The merge line's check under way: one plain line, it carries on through the update (mergeCheckLine). Nothing waits for it.
export function MergeCheckNote({ check }: { check: WorkSummary['mergeCheck'] }) {
  const line = mergeCheckLine(check, Date.now())
  if (!line) return null
  return (
    <p className="info-line small" data-test="merge-check-note">
      {line}
    </p>
  )
}

export function KeepsGoingPanel({ kept }: { kept: KeptHelper[] | undefined }) {
  if (!kept?.length) return null
  // A short list, never a scroll box of its own (src/shared/restartKeepsGoing.ts shownKept).
  const { rows, more } = shownKept(kept)
  return (
    <section className="keeps-going" data-test="keeps-going" aria-label={KEEPS_GOING_TITLE}>
      <h3>{KEEPS_GOING_TITLE}</h3>
      <p className="small">{KEEPS_GOING_LINE}</p>
      <ul className="keeps-going-list">
        {rows.map((k) => (
          <li key={`${k.projectId}:${k.id}`} title={`${k.task} · ${k.projectName}${k.worker ? ` · ${k.worker}` : ''}`}>
            <span className="keeps-going-name ellipsis">{k.task}</span>
            <span className="keeps-going-project muted ellipsis">{k.projectName}</span>
            <span className="keeps-going-state">{KEEPS_GOING_STATE}</span>
          </li>
        ))}
        {more > 0 && (
          <li className="keeps-going-more muted" data-test="keeps-going-more" title={kept.slice(rows.length).map((k) => `${k.task} · ${k.projectName}`).join('\n')}>
            {moreLine(more)}
          </li>
        )}
      </ul>
    </section>
  )
}

// Seconds, ticking.
function useNow(): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return now
}

const ago = (since: number, now: number) => {
  const s = Math.max(0, Math.round((now - since) / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

function StepList({ steps, now }: { steps: InFlightStep[]; now: number }) {
  if (!steps.length) return null
  return (
    <div className="work-list">
      {steps.map((s, i) => (
        <div key={i} className="inflight-step" title={`${s.projectName} › ${s.who}: ${s.what}`}>
          <span className="ellipsis">
            <strong>{s.projectName}</strong> › {s.who}
          </span>
          <span className="what ellipsis">{s.what}</span>
          <span className="spacer" />
          <span className="muted">{ago(s.since, now)}</span>
        </div>
      ))}
    </div>
  )
}

// Who the pause still waits for, and why, each with Stop now where that is safe (src/main/pause.ts stopNow):
// "TopGun Tom · finishing a merge · a few seconds". Never offered for a publish or upload half-way.
function WaitList({ rows, onStop, disabled }: { rows: PauseWaitRow[]; onStop: (projectId: string) => void; disabled: boolean }) {
  if (!rows.length) return null
  return (
    <div className="work-list pause-wait-list" data-test="pause-waiting-for">
      {rows.map((r) => (
        <div key={r.projectId} className="pause-wait-row" title={waitLine({ ...r, doing: waitDoing(r.why, r.doing) })} data-why={r.why}>
          <strong className="ellipsis pause-wait-name">{r.name}</strong>
          <span className="ellipsis pause-wait-doing">{waitDoing(r.why, r.doing)}</span>
          <span className="ellipsis muted pause-wait-eta">{r.eta}</span>
          {r.stopping ? (
            <span className="muted small pause-wait-act">Stopping…</span>
          ) : r.canStopNow ? (
            <button
              className="small pause-wait-act"
              data-test="pause-stop-now"
              disabled={disabled}
              title={`Stop ${r.name} now. Its step runs again after the restart${r.why === 'git' || r.why === 'write' ? ', once the step it is finishing is done' : ''}.`}
              onClick={() => onStop(r.projectId)}
            >
              Stop now
            </button>
          ) : null}
        </div>
      ))}
    </div>
  )
}

export default function RestartDialog({ request, pause, projects, unavailable, onClose }: Props) {
  const [summary, setSummary] = useState<WorkSummary | null>(null)
  const pending = useUpdatePending()
  const live = useLiveUpdate()
  // The pause mode picked (only a disruptive update offers one); unpicked: its Recommended wait.
  const [picked, setMode] = useState<PauseMode | null>(null)
  const [resumeWork, setResumeWork] = useState(true)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState(pause.error ?? '')
  const drafts = unsentDrafts(projects)
  const asks = useAsks()
  const openedAt = useRef(Date.now())
  const now = useNow()
  // Why Restart & update can't start, asked again on opening and whenever the update state
  // changes: the copy given at the window's start predates an installed copy's download
  // (src/shared/restartDialog.ts). undefined until it answers.
  const [asked, setAsked] = useState<{ unavailable?: string } | undefined>(undefined)
  useEffect(() => {
    let gone = false
    api.getUpdateStatus().then((s) => !gone && setAsked({ unavailable: s.unavailable })).catch(() => {})
    return () => {
      gone = true
    }
  }, [pending?.pending, pending?.ready?.version, pending?.unavailable, pending?.reason])
  const blocked = restartUnavailable(asked ? asked.unavailable : unavailable, pending)
  const packaged = !!pending?.packaged
  // "Save to GitHub, then restart & update" (src/shared/shipPipeline.ts): only where this PC sends to GitHub first
  // (the two-PC sync on); with it off ("No GitHub") the window keeps its plain words and nothing is sent.
  const [plan, setPlan] = useState<ShipPlan | null>(null)
  useEffect(() => {
    let gone = false
    api.getShipPlan().then((p) => !gone && setPlan(p)).catch(() => {})
    return () => {
      gone = true
    }
  }, [pause.pipeline?.outcome])

  // Keep the list current while the dialog is open.
  useEffect(() => {
    const load = () => api.getWorkSummary().then(setSummary).catch(() => {})
    load()
    const timer = setInterval(load, 1500)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    if (pause.error) setError(pause.error)
  }, [pause.error])

  // The chat card for this request was answered Later (after this window opened): there is nothing left to confirm here.
  useEffect(() => {
    if (pause.phase !== 'none' || !request.projectId) return
    const mine = asks.filter((a) => sourceOf(a) === 'restart' && a.projectId === request.projectId)
    if (mine.some((a) => a.state === 'pending')) return
    if (mine.some((a) => (a.answeredAt ?? 0) >= openedAt.current)) onClose()
  }, [asks, pause.phase])

  const run = async (fn: () => Promise<void>) => {
    setStarting(true)
    setError('')
    try {
      await fn() // Evani.App closes once the update starts
    } catch (e) {
      setError(errorText(e))
    }
    setStarting(false)
  }
  // Pause all and quit, or Restart & update. Mid-pause, what's actually happening decides.
  const quit = pause.phase === 'none' ? !!request.quit : pause.purpose === 'shutdown'
  const shipFirst = !quit && !packaged && (!!plan?.shipFirst || !!pause.pipeline)
  const title = shipFirst ? SHIP_TITLE : PLAIN_TITLE
  const shipFailed = pause.pipeline?.outcome === 'failed' ? pause.pipeline : null
  const begin = (m: PauseMode) => run(() => (quit ? api.beginQuit(resumeWork) : api.beginUpdate(m, resumeWork)))

  // Cancel before anything started: when the orchestrator asked, that is Later (its chat card closes too).
  const cancelRequest = async () => {
    if (request.projectId) await api.cancelUpdate().catch((e) => setError(errorText(e)))
    onClose()
  }

  const cancelUpdate = async () => {
    await api.cancelUpdate().catch((e) => setError(errorText(e)))
    onClose()
  }

  const resumeBox = (
    <label className="checkbox">
      <input type="checkbox" checked={resumeWork} onChange={(e) => setResumeWork(e.target.checked)} />
      <span>{quit ? 'Resume this work next time Evani.App starts' : 'Carry on with paused work after the restart'}</span>
    </label>
  )

  // Restart & update builds first (src/main/updateStage.ts): nothing is paused or closed yet.
  if (pause.staging && pause.phase === 'none' && !quit) {
    return (
      <div className="modal-backdrop" onMouseDown={() => onClose()}>
        <div className={pause.pipeline ? 'modal ship-staging' : 'modal'} data-test="restart-staging" onMouseDown={(e) => e.stopPropagation()}>
          <h2>{title}</h2>
          <KeepsGoingPanel kept={summary?.keepsRunning} />
          <MergeCheckNote check={summary?.mergeCheck} />
          {pause.startedOn === 'phone' && <p className="info-line" data-test="started-on-phone">Started from your phone.</p>}
          {pause.pipeline && <ShipSteps view={pause.pipeline} />}
          <div className="pause-progress">
            <span className="pause-spinner" />
            <span>{pause.staging.step}</span>
          </div>
          {pause.pipeline ? (
            <p className="muted small">{SHIP_BUILDING_NOTE}</p>
          ) : (
          <p className="muted small">
            You can keep working: nothing is paused or closed while the new version is built and test-started (only saves and merges into this project&apos;s folder wait).
            Once it has passed, Evani.App restarts, closed for about half a minute; helpers keep working through it. If it fails, nothing closes and you get a report.
          </p>
          )}
          {error && <div className="error-line">{error}</div>}
          <div className="row end">
            <button onClick={cancelUpdate} disabled={starting}>
              Cancel update
            </button>
            <button className="primary" data-test="keep-working" onClick={onClose}>
              Keep working
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (pause.phase === 'updating') {
    return (
      <div className="modal-backdrop">
        <div className="modal" data-test="restart-progress">
          <h2>{quit ? 'Pause all and quit' : pause.recoverTo ? `Going back to ${pause.recoverTo}` : title}</h2>
          {!quit && !pause.recoverTo && <KeepsGoingPanel kept={summary?.keepsRunning} />}
          {pause.startedOn === 'phone' && <p className="info-line" data-test="started-on-phone">Started from your phone.</p>}
          <div className="pause-progress">
            <span className="pause-spinner" />
            <span>{pause.step || (quit ? 'Closing Evani.App…' : 'Closing for the update…')}</span>
          </div>
          {quit ? (
            <p className="muted small">
              Your work is saved and Evani.App is closing. You can shut down the PC once this window has gone.
              {pause.resumeWork === false ? '' : ' The paused work carries on next time you start Evani.App.'}
            </p>
          ) : pause.recoverTo ? (
          <p className="muted small" data-test="recover-progress">
            Evani.App closes now, puts {pause.recoverTo} back and opens again by itself once it has checked it starts. If it doesn’t,
            today’s version comes back with a report of what went wrong. Paused work carries on afterwards.
          </p>
          ) : (
          <p className="muted small">{restartClosingNote({ packaged })}</p>
          )}
        </div>
      </div>
    )
  }

  // The update failed and is on hold (src/main/pause.ts): work stays paused while it is fixed.
  if (pause.phase === 'held') {
    return (
      <div className="modal-backdrop" onMouseDown={() => !starting && onClose()}>
        <div className="modal" data-test="update-held-dialog" onMouseDown={(e) => e.stopPropagation()}>
          <h2>Update on hold</h2>
          <p>{pause.step}</p>
          <p className="muted small">
            The orchestrator for {pause.hold?.ownerName ?? 'Evani.App'} has been told what went wrong and is fixing it. Once it is fixed,
            Evani.App restarts to update and the paused work carries on. You can also carry on now, without the update.
          </p>
          {pause.hold?.error && (
            <details className="small">
              <summary>Details</summary>
              <pre style={{ whiteSpace: 'pre-wrap', maxHeight: 200, overflow: 'auto' }}>{pause.hold.error}</pre>
            </details>
          )}
          {error && error !== pause.step && <div className="error-line">{error}</div>}
          <div className="row end">
            <button onClick={onClose} disabled={starting}>
              Close
            </button>
            <button data-test="resume-held" onClick={() => run(async () => {
                await api.resumeHeldWork()
                onClose()
              })} disabled={starting}>
              Resume work anyway
            </button>
            <button className="primary" onClick={() => begin('now')} disabled={starting} title={packaged ? 'Try installing the update again' : 'Check the folder again and restart if it builds'}>
              Try the update now
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (pause.phase === 'pausing' || pause.phase === 'stuck') {
    const stuck = pause.phase === 'stuck'
    const steps = pause.inFlight ?? []
    const waits = pause.waitingFor ?? []
    const forceLabel = quit ? 'Force quit' : pause.recoverTo ? 'Go back now' : 'Force update'
    return (
      <div className="modal-backdrop" onMouseDown={() => !stuck && onClose()}>
        <div className="modal" data-test="restart-progress" onMouseDown={(e) => e.stopPropagation()}>
          <h2>
            {stuck ? 'Some work hasn’t stopped yet' : quit ? 'Pausing work before closing' : pause.recoverTo ? `Pausing work to go back to ${pause.recoverTo}` : 'Updating Evani.App'}
          </h2>
          {!quit && !pause.recoverTo && <KeepsGoingPanel kept={summary?.keepsRunning} />}
          {pause.startedOn === 'phone' && <p className="info-line" data-test="started-on-phone">Started from your phone.</p>}
          <div className="pause-progress">
            {!stuck && <span className="pause-spinner" />}
            <span>{pause.step || 'Pausing…'}</span>
          </div>
          {stuck ? (
            <p className="small">
              {steps.length === 1 ? 'This has' : 'These have'} been running for over {Math.round((pause.timeoutMs ?? 60_000) / 1000)} seconds.
              You can keep waiting, stop now (<strong>{forceLabel}</strong>: a step still running is cut off, and its
              job carries on {quit ? 'next time Evani.App starts' : 'after the restart'}, starting with that step), or cancel{' '}
              {quit || pause.recoverTo ? 'and' : 'the update and'} carry on working.
            </p>
          ) : (
            <p className="muted small">{restartPausingNote({ quit })}</p>
          )}
          {waits.length > 0 ? (
            <>
              <div className="muted small">Still waiting for:</div>
              <WaitList rows={waits} disabled={starting} onStop={(projectId) => run(async () => void (await api.stopProjectForUpdate(projectId)))} />
            </>
          ) : (
            <>
              {steps.length > 0 && <div className="muted small">Still finishing:</div>}
              <StepList steps={steps} now={now} />
            </>
          )}
          {error && <div className="error-line">{error}</div>}
          <div className="row end">
            <button onClick={cancelUpdate} disabled={starting}>
              {quit || pause.recoverTo ? 'Cancel' : 'Cancel update'}
            </button>
            {stuck ? (
              <button onClick={() => run(() => api.keepWaitingForUpdate())} disabled={starting}>
                Keep waiting
              </button>
            ) : (
              <button onClick={onClose}>Hide</button>
            )}
            <button className={stuck ? 'primary danger' : ''} data-test="force-update" onClick={() => run(() => api.forceUpdate())} disabled={starting}>
              {forceLabel}
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (pause.phase === 'waiting') {
    return (
      <div className="modal-backdrop" onMouseDown={onClose}>
        <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
          <h2>{waitingLabel(summary ?? pause.summary)}</h2>
          {pause.startedOn === 'phone' && <p className="info-line" data-test="started-on-phone">Started from your phone.</p>}
          <p className="muted small">{waitingNote(pause)}</p>
          <WorkList summary={summary ?? pause.summary ?? null} />
          {resumeBox}
          {error && <div className="error-line">{error}</div>}
          <div className="row end">
            <button onClick={cancelUpdate}>Cancel update</button>
            <button onClick={() => begin('now')} disabled={starting} title="Pause at a safe point now instead of waiting">
              Pause safely now
            </button>
            <button className="primary" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      </div>
    )
  }

  const nothingRunning = !!summary && summary.busyOrchestrators === 0 && summary.workingAgents === 0
  const agents = summary ? summary.busyOrchestrators + summary.workingAgents : 0
  // A disruptive update (src/shared/disruptiveUpdate.ts) is the only one that pauses or waits for work (REPO-16).
  const disruptive = pending?.disruptive ?? (request.disruptive ? { id: '', why: '' } : undefined)
  const mode: PauseMode = picked ?? (disruptive ? 'idle' : 'now')
  // Only the window changed: it can update without pausing anything.
  const canLive = !!pending?.pending && !!pending.kind?.live && live.phase !== 'running'
  const liveRunning = live.phase === 'running'

  if (quit) {
    return (
      <div className="modal-backdrop" onMouseDown={() => !starting && onClose()}>
        <div className="modal" data-test="quit-dialog" onMouseDown={(e) => e.stopPropagation()}>
          <h2>Pause all and quit</h2>
          {request.projectName && (
            <p className="info-line">
              Asked for by {request.projectName}
              {request.reason ? `: ${request.reason}` : '.'}
            </p>
          )}
          <p>
            Running jobs pause at a safe point: each finishes the step it's on and nothing new starts. Then Evani.App saves everything
            and closes, so you can shut down the PC. The jobs carry on where they left off next time you start Evani.App.
          </p>

          <div className="muted small">Running now, across all projects:</div>
          <WorkList summary={summary} />
          {drafts.length > 0 && <p className="muted small">Unsent text in {drafts.join(', ')}: it's kept for next time.</p>}
          {resumeBox}

          {error && <div className="error-line">{error}</div>}
          <div className="row end">
            <button onClick={cancelRequest} disabled={starting}>
              Cancel
            </button>
            <button className="primary" data-test="confirm-quit" onClick={() => begin('now')} disabled={starting}>
              {starting ? 'Pausing…' : nothingRunning ? 'Quit Evani.App' : `Pause ${plural(agents, 'agent')} and quit`}
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="modal-backdrop" onMouseDown={() => !starting && onClose()}>
      <div className="modal restart-wide" data-test="restart-dialog" onMouseDown={(e) => e.stopPropagation()}>
        <h2 data-test="restart-title">{title}</h2>
        {!disruptive && <KeepsGoingPanel kept={summary?.keepsRunning} />}
        {!quit && <MergeCheckNote check={summary?.mergeCheck} />}
        {shipFailed && <ShipSteps view={shipFailed} />}
        {disruptive && (
          <p className="info-line" data-test="disruptive-update">
            <strong>{DISRUPTIVE_TITLE}.</strong>
          </p>
        )}
        <div className="restart-columns">
          <div className="restart-main">
            {request.projectName && (
              <p className="info-line">
                The orchestrator for {request.projectName} asked for this{request.reason ? `: ${request.reason}` : '.'}
              </p>
            )}
            {canLive && (
              <div className="live-option" data-test="live-option">
                <p>
                  <strong>No pause needed.</strong> Only Evani.App's window changed, so it can update without stopping anything:
                  Evani.App builds and test-starts the new window, then reloads it (about a minute). Agents and chats keep running,
                  and what you've typed stays.
                </p>
                <div className="row end">
                  <button className="primary" data-test="confirm-live" onClick={() => run(async () => {
                    await startLiveUpdate()
                    onClose()
                  })} disabled={starting}>
                    Update without pausing
                  </button>
                </div>
              </div>
            )}
            {liveRunning && (
              <p className="info-line" data-test="live-running">
                Evani.App's window is being updated (no pause needed): {live.step || 'working…'} Restart &amp; update can start once it has finished.
              </p>
            )}
            {shipFirst && !shipFailed && (
              <p data-test="ship-intro">
                <strong>{SHIP_INTRO}</strong>
              </p>
            )}
            <p data-test="restart-intro">{restartIntro({ packaged, canLive, ...(disruptive ? { disruptive: disruptive.why || true } : {}) })}</p>
            {shipFirst && !shipFailed && plan && <LooseChanges names={plan.loose} />}

            <div className="muted small">Running now, across all projects:</div>
            <WorkList summary={summary} />
            {drafts.length > 0 && (
              <p className="muted small">Unsent text in {drafts.join(', ')}: it's kept and will still be there after the restart.</p>
            )}

            {!nothingRunning && disruptive && (
              <div className="pause-modes">
                <label className="checkbox">
                  <input type="radio" name="pause-mode" checked={mode === 'now'} onChange={() => setMode('now')} />
                  <span>
                    <strong>Pause safely now</strong>
                    <span className="muted small"> · every job, helpers included, stops at a safe point and picks up after the restart</span>
                  </span>
                </label>
                <label className="checkbox">
                  <input type="radio" name="pause-mode" checked={mode === 'idle'} onChange={() => setMode('idle')} />
                  <span>
                    <strong>Wait for running work to finish</strong>
                    <span className="muted small"> · nothing new starts; up to 10 minutes, then it restarts at a safe point (recommended for this update)</span>
                  </span>
                </label>
              </div>
            )}
            {resumeBox}
          </div>
          {/* An installed copy installs a downloaded version: no folder of changes to list. */}
          {pending?.packaged ? (
            <p className="muted small" data-test="packaged-update">
              {pending.reason}
            </p>
          ) : (
            <UpdateSummaryPanel suggestWait={disruptive ? 'Better to wait until it’s finished: choose “Wait for running work to finish”.' : 'Better to restart once it’s finished.'} />
          )}
        </div>

        {blocked && <div className="error-line">{blocked}</div>}
        {error && <div className="error-line">{error}</div>}
        <div className="row end">
          <button onClick={cancelRequest} disabled={starting} data-test="cancel-restart">
            Cancel
          </button>
          <button
            className={canLive ? '' : 'primary'}
            data-test="confirm-restart"
            onClick={() => begin(nothingRunning || !disruptive ? 'now' : mode)}
            disabled={starting || !!blocked || liveRunning}
          >
            {starting
              ? 'Starting…'
              : shipFailed
                ? TRY_AGAIN
              : nothingRunning || !disruptive
                ? canLive
                  ? `${shipFirst ? SHIP_BUTTON : PLAIN_BUTTON} anyway`
                  : shipFirst
                    ? SHIP_BUTTON
                    : PLAIN_BUTTON
                : mode === 'now'
                  ? `Pause ${plural(agents, 'agent')} and update`
                  : 'Wait, then update'}
          </button>
        </div>
      </div>
    </div>
  )
}
