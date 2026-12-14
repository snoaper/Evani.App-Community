// The Keep and Remove lists of Disk clean-up (see SAFE-52). What every project's last check decided,
// from the report saved with each project's row (shared/diskDecide.ts DecideReport, DiskProjectRow.decided), so it shows
// at once, also after a restart; while a check runs, each project's fresh row as soon as it is sorted.
//
// Two plain lists, "Remove" and "Keep", each grouped by project (its name and total), with that project's groups: what
// they are, a short reason, size, count, "until <date>" for a dated Keep, and up to three examples in a tooltip. Biggest
// first. Side by side when the panel is wide, one under the other below that (a container query, disk.css). Each
// project opens and closes; the three biggest start open. Plain words only: no paths, no buttons that remove anything.
// "Clean up now" in the header removes everything under Remove; "Check only" makes these lists and removes nothing. A
// Remove group the weekly automatic run leaves for the owner's own press says so (DecideGroup.weekly).

import { useMemo } from 'react'
import type { DecideGroup } from '../../../shared/diskDecide'
import type { DiskProjectRow } from '../../../shared/diskAll'
import { bytesText } from '../../../shared/diskRetention'

const OPEN_AT_FIRST = 3

type Side = 'remove' | 'keep'
interface ProjectSide {
  projectId: string
  name: string
  bytes: number
  count: number
  groups: DecideGroup[]
  summaryOnly?: boolean
}

const countOf = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`
const dayText = (ms: number): string => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })

// One side's projects, biggest first, each with its groups biggest first (empty projects left out).
export function sideOf(rows: readonly DiskProjectRow[], side: Side): ProjectSide[] {
  const out: ProjectSide[] = []
  for (const r of rows) {
    const groups = [...(r.decided?.[side] ?? [])].filter((g) => g.count > 0).sort((a, b) => b.bytes - a.bytes || a.kind.localeCompare(b.kind))
    // A prior build combined unverified and listed-only items with Keep.
    // Reconcile old summaries against the same saved counts as the cards.
    if (r.groups?.needed && r.groups.disposable) {
      const count = side === 'keep' ? r.groups.needed.count + (r.groups.review?.count ?? 0) : r.groups.disposable.count
      const bytes = side === 'keep' ? r.groups.needed.bytes + (r.groups.review?.bytes ?? 0) : r.groups.disposable.bytes
      if (groups.reduce((n, g) => n + g.bytes, 0) !== bytes || groups.reduce((n, g) => n + g.count, 0) !== count) {
        if (count) out.push({ projectId: r.projectId, name: r.name, bytes, count, groups: [], summaryOnly: true })
        continue
      }
    }
    if (!groups.length) continue
    out.push({ projectId: r.projectId, name: r.name, bytes: groups.reduce((n, g) => n + g.bytes, 0), count: groups.reduce((n, g) => n + g.count, 0), groups })
  }
  return out.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
}

function GroupLine({ g, now }: { g: DecideGroup; now: number }) {
  const until = g.until && g.until > now ? `until ${dayText(g.until)}` : ''
  const weekly = g.weekly ? `${g.weekly}: only your own Clean up now removes them` : ''
  const tip = [`${g.kind}: ${g.reason}`, until ? `Kept ${until}.` : '', weekly ? `${weekly}.` : '', g.examples.length ? `For example: ${g.examples.join(', ')}${g.count > g.examples.length ? ', …' : ''}` : ''].filter(Boolean).join('\n')
  return (
    <li className="disk-dec-group" title={tip} data-testid="disk-dec-group" data-weekly={g.weekly ? 'skips' : 'takes'}>
      <span className="disk-dec-what">
        <span className="disk-dec-kind">{g.kind}</span>
        <span className="disk-dec-reason muted">{g.reason}</span>
        {weekly && (
          <span className="disk-dec-weekly" data-testid="disk-dec-weekly">
            {weekly}
          </span>
        )}
      </span>
      <span className="disk-dec-figs">
        <b>{bytesText(g.bytes)}</b>
        <span className="muted">{countOf(g.count, 'item')}</span>
        {until && <span className="disk-dec-until">{until}</span>}
      </span>
    </li>
  )
}

function SideList({ side, projects, now }: { side: Side; projects: ProjectSide[]; now: number }) {
  const total = projects.reduce((n, p) => ({ bytes: n.bytes + p.bytes, count: n.count + p.count }), { bytes: 0, count: 0 })
  const title = side === 'remove' ? 'Remove' : 'Keep'
  const pressOnly = side === 'remove' && projects.some((p) => p.groups.some((g) => g.weekly))
  const sub = side === 'remove' ? `Clean up now removes these, with no questions.${pressOnly ? ' The weekly run leaves the ones marked “only your own Clean up now”.' : ''}` : 'These stay. Each says why, and until when if it ends.'
  return (
    <section className={`disk-dec-side ${side}`} data-testid={`disk-dec-${side}`} aria-label={title}>
      <header className="disk-dec-head">
        <h3>
          {title} <span className="disk-dec-total">{total.count ? `${bytesText(total.bytes)} · ${countOf(total.count, 'item')}` : ''}</span>
        </h3>
        <p className="muted">{sub}</p>
      </header>
      {projects.length ? (
        <ul className="disk-dec-projects">
          {projects.map((p, n) => (
            <li key={p.projectId} className="disk-dec-project" data-testid="disk-dec-project">
              <details open={n < OPEN_AT_FIRST}>
                <summary>
                  <span className="disk-dec-name" title={p.name}>
                    {p.name}
                  </span>
                  <span className="disk-dec-ptotal">
                    {bytesText(p.bytes)} <span className="muted">· {countOf(p.count, 'item')}</span>
                  </span>
                </summary>
                {p.summaryOnly && <p className="disk-hint muted">Run Check only for current reasons and dates.</p>}
                <ul className="disk-dec-groups">
                  {p.groups.map((g) => (
                    <GroupLine key={`${g.kind}|${g.reason}|${g.weekly ?? ''}`} g={g} now={now} />
                  ))}
                </ul>
              </details>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted disk-dec-empty">{side === 'remove' ? 'Nothing to remove.' : 'Nothing kept.'}</p>
      )}
    </section>
  )
}

export default function DiskDecisions({ rows, now, running }: { rows: readonly DiskProjectRow[]; now: number; running?: boolean }) {
  // (A project whose folder is gone, or a second name for one counted under another: never in the lists.)
  const counted = useMemo(() => rows.filter((r) => !r.missing && !r.sameAs), [rows])
  const remove = useMemo(() => sideOf(counted, 'remove'), [counted])
  const keep = useMemo(() => sideOf(counted, 'keep'), [counted])
  const missing = rows.filter((r) => r.missing)
  // Rows from a check before the two verdicts: totals only.
  const older = counted.filter((r) => !r.decided)
  const decided = counted.length - older.length
  if (!rows.length) return null
  return (
    <div className="disk-decisions" data-testid="disk-decisions">
      {decided > 0 && (
        <div className="disk-dec-cols">
          <SideList side="remove" projects={remove} now={now} />
          <SideList side="keep" projects={keep} now={now} />
        </div>
      )}
      {older.length > 0 && !running && (
        <p className="disk-note" data-testid="disk-dec-older">
          Check again to see the Keep and Remove lists{decided > 0 ? ` for ${older.map((r) => r.name).join(', ')}` : ''}. Check only removes nothing.
        </p>
      )}
      {missing.length > 0 && (
        <p className="disk-note" data-testid="disk-dec-missing">
          Not found, so skipped: {missing.map((r) => r.name).join(', ')}.
        </p>
      )}
    </div>
  )
}
