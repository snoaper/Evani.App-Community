// Opening a transcript from the viewer, where the last choice wins: the viewer can be pointed at
// another thread (a Claude worker, then a Codex agent, then a Claude conversation...) while an
// earlier one is still being read. Cancelling the earlier open means whatever it finishes with, late,
// is never shown, and the transcript it opened is closed again.

import type { TranscriptInfo, TranscriptRef } from './transcript'

export interface TranscriptOpenApi {
  openTranscript: (projectId: string, ref: TranscriptRef) => Promise<TranscriptInfo>
  closeTranscript: (key: string) => unknown
}

export interface TranscriptOpenHandlers {
  opened: (info: TranscriptInfo) => void
  failed: (error: unknown) => void
  settled: () => void
}

// Returns the cancel function: call it when another one is chosen, or the viewer closes.
export function openLatest(api: TranscriptOpenApi, projectId: string, ref: TranscriptRef, on: TranscriptOpenHandlers): () => void {
  let cancelled = false
  let key: string | null = null
  api
    .openTranscript(projectId, ref)
    .then((info) => {
      if (cancelled) return void api.closeTranscript(info.key)
      key = info.key
      on.opened(info)
    })
    .catch((e) => {
      if (!cancelled) on.failed(e)
    })
    .finally(() => {
      if (!cancelled) on.settled()
    })
  return () => {
    cancelled = true
    if (key) api.closeTranscript(key)
    key = null
  }
}
