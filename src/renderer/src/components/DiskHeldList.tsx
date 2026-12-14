// Settings > Computer & browser > Disk space, "Held for 2 days": what Disk clean-up removed lately and the 2-day hold
// still keeps (src/main/diskHoldCore.ts listHeld), newest first. Each line: its name, where it was, its size and when it
// is deleted for good, with two buttons: Show (opens its folder in the hold) and Put back (moves it back where it was,
// never over anything that is there now). Nothing here deletes anything.

import { useCallback, useEffect, useState } from 'react'
import { bytesText } from '../../../shared/diskRetention'
import { putBackText, removedName, type HeldItem } from '../../../shared/diskRemoved'
import { api } from '../util'

const SHOWN = 8
const whenText = (at: number): string => new Date(at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

export default function DiskHeldList() {
  const [list, setList] = useState<HeldItem[] | null>(null)
  const [more, setMore] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [said, setSaid] = useState<Record<string, string>>({})
  const read = useCallback(() => {
    api
      .diskHeld()
      .then((l) => setList(l))
      .catch(() => setList([]))
  }, [])
  useEffect(read, [read])

  const back = async (h: HeldItem) => {
    setBusy(h.id)
    try {
      const r = await api.diskHeldPutBack(h.id)
      setSaid((s) => ({ ...s, [h.id]: putBackText(r) }))
      if (r.ok) read()
    } catch (e) {
      setSaid((s) => ({ ...s, [h.id]: `Not put back: ${(e as Error).message}` }))
    } finally {
      setBusy(null)
    }
  }
  const show = (h: HeldItem) => void api.diskHeldShow(h.id).catch((e: Error) => setSaid((s) => ({ ...s, [h.id]: e.message })))

  if (!list) return <p className="disk-removed-none">Reading the hold…</p>
  // (What was put back leaves the list; its line says so until the list is read again.)
  const done = Object.entries(said).filter(([id]) => !list.some((h) => h.id === id))
  if (!list.length)
    return (
      <p className="disk-removed-none" data-testid="disk-held-none">
        {done.length ? `${done[done.length - 1][1]}. ` : ''}Nothing is held right now.
      </p>
    )
  const shown = list.slice(0, more ? list.length : SHOWN)
  return (
    <div className="disk-removed-list disk-held-list" data-testid="disk-held-list">
      <ul>
        {shown.map((h) => (
          <li key={h.id} className="disk-removed-row disk-held-row" data-testid="disk-held-row">
            <div className="disk-removed-head">
              <span className="disk-removed-name" title={h.from}>
                {removedName(h.from) || h.name}
              </span>
              <span className="disk-removed-size">{bytesText(h.bytes)}</span>
            </div>
            <div className="disk-removed-line">
              Removed {whenText(h.at)} · deleted for good {whenText(h.until)}
            </div>
            <div className="disk-held-actions">
              <button type="button" className="set-more" onClick={() => show(h)} title="Opens the folder it is held in" data-testid="disk-held-show">
                Show
              </button>
              <button type="button" className="set-more" disabled={busy === h.id} onClick={() => void back(h)} title={`Moves it back to ${h.from}`} data-testid="disk-held-put-back">
                {busy === h.id ? 'Putting back…' : 'Put back'}
              </button>
              {said[h.id] && <span className="disk-held-said muted">{said[h.id]}</span>}
            </div>
          </li>
        ))}
      </ul>
      <p className="disk-removed-foot">
        {done.length ? `${done[done.length - 1][1]}. ` : ''}
        {list.length > shown.length ? `The newest ${shown.length} of ${list.length}. ` : ''}
        {!more && list.length > SHOWN && (
          <button type="button" className="set-more" onClick={() => setMore(true)}>
            Show more
          </button>
        )}
      </p>
    </div>
  )
}
