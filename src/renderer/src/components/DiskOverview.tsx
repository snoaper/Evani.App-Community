// The first screen needs only the small saved summary. Opening file details
// is the only thing that asks for the full, potentially very large item lists.
import { useMemo } from 'react'
import { deadlineTotal, driveSpaceText, volumeText, type DiskProjectRow, type DiskVolume } from '../../../shared/diskAll'
import { bytesText } from '../../../shared/diskRetention'
import { sideOf } from './DiskDecisions'

function when(t: number, now: number): string {
  if (t <= now) return 'Due for a fresh check'
  return 'Next check from ' + new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

export function DiskDrives({ volumes }: { volumes: DiskVolume[] }) {
  return (
    <div className="disk-capacities" data-testid="disk-drives" aria-label="Space on each drive">
      {volumes.map(v => {
        const measured = !!v.total && v.free != null
        const low = measured && v.free! < (v.reserve ?? 0)
        return (
          <div className="disk-capacity" key={v.id} data-low={low} title={volumeText(v, 'folder')}>
            <span>
              <strong>{v.label}</strong>,{' '}
              {measured ? <><b>{driveSpaceText(v.free!)} free</b> of {driveSpaceText(v.total!)}</> : 'Space unknown'}
              {low && <strong className="disk-low">Low space</strong>}
            </span>
            {measured && <meter aria-label={v.label + ' space used'} max={v.total} value={v.total! - v.free!} />}
          </div>
        )
      })}
    </div>
  )
}

export function DiskSummary({ rows, ready, scanned, now, pending }: {
  rows: DiskProjectRow[]; ready: number; scanned: number; now: number; pending?: boolean
}) {
  const timers = deadlineTotal(rows)
  return (
    <dl className="disk-totals" data-testid="disk-summary" aria-busy={!!pending}>
      <div>
        <dt>Ready to remove</dt>
        <dd>{pending ? '…' : bytesText(ready)}</dd>
      </div>
      <div title="These files will be checked again when their dates pass. Anything still in use stays.">
        <dt>On a timer</dt>
        <dd>{pending ? '…' : timers ? bytesText(timers.bytes) : '—'}</dd>
        {!pending && !timers && <small>Run Check only</small>}
        {!pending && timers?.next && <small>{when(timers.next, now)}</small>}
      </div>
      <div title="All scanned files, including project files that stay">
        <dt>Scanned</dt>
        <dd>{pending ? '…' : bytesText(scanned)}</dd>
      </div>
    </dl>
  )
}

function ProjectSpace({ row, now }: { row: DiskProjectRow; now: number }) {
  const remove = sideOf([row], 'remove')[0]
  const keep = sideOf([row], 'keep')[0]
  const other = Math.max(0, row.bytes - (remove?.bytes ?? 0) - (keep?.bytes ?? 0))
  const timers = row.deadlines
  return (
    <details className="disk-space-row" data-testid="disk-space-project">
      <summary>
        <span title={row.name}>{row.name}</span>
        <b>{bytesText(row.reclaimBytes)}</b>
        <span>{bytesText(row.bytes)}</span>
      </summary>
      <div className="disk-space-body">
        {row.partial && <p>Some files could not be read. They stay.</p>}
        {timers?.next && <p>{bytesText(timers.bytes)} on a timer. {when(timers.next, now)}.</p>}
        {[remove, keep].map((p, index) => p && (
          <div key={index}>
            <strong>{index ? 'Keep' : 'Remove'} · {bytesText(p.bytes)}</strong>
            {p.summaryOnly && <p>Run Check only to refresh the reasons.</p>}
            {p.groups.map((g, n) => (
              <div className="disk-space-reason" key={n} title={g.examples.join(', ')}>
                <span>{g.kind} · {g.reason}{g.until && g.until > now ? ' · ' + when(g.until, now) : ''}{g.weekly ? ' · Manual cleanup only' : ''}</span>
                <span>{bytesText(g.bytes)}</span>
              </div>
            ))}
          </div>
        ))}
        {other > 0 && <p>Other project data, including any files Evani can only list, takes {bytesText(other)}. It stays.</p>}
        {!keep && !remove && !other && <p>No cleanup items in this project.</p>}
      </div>
    </details>
  )
}

export function DiskProjectSummary({ rows, now }: { rows: DiskProjectRow[]; now: number }) {
  const sorted = useMemo(() => rows.filter(r => !r.sameAs && !r.missing).sort((a, b) =>
    b.reclaimBytes - a.reclaimBytes || b.bytes - a.bytes || a.name.localeCompare(b.name)), [rows])
  if (!sorted.length) return null
  return (
    <section className="disk-space" data-testid="disk-space" aria-label="Projects by removable size">
      <div className="disk-space-head"><span>Project</span><span>Remove</span><span>Total size</span></div>
      {sorted.slice(0, 5).map(row => <ProjectSpace key={row.projectId} row={row} now={now} />)}
      {sorted.length > 5 && (
        <details className="disk-more-projects">
          <summary>More projects ({sorted.length - 5})</summary>
          {sorted.slice(5).map(row => <ProjectSpace key={row.projectId} row={row} now={now} />)}
        </details>
      )}
    </section>
  )
}
