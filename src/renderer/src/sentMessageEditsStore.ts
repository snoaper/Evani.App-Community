import { useEffect, useSyncExternalStore } from 'react'
import type { SentMessageView } from '../../shared/sentMessageEdits'
import { api } from './util'
const empty: SentMessageView[] = []
const records = new Map<string, SentMessageView[]>()
const listeners = new Set<() => void>()
let listening = false
// Every panel showing a project asks when it opens: one request per project at a time, shared,
// rather than one each (opening a project asked for the same list two or three times at once).
const loading = new Map<string, Promise<SentMessageView[]>>()
function load(projectId: string): Promise<SentMessageView[]> {
  const had = loading.get(projectId)
  if (had) return had
  const p = api.getSentMessageEdits(projectId).finally(() => loading.delete(projectId))
  loading.set(projectId, p)
  return p
}
export function useSentMessageEdits(projectId?: string): SentMessageView[] {
  useEffect(() => {
    if (!listening) {
      listening = true
      api.onSentMessageEdits((id, list) => { records.set(id, list); for (const l of listeners) l() })
    }
    if (!projectId) return
    // An event that arrives while loading is newer than the requested snapshot.
    const before = records.get(projectId)
    void load(projectId).then((list) => {
      if (records.get(projectId) !== before) return
      records.set(projectId, list); for (const l of listeners) l()
    }).catch(() => {})
  }, [projectId])
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => projectId ? records.get(projectId) ?? empty : empty)
}
