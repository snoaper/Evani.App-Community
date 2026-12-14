// Pause / Resume / Stop for a project's running work (src/shared/stopWork.ts):
//
//   WorkButtons   wherever work runs (the Threads tab's Working section; never the chat's message box,
//                 owner 18 Nov 2026): Pause and Stop; while paused, Resume and Stop.
//   PausedBanner  above the chat's composer while the project is paused (or
//                 pausing): what's paused, in plain words, with Resume.
//   JobButtons    on each job (thread) in the Threads tab: Pause and Stop for
//                 just that job; while it's paused, Resume and Stop. The
//                 orchestrator and the other jobs carry on either way.
//
// Pause waits for a safe point and nothing is lost; Stop ends the work for good,
// then StopWorkDialog asks whether to remove what it did.

import { useHidesOnPhone } from '../phoneJobs'
import { useState } from 'react'
import type { AgentRun } from '../../../shared/types'
import { pausedText, type JobPauseView } from '../../../shared/stopWork'
import { errorText } from '../util'
import { pauseJob, pauseProjectWork, resumeJob, resumeProjectWork, stopJob, stopProjectWork, useJobPauses, useWorkPause } from '../workStore'
import '../work.css'

function useAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, run }
}

// `scope`: what they'd act on, in plain words ("the orchestrator's reply and 2 threads"), for the tooltips.
export function WorkButtons({
  projectId,
  active,
  compact = false,
  scope
}: {
  projectId: string
  active: boolean
  compact?: boolean
  scope?: string
}) {
  const on = scope ? ` ${scope}` : ''
  const pause = useWorkPause(projectId)
  const { busy, error, run } = useAction()
  if (!pause && !active) return null
  const stop = (
    <button
      className={compact ? 'work-button stop' : 'send stop'}
      disabled={busy}
      title={`Stop${on}: end this work for good. Afterwards Evani.App asks whether to remove what it did.`}
      aria-label="Stop"
      onClick={() => run(() => stopProjectWork(projectId))}
    >
      {compact ? 'Stop' : '■'}
    </button>
  )
  return (
    <span className="work-buttons">
      {pause ? (
        pause.phase === 'pausing' ? (
          <button className={compact ? 'work-button' : 'queue-button'} disabled title="Waiting for each thread to reach a safe point">
            Pausing…
          </button>
        ) : (
          <button
            className={compact ? 'work-button resume' : 'queue-button work-resume'}
            disabled={busy || pause.phase === 'resuming'}
            title="Resume: carry on where it left off, with everything it knew"
            onClick={() => run(() => resumeProjectWork(projectId))}
          >
            {pause.phase === 'resuming' ? 'Resuming…' : 'Resume'}
          </button>
        )
      ) : (
        <button
          className={compact ? 'work-button' : 'queue-button'}
          disabled={busy}
          title={`Pause${on}: stop at a safe point and wait. Nothing is lost; Resume carries on where it left off.`}
          onClick={() => run(() => pauseProjectWork(projectId))}
        >
          Pause
        </button>
      )}
      {stop}
      {error && (
        <span className="work-error" title={error}>
          {error}
        </span>
      )}
    </span>
  )
}

export function PausedBanner({ projectId }: { projectId: string }) {
  const pause = useWorkPause(projectId)
  const { busy, error, run } = useAction()
  if (!pause) return null
  return (
    <div className="banner work-paused" data-test="work-paused">
      {pause.phase === 'pausing' && <span className="pause-spinner" />}
      <span>
        <strong>{pause.phase === 'paused' ? 'Paused' : pause.phase === 'pausing' ? 'Pausing' : 'Resuming'}</strong> · {pausedText(pause)}
        {pause.phase === 'paused' ? ' Messages you send wait until then.' : ''}
      </span>
      <span className="spacer" />
      {pause.phase === 'paused' && (
        <button className="primary" disabled={busy} onClick={() => run(() => resumeProjectWork(projectId))}>
          Resume
        </button>
      )}
      {error && <span className="work-error">{error}</span>}
    </div>
  )
}

