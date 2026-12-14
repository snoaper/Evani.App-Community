// The picture copies Evani.App saves for a worker (a thread message, a Next step, a card comment, the
// pictures of a task a helper starts with), kept in the app's data folder so the worker can open them
// with Read and the thread view can show them. No Electron here: tests/messagePictures.test.mjs runs it
// against temp folders.
//
// When they go (src/shared/jobEnd.ts says when a job has ended):
//   - Each copy is recorded with the job and worker it was made for (a small file beside the folder).
//   - A copy is deleted only once its job has ended: done, cancelled, failed or discarded. Mid-job
//     events (more turns, handoffs, the checks and QQ review, Pending action, an app restart) never
//     delete it, and no timer deletes a copy that belongs to an open job.
//   - The fallback sweep removes copies whose job is gone (its threads were dropped from the saved list
//     long ago) and copies from before this record existed (no owner known) once they are a week old.
//   - Only the copies in this folder are ever touched, never the original file you attached.

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ownerState, type JobStates, type PictureOwner } from '../shared/jobEnd'
import { pictureExt } from '../shared/imageAttach'
import type { ImageAttachment } from '../shared/types'

export const UNOWNED_KEEP_MS = 7 * 24 * 3600 * 1000 // copies with no recorded owner (made before the record existed)
export const GONE_AFTER_MS = 2 * 24 * 3600 * 1000 // an owner not on record this long after the copy was made no longer exists

interface Entry {
  projectId: string
  job?: string
  agentId?: string
  at: number
}
type Ledger = Record<string, Entry> // by file name

export interface PictureStoreDeps {
  dir: string // the pictures folder
  ledgerFile: string // where owners are recorded (outside the folder)
  now?: () => number
  log?: (line: string) => void
}

export function createPictureStore(d: PictureStoreDeps) {
  const now = d.now ?? Date.now
  const read = (): Ledger => {
    try {
      const raw = JSON.parse(fs.readFileSync(d.ledgerFile, 'utf8'))
      return raw && typeof raw.files === 'object' && raw.files ? raw.files : {}
    } catch {
      return {} // first run, or unreadable: copies are then "no recorded owner" and age out after a week
    }
  }
  const write = (files: Ledger): void => {
    try {
      fs.mkdirSync(path.dirname(d.ledgerFile), { recursive: true })
      const tmp = `${d.ledgerFile}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ files }))
      fs.renameSync(tmp, d.ledgerFile)
    } catch (e) {
      d.log?.(`pictures: couldn't save the owner record (${(e as Error).message})`)
    }
  }

  // Save them; their full paths, in order. `owner`: the job and worker they are for.
  function save(images: ImageAttachment[], owner?: PictureOwner): string[] {
    if (!images.length) return []
    fs.mkdirSync(d.dir, { recursive: true })
    const id = randomUUID().slice(0, 8)
    const at = now()
    const made = images.map((img, i) => {
      const name = `${at}-${id}-${i + 1}.${pictureExt(img.mediaType)}`
      const file = path.join(d.dir, name)
      fs.writeFileSync(file, Buffer.from(img.data, 'base64'))
      return { name, file }
    })
    if (owner?.projectId && (owner.job || owner.agentId)) {
      const files = read()
      for (const m of made) files[m.name] = { projectId: owner.projectId, ...(owner.job ? { job: owner.job } : {}), ...(owner.agentId ? { agentId: owner.agentId } : {}), at }
      write(files)
    }
    return made.map((m) => m.file)
  }

  // Projects with copies recorded for a job (so the app only reads a project's threads when it has some).
  const projectsWithCopies = (): string[] => [...new Set(Object.values(read()).map((e) => e.projectId))]

  // Delete the copies of every job that has ended, and the orphans. `states(projectId)`: that project's
  // jobs now, or null when they can't be read right now (nothing is deleted for it then).
  // Returns the names removed.
  function sweep(states: (projectId: string) => JobStates | null, only?: string): string[] {
    const removed: string[] = []
    const files = read()
    let changed = false
    const cache = new Map<string, JobStates | null>()
    const statesOf = (p: string) => (cache.has(p) ? cache.get(p)! : (cache.set(p, states(p)), cache.get(p)!))
    let names: string[] = []
    try {
      names = fs.readdirSync(d.dir)
    } catch {
      // No folder yet.
    }
    const drop = (name: string) => {
      try {
        fs.rmSync(path.join(d.dir, name), { force: true })
        removed.push(name)
      } catch {
        return false // locked: tried again next time
      }
      return true
    }
    for (const [name, e] of Object.entries(files)) {
      if (only && e.projectId !== only) continue
      const onDisk = names.includes(name)
      const s = statesOf(e.projectId)
      if (!s) continue
      const st = ownerState(e, s)
      // Ended: delete. Unknown (not on record): delete once it is old enough that it can't be a job that
      // hasn't started yet. Open: never.
      const gone = st === 'ended' || (st === 'unknown' && now() - e.at >= GONE_AFTER_MS)
      if (!gone) continue
      if (!onDisk || drop(name)) {
        delete files[name]
        changed = true
      }
    }
    // Copies with no recorded owner (made before the record existed): a week, as before. Not per job.
    if (!only) {
      for (const name of names) {
        if (files[name] || name.startsWith('.')) continue
        try {
          const file = path.join(d.dir, name)
          if (now() - fs.statSync(file).mtimeMs > UNOWNED_KEEP_MS) drop(name)
        } catch {
          // Stays a little longer.
        }
      }
    }
    if (changed) write(files)
    if (removed.length) d.log?.(`pictures: removed ${removed.length} copy(ies) of finished jobs`)
    return removed
  }

  return { save, sweep, projectsWithCopies, entries: read }
}

export type PictureStore = ReturnType<typeof createPictureStore>
