// Wires pausedWorkersCore.ts to the real transcripts and the orchestrator's
// hooks: after a pause (Restart & update, Pause all and quit, the usage pause),
// each paused worker is checked before its orchestrator is told to resume it,
// and a SendMessage that Claude Code refuses for one of them anyway gets a
// continuation added to the refusal.
//
// Stage 5 S4 (jobs.resume on): a worker its orchestrator can't continue with SendMessage (one in a session of its own,
// a Codex helper, one whose transcript can't be resumed, one that wrote a handoff note) is picked back up by Evani.App
// itself, as the same job from its last checkpoint (src/main/jobResume.ts), and the orchestrator is only told; never a
// "you are taking over" brief. Shadow: what the engine would do is compared with today's way.

import type { Project, ResumePlan, ResumePlanProject } from '../shared/types'
import type { ResumeWhy } from '../shared/jobResume'
import { getState } from './store'
import { agentFile, runTranscriptFile } from './transcript'
import { getActivity } from './activity'
import { checkOwnSession, checkWorker, continuationPrompt, refusedResumeReply, routePaused, stillPaused, type PausedWorker } from './pausedWorkersCore'
import { carryOnBriefOf } from './taskBriefs'
import { noteTodayResume, queueEngineResume } from './jobResumeHook'
import { resumeMode, resumeOn } from './jobResumeMode'

// The workers Evani.App paused and has asked an orchestrator to carry on in
// this run, by agent id (the SendMessage hook's safety net).
const paused = new Map<string, PausedWorker>()

const WHY_OF: Record<NonNullable<ResumePlan['source']>, ResumeWhy> = { update: 'update', shutdown: 'quit', usage: 'usage', user: 'paused' }

// After a restart (or the usage pause's reset), before the resume message:
// take Evani.App's own stop marker off each paused worker, and give the ones
// that still can't be resumed a continuation. `log`: a line per worker.
export function preparePausedWorkers(plan: ResumePlan, p: ResumePlanProject, log?: (line: string) => void): ResumePlanProject {
  const project = getState().projects.find((x) => x.id === p.projectId)
  if (!project) return p
  const source = plan.source ?? 'update'
  const engineOn = resumeOn()
  const appResumed: NonNullable<ResumePlanProject['appResumed']> = [...(p.appResumed ?? [])]
  const runs = getActivity(p.projectId).runs
  const interrupted = p.interrupted.flatMap((a) => {
    const run = runs.find((r) => r.id === a.id)
    // Its own transcript, whichever kind it is: an own session's <session>.jsonl, else the sub-agent file.
    const found = run ? runTranscriptFile(project, run) : agentFile(project, a.id, p.sessionId)
    const own = !!run?.workerSessionId || !!run?.codexThreadId || !!run?.codexModel
    const read = a.note ? { resumable: false, marker: 'skipped' as const, transcript: found?.file ?? null, brief: null, last: null } : own ? checkOwnSession(found?.file ?? null) : checkWorker(found?.file ?? null)
    // Its task's root brief as kept on its record (rootBrief.ts) before its transcript's first message.
    const check = { ...read, brief: carryOnBriefOf(p.projectId, run) ?? read.brief }
    let route = routePaused(a, run, check, engineOn)
    if (route === 'engine') {
      const fallback = a.note ? null : continuationPrompt({ task: a.task, brief: check.brief, last: check.last, transcript: check.transcript, source })
      if (queueEngineResume(p.projectId, a.id, WHY_OF[source], { ...(a.note ? { answer: `Its handoff note before the pause: ${a.note}` } : {}), fallback: { worker: a.worker, task: a.task, continuation: fallback } })) {
        paused.set(a.id, { projectId: p.projectId, worker: a.worker, task: a.task, source, transcript: found?.file ?? null, at: Date.now() })
        log?.(`[resume] ${project.name} › ${a.task} (${a.id}): Evani.App picks it back up itself, as the same job from its last checkpoint`)
        appResumed.push({ id: a.id, task: a.task, worker: a.worker })
        return []
      }
      route = routePaused(a, run, check, false) // no engine here: today's way
    }
    if (route !== 'note') paused.set(a.id, { projectId: p.projectId, worker: a.worker, task: a.task, source, transcript: found?.file ?? null, at: Date.now() })
    if (a.note) return [a] // a fresh worker starts from its handoff note anyway (switch off)
    log?.(
      `[resume] ${project.name} › ${a.task} (${a.id}): ` +
        (check.resumable
          ? `resumed with its context${check.marker === 'cleared' ? " (cleared Claude Code's stop marker)" : ''}`
          : `a fresh worker carries on (${own ? 'it ran in a session of its own' : check.transcript ? "its stop marker couldn't be cleared" : 'no transcript found'})`)
    )
    if (resumeMode() === 'shadow' && run) noteTodayResume(p.projectId, a.id, WHY_OF[source], check.resumable ? 'send-message' : 'fresh-worker')
    if (check.resumable) return [a]
    return [{ ...a, continuation: continuationPrompt({ task: a.task, brief: check.brief, last: check.last, transcript: check.transcript, source }) }]
  })
  return { ...p, interrupted, ...(appResumed.length ? { appResumed } : {}) }
}

// Whether Evani.App paused this worker and is carrying it on (its own path: fresh
// follow-ups, freshHandsCore.ts, leave it alone). Over once it is carrying on again
// (stillPaused): a resumed worker's later blocks and ends are its own, not the pause's.
export function isVibeDeckPaused(agentId: string): boolean {
  const w = paused.get(agentId)
  if (!w) return false
  return stillPaused(w, getActivity(w.projectId).runs.find((r) => r.id === agentId))
}

// PostToolUse / PostToolUseFailure for SendMessage (orchestrator.ts): Claude
// Code refused to resume a worker Evani.App paused ("stopped by the user…
// treat its work as cancelled"). It wasn't you, so the orchestrator is told
// how to carry the work on instead of dropping it.
export function pausedWorkerHook(project: Project, input: any): object {
  return refusedResumeReply(project.id, input, (id) => paused.get(id))
}
