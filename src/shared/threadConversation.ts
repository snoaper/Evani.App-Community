// A worker chat follows its saved transcript; it never copies updates into the parent's chat.
import type { TranscriptEntry, TranscriptInfo, TranscriptRef, TranscriptUpdate } from './transcript'
import type { TranscriptOpenApi } from './transcriptOpen'
import { randomUUID } from './uuid'

export interface ThreadConversationApi extends TranscriptOpenApi {
  onTranscriptUpdate: (cb: (update: TranscriptUpdate) => void) => () => void
  transcriptEntry?: (key: string, index: number) => Promise<TranscriptEntry | null>
}

export interface ThreadConversation {
  rows: TranscriptEntry[]
  unavailable: boolean
  key?: string // the open transcript (a screenshot with no file is fetched by it)
}

export function mergeTranscriptRows(rows: TranscriptEntry[], update: Pick<TranscriptUpdate, 'reset' | 'rows'>): TranscriptEntry[] {
  const next = update.reset ? [] : rows.slice()
  for (const row of update.rows) next[row.index] = row
  return next
}

// Only public assistant messages are eligible. Keep every update, even if tools followed it.
export function publicThreadMessages(rows: TranscriptEntry[], report?: string): TranscriptEntry[] {
  const messages = rows.filter((row) => row?.kind === 'assistant' && row.text.trim())
  // The final report already has its own section. Older Claude/Codex records have no phase.
  const last = messages[messages.length - 1]
  const sameReport = last && report?.trim() && (last.text.trim() === report.trim() || (report.length >= 2000 && last.text.trim().startsWith(report.trim())))
  return messages.filter((row) => !(row === last && (sameReport || (report && row.phase === 'final'))))
}

export function followThreadConversation(
  api: ThreadConversationApi,
  projectId: string,
  ref: TranscriptRef,
  onChange: (conversation: ThreadConversation) => void,
  retry = false
): () => void {
  let closed = false
  let key: string | null = null
  let rows: TranscriptEntry[] = []
  let pending: TranscriptUpdate[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  // A cancelled open can resolve after a newer open of the same file. Its close must
  // release only its own subscription, including when a worker is reopened rapidly.
  const reader = `worker-chat-${randomUUID()}` as const
  const emit = () => onChange({ rows, unavailable: false, ...(key ? { key } : {}) })
  const hydrate = () => {
    if (!key || !api.transcriptEntry) return
    const openedKey = key
    for (const row of rows) {
      if (!row?.partial || !['assistant', 'user'].includes(row.kind)) continue
      void api.transcriptEntry(openedKey, row.index).then((full) => {
        if (closed || key !== openedKey || rows[row.index] !== row || !full) return
        rows = rows.slice()
        rows[row.index] = { ...full, partial: false }
        emit()
      }).catch(() => {})
    }
  }
  // Subscribe before opening: patches can arrive before the initial snapshot's promise resolves.
  const unsubscribe = api.onTranscriptUpdate((update) => {
    if (closed) return
    if (!key) { pending.push(update); return }
    if (update.key !== key) return
    rows = mergeTranscriptRows(rows, update)
    emit()
    hydrate()
  })
  const open = () => {
    pending = []
    void api.openTranscript(projectId, { ...ref, reader }).then((info: TranscriptInfo) => {
      if (closed) { void api.closeTranscript(info.key); return }
      key = info.key
      rows = info.rows
      for (const update of pending) if (update.key === key) rows = mergeTranscriptRows(rows, update)
      pending = []
      emit()
      hydrate()
    }).catch(() => {
      if (closed) return
      pending = []
      onChange({ rows: [], unavailable: true })
      // A new worker may not have created its transcript yet. Retry only while it is running.
      if (retry) timer = setTimeout(open, 1000)
    })
  }
  open()
  return () => {
    closed = true
    clearTimeout(timer)
    unsubscribe()
    pending = []
    if (key) void api.closeTranscript(key)
  }
}
