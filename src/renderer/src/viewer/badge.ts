// The Viewer tab's badge: how many assets need a review. Kept apart from the
// Viewer itself (which loads three.js) so the tab can show it before it's opened.

import { useEffect, useRef, useState } from 'react'
import { assetKind, type ReviewSummary } from '../../../shared/viewer'
import type { FileChanges } from '../App'
import { api } from '../util'

export function useViewerBadge(projectId: string, changes: FileChanges): [ReviewSummary | null, (s: ReviewSummary) => void] {
  const [summary, setSummary] = useState<ReviewSummary | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const refresh = (delay: number) => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = null
      api
        .viewerSummary(projectId)
        .then(setSummary)
        .catch(() => {})
    }, delay)
  }

  // A moment after the project opens (it scans the folder), then when assets change on disk.
  useEffect(() => {
    setSummary(null)
    refresh(2500)
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [projectId])

  useEffect(() => {
    if (changes.version && changes.paths.some((p) => assetKind(p))) refresh(4000)
  }, [changes.version])

  return [summary, setSummary]
}
