// Authorization is main-process metadata, never a task title, prompt marker or agent argument.
// A queued brief has no effect until delivery. The ledger survives restart so accepted work
// can retry/handover, but each new top-level request leaves the previous job's permissions.
import { randomUUID } from 'node:crypto'
import type { Project } from '../shared/types'
import { findProject, updateState } from './store'

type Choices = NonNullable<Project['workerModelJobs']>[string]

export function issueWorkerModelJob(projectId: string, choices: Choices, accounts: NonNullable<Project['workerAccountJobs']>[string] = []): string {
  const id = randomUUID()
  updateState(() => {
    const project = findProject(projectId)
    project.workerModelJobs = { ...project.workerModelJobs, [id]: choices }
    project.workerAccountJobs = { ...project.workerAccountJobs, [id]: accounts }
  })
  return id
}

// The task you last chose is saved apart from activeWorkerModelJob (Project.userWorkerModelJob).
// activeWorkerModelJob follows every message the orchestrator works on, including Evani.App's own
// (a check-in, a recovery, a handover for one thread's task), so it can point at another thread's
// task for a while. Whether a thread's own recovery may go ahead by itself is judged against the
// task you chose (userJobOf), never against one Evani.App's own message moved it to.
export function enterWorkerModelJob(projectId: string, options: { workerModelJob?: string; continueWorkerModelJob?: boolean; resume?: boolean; thread?: string; safeguardAttempt?: number; auto?: boolean }): void {
  const project = findProject(projectId)
  const id = options.workerModelJob
  const yours = !options.auto && !options.continueWorkerModelJob && !options.safeguardAttempt
  if (id && project.workerModelJobs?.[id]) {
    if (project.activeWorkerModelJob !== id || (yours && project.userWorkerModelJob !== id)) updateState(() => {
      project.activeWorkerModelJob = id
      if (yours) project.userWorkerModelJob = id
    })
  // An app-written message never empties the current job (startRefusalsCore.ts appMessageJob, C12): only the owner's own.
  } else if (!options.auto && !options.continueWorkerModelJob && !options.resume && options.thread === undefined && !options.safeguardAttempt) {
    if (project.activeWorkerModelJob || (yours && project.userWorkerModelJob !== '')) updateState(() => {
      delete project.activeWorkerModelJob
      if (yours) project.userWorkerModelJob = ''
    })
  }
}

// The task you chose for this project: the one you last sent or resumed ('' none), else (saved
// before this was kept) the active one.
export function userJobOf(project: Pick<Project, 'activeWorkerModelJob' | 'userWorkerModelJob'>): string | undefined {
  return project.userWorkerModelJob === undefined ? project.activeWorkerModelJob : project.userWorkerModelJob || undefined
}

// You (Try again, Resume) or a thread's own turn made this task the one you chose.
export function chooseUserJob(projectId: string, job: string): void {
  const project = findProject(projectId)
  if (project.userWorkerModelJob !== job) updateState(() => { project.userWorkerModelJob = job })
}
