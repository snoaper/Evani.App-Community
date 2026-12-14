// Pieces of EVANI AI's Disk clean-up (DiskAllProjectsPanel.tsx, also inline in her chat; a project has no view of its own):
// the line on the weekly clean-up, the groups a check sorts everything into (Remove, Keep, Not made by Evani.App), what
// the last clean-up removed and how much of it is held for 2 days, and the summary of External Project Files (what was
// made for each project outside its folder). The words and rules are in src/shared/diskRetention.ts,
// diskCategories.ts, diskDecide.ts and diskExternal.ts.

import { VERDICTS, groupOf, type DiskGroups, type DiskVerdict } from '../../../shared/diskCategories'
import { allExternal, countOf, externalSize, type DiskProjectRow } from '../../../shared/diskAll'
import { bytesText, removedSummary, type ExternalTotals, type OutsideEntry, type RemovedByItself } from '../../../shared/diskRetention'
import { EXTERNAL_LABEL } from '../../../shared/diskExternal'
import { Tile } from './DiskTiles'

// What both views say under the heading "External Project Files".
export const EXTERNAL_HINT =
  'Made for a project outside its folder: build, temp, render and download folders on another drive, next to the project or in the temp folder. They are sorted like everything else. Evani.App removes something here only when it is in one of its own folders or its record proves it made it; anything else is only listed.'

// The groups the screen shows: an older check's 'review' (from before the two verdicts, 9 Dec 2026) is counted with
// Keep until the next check decides it; it is never a group of its own.
export const SHOWN_VERDICTS = VERDICTS.filter((v) => v.id !== 'review')
export function shownGroups(g: Partial<DiskGroups> | null | undefined): DiskGroups {
  const review = groupOf(g, 'review')
  const needed = groupOf(g, 'needed')
  return { disposable: groupOf(g, 'disposable'), review: { bytes: 0, count: 0 }, needed: { bytes: needed.bytes + review.bytes, count: needed.count + review.count }, unknown: groupOf(g, 'unknown') }
}

// "Remove 38 GB in 1 · Keep 21 GB in 1 · Not made by Evani.App (kept) 11 GB in 3 · Listed only 11 GB in 1"
export function externalLine(x: ExternalTotals): string {
  const g = shownGroups(x.groups)
  const parts = SHOWN_VERDICTS.filter((v) => g[v.id].count).map((v) => `${v.label} ${bytesText(g[v.id].bytes)} in ${g[v.id].count}`)
  if (x.listed.count) parts.push(`Listed only ${bytesText(x.listed.bytes)} in ${x.listed.count}`)
  return parts.join(' · ')
}

const openAutoRemoveSetting = () => window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'computer', setting: 'diskAutoRemove' } }))

// Under the heading: what the two buttons do, and whether the weekly clean-up runs by itself ("Remove what can go by
// itself" in Settings).
export function CleanUpNote({ weekly }: { weekly: boolean }) {
  return (
    <p className="disk-auto-note" role="note" data-testid="disk-auto-note">
      <span className="disk-sub">Clean up now rechecks and removes eligible files immediately. Check only removes nothing.</span>
      <button type="button" className="link" onClick={openAutoRemoveSetting} title="Change automatic cleanup in Settings. Weekly cleanup leaves project screenshots, releases and older versions for you.">
        Automatic cleanup {weekly ? 'on · Weekly' : 'off'}
      </button>
    </p>
  )
}

// The three groups with their sizes: can go, still needed, unknown origin. With `onPick` each card opens its items in
// the list below (a project's list; in All projects, the projects that have them), and a second click shows everything
// again; `picked` is the open one. `kept`: how many of a group's items you marked Keep. `asOf`: the figures are an
// earlier check's that the list no longer holds all of (after a restart): each card says so ("at the last check").
export function GroupTiles({ groups: raw, scanning, picked, onPick, kept, asOf }: { groups: DiskGroups; scanning?: boolean; picked?: DiskVerdict | null; onPick?: (v: DiskVerdict | null) => void; kept?: Partial<Record<DiskVerdict, number>>; asOf?: string }) {
  const groups = shownGroups(raw)
  return (
    <section className="disk-groups" data-testid="disk-groups" aria-label="What the check decided">
      <p className="disk-hint muted">What the check decided{onPick ? ' (click one to see its items)' : ''}:</p>
      <div className="disk-tiles">
        {SHOWN_VERDICTS.map((v) => {
          const count = groups[v.id]?.count ?? 0
          const open = picked === v.id
          return (
            <Tile
              key={v.id}
              label={v.label}
              title={onPick && count ? `${v.hint} ${open ? 'Click to show everything again.' : 'Click to see them in the list.'}` : v.hint}
              className={`group ${v.id}`}
              data={{ group: v.id }}
              scanning={scanning}
              bytes={groups[v.id]?.bytes ?? 0}
              count={count}
              note={(n) => `${countOf(n.count, 'item')} · ${asOf ?? (kept?.[v.id] ? `${kept[v.id]} kept by you` : v.short)}`}
              onClick={onPick && (count || open) ? () => onPick(open ? null : v.id) : undefined}
              pressed={open}
            />
          )
        })}
      </div>
    </section>
  )
}

