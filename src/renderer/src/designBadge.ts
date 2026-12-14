// The Design tab's badge: how many components changed since the last
// /design-sync. Kept apart from the tab so it shows before the tab is opened.

import { useEffect, useRef, useState } from 'react'
import type { DesignSummary } from '../../shared/design'
import type { FileChanges } from './App'
import { api } from './util'

// Files that can change a component or its preview card.
const RELEVANT = /\.(html?|tsx|jsx|ts|js|mjs|vue|svelte|css|scss|less|mdx|json)$/i

export function useDesignBadge(projectId: string, changes: FileChanges): [DesignSummary | null, (s: DesignSummary) => void] {
  const [summary, setSummary] = useState<DesignSummary | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const refresh = (delay: number) => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = null
      api
        .designSummary(projectId)
        .then(setSummary)
        .catch(() => {})
    }, delay)
  }

  // A little after the project opens (after the Viewer's scan), then when files change.
  useEffect(() => {
    setSummary(null)
    refresh(4000)
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [projectId])

  useEffect(() => {
    if (changes.version && changes.paths.some((p) => RELEVANT.test(p))) refresh(5000)
  }, [changes.version])

  return [summary, setSummary]
}
