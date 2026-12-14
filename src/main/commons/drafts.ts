// Evani.commons: the draft columns' one owner (tab 1.5.153; the machine's draft functions are in
// src/shared/commonsMachine.ts). A draft is the owner's empty column card: he picks its block, style, the Designer's and
// the Reviewer's models, effort, rounds and goal on it, and nothing is added or started until he presses Confirm.
//
// Kept per project in <ledger folder>/drafts/<project>.json, written whole and atomically on every change, so a draft
// outlives a reload of the page and a restart of Evani.App, still undispatched. A draft is not in the ledger: it has no
// column number, no log line and no record there until Confirm adds its column (a closed draft leaves nothing).
// A file that cannot be read is kept aside (drafts/<project>.unreadable-<n>.json) and the project starts with none.

import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../atomicWriteCore.ts'
import { draftProblem, DRAFTS_MAX } from '../../shared/commonsMachine.ts'
import type { DraftRecord } from '../../shared/commonsMachine.ts'

export const draftsFileOf = (dir: string, project: string): string => path.join(dir, 'drafts', `${project.replace(/[^A-Za-z0-9._-]/g, '_')}.json`)

export interface Drafts {
  list(): DraftRecord[]
  get(id: string): DraftRecord | null
  // Adds or replaces one draft, then writes the file. A new one past DRAFTS_MAX is refused (false).
  put(d: DraftRecord): Promise<boolean>
  // Drops one draft, then writes the file. False: there was no such draft.
  drop(id: string): Promise<boolean>
}

export async function openDrafts(file: string, project: string): Promise<Drafts> {
  let all: DraftRecord[] = []
  try {
    const raw = JSON.parse(await fs.promises.readFile(file, 'utf8')) as unknown
    const rows = raw !== null && typeof raw === 'object' && Array.isArray((raw as { drafts?: unknown }).drafts) ? ((raw as { drafts: unknown[] }).drafts) : null
    if (rows === null) throw new Error('not a drafts file')
    // Only drafts of this project that read cleanly, each once.
    const seen = new Set<string>()
    for (const r of rows) {
      if (draftProblem(r) !== null) continue
      const d = r as DraftRecord
      if (d.project !== project || seen.has(d.draft)) continue
      seen.add(d.draft)
      all.push(d)
    }
    all = all.slice(0, DRAFTS_MAX)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      for (let n = 1; n < 100; n++) {
        const aside = file.replace(/\.json$/, `.unreadable-${n}.json`)
        if (fs.existsSync(aside)) continue
        await fs.promises.rename(file, aside).catch(() => undefined)
        break
      }
    }
    all = []
  }
  // One write at a time, in order.
  let writing: Promise<void> = Promise.resolve()
  const save = (): Promise<void> => {
    const bytes = Buffer.from(`${JSON.stringify({ v: 1, drafts: all }, null, 1)}\n`)
    writing = writing.then(async () => {
      await fs.promises.mkdir(path.dirname(file), { recursive: true })
      await writeFileAtomic(file, bytes)
    })
    return writing
  }
  return {
    list: () => all.map((d) => structuredClone(d)),
    get: (id) => {
      const d = all.find((x) => x.draft === id)
      return d ? structuredClone(d) : null
    },
    async put(d) {
      if (draftProblem(d) !== null || d.project !== project) return false
      const i = all.findIndex((x) => x.draft === d.draft)
      if (i < 0 && all.length >= DRAFTS_MAX) return false
      all = i < 0 ? [...all, structuredClone(d)] : all.map((x, k) => (k === i ? structuredClone(d) : x))
      await save()
      return true
    },
    async drop(id) {
      if (!all.some((x) => x.draft === id)) return false
      all = all.filter((x) => x.draft !== id)
      await save()
      return true
    }
  }
}
