// Main-process task provenance. Neither prompts, round caps nor legacy qq-bar
// records can issue consent. Only Confirm & start calls issueQQTask.
import { randomUUID } from 'node:crypto'
import type { Project } from '../shared/types'
import type { QQTask } from '../shared/qqLoop'
import type { QQTaskPicks } from '../shared/promptEngineer'
import { findProject, updateState } from './store'

export function qqTaskOf(project: Project, id: string | undefined): QQTask | undefined {
  if (typeof id !== 'string' || !id) return undefined
  const task = id && Object.hasOwn(project.qqTasks ?? {}, id) ? project.qqTasks?.[id] : undefined
  return task?.source === 'prompt-engineer-checkbox' && typeof task.cardId === 'string' && task.cardId.length > 0 ? task : undefined
}

// `picks`: QQ review's two kinds for this task, as confirmed on the card. Unset: its Code review tick alone, on Automatic.
export function issueQQTask(projectId: string, cardId: string, enabled: boolean, original: string, picks?: QQTaskPicks): string {
  const id = randomUUID()
  updateState(() => {
    const project = findProject(projectId)
    project.qqTasks = { ...project.qqTasks, [id]: { source: 'prompt-engineer-checkbox', cardId, enabled: enabled === true || !!picks?.visual || !!picks?.negotiate || !!picks?.mode, original, at: Date.now(), ...picks } }
  })
  return id
}

// Call at delivery, never at confirmation/enqueue. Unknown explicit IDs fail
// closed even on a resume; a new ordinary message always leaves the old task.
export function enterQQTask(projectId: string, options: { qqTaskId?: string; continueQQTask?: boolean; continueWorkerModelJob?: boolean; resume?: boolean; safeguardAttempt?: number }): void {
  const project = findProject(projectId)
  const id = options.qqTaskId
  // Existing account/work/usage pause, tidy and safeguard paths already mark
  // their internal same-task continuations with continueWorkerModelJob.
  if (Object.hasOwn(options, 'qqTaskId') || (options.continueQQTask !== true && options.continueWorkerModelJob !== true && options.resume !== true && !options.safeguardAttempt)) {
    const next = qqTaskOf(project, id) ? id : undefined
    if (project.activeQQTaskId !== next) updateState(() => { project.activeQQTaskId = next })
  }
}

export function qqConsentId(projectId: string, builderId: string, runTaskId?: string): string | undefined {
  const project = findProject(projectId)
  const id = builderId === 'orchestrator' ? project.activeQQTaskId : runTaskId
  return qqTaskOf(project, id)?.enabled === true ? id : undefined
}
