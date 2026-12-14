import type { ProjectActivity } from '../shared/types'
import { runStatus } from '../shared/runStatus'
import { heldWait } from '../shared/jobWaits'
import { helperLimits, type HelperLimits } from '../shared/helperLimits'
import { helperRequestTotals } from './helperBudget'
import type { RuntimeFacts, WorkerSnapshot } from '../shared/workerMonitor'

// Local, transient status only. Keep neither patch contents nor command output in the monitor.
const MAX_DIFF = 256 * 1024
const label = (v: unknown) => typeof v === 'string' ? v.slice(0, 180).trim() : ''
export function patchStats(diff: string): RuntimeFacts['changes'] {
  const files = new Set<string>()
  let added = 0
  let removed = 0
  let before = ''
  let hunk = false
  for (const line of diff.slice(0, MAX_DIFF).split('\n')) {
    if (line.startsWith('diff --git ')) hunk = false
    else if (line.startsWith('@@ ')) hunk = true
    else if (hunk && line.startsWith('+')) added++
    else if (hunk && line.startsWith('-')) removed++
    else if (!hunk && line.startsWith('--- ')) before = line.slice(4).replace(/^a\//, '')
    else if (!hunk && line.startsWith('+++ ')) {
      const after = line.slice(4).replace(/^b\//, '').trim()
      const file = label(after === '/dev/null' ? before : after)
      if (file) files.add(file)
    }
  }
  return { files: Array.from(files).slice(0, 60), added, removed, partial: diff.length > MAX_DIFF || files.size > 60 }
}

const sessions = new Map<string, RuntimeFacts>()
const key = (project: string, agent: string) => JSON.stringify([project, agent])

export function observeRuntime(project: string, agent: string) {
  const id = key(project, agent)
  const facts: RuntimeFacts = {}
  sessions.delete(id)
  sessions.set(id, facts)
  if (sessions.size > 512) sessions.delete(sessions.keys().next().value!)
  return (method: string, data: any) => {
    if (sessions.get(id) !== facts || !data) return
    switch (method) {
      case 'instructions':
        if (Array.isArray(data.sources)) facts.instructions = data.sources.slice(0, 16).map(label).filter(Boolean)
        break
      case 'dispatch':
        facts.startedAt = Date.now()
        facts.model = label(data.model)
        facts.effort = label(data.effort)
        facts.reroutedFrom = facts.changes = facts.waiting = facts.step = undefined
        break
      case 'model/rerouted':
        if (label(data.toModel)) {
          facts.reroutedFrom = label(data.fromModel) || facts.model
          facts.model = label(data.toModel)
          facts.effort = undefined
        }
        break
      case 'turn/diff/updated':
        if (typeof data.diff === 'string') facts.changes = patchStats(data.diff)
        break
      case 'thread/status/changed': {
        const flags = data.status?.activeFlags
        facts.waiting = Array.isArray(flags) && flags.includes('waitingOnApproval') ? 'Waiting for approval'
          : Array.isArray(flags) && flags.includes('waitingOnUserInput') ? 'Waiting for an answer' : undefined
        break
      }
      case 'thread/goal/updated': {
        const goal = data.goal
        if (!goal || !label(goal.status)) break
        const usage = [goal.tokensUsed, goal.tokenBudget].every(Number.isSafeInteger)
          ? ' · ' + goal.tokensUsed + ' / ' + goal.tokenBudget + ' tokens' : ''
        facts.goal = label(goal.status) + usage
        break
      }
      case 'thread/goal/cleared': facts.goal = undefined; break
      case 'item/started':
        facts.step = label(data.item?.type).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
        break
      case 'turn/completed':
        facts.step = facts.waiting = undefined
        break
    }
  }
}

export function workerSnapshots(project: { id: string; name: string }, activity: ProjectActivity, now: number, settings?: HelperLimits,
  activeChat?: { model?: string; since?: number; codex: boolean }): WorkerSnapshot[] {
  const limits = helperLimits(settings)
  const budgets = new Map<string, WorkerSnapshot['budget']>()
  const base = { projectId: project.id, project: project.name }
  const rows: WorkerSnapshot[] = []
  const blocked = new Set(activity.waiting.filter(w => w.kind === 'blocked').map(w => w.agentId))
  const chat = activity.orchestrator
  if (chat?.busy || activeChat) {
    const facts = activeChat?.codex ? sessions.get(key(project.id, 'orchestrator')) : undefined
    const startedAt = facts?.startedAt ?? activeChat?.since
    const status = runStatus({ now, startedAt: startedAt ?? now, working: true, waitingOnYou: !!facts?.waiting || blocked.has('orchestrator') })
    rows.push({ ...base, id: 'orchestrator', task: 'Main chat', worker: 'Orchestrator', facts, status,
      model: activeChat?.model, startedAt, step: facts?.waiting || facts?.step || 'Working',
      files: chat?.files?.slice(0, 60) ?? [], fileCount: chat?.files?.length ?? 0, steps: 0 })
  }
  for (const run of activity.runs) {
    if ((run.endedAt && !run.paused && !heldWait(run)) || run.archived || run.carriedOnBy) continue
    const request = run.helperMeter?.request
    if (request && !budgets.has(request)) {
      const { total, active } = helperRequestTotals(activity.runs, request, now)
      budgets.set(request, { tokens: total.tokens, dollars: total.dollars, startedAt: total.startedAt, active, limits })
    }
    const facts = sessions.get(key(project.id, run.id))
    const status = runStatus({ now, startedAt: run.startedAt, lastAt: run.lastAt, step: run.now, working: true,
      paused: run.paused, waitingOnYou: blocked.has(run.id) || !!facts?.waiting, waitingOnOthers: !!run.waitingFor,
      wait: heldWait(run)?.for, life: run.life, healthy: run.healthy, stalled: run.help?.why === 'stalled' })
    rows.push({ ...base, id: run.id, task: run.task.slice(0, 400), worker: run.worker, model: run.codexModel ?? run.model, effort: run.codexEffort ?? run.effort,
      startedAt: run.startedAt, step: facts?.waiting || run.now?.slice(0, 200) || facts?.step || status.text,
      files: run.files?.slice(0, 60) ?? [], fileCount: run.files?.length ?? 0, steps: run.steps, status, facts,
      budget: request ? budgets.get(request) : undefined })
  }
  return rows
}
