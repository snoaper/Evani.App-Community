import type { AgentRun } from '../shared/types'
import { requestInProject } from '../shared/submittedRequest'
import { findProject } from './store'
import { submittedRequestForJob } from './completionRequestBridge'

export function completionRequest(projectId: string, run: AgentRun | undefined) {
  if (!run) return undefined
  const request = run.submittedRequest === undefined ? submittedRequestForJob(projectId, run.workerModelJob) : run.submittedRequest
  return requestInProject(request, projectId, findProject(projectId).path) ? request : undefined
}