// When the last clean-up ran, in a few words: "today 14:05", "8 Dec 14:05".
function whenText(at: number, now: number): string {
  const d = new Date(at)
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  if (d.toDateString() === new Date(now).toDateString()) return `today ${time}`
  if (d.toDateString() === new Date(now - 86400000).toDateString()) return `yesterday ${time}`
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`
}

// What the last clean-up did, in one line: what it removed, and how much of that is held for 2 days (removed things are
// moved aside, not deleted, when the drive has room). Underneath, anything it meant to remove that stayed when looked at
// again, each reason with its count and size, adding up (shared/diskRetention.ts removedSummary).
export function LastCleanLine({ removed, now }: { removed: RemovedByItself & { heldBytes?: number }; now: number }) {
  const s = removedSummary(removed)
  const items = (n: number) => `${n.toLocaleString('en-GB')} item${n === 1 ? '' : 's'}`
  const where = removed.projects ? ` in ${removed.projects.toLocaleString('en-GB')} project${removed.projects === 1 ? '' : 's'}` : ''
  const did = removed.count ? `Last clean-up, ${whenText(removed.at, now)}: removed ${bytesText(removed.freed)} (${items(removed.count)}${where}).` : `Last clean-up, ${whenText(removed.at, now)}: nothing needed removing.`
  const held =
    !removed.count
      ? ''
      : removed.heldBytes === undefined
        ? ' Removed things are kept for 2 days when the drive has room, then deleted for good.'
        : removed.heldBytes > 0
          ? ` ${bytesText(removed.heldBytes)} moved to recovery. Estimated space freed now is ${bytesText(Math.max(0, removed.freed - removed.heldBytes))}. Recovery normally lasts 48 hours and can end sooner if the drive is low.`
          : ` Estimated space freed now is ${bytesText(removed.freed)}. Nothing moved to recovery.`
  const left = removed.left ? ` ${bytesText(removed.leftBytes ?? s.reasons.reduce((n, x) => n + x.bytes, 0))} (${items(removed.left)}) stayed when looked at again:` : ''
  const skipped = removed.skippedProjects?.length ? ` Left out: ${removed.skippedProjects.map((p) => `${p.name} (${p.why})`).join('; ')}.` : ''
  return (
    <div className={removed.count ? 'disk-done disk-run-result' : 'disk-note disk-run-result'} role="status" data-testid="disk-removed">
      <p className="disk-run-line" data-testid="disk-run-line">
        {did}
        {held}
        {left}
        {removed.left ? '' : skipped}
      </p>
      {s.reasons.length > 0 && (
        <ul className="disk-run-reasons" data-testid="disk-run-reasons">
          {s.reasons.map((x) => (
            <li key={x.why}>
              <span className="disk-run-why" title={x.why}>
                {x.why}
              </span>
              <span className="disk-run-fig">
                {x.count.toLocaleString('en-GB')} item{x.count === 1 ? '' : 's'} · {bytesText(x.bytes)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// All projects: External Project Files of every project, one line each (the list above has them: group by Location),
// and the temp folder's own-named leftovers where no work folder's list carries them.
export function ExternalSummary({ rows, temp }: { rows: readonly DiskProjectRow[]; temp?: OutsideEntry }) {
  const all = allExternal(rows)
  if (!all && !temp) return null
  const size = all ? externalSize(all) : { bytes: 0, count: 0 }
  const mine = rows.filter((r) => r.external).sort((a, b) => externalSize(b.external!).bytes - externalSize(a.external!).bytes)
  return (
    <details className="disk-section disk-kept disk-external" data-testid="disk-external" open>
      <summary>
        {EXTERNAL_LABEL} ({size.count}){size.bytes ? ` · ${bytesText(size.bytes)}` : ''}
      </summary>
      <p className="disk-hint muted">{EXTERNAL_HINT} They are in the list above (group by Location to see them together).</p>
      {all && (
        <p className="disk-hint" data-testid="disk-external-total">
          {externalLine(all)}
        </p>
      )}
      <ul className="disk-rows">
        {mine.map((r) => (
          <li key={r.projectId} className="disk-row kept">
            <span className="disk-row-gap" aria-hidden="true" />
            <div className="disk-row-main">
              <div className="disk-row-head">
                <span className="disk-row-name" title={r.path}>
                  {r.name}
                </span>
                <span className="disk-row-size">{bytesText(externalSize(r.external!).bytes)}</span>
              </div>
              <div className="disk-row-detail muted">{externalLine(r.external!)}</div>
            </div>
          </li>
        ))}
        {temp && (
          <li className="disk-row kept" data-testid="disk-external-temp">
            <span className="disk-row-gap" aria-hidden="true" />
            <div className="disk-row-main">
              <div className="disk-row-head">
                <span className="disk-row-name" title={temp.path}>
                  System temp folder
                </span>
                <span className="disk-badge">Listed only</span>
                <span className="disk-row-size">{temp.bytes ? `${temp.partial ? 'over ' : ''}${bytesText(temp.bytes)}` : 'Not sized'}</span>
              </div>
              <div className="disk-row-detail muted">
                {countOf(temp.count ?? 0, 'entry', 'entries')} · {temp.how}
              </div>
            </div>
          </li>
        )}
      </ul>
    </details>
  )
}
