// Whether a finished task's work is merged into the project's branch, for the delivery stage's "can't be read now" check
// (promptStagesRuntimeCore.ts keptLost; 2026-12-10, "Threads delivery check false alarms"): a task whose work folder was
// removed after its merge, and whose changed files are not all in the project folder (deleted by a later change, or left
// out of the merge), delivered its work; one that never merged lost it and is still named.
//
// The views are built on the main thread and can't wait for git, so the answer is looked up off it (mergedCommitCore.ts
// mergedCheck.proof: a commit the task's report or its merge line record names that is in the project folder's branch,
// and was made since the day before it started) and remembered. Until it is known the answer is undefined (the view names
// the files meanwhile, the safe side) and `changed` builds the project's views again once it is. "Not proven" is asked
// again after RETRY_MS (a git that timed out is no answer). Electron-free: tests/deliveryFalseAlarms.test.mjs.

import type { AgentRun } from '../shared/types'
import { commitHashesIn } from './workerEndCore'

export const MERGED_RETRY_MS = 10 * 60_000
const MAX_KEPT = 2000

export function createMergedMemo(o: {
  proof(folder: string, report: string, startedAt: number): Promise<unknown>
  folder(projectId: string): string
  changed(projectId: string): void
  now?: () => number
}) {
  const now = o.now ?? Date.now
  const known = new Map<string, { merged: boolean; at: number }>()
  const asking = new Set<string>()
  return (projectId: string, run: AgentRun, report: string): boolean | undefined => {
    const text = [run.mergeLine?.commit ?? '', report].join('\n')
    if (!commitHashesIn(text).length) return false // nothing names a commit: nothing to prove it by
    const key = `${projectId}\0${run.id}\0${run.endedAt ?? ''}`
    const hit = known.get(key)
    if (hit && (hit.merged || now() - hit.at < MERGED_RETRY_MS)) return hit.merged
    if (!asking.has(key)) {
      asking.add(key)
      let folder: string
      try { folder = o.folder(projectId) } catch { asking.delete(key); return hit?.merged ?? false }
      void Promise.resolve()
        .then(() => o.proof(folder, text, run.startedAt))
        .then((p) => !!p, () => false)
        .then((merged) => {
          if (known.size >= MAX_KEPT) known.clear()
          known.set(key, { merged, at: now() })
          asking.delete(key)
          if (!hit || hit.merged !== merged) o.changed(projectId)
        })
    }
    return hit?.merged
  }
}
