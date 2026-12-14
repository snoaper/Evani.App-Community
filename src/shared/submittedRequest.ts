// App-owned submission identity and wording. Never taken from a worker's prompt/report.
export interface SubmittedRequest {
  submissionId: string
  projectId: string
  owner: string // project, folder, engine and submitting account at submission
  text: string
}

export function requestInProject(request: SubmittedRequest | null | undefined, projectId: string, folder: string): request is SubmittedRequest {
  if (!request || request.projectId !== projectId || typeof request.submissionId !== 'string' || typeof request.text !== 'string') return false
  try {
    const scope = JSON.parse(request.owner)
    return scope[0] === projectId && scope[1] === folder
  } catch { return false }
}
