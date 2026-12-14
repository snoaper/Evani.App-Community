// The short notice a background shred leaves when it finishes (src/main/shred.ts; the Evani Bible's SAFE-50): never a
// window that blocks him. Done: what went, what was kept for now (reference pictures, removed at the next start) and what
// stays. Stopped: why, in plain words, with Try again (carries on from where it stopped, in the background) and Leave
// it, the same two the Shred dialog offers. One card per shred, in the Update ready card's look, placed like the other
// floating notices (noticePlace.ts): below the project's tab bar, inside the project side at any window width.

import { useEffect, useRef, useState } from 'react'
import type { AppState } from '../../../shared/types'
import { SHRED_PARTIAL, doneWords, laterWords, type ShredJobView } from '../../../shared/shred'
import { api, errorText } from '../util'
import { noticePlace, samePlace, type NoticePlace } from '../noticePlace'
import { setShredJobs, useShredJobs } from '../shredJobsStore'
import '../shred.css'

interface Props {
  onChange: (state: AppState) => void
  // Tests and the viewport check draw it with these.
  initialJobs?: ShredJobView[]
}

export default function ShredNotice({ onChange, initialJobs }: Props) {
  const fromStore = useShredJobs()
  const jobs = (initialJobs ?? fromStore).filter((j) => (j.phase === 'done' || j.phase === 'stopped') && !j.seen)
  const [spot, setSpot] = useState<NoticePlace | null>(null)
  // A dialog is open (the Shred question among them): the notice steps aside until it closes, never covering it.
  const [aside, setAside] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState<Record<string, string>>({})
  const self = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!jobs.length) return
    const place = () => {
      const next = noticePlace(self.current)
      setSpot((s) => (s && samePlace(s, next) ? s : next))
      setAside(!!document.querySelector('.modal-backdrop'))
    }
    place()
    const timer = setInterval(place, 500)
    window.addEventListener('resize', place)
    return () => {
      clearInterval(timer)
      window.removeEventListener('resize', place)
    }
  }, [jobs.length])

  if (!jobs.length || aside) return null

  const seen = (id: string) => void api.shredSeen(id).then(setShredJobs, () => {})
  const act = async (j: ShredJobView, what: 'again' | 'leave') => {
    if (busy) return
    setBusy(j.projectId)
    setError((e) => ({ ...e, [j.projectId]: '' }))
    try {
      const r = what === 'again' ? await api.shredAgain(j.projectId) : await api.shredLeave(j.projectId)
      if (r.state) onChange(r.state)
      if (what === 'again' ? !r.started : !r.ok) setError((e) => ({ ...e, [j.projectId]: r.why ?? 'It couldn’t do that.' }))
      else if (what === 'leave') seen(j.projectId)
    } catch (e) {
      setError((x) => ({ ...x, [j.projectId]: errorText(e) }))
    } finally {
      setBusy('')
    }
  }

  return (
    <div ref={self} className="update-notice ready shred-notice" data-notice-stack="" style={spot ?? undefined} role="status" data-test="shred-notice">
      {jobs.map((j) => {
        const r = j.result
        const ok = j.phase === 'done' && !!r?.ok
        const canRetry = !ok && !!r?.partial
        const kept = r?.left ?? []
        return (
          <div key={j.projectId} className="shred-notice-one" data-test={ok ? 'shred-notice-done' : 'shred-notice-stopped'}>
            <div className="shred-notice-text">
              {ok && r ? (
                <span>{doneWords(j.name, r)}</span>
              ) : (
                <>
                  <strong className="shred-notice-name" title={j.name}>
                    Shredding {j.name} stopped.
                  </strong>
                  <span className="shred-notice-why">{r?.why ?? SHRED_PARTIAL.interrupted}</span>
                </>
              )}
              {!!r?.later?.length && <span className="muted small">{laterWords(r.later.length)}</span>}
              {kept.length > 0 && (
                <details className="shred-notice-left">
                  <summary>{ok ? `${kept.length} stay${kept.length === 1 ? 's' : ''}` : 'Still there'}</summary>
                  <ul>
                    {kept.map((l) => (
                      <li key={l.path} title={`${l.path}\n${l.why}`}>
                        <span className="shred-path">{l.path}</span>
                        <span className="shred-why">{l.why}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {canRetry && <span className="muted small">{SHRED_PARTIAL.tryAgain}</span>}
              {error[j.projectId] && <span className="error-text">{error[j.projectId]}</span>}
            </div>
            <div className="shred-notice-buttons">
              {canRetry ? (
                <>
                  <button className="small" disabled={!!busy} onClick={() => void act(j, 'leave')} data-test="shred-notice-leave">
                    Leave it
                  </button>
                  <button className="primary small danger" disabled={!!busy} onClick={() => void act(j, 'again')} data-test="shred-notice-again">
                    Try again
                  </button>
                  <button className="text-button small" title="Close this notice (Try again and Leave it stay on the project’s “Partly shredded” tag)" onClick={() => seen(j.projectId)} data-test="shred-notice-close">
                    ×
                  </button>
                </>
              ) : (
                <button className="primary small" onClick={() => seen(j.projectId)} data-test="shred-notice-ok">
                  OK
                </button>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}
