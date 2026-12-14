// Is a helper's hand-in recorded by the tab that seats it? The resume runner (workerResume.ts) asks, so a drop of its
// connection after the hand-in ends it as finished (workerEndCore.ts doneBeforeDrop, thread_fix_state). Set by the tab
// that knows (customTabs.ts: an Evani.commons Workshop seat whose round is built and recorded). A light module of its own,
// so the runner never loads the Workshop's flow (and its imports) to ask. Unset: never.

type HandInCheck = (projectId: string, runId: string) => boolean
let check: HandInCheck | null = null

export function setHandInCheck(fn: HandInCheck | null): void {
  check = fn
}

export function handInRecorded(projectId: string, runId: string): boolean {
  try {
    return !!check?.(projectId, runId)
  } catch {
    return false
  }
}
