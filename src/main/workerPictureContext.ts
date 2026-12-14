import type { Project } from '../shared/types'
import { getActivity } from './activity'
import { getState } from './store'
import { submissionImagesForJob } from './completionRequestBridge'
import { savePictures } from './messagePictures'

// Native Agent calls take text, not image blocks. SubagentStart adds paths to
// this task's reference images; the worker reads them through its normal guards.
export function workerPictureContext(project: Project, agentId: string): string {
  if (!agentId) return ''
  const live = getState().projects.find(p => p.id === project.id)
  if (!live) return ''
  const run = getActivity(project.id).runs.find(r => r.id === agentId)
  const job = run ? run.workerModelJob : live.activeWorkerModelJob
  const images = submissionImagesForJob(project.id, job, !run)
  if (!images.length) return ''
  const files = savePictures(images, { projectId: project.id, ...(job ? { job } : {}), ...(run ? { agentId: run.id } : {}) })
  if (files.length !== images.length) throw Error('The worker reference pictures could not be prepared.')
  return `The user attached ${images.length} reference image(s) to this task. Before visual work, open these files with Read (or your image-viewing tool) to inspect the actual pixels. A written summary is not a substitute. Normal file and model permissions still apply.\n${files.map(file => JSON.stringify(file)).join('\n')}`
}
