// "Open in Viewer tab" for a model the Viewer's own list leaves out: a finished model's card in the chat
// (FinishedModelCard.tsx) and a chat viewer's model or picture (ChatEmbedView.tsx). The Viewer only opens what its
// list holds, and asked for anything else it used to fall back to the card-file check, which answered "That file isn't
// on a card." (a finished Evani.commons model is in the project's .evani/tmp/asset-models/, which the list skips).
// So the file is listed first, where it is (src/main/viewerPinsCore.ts), then the tab opens on the path that says.
// No window or Electron here: tests/viewerPins.test.mjs drives it with stand-ins.

import { tabOutcomeWords } from './cardTarget'

// What to show: its place in the project (when it is there) and/or the chat item that keeps a copy of it.
export interface PinTarget {
  rel?: string
  embed?: { id: string; key: string }
}

export type PinResult = { ok: true; path: string } | { ok: false; message: string }

export interface ViewerOpenDeps {
  pin(projectId: string, target: PinTarget): Promise<PinResult> // api.viewerPin
  openTab(projectId: string, tab: 'viewer'): Promise<string> // projectTabOpen.ts openProjectTab
  request(projectId: string, rel: string): void // viewer/openRequest.ts requestViewerOpen
}

export const VIEWER_OPEN_FAILED = 'The Viewer tab couldn’t open it. Try again.'

// Lists it, opens the Viewer tab and asks it to open that path. null: it opened; otherwise the plain words why not,
// for the card to show (never the card-file banner).
export async function openPinnedInViewer(projectId: string, target: PinTarget, d: ViewerOpenDeps): Promise<string | null> {
  let r: PinResult
  try {
    r = await d.pin(projectId, target)
  } catch {
    return VIEWER_OPEN_FAILED
  }
  if (!r.ok) return r.message
  const outcome = await d.openTab(projectId, 'viewer').catch(() => 'not-shown')
  if (outcome !== 'opened') return tabOutcomeWords(outcome, 'viewer') ?? VIEWER_OPEN_FAILED
  d.request(projectId, r.path)
  return null
}
