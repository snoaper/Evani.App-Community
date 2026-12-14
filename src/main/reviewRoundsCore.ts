// Where a helper's Visual review steps are kept (src/shared/reviewRounds.ts says what they are), and how they are read
// back. One file per helper in Evani.App's own data folder, never a project folder:
//
//   <userData>/review-rounds/<projectId>/<helper run id>.jsonl     one JSON line per step, appended as it happens
//
// The pictures each round used are copied into the helper conversation's kept files as they are recorded
// (keptPicturesCore.ts: kept by its one rule, keptCopyExpired), so they still open after the helper's work
// folder and its round folder are gone and after a restart. Copy only: the originals are never touched.
// Electron-free (the folder is set at start: reviewRounds.ts); tests/reviewRounds.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { REVIEW_RECORDS_MAX, cleanReviewRecord, parseReviewRecords, type ReviewRecord } from '../shared/reviewRounds'
import { keepOne } from './keptPicturesCore'
import { holdMemory } from './memoryGuardCore'

export const REVIEW_DIR_NAME = 'review-rounds'
const SAFE_ID = /^[A-Za-z0-9_.-]{1,80}$/

let base: string | null = null
let keptBase: string | null = null
// `dir`: <userData>/review-rounds; `kept`: <userData>/thread-pictures (keptPicturesCore.ts). Null: nothing is kept.
export function setReviewRoundsBase(dir: string | null, kept: string | null = null): void {
  base = dir
  keptBase = kept
  cache.clear()
}

export function reviewFileOf(projectId: string, runId: string): string | null {
  if (!base || !SAFE_ID.test(projectId) || !SAFE_ID.test(runId) || projectId.startsWith('.') || runId.startsWith('.')) return null
  return path.join(base, projectId, `${runId}.jsonl`)
}

// ---- Told when a helper's log grows (the transcript reader follows it: transcript.ts) ----

type Listener = (projectId: string, runId: string) => void
const listeners = new Set<Listener>()
export function onReviewRecorded(cb: Listener): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

// ---- Writing ----

const counts = new Map<string, number>() // file -> records written (read once)
// One write at a time per file, in order.
const writing = new Map<string, Promise<unknown>>()

// Append one step. Its pictures are copied into the conversation's kept files first, so the entry's pictures open even
// once the originals are gone. Never throws: a review never fails because its record couldn't be written.
export function appendReviewRecord(projectId: string, runId: string, raw: ReviewRecord): Promise<boolean> {
  const file = reviewFileOf(projectId, runId)
  const rec = cleanReviewRecord(raw)
  if (!file || !rec) return Promise.resolve(false)
  const prev = writing.get(file) ?? Promise.resolve()
  const next = prev.then(async () => {
    let n = counts.get(file)
    if (n === undefined) n = (await readReviewRecords(projectId, runId)).length
    if (n >= REVIEW_RECORDS_MAX) return false
    if (keptBase && rec.pictures?.length) {
      for (const p of rec.pictures) {
        if (p.earlier) continue // kept with its own round already
        await keepOne(keptBase, projectId, runId, { original: p.file, full: p.file }, false).catch(() => undefined)
      }
    }
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await fs.promises.appendFile(file, `${JSON.stringify(rec)}\n`, 'utf8')
    counts.set(file, n + 1)
    return true
  })
  const settled = next.catch(() => false)
  writing.set(file, settled)
  void settled.then((ok) => {
    if (writing.get(file) === settled) writing.delete(file)
    if (ok) for (const cb of listeners) try { cb(projectId, runId) } catch { /* a reader that can't follow never breaks the review */ }
  })
  return settled
}

// ---- Reading ----

const cache = new Map<string, { size: number; mtimeMs: number; records: ReviewRecord[] }>()
// Named near the memory limit and let go there (memoryGuardCore.ts): the next look reads the file again.
holdMemory({ name: 'visual review records', size: () => ({ items: [...cache.values()].reduce((n, v) => n + v.records.length, 0) }), shed: () => cache.clear() })

// Every step recorded for this helper, in the order written. None: no file (an older thread, or no Visual review).
export async function readReviewRecords(projectId: string, runId: string): Promise<ReviewRecord[]> {
  const file = reviewFileOf(projectId, runId)
  if (!file) return []
  try {
    const st = await fs.promises.stat(file)
    const known = cache.get(file)
    if (known && known.size === st.size && known.mtimeMs === st.mtimeMs) return known.records
    const records = parseReviewRecords(await fs.promises.readFile(file, 'utf8'))
    cache.set(file, { size: st.size, mtimeMs: st.mtimeMs, records })
    if (cache.size > 100) cache.delete(cache.keys().next().value!)
    return records
  } catch {
    return []
  }
}
