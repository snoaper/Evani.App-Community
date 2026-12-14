// What the App Studio tab is showing (for EVANI AI, who is told about it), and a
// way for EVANI AI's actions (voice/tessActions.ts) to drive it: open a design,
// switch the device, rotate, apply an edit, undo, redo, ship, publish. The
// open studio registers a handler per project; a command waits a moment for
// it when the tab is only just opening.

import type { StudioUiState } from '../../shared/appStudio'

export type StudioCommand =
  | { kind: 'open-design'; design?: string }
  | { kind: 'device'; device: string }
  | { kind: 'rotate'; orientation?: 'portrait' | 'landscape' | 'toggle' }
  | { kind: 'edit'; text: string }
  | { kind: 'undo' }
  | { kind: 'redo' }
  // build: the build EVANI AI asked about and the user said yes to (it starts then, if the plan is
  // still the same); left out, the Ship panel shows the plan and asks first
  | { kind: 'ship'; build?: string }
  | { kind: 'publish'; track?: 'internal' | 'production' } // shows the upload confirmation; never uploads by itself
  // An existing app's before-and-after review ("show me the before and after"): by name, or the
  // project's only app / the one with an open review.
  | { kind: 'open-review'; app?: string }

type Handler = (command: StudioCommand) => Promise<string>

let ui: StudioUiState = { open: false, projectId: null }
const handlers = new Map<string, Handler>()
const waiters = new Set<() => void>()

export function setStudioUi(next: StudioUiState): void {
  ui = next
}

export function clearStudioUi(projectId: string): void {
  if (ui.projectId === projectId) ui = { open: false, projectId: null }
}

export const getStudioUi = (): StudioUiState => ui

export function registerStudioHandler(projectId: string, handler: Handler): () => void {
  handlers.set(projectId, handler)
  for (const w of [...waiters]) w()
  return () => {
    if (handlers.get(projectId) === handler) handlers.delete(projectId)
  }
}

// Run a command in a project's studio (the tab must be opening or open).
export async function runStudioCommand(projectId: string, command: StudioCommand, waitMs = 4000): Promise<string> {
  const deadline = Date.now() + waitMs
  while (!handlers.has(projectId)) {
    if (Date.now() > deadline) throw new Error('App Studio didn’t open.')
    await new Promise<void>((resolve) => {
      const done = () => {
        waiters.delete(done)
        resolve()
      }
      waiters.add(done)
      setTimeout(done, 150)
    })
  }
  return handlers.get(projectId)!(command)
}

// ---- Opening an existing app's review from elsewhere (a chat card, a ready-to-check card) ----
// The request waits here until that project's App Studio takes it (it may only
// be loading), and a window event tells an App Studio that's already open.

export interface ReviewRequest {
  appId?: string
  reviewId?: string
}

export const OPEN_REVIEW_EVENT = 'vibedeck:studio-open-review'
const reviewRequests = new Map<string, ReviewRequest>()

export function openStudioReview(projectId: string, request: ReviewRequest): void {
  reviewRequests.set(projectId, request)
  window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId, tab: 'studio' } }))
  window.dispatchEvent(new CustomEvent(OPEN_REVIEW_EVENT, { detail: { projectId } }))
}

export function takeReviewRequest(projectId: string): ReviewRequest | null {
  const r = reviewRequests.get(projectId) ?? null
  reviewRequests.delete(projectId)
  return r
}
