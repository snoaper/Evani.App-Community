// Files the Viewer tab lists although its own scan leaves them out (assetScan.ts: gitignored files, scratch
// .evani/tmp folders), because something asked to see one there: a finished model's card in the chat
// (FinishedModelCard.tsx "Open in Viewer tab") or a chat viewer's model or picture (ChatEmbedView.tsx).
//
// Why: a finished Evani.commons column's code-built model is written to the project's .evani/tmp/asset-models/
// (finishedModelsCore.ts make), which the Viewer never lists (viewerSkipsDir), and a worker's model can be in its own
// copy of the project outside the project folder. The Viewer only opens what its list holds, and its fallback for
// anything else is the card-file check (askUserControl.ts cardLocate), which answered "That file isn't on a card."
//
// A file is listed WHERE IT IS, never copied, moved or renamed:
//   - inside the project (rel): its own path, read through the Viewer's usual project address (assetGuard.ts checks
//     it: inside the folder for real, an asset type);
//   - otherwise (the model's file is outside the project, or gone from it): the chat's own kept copy of it, the very
//     file the card's preview shows, read through the chat's address (/ce/..., chatEmbedsCore.ts). Its key starts
//     with ":chat/", which no project path can (":" is never allowed in one), so it never stands for a project file.
// Kept for this run of Evani.App only (in memory); a pin whose file has gone drops out of the list by itself.
// No Electron here, so tests/viewerPins.test.mjs runs it in Node.

import fs from 'node:fs'
import { assetKind } from '../shared/viewer'
import { checkRelPath, resolveInProject } from './assetGuard'
import type { PinResult, PinTarget } from '../shared/viewerPin'

export type { PinResult, PinTarget }

export const PIN_WORDS = {
  gone: 'This model’s file isn’t there any more, so the Viewer tab can’t open it. Its picture in the chat still shows it while the chat keeps it.',
  notShown: 'The Viewer tab can’t show this kind of file.'
} as const

// The chat's kept copy of one item: its address under the asset protocol's base (starting "/ce/"), its real file and name.
export interface KeptFile {
  src: string
  full: string
  name: string
}

export interface ViewerPin {
  key: string // the Viewer's path for it: its project path, or ":chat/<embed id>/<key>/<name>"
  full: string // the real file
  src?: string // read from here (after the asset base) instead of its project path
}

export interface PinDeps {
  // The chat's kept copy of an item, or null when the chat no longer has it.
  kept(projectId: string, embedId: string, key: string): Promise<KeptFile | null>
}

export const CHAT_PIN_PREFIX = ':chat/'
export const isChatPin = (key: string): boolean => key.startsWith(CHAT_PIN_PREFIX)
const SAFE_PART = /^[A-Za-z0-9_-]{1,80}$/

const isFile = (full: string): boolean => {
  try {
    return fs.statSync(full).isFile()
  } catch {
    return false
  }
}

export function createViewerPins(d: PinDeps) {
  const byProject = new Map<string, Map<string, ViewerPin>>()

  function put(projectId: string, pin: ViewerPin): void {
    let m = byProject.get(projectId)
    if (!m) byProject.set(projectId, (m = new Map()))
    m.set(pin.key, pin)
  }

  // Lists the file for the Viewer and says the path to open it by. Its place in the project first; the chat's kept
  // copy when it isn't there (outside the project, or gone from it); neither: the plain words why.
  async function pin(project: { id: string; path: string }, t: PinTarget): Promise<PinResult> {
    let notShown = false
    if (typeof t.rel === 'string' && t.rel) {
      const rel = t.rel.replace(/\\/g, '/').replace(/^\/+/, '')
      if (!assetKind(rel)) notShown = true
      else {
        try {
          const { full } = await resolveInProject(project.path, checkRelPath(rel))
          put(project.id, { key: rel, full })
          return { ok: true, path: rel }
        } catch {
          // Not there (or not allowed): the chat's copy below.
        }
      }
    }
    const e = t.embed
    if (e && SAFE_PART.test(e.id) && SAFE_PART.test(e.key)) {
      const k = await d.kept(project.id, e.id, e.key).catch(() => null)
      if (k && !assetKind(k.name)) return { ok: false, message: PIN_WORDS.notShown }
      if (k && k.src.startsWith(`/ce/${project.id}/${e.id}/${e.key}/`) && isFile(k.full)) {
        const key = `${CHAT_PIN_PREFIX}${e.id}/${e.key}/${k.name.replace(/[\\/:]/g, '_')}`
        put(project.id, { key, full: k.full, src: k.src.slice(1) })
        return { ok: true, path: key }
      }
    }
    return { ok: false, message: notShown ? PIN_WORDS.notShown : PIN_WORDS.gone }
  }

  // The pins whose files are still there (a gone one is dropped).
  function list(projectId: string): ViewerPin[] {
    const m = byProject.get(projectId)
    if (!m) return []
    for (const [key, p] of m) if (!isFile(p.full)) m.delete(key)
    return [...m.values()]
  }

  // The real file behind a pinned path (for a review's hash), or null.
  function file(projectId: string, key: string): string | null {
    const p = byProject.get(projectId)?.get(key)
    return p && isFile(p.full) ? p.full : null
  }

  return { pin, list, file }
}

export type ViewerPins = ReturnType<typeof createViewerPins>