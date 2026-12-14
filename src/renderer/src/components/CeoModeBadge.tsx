// The "CEO mode" badge: on a job's row in the Threads tab and at the top of its open thread. A job started in, or running
// in, CEO mode says so where you can see it, with no extra click. Whether it shows is decided from the job's own saved
// mark (src/shared/jobPermission.ts jobShowsCeoBadge), never from this window's state, so it survives a restart, a restore
// and a resume. It is the app's small pill (the row's "Paused" pill, the open thread's chips); its words end in "…" when
// the part is too narrow, and the whole sentence is in its tooltip.

import { JOB_CEO_BADGE, JOB_CEO_BADGE_TITLE } from '../../../shared/ceoMode'

export default function CeoModeBadge({ on, where }: { on: boolean; where: 'row' | 'thread' }) {
  if (!on) return null
  // The row uses the list's own small pill; the open thread the header's own chip.
  return (
    <span className={where === 'thread' ? 'tv-chip ceo-mode-badge' : 'pill ceo-mode-badge'} data-test={where === 'thread' ? 'thread-view-ceo-badge' : 'job-ceo-badge'} title={JOB_CEO_BADGE_TITLE}>
      <span className="ceo-mode-badge-text">{JOB_CEO_BADGE}</span>
    </span>
  )
}
