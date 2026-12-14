// The chat's small PC badge (PcBadge.tsx) on a job's row in the Threads tab, while the project is synced through
// Evani.Link: which PC the job was asked on (src/shared/jobOrigin.ts). Nothing at all when Evani.Link is off or the
// project isn't synced, so a row reads exactly as it did.

import { useMemo } from 'react'
import { originFactsOf, originTooltip, type JobOrigin, type OriginFacts } from '../../../shared/jobOrigin'
import { useSyncView } from '../projectSyncStore'
import PcBadge from './PcBadge'
import '../jobOrigin.css'

// The project's sync facts for its Threads rows (refreshed on every sync change; the paired phone has none: no badge).
export function useJobOriginFacts(projectId: string): OriginFacts {
  const { view } = useSyncView(projectId, { quick: true })
  return useMemo(() => originFactsOf(view), [view])
}

export default function JobOriginBadge({ origin, test = 'job-origin' }: { origin: JobOrigin | null; test?: string }) {
  if (!origin) return null
  return (
    <span className="job-origin" data-origin={origin.here ? 'here' : 'other'}>
      <PcBadge pc={origin.pc || 'this PC'} title={origin.title} tip={originTooltip(origin)} part="typed" test={test} />
    </span>
  )
}
