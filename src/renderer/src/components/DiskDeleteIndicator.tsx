// The small app-wide sign that Disk clean-up is deleting: a line with a thin bar in the sidebar's footer, visible from any
// project and tab ("Deleting… 38%"). One click opens Disk clean-up, which shows the whole progress. Gone when no delete is
// running (a finished one's summary waits in the tab itself).

import { clockText, elapsedMs, indicatorText, isLive, percentOf, type DeleteJobView } from '../../../shared/diskDeleteJob'
import { openDiskCleanup, useDeleteJob } from '../diskDeleteStore'
import '../disk.css'

export function DiskDeleteChip({ job, onOpen }: { job: DeleteJobView; onOpen: () => void }) {
  const pct = percentOf(job)
  return (
    <button type="button" className="disk-job-chip" onClick={onOpen} data-testid="disk-delete-indicator" title={`Disk clean-up is deleting in the background (${clockText(elapsedMs(job, Date.now()))} so far). Click to see the progress.`}>
      <span className="disk-job-chip-line">
        <span>{indicatorText(job)}</span>
        <span className="muted">Disk clean-up</span>
      </span>
      <span className="disk-job-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="Disk clean-up delete progress">
        <span style={{ width: `${pct}%` }} />
      </span>
    </button>
  )
}

export default function DiskDeleteIndicator() {
  const job = useDeleteJob()
  if (!job || !isLive(job)) return null
  return <DiskDeleteChip job={job} onOpen={openDiskCleanup} />
}
