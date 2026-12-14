// A thread opened on the phone (shared/remoteThreadOpen.ts, docs/remote.md "Threads on the phone"): the
// Threads pane's list (ThreadsPanel with openFull) opens the desktop's own thread view, drawn into the host
// here, over the list. Each open asks the PC for that thread afresh; when the PC can't give it, a message says
// why (never a tap that does nothing). Back on the view's top-left button.

import { useEffect, useRef, useState } from 'react'
import type { ProjectActivity } from '../../../shared/types'
import { openThreadOnPhone, withFreshRun } from '../../../shared/remoteThreadOpen'
import { closeThreadView, setThreadViewHost, useThreadView } from '../threadViewStore'
import { client } from './remoteApi'

interface Props {
  projectId: string
  activities: Record<string, ProjectActivity>
  setActivities: (update: (a: Record<string, ProjectActivity>) => Record<string, ProjectActivity>) => void
  reload: () => void // the project list and threads, fresh from the PC
}

export default function PhoneThreadView({ projectId, activities, setActivities, reload }: Props) {
  const view = useThreadView()
  const open = !!view && view.projectId === projectId
  const [notice, setNotice] = useState('')
  const known = useRef(activities)
  known.current = activities

  useEffect(() => {
    if (!view || view.projectId !== projectId) return
    setNotice('')
    let live = true
    const { projectId: pid, agentId } = view
    void openThreadOnPhone({ call: (method, args) => client.call(method, args), known: (p, id) => !!known.current[p]?.runs.some((r) => r.id === id) }, pid, agentId).then((r) => {
      if (!live) return
      if (r.kind === 'fresh') return setActivities((a) => withFreshRun(a, pid, r.run))
      setNotice(r.message)
      if (r.kind === 'stale') return
      closeThreadView()
      if (r.kind === 'gone') reload()
    })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view])

  return (
    <>
      <div className="thread-view-host remote-thread-view-host" data-remote="thread-view-host" ref={setThreadViewHost} hidden={!open} />
      {notice && (
        <div className="remote-thread-notice" role="alert" data-remote="thread-open-error">
          <span>{notice}</span>
          <button type="button" className="text-button" onClick={() => setNotice('')}>
            OK
          </button>
        </div>
      )}
    </>
  )
}
