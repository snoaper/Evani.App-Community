// The Disk clean-up delete, as the panel shows it (EVANI AI's tab and its chat card): a bar, "812 of 12,198 items, 31 GB of
// 444 GB freed", the project and folder it is on, the time so far and a rough time left, and a Cancel that stops after the
// item being worked on. When the job ends it becomes a summary: what was removed, what was left and why, what failed.
// The job itself belongs to the main process (src/main/diskDeleteJobCore.ts): this only shows it, so leaving the tab and
// coming back, or reloading the window, shows the same job still going.

import { useEffect, useState } from 'react'
import { clockText, countsLine, currentLine, elapsedMs, endTitle, etaText, isLive, outcomeOf, percentOf, spaceLine, stalledMs, summaryLine, type DeleteJobLeft, type DeleteJobView } from '../../../shared/diskDeleteJob'
import { countOf } from '../../../shared/diskAll'

function Reasons({ title, list, total, testid }: { title: string; list: DeleteJobLeft[]; total: number; testid: string }) {
  if (!total) return null
  return (
    <details className="disk-job-reasons" data-testid={testid}>
      <summary>
        {title} ({total.toLocaleString('en-GB')})
      </summary>
      <ul>
        {list.map((x, i) => (
          <li key={`${x.projectId}-${x.id}-${i}`}>
            <span className="disk-job-what" title={`${x.name}: ${x.id}`}>
              {x.name}: {x.id}
            </span>
            <span className="muted">{x.why}</span>
          </li>
        ))}
        {total > list.length && <li className="muted">…and {(total - list.length).toLocaleString('en-GB')} more (the same reasons).</li>}
      </ul>
    </details>
  )
}

export default function DiskDeleteProgress({ view, onCancel, onDismiss }: { view: DeleteJobView; onCancel: () => void; onDismiss: () => void }) {
  const live = isLive(view)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!live) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [live])
  const pct = percentOf(view)
  const stopping = view.state === 'cancelling'
  // (Stalled: still running, but nothing has moved for a minute; the local clock keeps going even when no news arrives.)
  const still = live ? stalledMs(view, Math.max(now, view.at)) : 0
  const outcome = live ? null : outcomeOf(view)
  const look = still ? 'stalled' : (outcome ?? 'live')
  return (
    <section className={`disk-job disk-job-${view.state} disk-job-look-${look}`} role={outcome === 'failed' || still ? 'alert' : 'status'} aria-live="polite" data-testid="disk-delete-job" data-state={view.state} data-outcome={outcome ?? undefined} data-stalled={still ? 'true' : undefined}>
      <div className="disk-job-head">
        <strong data-testid="disk-job-title">{live ? (stopping ? 'Stopping after the item in progress…' : `Deleting… ${pct}%`) : endTitle(view)}</strong>
        {live ? (
          <button type="button" onClick={onCancel} disabled={stopping} data-testid="disk-job-cancel" title="Finishes the item being deleted now, then stops. What was already removed stays removed.">
            {stopping ? 'Stopping…' : 'Cancel'}
          </button>
        ) : (
          <button type="button" onClick={onDismiss} data-testid="disk-job-dismiss">
            Dismiss
          </button>
        )}
      </div>
      {live && (
        <>
          <div className="disk-job-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="Deleting" data-testid="disk-job-bar">
            <span style={{ width: `${pct}%` }} />
          </div>
          <p className="disk-job-counts" data-testid="disk-job-counts">
            {countsLine(view)}
          </p>
          <p className="disk-job-current muted" title={currentLine(view)} data-testid="disk-job-current">
            {currentLine(view)}
          </p>
          {!!still && (
            <p className="disk-job-stalled" data-testid="disk-job-stalled">
              No progress for {clockText(still)}. It may be stuck on this item (a file in use, or a very large folder). You can wait, or press Cancel: what is already removed stays removed.
            </p>
          )}
          <p className="disk-job-time muted" data-testid="disk-job-time">
            {clockText(elapsedMs(view, now))} so far · {etaText(view, now)}
            {view.projects.length > 1 ? ` · project ${Math.min(view.projects.length, view.projects.filter((p) => p.state === 'done' || p.state === 'refused').length + 1)} of ${view.projects.length}` : ''}
          </p>
          {(view.left > 0 || view.failed > 0) && (
            <p className="disk-job-time muted">
              So far {countOf(view.deleted, 'item')} removed
              {view.left ? `, ${view.left.toLocaleString('en-GB')} left as they were` : ''}
              {view.failed ? `, ${view.failed.toLocaleString('en-GB')} could not be deleted` : ''}.
            </p>
          )}
          <p className="disk-job-note muted">It runs in the background: you can leave this tab or switch project, and it keeps going.</p>
        </>
      )}
      {!live && (
        <>
          <p className="disk-job-summary" data-testid="disk-job-summary">
            {summaryLine(view)}
          </p>
          {view.space.length > 0 && <p className="muted disk-job-time">{spaceLine(view)}.</p>}
          <Reasons title="Left as they were, and why" list={view.leftList} total={view.left} testid="disk-job-left" />
          <Reasons title="Could not be deleted" list={view.failedList} total={view.failed} testid="disk-job-failed" />
          <p className="muted disk-job-time">Everything removed is in Settings, Recently removed.</p>
        </>
      )}
    </section>
  )
}
