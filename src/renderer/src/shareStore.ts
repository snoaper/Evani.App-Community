// Share to X: whether the Share panel is open and what it opens with, plus the
// drafts Claude has waiting. The panel is mounted once, in App.
//
// Anything in the UI can open it, e.g. the Files tab or the asset Viewer:
//   openShareToX({ paths: ['C:\\VibeArea\\game\\clips\\boss.mp4'] })

import { useSyncExternalStore } from 'react'
import type { XDraft } from '../../shared/xshare'

export interface ShareRequest {
  paths: string[] // full paths of media to attach
  text: string
  draft?: XDraft // a draft from Claude to load
  projectId?: string // for hashtag ideas (the project's engine)
  opened: number // a new number each time, so opening again starts afresh
}

let request: ShareRequest | null = null
let drafts: XDraft[] = []
const listeners = new Set<() => void>()

function emit(): void {
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// Open the Share to X panel. If it's already open, the media is added to it.
export function openShareToX(input: { paths?: string[]; text?: string; draft?: XDraft; projectId?: string } = {}): void {
  if (request && !input.draft) {
    request = { ...request, paths: [...request.paths, ...(input.paths ?? [])], text: input.text ?? request.text, projectId: input.projectId ?? request.projectId }
    // Same `opened`: the panel keeps what you've written and adds the files.
    pendingAdd.push(...(input.paths ?? []))
  } else {
    request = { paths: input.paths ?? [], text: input.text ?? '', draft: input.draft, projectId: input.projectId, opened: Date.now() }
  }
  emit()
}

// Files added while the panel was already open, taken by the panel.
const pendingAdd: string[] = []
export function takePendingPaths(): string[] {
  return pendingAdd.splice(0)
}

export function closeShareToX(): void {
  request = null
  pendingAdd.length = 0
  emit()
}

export function isShareOpen(): boolean {
  return request !== null
}

export function useShareRequest(): ShareRequest | null {
  return useSyncExternalStore(subscribe, () => request)
}

export function setShareDrafts(next: XDraft[]): void {
  drafts = next
  emit()
}

export function useShareDrafts(): XDraft[] {
  return useSyncExternalStore(subscribe, () => drafts)
}
