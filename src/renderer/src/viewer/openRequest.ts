// "Open this file in the Viewer tab" from elsewhere (a card's "What to check"
// list): the request is kept until the project's Viewer has loaded and takes it
// (ViewerPanel.tsx), so it works the first time the tab opens too. Small and
// free of three.js, so the chat can import it without loading the Viewer.

import { openPinnedInViewer, type PinTarget } from '../../../shared/viewerPin'
import { openProjectTab } from '../projectTabOpen'
import { api } from '../util'

export const VIEWER_OPEN_EVENT = 'vibedeck:viewer-open'

const wanted = new Map<string, string>() // project id -> relative path

export function requestViewerOpen(projectId: string, rel: string): void {
  wanted.set(projectId, rel)
  window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId, tab: 'viewer' } }))
  window.dispatchEvent(new CustomEvent(VIEWER_OPEN_EVENT, { detail: { projectId } }))
}

export function takeViewerOpen(projectId: string): string | null {
  const rel = wanted.get(projectId) ?? null
  wanted.delete(projectId)
  return rel
}

// A model (or picture) shown in the chat, which the Viewer's own list may leave out (a finished model in .evani/tmp,
// one in a worker's copy outside the project): listed where it is first, then opened (src/shared/viewerPin.ts).
// null: it opened; otherwise the plain words for the card.
export function openModelInViewer(projectId: string, target: PinTarget): Promise<string | null> {
  return openPinnedInViewer(projectId, target, {
    pin: (id, t) => api.viewerPin(id, t),
    openTab: (id, tab) => openProjectTab(id, tab),
    request: (id, rel) => void setTimeout(() => requestViewerOpen(id, rel), 60)
  })
}
