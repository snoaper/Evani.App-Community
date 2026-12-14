// The permission mode each job was requested in (src/shared/jobPermission.ts, OWN-13), read from the project's own run
// records (Evani.App's storage). A leaf module (activity.ts only), like askFirstRuns.ts, so chat.ts, the worker starts,
// the money block, the card gate and the publish switch can all ask it without an import cycle.

import { getActivity } from './activity'
import { jobCeoOf, jobPermissionOf, permissionCarried, type JobCeo, type PermissionMark } from '../shared/jobPermission'

/** The job's mark (null: there but unreadable; undefined: none, or the orchestrator itself). A read that throws: null. */
export function jobPermissionMark(projectId: string, runId: string | undefined | null): PermissionMark | null | undefined {
  if (!runId || runId === 'orchestrator') return undefined
  try {
    return jobPermissionOf(getActivity(projectId).runs, runId)
  } catch {
    return null
  }
}

/** Whether the job was requested in CEO mode ('none': no mark, the live switch decides). A read that throws: 'unread'. */
export function jobCeo(projectId: string, runId: string | undefined | null): JobCeo {
  if (!runId || runId === 'orchestrator') return 'none'
  try {
    return jobCeoOf(getActivity(projectId).runs, runId)
  } catch {
    return 'unread'
  }
}

/** A start whose brief carries a job on: that job's mark, known before the new run's own record is written. */
export function permissionCarriedBy(projectId: string, prompt: string | null | undefined): PermissionMark | null | undefined {
  try {
    return permissionCarried(getActivity(projectId).runs, prompt)
  } catch {
    return null
  }
}
