// Settings > Computer & browser > Disk clean-up, "Recently removed": what Disk clean-up removed, newest first, read
// from the list each project keeps in its own `.evani` folder (src/main/diskRemovedCore.ts). Each line says what it
// was, how big, which rule let it go, who made it, when, which moment removed it, and what became of it: kept 2 days in
// the hold when its drive had room ("Held until <date>, then deleted"), else "Deleted for good".
// Read only: nothing here removes or brings back anything.

import { useEffect, useState } from 'react'
import { bytesText } from '../../../shared/diskRetention'
import { REMOVED_SHOWN, REMOVED_SHOWN_MORE, removedFateText, removedHowWords, removedName, type RemovedList } from '../../../shared/diskRemoved'
import { spaceText } from '../../../shared/diskTools'
import { api } from '../util'

const whenText = (at: number): string => new Date(at).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })

export default function DiskRemovedList() {
  const [list, setList] = useState<RemovedList | null>(null)
  const [more, setMore] = useState(false)
  useEffect(() => {
    let on = true
    api
      .diskRemoved(REMOVED_SHOWN_MORE)
      .then((l) => on && setList(l))
      .catch(() => on && setList({ entries: [], total: 0 }))
    return () => {
      on = false
    }
  }, [])

  if (!list) return <p className="disk-removed-none">Reading the list…</p>
  if (!list.entries.length) return <p className="disk-removed-none" data-testid="disk-removed-none">Nothing has been removed yet.</p>
  const shown = list.entries.slice(0, more ? REMOVED_SHOWN_MORE : REMOVED_SHOWN)
  return (
    <div className="disk-removed-list" data-testid="disk-removed-list">
      <ul>
        {shown.map((e) => {
          const maker = e.how === 'tool' ? 'Its tool’s own files' : e.by ? `Made by ${e.by}` : e.job ? `Made by job ${e.job}` : 'Nothing says who made it'
          const jobs = e.jobs?.length ? e.jobs.join(', ') : e.job
          return (
            <li key={`${e.where}|${e.n}`} className="disk-removed-row" data-how={e.how}>
              <div className="disk-removed-head">
                <span className="disk-removed-name" title={e.path}>
                  {removedName(e.what)}
                </span>
                <span className="disk-removed-size">
                  {e.atLeast ? 'at least ' : ''}
                  {bytesText(e.bytes)}
                </span>
              </div>
              <div className="disk-removed-line">
                {whenText(e.at)} · {e.where} · {removedHowWords(e.how)}
                {e.part ? ' · only partly removed' : ''}
              </div>
              <div className="disk-removed-line disk-removed-fate" data-testid="disk-removed-fate" data-held={e.heldUntil ? 'yes' : 'no'}>
                {removedFateText(e, whenText)}
              </div>
              <div className="disk-removed-line disk-removed-rule" title={[e.rule, jobs ? `Job: ${jobs}` : '', e.purpose ? `For: ${e.purpose}` : '', e.note ?? ''].filter(Boolean).join('\n')}>
                {e.rule || 'No rule was written down'} · {maker}
              </div>
              {e.space && (
                <div className="disk-removed-line disk-removed-space" data-testid="disk-removed-space" title="Measured on the drive just before and just after that clean-up. The size above is the estimate from the check.">
                  {spaceText(e.space, bytesText)} · estimated {e.atLeast ? 'at least ' : ''}
                  {bytesText(e.bytes)}
                </div>
              )}
            </li>
          )
        })}
      </ul>
      <p className="disk-removed-foot">
        {list.total > shown.length ? `The newest ${shown.length} of ${list.total}. ` : ''}
        {!more && list.entries.length > REMOVED_SHOWN && (
          <button type="button" className="set-more" onClick={() => setMore(true)}>
            Show more
          </button>
        )}
      </p>
    </div>
  )
}
