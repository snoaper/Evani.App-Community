// The Viewer's Progress section: the screenshots helpers save at milestones while they build
// something visible (src/shared/progressShots.ts), one group per task, newest first, each picture
// with a short caption and its time. A picture opens large inside the panel (←/→ within its task,
// Esc or × to close). Read-only: nothing here changes or removes a file.

import { useEffect, useState } from 'react'
import { PROGRESS_KEEP_DAYS, PROGRESS_KEEP_PER_TASK, type ProgressGroup, type ProgressShot } from '../../../shared/progressShots'
import { ago } from './format'
import { fileUrl } from './urls'

interface Props {
  groups: ProgressGroup[]
  base: string
  projectId: string
}

const when = (at: number) => new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

export default function ProgressView({ groups, base, projectId }: Props) {
  const [open, setOpen] = useState<{ group: string; path: string } | null>(null)
  const group = open ? groups.find((g) => g.id === open.group) : undefined
  const at = group && open ? group.shots.findIndex((s) => s.path === open.path) : -1
  const shot: ProgressShot | undefined = group && at >= 0 ? group.shots[at] : undefined

  useEffect(() => {
    if (!shot || !group) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(null)
      // Newest first: → goes to the older picture, ← to the newer one.
      else if (e.key === 'ArrowRight' && at < group.shots.length - 1) setOpen({ group: group.id, path: group.shots[at + 1].path })
      else if (e.key === 'ArrowLeft' && at > 0) setOpen({ group: group.id, path: group.shots[at - 1].path })
      else return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [shot, group, at])

  if (!groups.length) {
    return (
      <div className="start-screen progress-empty">
        <h2>No progress screenshots yet</h2>
        <p className="muted">
          While helpers build something you can see (screens, pages, games, scenes), they save a few screenshots here at milestones: the first working version, after big changes and the finished
          result. Each task keeps its newest {PROGRESS_KEEP_PER_TASK}, for {PROGRESS_KEEP_DAYS} days after the last one.
        </p>
      </div>
    )
  }

  if (shot && group) {
    return (
      <div className="progress-large" data-test="progress-large">
        <div className="progress-large-top">
          <button className="seg" data-test="progress-back" onClick={() => setOpen(null)} title="Back to all progress (Esc)">
            ← All progress
          </button>
          <span className="progress-large-title ellipsis" title={`${group.title}: ${shot.caption}`}>
            <b>{group.title}</b> · {shot.caption}
          </span>
          <span className="muted small progress-when" title={when(shot.at)}>
            {at + 1} of {group.shots.length} · {ago(shot.at)}
          </span>
          <button className="seg" disabled={at <= 0} onClick={() => setOpen({ group: group.id, path: group.shots[at - 1].path })} title="Newer (←)">
            ‹
          </button>
          <button className="seg" disabled={at >= group.shots.length - 1} onClick={() => setOpen({ group: group.id, path: group.shots[at + 1].path })} title="Older (→)">
            ›
          </button>
        </div>
        <div className="progress-large-img">
          <img src={fileUrl(base, projectId, shot.path)} alt={shot.caption} />
        </div>
      </div>
    )
  }

  return (
    <div className="progress-list" data-test="progress-list">
      {groups.map((g) => (
        <section key={g.id} className="progress-group" data-test="progress-group">
          <div className="progress-head">
            <span className="progress-title ellipsis" title={g.title}>
              {g.title}
            </span>
            <span className="muted small progress-meta" title={`Last picture ${when(g.newest)}`}>
              {g.count === 1 ? '1 picture' : `${g.count > g.shots.length ? `newest ${g.shots.length} of ${g.count}` : `${g.count} pictures`}`} · {ago(g.newest)}
            </span>
          </div>
          <div className="progress-grid">
            {g.shots.map((s) => (
              <button key={s.path} className="progress-card" onClick={() => setOpen({ group: g.id, path: s.path })} title={`${s.caption}\n${when(s.at)}`}>
                <span className="progress-thumb">
                  <img src={fileUrl(base, projectId, s.path)} alt={s.caption} loading="lazy" draggable={false} />
                </span>
                <span className="progress-caption ellipsis">{s.caption}</span>
                <span className="progress-time muted small ellipsis">{when(s.at)}</span>
              </button>
            ))}
          </div>
        </section>
      ))}
      <p className="muted small progress-foot">
        Saved by helpers while they build. Each task keeps its newest {PROGRESS_KEEP_PER_TASK}, for {PROGRESS_KEEP_DAYS} days after the last one.
      </p>
    </div>
  )
}
