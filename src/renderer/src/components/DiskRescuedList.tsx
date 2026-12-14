// "Rescued work" in EVANI AI's Disk clean-up, one list per project that has some (src/shared/diskRescued.ts): work a removed working copy alone held,
// kept in the project on hidden refs before the copy went (src/main/copyStrandedCore.ts), so the branch list stays
// clean. Each line: which copy, when that work was last saved, its message, and how to get it back. Read only:
// nothing here moves, restores or removes anything. Shown only when there is something to show; the first time, a
// plain note says what happened (once, remembered on this PC).

import { useEffect, useState } from 'react'
import { RESCUED_FIRST_NOTE, RESCUED_SHOWN, rescuedCountText, type RescuedList } from '../../../shared/diskRescued'
import { api } from '../util'

const TOLD_KEY = 'evani.disk.rescuedTold'
const whenText = (at: number): string => (at ? new Date(at).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'date not known')

const told = (): boolean => {
  try {
    return localStorage.getItem(TOLD_KEY) === '1'
  } catch {
    return true
  }
}

export default function DiskRescuedList({ projectId, name, refresh }: { projectId: string; name?: string; refresh?: unknown }) {
  const [list, setList] = useState<RescuedList | null>(null)
  const [more, setMore] = useState(false)
  const [note, setNote] = useState(false)
  useEffect(() => {
    let on = true
    api
      .diskRescued(projectId)
      .then((l) => {
        if (!on) return
        setList(l)
        if (l.items.length && !told()) setNote(true)
      })
      .catch(() => on && setList({ items: [], rebased: 0 }))
    return () => {
      on = false
    }
  }, [projectId, refresh])

  if (!list || !list.items.length) return null
  const shown = list.items.slice(0, more ? list.items.length : RESCUED_SHOWN)
  const gotIt = () => {
    try {
      localStorage.setItem(TOLD_KEY, '1')
    } catch {
      // Not remembered: shown again next time.
    }
    setNote(false)
  }
  return (
    <section className="disk-rescued" data-testid="disk-rescued">
      <h3 className="disk-rescued-title">
        Rescued work{name ? ` in ${name}` : ''} <span className="disk-rescued-count muted">{rescuedCountText(list.items.length)}</span>
      </h3>
      {note && (
        <div className="disk-rescued-first" role="status" data-testid="disk-rescued-first">
          <p>{RESCUED_FIRST_NOTE}</p>
          <button type="button" onClick={gotIt}>
            Got it
          </button>
        </div>
      )}
      <ul>
        {shown.map((r) => (
          <li key={r.ref} className="disk-rescued-row">
            <div className="disk-rescued-head">
              <span className="disk-rescued-name" title={r.copy}>
                From the copy {r.copy || 'with no name'}
              </span>
              <span className="disk-rescued-when">{whenText(r.at)}</span>
            </div>
            {r.subject && (
              <div className="disk-rescued-line" title={r.subject}>
                {r.subject}
              </div>
            )}
            <div className="disk-rescued-line disk-rescued-how" title={`Kept as ${r.ref}. The command makes a branch of it and changes nothing else.`}>
              To get it back, ask a helper to restore it, or run <code>{r.restore}</code>
            </div>
          </li>
        ))}
      </ul>
      <p className="disk-rescued-foot muted">
        {list.rebased ? `Also kept: ${list.rebased.toLocaleString('en-GB')} older copies of work that was later redone (nothing in them is missing). ` : ''}
        {!more && list.items.length > RESCUED_SHOWN && (
          <button type="button" className="set-more" onClick={() => setMore(true)}>
            Show all {list.items.length.toLocaleString('en-GB')}
          </button>
        )}
      </p>
    </section>
  )
}
