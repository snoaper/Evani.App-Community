// "Where time goes": the listeners that tell the recorder (timeSplit.ts) about the parts Claude Code
// can't see, without changing the modules they listen to:
//   - an orchestrator turn: your message sent (start-up and waiting count from here), Claude Code
//     taking it (UserPromptSubmit), the turn's end (Stop, or the chat's turn end when stopped or failed);
//   - a worker: SubagentStart (also a resume) and SubagentStop, or its run ending another way (you
//     stopped it, it failed) as the Threads list shows it;
//   - waiting on you: each permission card from asked to answered (or dropped);
//   - waiting in Evani.App: a job you or Evani.App paused, until it carries on;
//   - old jobs on OpenAI recorded with no AI time: their Codex record (rollout file, read-only) for
//     recounting them when shown (timeSplit.ts setOldJobReader; the saved records stay as they are).
// Kept apart from timeSplit.ts so chat.ts can import that one without an import loop.

import fs from 'node:fs'
import type { AgentRun, Project, ProjectActivity } from '../shared/types'
import { codexRolloutEvents } from '../shared/engineTiming'
import type { JobRecord, JobSummary } from '../shared/timeSplit'
import { codexThreadFor, findCodexRollout, transcriptSourceFor } from './codexTranscriptCore'
import { listProviderAccounts } from './providerAccounts'
import { workerByName } from '../shared/workers'
import { getActivity, onActivityChange, onHookEvent } from './activity'
import { onMessageSent, onPermissionEvent, onTurnEnd } from './chat'
import { getState } from './store'
import { setOldJobReader, timeBook, type OldJobLog } from './timeSplit'

const pauseKey = (projectId: string, runId: string) => `pause\u0000${projectId}\u0000${runId}`
const permKey = (projectId: string, itemId: string) => `perm\u0000${projectId}\u0000${itemId}`

// How a run ended, from the Threads list's own words.
function endOf(run: AgentRun): 'done' | 'stopped' | 'error' | 'cut-off' {
  const kind = (run as { end?: { kind?: string } }).end?.kind
  if (kind === 'failed') return 'error'
  if (kind === 'stopped') return 'stopped'
  const how = run.endedHow
  if (how === 'stopped') return 'stopped'
  if (how === 'failed') return 'error'
  if (how) return 'cut-off' // lost, closed, interrupted: cut off by a restart or a crash
  return 'done'
}

const MAX_ROLLOUT = 64 * 1024 * 1024 // a Codex record bigger than this isn't read for timing

// An old job's Codex record: a worker's own rollout, or the OpenAI chat's thread on its account.
// Null for a Claude job, or when the record can't be found or lacks the detail.
function oldCodexJob(job: JobRecord | JobSummary): OldJobLog | null {
  const project = getState().projects.find((p) => p.id === job.project)
  if (!project) return null
  const accounts = listProviderAccounts()
  let file: string | null = null
  let steps = true
  if (job.kind === 'worker') {
    const run = getActivity(job.project).runs.find((r) => r.id === job.run)
    const source = transcriptSourceFor(run, accounts)
    if (!run || source.provider !== 'codex' || !source.home) return null
    file = findCodexRollout({ home: source.home, startedAt: run.startedAt, projectPath: project.path, task: run.task, threadId: run.codexThreadId ?? codexThreadFor(run.id) })
  } else if (job.kind === 'orchestrator') {
    const account = project.chatAccount
    const threadId = account ? project.codexSessionIds?.[account] : undefined
    const startedAt = account ? project.codexSessionStartedAt?.[account] : undefined
    const home = accounts.find((a) => a.id === account && a.provider === 'openai')?.folder
    if (!threadId || !startedAt || !home) return null
    file = findCodexRollout({ home, startedAt, projectPath: project.path, threadId })
    steps = false // its steps were timed by the chat's step hooks
  }
  if (!file || fs.statSync(file).size > MAX_ROLLOUT) return null
  const read = codexRolloutEvents(fs.readFileSync(file, 'utf8'), job.start, job.end ?? job.start)
  return read ? { events: read.events, ...(read.usage ? { usage: read.usage } : {}), ...(read.model ? { model: read.model } : {}), engine: 'codex', steps } : null
}

let started = false

export function wireTimeSplit(): void {
  if (started) return
  started = true
  const paused = new Map<string, Set<string>>() // project -> runs seen paused
  setOldJobReader(oldCodexJob)

  onHookEvent((project: Project, event: string, _a: ProjectActivity, input: any) => {
    try {
      const agentId = typeof input?.agent_id === 'string' && input.agent_id ? input.agent_id : null
      if (event === 'UserPromptSubmit' && !agentId) {
        const s = getState().settings
        timeBook.turnStart(project.id, { effort: String(s.orchestratorEffort ?? '') || undefined })
      } else if (event === 'Stop' && !agentId) timeBook.turnEnd(project.id, 'done')
      else if (event === 'SubagentStart' && agentId) {
        const worker = typeof input?.agent_type === 'string' ? input.agent_type : undefined
        timeBook.runStart(project.id, agentId, { ...(worker ? { worker } : {}), ...(workerByName(worker)?.effort ? { effort: workerByName(worker)!.effort } : {}) })
      } else if (event === 'SubagentStop' && agentId) timeBook.runEnd(project.id, agentId, 'done')
    } catch {
      // never in the way of a hook
    }
  })

  onMessageSent((projectId) => {
    try {
      timeBook.messageSent(projectId)
    } catch {
      // not recorded
    }
  })

  onTurnEnd((projectId, outcome) => {
    try {
      timeBook.turnEnd(projectId, outcome === 'ok' ? 'done' : outcome === 'error' ? 'error' : 'stopped')
    } catch {
      // not recorded
    }
  })

  onPermissionEvent((projectId, e) => {
    try {
      if (e.kind === 'asked') timeBook.waitStart(projectId, e.agentId === 'orchestrator' ? null : e.agentId, permKey(projectId, e.itemId), 'you', 'permission card')
      else if (e.kind === 'settled') timeBook.waitEnd(permKey(projectId, e.itemId))
      else timeBook.endWaits(projectId, 'you')
    } catch {
      // not recorded
    }
  })

  // Paused jobs, and runs that ended without a SubagentStop (stopped by you, failed): only the runs
  // with a job open are looked at, so this stays cheap on every change.
  onActivityChange((projectId, a) => {
    try {
      const seen = paused.get(projectId) ?? new Set<string>()
      const openRuns = new Set(timeBook.open(projectId).map((j) => j.run))
      for (const run of a.runs) {
        if (run.paused && !seen.has(run.id)) {
          seen.add(run.id)
          timeBook.waitStart(projectId, run.id, pauseKey(projectId, run.id), 'app', 'paused')
        } else if (!run.paused && seen.has(run.id)) {
          seen.delete(run.id)
          timeBook.waitEnd(pauseKey(projectId, run.id))
        }
        if (openRuns.has(run.id) && run.endedAt && !run.paused) timeBook.runEnd(projectId, run.id, endOf(run))
      }
      paused.set(projectId, seen)
    } catch {
      // not recorded
    }
  }, 'time split')
}
