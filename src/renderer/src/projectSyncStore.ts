// "Sync with…" in the window (src/shared/projectSync.ts, docs/sync-with.md): how a project's sync stands, kept fresh
// from the main process's "it changed" event. `quick`: what is known already, without asking Evani.Link (the line
// above the message box); the dialog asks in full and looks again every few seconds while it is open.

import { useCallback, useEffect, useRef, useState } from 'react'
import type { SyncView } from '../../shared/projectSync'
import { api } from './util'
import { onPhone } from './onPhone'

export function useSyncView(projectId: string, o: { quick: boolean; everyMs?: number }): { view: SyncView | null; setView: (v: SyncView) => void; reload: () => void } {
  const [view, setView] = useState<SyncView | null>(null)
  const latest = useRef(0)
  const reload = useCallback(() => {
    if (onPhone()) return // the paired phone has no sync requests: the PC's window does this
    const mine = ++latest.current
    api
      .projectSyncView(projectId, o.quick)
      .then((v) => {
        if (mine === latest.current) setView(v)
      })
      .catch(() => undefined)
  }, [projectId, o.quick])
  useEffect(() => {
    setView(null)
    if (onPhone()) return
    reload()
    const off = api.onProjectSync((id) => {
      if (id === projectId) reload()
    })
    const timer = o.everyMs ? window.setInterval(reload, o.everyMs) : 0
    return () => {
      latest.current++
      off()
      if (timer) window.clearInterval(timer)
    }
  }, [projectId, reload, o.everyMs])
  return { view, setView, reload }
}
