// The project's threads for "@" in the message box (shared/mentions.ts): read from the same activity the Threads
// tab uses and kept up to date, but not rebuilt more than about once a second while agents are busy.
// Each thread is named exactly as its row in the Threads tab names it (shared/threadTitle.ts): the same requests
// (sentMessageEditsStore.ts) and the same grouping setting go into the same rows, so a rename or a new brief title
// shows here with the tab's next update, never a second name.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { AgentRun, ProjectActivity, Settings } from '../../shared/types'
import { buildMentionThreads, type MentionThread } from '../../shared/mentions'
import { shownPromptGroups } from '../../shared/threadTopics'
import { threadTitles } from '../../shared/threadTitle'
import { useAsks } from './askStore'
import { useSentMessageEdits } from './sentMessageEditsStore'
import { api } from './util'
import { initialActivity } from './activityReads'

const NONE: MentionThread[] = []

// Settings › App › Look: the Threads tab's grouping (by topic unless switched to by request), read once and on each state change.
let grouping: Settings['threadGrouping'] = undefined
let groupingListening = false
const groupingListeners = new Set<() => void>()
function readGrouping(): void {
  void api
    .getState()
    .then((s) => {
      const next = s?.settings?.threadGrouping
      if (next === grouping) return
      grouping = next
      for (const l of groupingListeners) l()
    })
    .catch(() => {})
}
function useThreadGrouping(): Settings['threadGrouping'] {
  useEffect(() => {
    if (groupingListening) return
    groupingListening = true
    readGrouping()
    api.onStateChanged?.(readGrouping)
  }, [])
  return useSyncExternalStore(
    (l) => {
      groupingListeners.add(l)
      return () => {
        groupingListeners.delete(l)
      }
    },
    () => grouping
  )
}

export function useMentionThreads(projectId: string | undefined, folder = ''): MentionThread[] {
  const [runs, setRuns] = useState<readonly AgentRun[]>([])
  // Stage 5 S2: the job record's views that ride on the same activity (with jobs.readers on, the chips read them).
  const [records, setRecords] = useState<ProjectActivity['jobs']>(undefined)
  const asks = useAsks()
  const submissions = useSentMessageEdits(projectId)
  const groupBy = useThreadGrouping()
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    setRuns([])
    if (!projectId) return
    let live = true
    let latest: readonly AgentRun[] | null = null
    let latestJobs: ProjectActivity['jobs'] = undefined
    const flush = () => {
      timer.current = null
      if (live && latest) {
        setRuns(latest)
        setRecords(latestJobs)
      }
    }
    void initialActivity(projectId)
      .then((a) => {
        if (!live || latest !== null) return
        latest = a?.runs ?? []
        latestJobs = a?.jobs
        flush()
      })
      .catch(() => {})
    const off = api.onActivity((id, a) => {
      if (!live || id !== projectId) return
      latest = a?.runs ?? []
      latestJobs = a?.jobs
      if (!timer.current) timer.current = setTimeout(flush, 1000)
    })
    return () => {
      live = false
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      if (typeof off === 'function') off()
    }
  }, [projectId])

  // The tab's own rows (ThreadsPanel.tsx shownPromptGroups) give each thread its name.
  const titles = useMemo(() => {
    if (!projectId || !runs.length) return null
    try {
      return threadTitles(shownPromptGroups([...runs], submissions, projectId, folder, groupBy, Date.now()))
    } catch {
      return null
    }
  }, [runs, submissions, projectId, folder, groupBy])

  return useMemo(() => (projectId && runs.length ? buildMentionThreads(runs, asks, projectId, Date.now(), records, titles) : NONE), [runs, asks, projectId, records, titles])
}
