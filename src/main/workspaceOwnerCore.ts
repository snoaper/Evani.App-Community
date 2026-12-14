import type { Job } from '../shared/jobCore'
import type { AgentRun } from '../shared/types'
import type { CopyRow } from './fileDeskCopiesCore'
import { chainsOf, derivedId } from './jobBridgeCore'

// Trust the saved task and agent only when the current records tie them to the same thread.
export function findWorkspaceOwner(
  row: Pick<CopyRow, 'agent' | 'job' | 'task'>,
  projectId: string,
  runs: readonly AgentRun[],
  jobs: readonly Job[] | null
) {
  const prefix = projectId + '/'
  if (!row.agent?.startsWith(prefix)) return null
  const agentId = row.agent.slice(prefix.length)
  const chain = chainsOf(runs).find(group => group.segments.some(run => run.id === agentId))
  if (!chain) return null

  const matches = (jobs ?? []).filter(job => job.projectId === projectId)
    .flatMap(job => job.tasks.filter(task => task.id === row.task).map(task => ({ job, task })))
  if (matches.length > 1) return null
  const match = matches[0]
  if (match) {
    if (row.job && row.job !== match.job.id) return null
    if (!match.task.agents.some(agent => agent.id === agentId) && match.task.legacy?.root !== chain.id) return null
  } else if (row.task !== derivedId('t', projectId, chain.id)) return null

  const agents = new Set(match?.task.agents.map(agent => agent.id))
  const running = chain.segments.some(run => !run.endedAt && !run.neverStarted) ||
    runs.some(run => agents.has(run.id) && !run.endedAt && !run.neverStarted)
  return { chain, task: match?.task, running }
}