// The pause of one job, if it has one (or a paused thread whose pause hasn't arrived yet).
export function useJobPause(run: Pick<AgentRun, 'id' | 'paused'>): JobPauseView | undefined {
  return useJobPauses().find((v) => v.agentId === run.id)
}

// `stopOnly`: a worker in a session of its own (another usage account, workerAccount.ts): Stop, no Pause.
// `always` (the Threads rows): when there's nothing to do, show Pause and Stop greyed out with why,
// so a running row keeps its buttons in their place. `stopOnly`: no Pause (a job that can't pause at a step).
export function JobButtons({ projectId, run, orchestratorRunning, stopOnly, always, why }: { projectId: string; run: AgentRun; orchestratorRunning: boolean; stopOnly?: boolean; always?: boolean; why?: string }) {
  const job = useJobPause(run)
  const project = useWorkPause(projectId)
  const { busy, error, run: act } = useAction()
  // Stage 5 S7: Pause and Stop on one job are the PC's (the one device table, until Stage 7): the phone page with the
  // switch jobs.phone on shows none of these buttons. The paused chat's Resume is the phone's own (work.resume).
  const hides = useHidesOnPhone()
  if (hides('pause') && hides('stop')) return null
  const paused = !!job || !!run.paused
  const working = !run.endedAt && orchestratorRunning
  const idle = (title: string) =>
    always ? (
      <span className="work-buttons job-buttons" onClick={(e) => e.stopPropagation()}>
        <button className="work-button" disabled title={stopOnly ? 'This job runs to its end: it can’t pause at a step. Stop ends it.' : title}>Pause</button>
        <button className="work-button stop" disabled title={title}>Stop</button>
      </span>
    ) : null
  if (why) return idle(why)
  // Nothing to do: finished, or the whole project is pausing (its own Pause covers this job).
  if (!paused && (!working || project)) return idle(project ? 'The whole project is pausing or paused: its own Pause and Resume cover this job.' : 'Its orchestrator isn’t running, so there’s nothing to pause or stop here.')
  const stop = (
    <button
      className="work-button stop"
      disabled={busy || job?.phase === 'resuming'}
      title="Stop just this job for good. Afterwards Evani.App asks whether to remove what it did."
      aria-label={`Stop the job ${run.task}`}
      onClick={() => act(() => stopJob(projectId, run.id))}
    >
      Stop
    </button>
  )
  if (stopOnly) {
    if (paused || !working) return idle('Nothing to stop: it isn’t running.')
    return (
      <span className="work-buttons job-buttons" onClick={(e) => e.stopPropagation()}>
        {always && <button className="work-button" disabled title="This job runs to its end: it can’t pause at a step. Stop ends it.">Pause</button>}
        {stop}
        {error && <span className="work-error">{error}</span>}
      </span>
    )
  }
  return (
    <span className="work-buttons job-buttons" onClick={(e) => e.stopPropagation()}>
      {job?.phase === 'pausing' ? (
        <button className="work-button" disabled title="Waiting for this job to reach a safe point">
          Pausing…
        </button>
      ) : paused ? (
        <button
          className="work-button resume"
          disabled={busy || job?.phase === 'resuming' || !!project}
          title={project ? 'The whole project is paused. Resume the project first, then this job.' : 'Resume: this job carries on where it left off, with everything it knew'}
          aria-label={`Resume the job ${run.task}`}
          onClick={() => act(() => resumeJob(projectId, run.id))}
        >
          {job?.phase === 'resuming' ? 'Resuming…' : 'Resume'}
        </button>
      ) : (
        <button
          className="work-button"
          disabled={busy}
          title="Pause just this job at a safe point. The rest of the work carries on; nothing is lost, and Resume carries it on where it left off."
          aria-label={`Pause the job ${run.task}`}
          onClick={() => act(() => pauseJob(projectId, run.id, run.task, run.worker))}
        >
          Pause
        </button>
      )}
      {stop}
      {error && (
        <span className="work-error" title={error}>
          {error}
        </span>
      )}
    </span>
  )
}
