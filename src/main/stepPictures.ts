// Pictures attached to a Next step (Add step / Edit). Kept beside the list, one
// small file per step, not in next-steps.json: that file is rewritten and sent to
// the window on every change, and pictures would make it heavy. The step itself
// only records how many it has (NextStep.images). They go with the step when it's
// sent (stepSendQueue.ts, stepTriggers.ts) and to "Put in chat box".

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { checkImages } from '../shared/imageAttach'
import type { ImageAttachment } from '../shared/types'

const dir = () => path.join(app.getPath('userData'), 'step-pictures')
const safe = (s: string) => s.replace(/[^\w-]/g, '_')
const fileOf = (projectId: string, stepId: string) => path.join(dir(), `${safe(projectId)}--${safe(stepId)}.json`)

// Replace a step's pictures (none: removes them). Returns how many it has now.
export function saveStepPictures(projectId: string, stepId: string, images: ImageAttachment[]): number {
  const file = fileOf(projectId, stepId)
  if (!images.length) {
    fs.rmSync(file, { force: true })
    return 0
  }
  fs.mkdirSync(dir(), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ images }))
  return images.length
}

// A step's pictures, in order ([] when it has none or they can't be read).
export function stepPictures(projectId: string, stepId: string): ImageAttachment[] {
  try {
    const raw = JSON.parse(fs.readFileSync(fileOf(projectId, stepId), 'utf8'))
    return checkImages(raw?.images)
  } catch {
    return []
  }
}

// A step's pictures for sending: throws, in plain words, if any it should have can't be read.
export function stepPicturesFor(projectId: string, step: { id: string; images?: number }): ImageAttachment[] {
  if (!step.images) return []
  const images = stepPictures(projectId, step.id)
  if (images.length < step.images) throw new Error(`The step's pictures couldn't be read, so it wasn't sent. Edit the step to add them again.`)
  return images
}

export function removeStepPictures(projectId: string, stepId: string): void {
  fs.rmSync(fileOf(projectId, stepId), { force: true })
}
