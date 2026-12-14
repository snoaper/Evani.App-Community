// Pictures you attached for a worker (a thread message, a Next step, a card comment for a thread),
// saved as files so the worker can open them with Read: SendMessage between the orchestrator and a
// worker carries only words. They are kept in the app's data folder until the job they were made for
// has ended, then deleted (messagePicturesCore.ts has the rules; src/shared/jobEnd.ts says when a job
// has ended). Nothing deletes them on a timer while their job is open.

import path from 'node:path'
import { app } from 'electron'
import type { ImageAttachment } from '../shared/types'
import { jobStates, type JobStates, type PictureOwner } from '../shared/jobEnd'
import { createPictureStore, type PictureStore } from './messagePicturesCore'

export type { PictureOwner }

export function picturesDir(): string {
  return path.join(app.getPath('userData'), 'message-pictures')
}

let store: PictureStore | null = null
function theStore(): PictureStore {
  return (store ??= createPictureStore({ dir: picturesDir(), ledgerFile: path.join(app.getPath('userData'), 'message-pictures-owners.json'), log: (l) => console.log(l) }))
}

// Save them; their full paths, in order. `owner`: the job and worker they are for, so they stay until it ends.
export function savePictures(images: ImageAttachment[], owner?: PictureOwner): string[] {
  return theStore().save(images, owner)
}

// ---- Deleting when a job ends ----

const CHECK_EVERY_MS = 60_000 // also covers changes the activity feed doesn't announce (asks, reviews)
const AFTER_CHANGE_MS = 1_500
const FIRST_MS = 3 * 60_000 // never while the app is starting: its threads must be loaded first

type Facts = (projectId: string) => Promise<import('../shared/threadOverview').OverviewFacts>

// The state of a project's jobs, read once per check. null: can't be read now (no threads loaded).
export async function readJobStates(facts: Facts, projectId: string): Promise<JobStates | null> {
  try {
    const f = await facts(projectId)
    return f.runs.length ? jobStates(f) : null
  } catch {
    return null
  }
}

// Deletes the picture copies of ended jobs right when the job ends (a short moment after its threads
// change), and sweeps orphans every minute. `facts`: threadOverview.ts factsFor.
export function startPictureKeeper(deps: { facts: Facts; onActivityChange: (l: (projectId: string) => void, label?: string) => void; onThreadReviews?: (l: (project: { id: string }) => void) => void }): void {
  const timers = new Map<string, NodeJS.Timeout>()
  const run = async (projectId?: string) => {
    const s = theStore()
    const projects = projectId ? [projectId] : s.projectsWithCopies()
    const read = new Map<string, JobStates | null>()
    for (const p of projects) read.set(p, await readJobStates(deps.facts, p))
    s.sweep((p) => read.get(p) ?? null, projectId)
  }
  const soon = (projectId: string) => {
    if (timers.has(projectId) || !theStore().projectsWithCopies().includes(projectId)) return
    timers.set(projectId, setTimeout(() => {
      timers.delete(projectId)
      void run(projectId).catch((e) => console.log(`pictures: ${(e as Error).message}`))
    }, AFTER_CHANGE_MS))
  }
  deps.onActivityChange((projectId) => soon(projectId), 'picture copies of finished jobs')
  deps.onThreadReviews?.((project) => soon(project.id))
  const all = () => void run().catch((e) => console.log(`pictures: ${(e as Error).message}`))
  setTimeout(all, FIRST_MS).unref?.()
  setInterval(all, CHECK_EVERY_MS).unref?.()
}
