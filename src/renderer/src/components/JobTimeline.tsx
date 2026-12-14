// A job's timeline on its Threads row (Stage 5 S6, docs/refactor/stage5-job-core.md 2.1 and 10.4): every event of the
// one job record in plain words, oldest first: started, the plan and each change with its reason, waits and what they
// wait for, decisions, pick-ups, endings and outward actions. Read from the main process (jobs:timeline, jobPlans.ts),
// asked again with every live update the row gets, so a change shows within one update. Behind jobs.plans: off and
// shadow the main process gives no lines, and nothing is drawn. Words: src/shared/jobPlans.ts.
//
// Laid out by its own width (jobTimeline.css @container): time, a mark for the kind, who and the sentence on one line;
// a narrow row puts who above the sentence. Long text ends in "…" with the whole of it in the tooltip.

import { useEffect, useRef, useState } from 'react'
import { api } from '../util'
import { usePhoneJobsMode } from '../phoneJobs'
import { LINE_KIND_WORDS, lineTime, type TimelineAnswer, type TimelineLine, type TimelineRef } from '../../../shared/jobPlans'
import '../jobTimeline.css'

// Which rows' timelines are open, kept across re-mounts (a row moving section) for this window's life.
const opened = new Set<string>()

// Whether the switch is on: one quiet look per project (no row, no file read), refreshed with the tab's updates.
// An answer is kept even when another update arrives meanwhile (a throttled update starts no new look, so it must not
// throw the last one away); only another project's, or one from before the phone's switch reached it, is ignored.
// Stage 5 S7: the phone page looks again the moment the PC's switch reaches it (its hello), not only on the next update.
export function usePlansOn(projectId: string, tick: unknown): boolean {
  const [on, setOn] = useState(false)
  const last = useRef({ at: 0, key: '' })
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const phoneMode = usePhoneJobsMode()
  useEffect(() => {
    const now = Date.now()
    const key = `${projectId}|${phoneMode}`
    if (last.current.key === key && now - last.current.at < 2_000) return
    last.current = { at: now, key }
    api.jobsTimeline?.(projectId, {}).then((a) => { if (mounted.current && last.current.key === key) setOn(a?.mode === 'on') }).catch(() => {})
  }, [projectId, tick, phoneMode])
  return on
}

function Line({ l, now }: { l: TimelineLine; now: number }) {
  const t = lineTime(l.at, now)
  const text = l.task ? `${l.task} · ${l.text}` : l.text
  return (
    <li className={`jt-line jt-${l.kind}${l.earlier ? ' jt-earlier' : ''}`} data-kind={l.kind} data-test="job-timeline-line">
      <time className="jt-time" dateTime={new Date(l.at).toISOString()} title={t.full}>{t.short}</time>
      <span className="jt-mark" title={LINE_KIND_WORDS[l.kind]} aria-label={LINE_KIND_WORDS[l.kind]} />
      <span className="jt-who" title={l.whoTip ?? l.who}>{l.who}</span>
      <span className="jt-text" title={l.earlier ? `${text}\n(from the records kept before the job record)` : text}>{text}</span>
      {l.why && <span className="jt-why" title={`Why: ${l.why}`} data-test="job-timeline-why">Why: {l.why}</span>}
    </li>
  )
}

export default function JobTimeline({ projectId, rowId, target, live }: { projectId: string; rowId: string; target: TimelineRef; live: string | number }) {
  const key = `${projectId}\u0000${rowId}`
  const [open, setOpen] = useState(() => opened.has(key))
  const [all, setAll] = useState(false)
  const [data, setData] = useState<TimelineAnswer | null>(null)
  const list = useRef<HTMLOListElement>(null)
  const stuckToEnd = useRef(true)
  const ref = JSON.stringify(target)
  useEffect(() => {
    if (!open) return
    let current = true
    api.jobsTimeline?.(projectId, target, all)
      .then((a) => {
        if (!current) return
        // Only a real change redraws (the same seq is the same timeline).
        setData((prev) => (prev && a && prev.seq === a.seq && prev.jobId === a.jobId && prev.lines.length === a.lines.length ? prev : a))
      })
      .catch(() => {})
    return () => { current = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, all, projectId, ref, live])
  // Opened, or a new line arrived while it showed the newest: keep the newest in view.
  useEffect(() => {
    const el = list.current
    if (el && stuckToEnd.current) el.scrollTop = el.scrollHeight
  }, [data?.seq, open])
  if (data && data.mode !== 'on') return null
  const total = data?.total ?? 0
  const lines = data?.lines ?? []
  const now = Date.now()
  const toggle = () => {
    setOpen((o) => {
      if (o) opened.delete(key)
      else opened.add(key)
      return !o
    })
  }
  return (
    <div className={`job-timeline${open ? ' open' : ''}`} data-test="job-timeline" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <button className="text-button job-timeline-toggle" aria-expanded={open} data-test="job-timeline-toggle"
        title={open ? 'Hide this job’s timeline' : 'Show everything that happened on this job, with every plan change and its reason'}
        onClick={toggle}>
        <span className="chevron" aria-hidden>{open ? '▾' : '▸'}</span>
        <span className="job-timeline-label">Timeline{data?.no ? ` · ${data.no}` : ''}</span>
        {open && total > 0 && <span className="job-timeline-count">{total} event{total === 1 ? '' : 's'}</span>}
      </button>
      {open && (
        <div className="job-timeline-body">
          {!data && <p className="job-timeline-empty">Loading…</p>}
          {data && !data.jobId && <p className="job-timeline-empty">This job has no record yet: its timeline starts with its next step.</p>}
          {data && total > lines.length && !all && (
            <button className="text-button job-timeline-earlier" data-test="job-timeline-earlier" onClick={() => setAll(true)}>Show {total - lines.length} earlier</button>
          )}
          {lines.length > 0 && (
            <ol className="job-timeline-list" ref={list} aria-label={`Timeline of ${data?.no ?? 'this job'}`}
              onScroll={(e) => { const el = e.currentTarget; stuckToEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24 }}>
              {lines.map((l) => <Line key={l.seq} l={l} now={now} />)}
            </ol>
          )}
        </div>
      )}
    </div>
  )
}

