// Next steps' archive (N1, docs/spec/next.md NEXT-002, NEXT-006, NEXT-008): the closed steps that no
// longer fit in the list (each kind keeps its newest 200 there, nextStepsCore.ts keepClosed). No
// Electron, so it runs in Node tests (tests/nextStepsArchive.test.mjs).
//
//   <data>/next-steps-archive/<project id>.jsonl    one line per archived step: {"at":…,"step":{…}}
//
// Append-only and never trimmed: nothing in it is ever deleted. Reading keeps the newest line per step
// id, so a step archived twice (a crash between the archive write and the list write, or a step
// reopened and closed again) counts once. A step that is back in the list (reopened) is counted
// from the list, not from here (`live` below), so no order of writes can count a step twice.
// Lines that can't be read are skipped, never fatal; the file is never rewritten.

import fs from 'node:fs'
import path from 'node:path'
import type { NextStep } from '../shared/types'
import { CLOSED_KINDS, type ClosedCounts, type ClosedKind } from './nextStepsCore'

export const ARCHIVE_DIR = 'next-steps-archive'

// The project's archive file under `dataDir` (a project id made safe for a file name).
export function archiveFile(dataDir: string, projectId: string): string {
  const safe = String(projectId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'project'
  return path.join(dataDir, ARCHIVE_DIR, `${safe}.jsonl`)
}

// Add steps to the archive (before the list that drops them is saved).
export function appendToArchive(file: string, steps: readonly NextStep[], now: number): void {
  if (!steps.length) return
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, steps.map((step) => JSON.stringify({ at: now, step })).join('\n') + '\n')
}

// Every archived step, the newest line for each id. Missing file: none.
export function readArchive(file: string): NextStep[] {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const byId = new Map<string, NextStep>()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const step = (JSON.parse(line) as { step?: NextStep }).step
      if (step && typeof step.id === 'string' && typeof step.title === 'string' && (CLOSED_KINDS as readonly string[]).includes(step.status)) {
        byId.delete(step.id) // re-insert: Map order is then the newest archiving
        byId.set(step.id, step)
      }
    } catch {
      // A torn or damaged line (a crash mid-write): skipped.
    }
  }
  return [...byId.values()]
}

// The archived steps that aren't back in the list (`live`: the ids in the list now).
export function archivedOnly(archive: readonly NextStep[], live: ReadonlySet<string>): NextStep[] {
  return archive.filter((s) => !live.has(s.id))
}

export function archiveCounts(archive: readonly NextStep[], live: ReadonlySet<string>): ClosedCounts {
  const n: ClosedCounts = { done: 0, dismissed: 0, sent: 0 }
  for (const s of archivedOnly(archive, live)) n[s.status as ClosedKind]++
  return n
}

export function archiveTitles(archive: readonly NextStep[], live: ReadonlySet<string>, kinds: readonly ClosedKind[] = CLOSED_KINDS): string[] {
  return archivedOnly(archive, live)
    .filter((s) => kinds.includes(s.status as ClosedKind))
    .map((s) => s.title)
}
