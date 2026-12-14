// "Where time goes" (src/shared/timeSplit.ts, src/main/timeSplit.ts): the line on each thread, one
// job's timeline (a waterfall of its model requests, steps and waits) and the 7/30-day page (the
// Costs tab; every project in EVANI AI's view). Plain words; the part colours are the validated
// categorical palette in timeSplit.css (light, dark and Sticker Shop), always with a text label.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  addSplits,
  aiPieces,
  cacheRate,
  durationText,
  PART_NAMES,
  PARTS,
  plainToolName,
  shares,
  splitForShow,
  splitJob,
  threadLine,
  toolRows,
  waitedOf,
  waitName,
  type JobRecord,
  type PartKey,
  type PartTimes,
  type Span,
  type Split,
  type TimeReport
} from '../../../shared/timeSplit'
import { UNTIMED_TEXT } from '../../../shared/engineTiming'
import { api, errorText } from '../util'
import '../timeSplit.css'

const sentenceCase = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

const PART_TITLE: Record<PartKey, string> = {
  model: 'AI working',
  tools: 'Tools',
  you: 'Waiting on you',
  app: 'Waiting in Evani.App',
  workers: 'Workers',
  other: 'Other'
}
const PART_HELP: Record<PartKey, string> = {
  model: 'Uses AI allowance: the AI (Claude or Codex) reading and writing, from each request to its last word.',
  tools: 'No AI used: steps running (reading files, commands, builds, tests, web lookups).',
  you: 'No AI used: permission cards, questions and key cards waiting for your answer.',
  app: 'No AI used: starting up, paused jobs, QQloop reviews, the test-device queue.',
  workers: 'No AI used while waiting: the orchestrator waiting for a worker it started (the worker’s own AI time shows in the worker’s own job).',
  other: 'No AI used: everything in between: hooks, tidying the conversation, retries after an error.'
}
// "Other" split in two for showing: the long quiet stretches (waiting) and the rest (overhead).
type RowKey = PartKey | 'waiting'
const WAITING_TITLE = 'Waiting'
const WAITING_HELP = 'No AI used: quiet stretches of a minute or more with nothing running, such as waiting for a step left running in the background or for a message. The bars stay empty there.'
const rowTitle = (k: RowKey) => (k === 'waiting' ? WAITING_TITLE : PART_TITLE[k])
const rowHelp = (k: RowKey) => (k === 'waiting' ? WAITING_HELP : PART_HELP[k])
const rowMs = (split: PartTimes, k: RowKey) => (k === 'waiting' ? waitedOf(split) : k === 'other' ? split.other - waitedOf(split) : split[k])
const ROWS: RowKey[] = PARTS.flatMap((k): RowKey[] => (k === 'other' ? ['waiting', 'other'] : [k]))
const AI_NOTE = 'Only AI working uses your Claude or Codex allowance. Steps, waiting and checks don’t.'
const UNTIMED_HELP = 'This AI doesn’t report when it is thinking or running a step, so this time isn’t split into the parts above.'
const UNTIMED_TITLE = UNTIMED_TEXT.charAt(0).toUpperCase() + UNTIMED_TEXT.slice(1)
const NO_AI_PARTS = PARTS.filter((k) => k !== 'model')
const NO_AI_ROWS: RowKey[] = NO_AI_PARTS.flatMap((k): RowKey[] => (k === 'other' ? ['waiting', 'other'] : [k]))
const SPAN_PART: Record<Span['p'], PartKey | 'gap'> = { model: 'model', tool: 'tools', you: 'you', app: 'app', worker: 'workers', other: 'other', gap: 'gap' }

// A QQloop review is a wait for the orchestrator; the reviewer's own AI time is its own job.
const withAiNote = (label: string): string => (/QQloop review/.test(label) ? `${label} (its AI time is counted in its own job)` : label)
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const pct = (ms: number, total: number) => (total > 0 ? Math.round((ms / total) * 100) : 0)
const clock = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
const dayText = (t: number) => new Date(t).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })

// "claude-opus-5-5" -> "Opus 5.5"; "claude-haiku-4-5-20251001" -> "Haiku 4.5".
export function modelName(id: string | undefined): string {
  if (!id || id === 'unknown') return 'Unknown model'
  const m = /claude-([a-z]+)-(\d+)(?:-(\d+))?/.exec(id)
  if (!m) return id
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] && m[3].length <= 2 ? `.${m[3]}` : ''}`
}

// ---- The line on each thread ----

// Each run's split in a project, kept fresh while shown.
export function useTimeSplits(projectId: string): Record<string, Split> {
  const [splits, setSplits] = useState<Record<string, Split>>({})
  useEffect(() => {
    let alive = true
    const load = () =>
      api
        .getTimeSplits(projectId)
        .then((s) => alive && setSplits(s ?? {}))
        .catch(() => {})
    load()
    const off = api.onTimeSplit((id) => id === projectId && load())
    // A running job's time grows with no event: look again now and then.
    const timer = setInterval(load, 15_000)
    return () => {
      alive = false
      off()
      clearInterval(timer)
    }
  }, [projectId])
  return splits
}

// A thin bar of the parts, each with its share; text labels go next to it.
function PartsBar({ split, height = 6 }: { split: PartTimes; height?: number }) {
  const total = PARTS.reduce((a, k) => a + split[k], 0)
  if (total <= 0) return null
  return (
    <span className="ts-bar" style={{ height }} aria-hidden="true">
      {ROWS.filter((k) => rowMs(split, k) > 0).map((k) => (
        <span key={k} className={`ts-seg ts-${k}`} style={{ flexGrow: rowMs(split, k) }} title={`${rowTitle(k)}: ${durationText(rowMs(split, k))}`} />
      ))}
    </span>
  )
}

// Which timeline is open lives here, not in the thread row: the Threads list rebuilds rows as a
// worker runs (it moves between groups, its segments change), and that must never close the pop-up.
interface OpenTimeline {
  projectId: string
  runIds: string[]
  title: string
}
let openTimeline: OpenTimeline | null = null
const openListeners = new Set<() => void>()
export function setOpenTimeline(t: OpenTimeline | null): void {
  openTimeline = t
  for (const l of [...openListeners]) l()
}
const subscribeOpen = (l: () => void) => {
  openListeners.add(l)
  return () => void openListeners.delete(l)
}

// Rendered once, from a stable place (ThreadsPanel's root): shows the open timeline of its project.
export function TimelineHost({ projectId }: { projectId: string }) {
  const t = useSyncExternalStore(subscribeOpen, () => openTimeline)
  if (!t || t.projectId !== projectId) return null
  return createPortal(<JobTimeline projectId={t.projectId} runIds={t.runIds} title={t.title} onClose={() => setOpenTimeline(null)} />, document.body)
}

export function TimeSplitLine({ projectId, runIds, splits, title }: { projectId: string; runIds: string[]; splits: Record<string, Split>; title: string }) {
  const split = useMemo(() => addSplits(runIds.map((id) => splits[id]).filter((s): s is Split => !!s)), [runIds.join('|'), splits])
  const line = threadLine(split)
  if (!line) return null
  return (
    <>
      <button
        className="text-button ts-line"
        data-test="time-split-line"
        title="Where this job's time went. Click for its timeline."
        onClick={(e) => {
          e.stopPropagation()
          setOpenTimeline({ projectId, runIds: [...runIds], title })
        }}
      >
        <PartsBar split={split} height={5} />
        <span className="ts-line-text">{line}</span>
      </button>
    </>
  )
}

// ---- One job's timeline ----

interface Hover {
  x: number
  y: number
  text: string
}

// The tip next to the pointer, kept inside the window: to the left of it or above it when there's no room.
const TIP_W = 380
const TIP_H = 70
function tipPlace(h: Hover): React.CSSProperties {
  const w = window.innerWidth
  const ht = window.innerHeight
  return {
    ...(h.x + 12 + TIP_W > w ? { right: Math.max(4, w - h.x + 12) } : { left: h.x + 12 }),
    ...(h.y + 12 + TIP_H > ht ? { bottom: Math.max(4, ht - h.y + 12) } : { top: h.y + 12 })
  }
}

function Legend({ split }: { split: PartTimes }) {
  const total = split.total
  // Whole percentages that add up to 100 across the rows (and so across the groups).
  const keys: RowKey[] = ['model', ...NO_AI_ROWS]
  const share = shares([...keys.map((k) => rowMs(split, k)), split.untimed ?? 0], total)
  const pctOf = (k: RowKey) => share[keys.indexOf(k)]
  const row = (k: RowKey) => (
    <tr key={k} className="ts-indent" title={rowHelp(k)} data-test={`ts-row-${k}`}>
      <td>
        <span className={`ts-swatch ts-${k}`} />
        {rowTitle(k)}
      </td>
      <td className="ts-num">{durationText(rowMs(split, k))}</td>
      <td className="ts-num muted">{pctOf(k)}%</td>
    </tr>
  )
  const noAi = NO_AI_PARTS.reduce((a, k) => a + split[k], 0)
  const noAiPct = NO_AI_ROWS.reduce((a, k) => a + pctOf(k), 0)
  return (
    <div>
      <table className="ts-legend">
        <tbody>
          <tr className="ts-group ts-group-ai" data-test="ts-group-ai">
            <td>Uses AI allowance</td>
            <td className="ts-num">{durationText(split.model)}</td>
            <td className="ts-num">{pctOf('model')}%</td>
          </tr>
          {split.model > 0 && row('model')}
          <tr className="ts-group ts-group-no" data-test="ts-group-no">
            <td>No AI used</td>
            <td className="ts-num">{durationText(noAi)}</td>
            <td className="ts-num">{noAiPct}%</td>
          </tr>
          {NO_AI_ROWS.filter((k) => rowMs(split, k) > 0).map(row)}
          {(split.untimed ?? 0) > 0 && (
            <tr className="ts-group" data-test="ts-group-untimed" title={UNTIMED_HELP}>
              <td>{UNTIMED_TITLE}</td>
              <td className="ts-num">{durationText(split.untimed ?? 0)}</td>
              <td className="ts-num">{share[keys.length]}%</td>
            </tr>
          )}
        </tbody>
      </table>
      <p className="muted ts-ai-note">{AI_NOTE}</p>
    </div>
  )
}

function jobTitle(j: JobRecord): string {
  if (j.kind === 'orchestrator') return 'Chat turn'
  if (j.kind === 'reviewer') return 'QQloop review'
  if (j.kind === 'helper') return j.worker ?? 'Helper'
  return 'Worker'
}

// The part of one step's time the split counts as tools (a wait or worker over it counts as that).
function countedAsTools(job: JobRecord, s: Span, end: number): number {
  const e = Math.min(s.e ?? end, end)
  if (e <= s.s) return 0
  const higher = job.spans.filter((o) => o.p === 'gap' || o.p === 'you' || o.p === 'app' || o.p === 'worker')
  return splitJob({ start: s.s, end: e, spans: [{ p: 'tool', s: s.s, e }, ...higher] }, e).tools
}

// "1 chat turn · 1 worker · 1 review · 1 helper", leaving out kinds with none.
function kindsText(by: TimeReport['byKind']): string {
  const names: [keyof TimeReport['byKind'], string][] = [
    ['orchestrator', 'chat turn'],
    ['worker', 'worker'],
    ['reviewer', 'review'],
    ['helper', 'helper']
  ]
  return names
    .filter(([k]) => by[k].jobs > 0)
    .map(([k, n]) => plural(by[k].jobs, n))
    .join(' · ')
}

function Waterfall({ job, now, onHover }: { job: JobRecord; now: number; onHover: (h: Hover | null) => void }) {
  const end = job.end ?? now
  const span = Math.max(1, end - job.start)
  const lanes = (['model', 'tools', 'you', 'app', 'workers', 'other'] as PartKey[]).filter((k) => job.spans.some((s) => SPAN_PART[s.p] === k))
  const gaps = job.spans.filter((s) => s.p === 'gap')
  // The AI lane draws what the figures count as AI working (aiPieces): not the moments a step or wait
  // it overlapped counts as, so the bars add up to the AI working total.
  const pieces = aiPieces(job, now)
  const aiCounted = new Map<number, number>()
  for (const p of pieces) aiCounted.set(p.i, (aiCounted.get(p.i) ?? 0) + p.e - p.s)
  const at = (t: number) => `${(Math.min(Math.max(t - job.start, 0), span) / span) * 100}%`
  const width = (s: Span) => `${(Math.max(0, Math.min(s.e ?? end, end) - Math.max(s.s, job.start)) / span) * 100}%`
  const textOf = (s: Span, k: PartKey) => {
    const took = Math.max(0, (s.e ?? end) - s.s)
    const what = k === 'model' ? 'AI request' : k === 'tools' ? sentenceCase(plainToolName(s.l || 'Step')) : withAiNote(waitName(s.l || PART_TITLE[k]))
    const extra = [s.bg ? 'sent to the background' : '', s.na ? 'ended with no answer' : '', s.e === undefined ? 'still going' : ''].filter(Boolean).join(', ')
    // A step that overlapped a wait counts that stretch as the wait: say so, so the bar and the figures agree.
    const counted = k === 'tools' ? countedAsTools(job, s, end) : k === 'model' ? aiCounted.get(job.spans.indexOf(s)) ?? 0 : took
    const note =
      took - counted < 1000 ? '' : k === 'tools' ? `; ${durationText(counted)} of it counted as tools, the rest as waiting it overlapped` : k === 'model' ? `; ${durationText(counted)} of it counted as AI working, the rest as the steps or waiting it overlapped` : ''
    return `${PART_TITLE[k]} · ${what}: ${durationText(took)} at ${clock(s.s)}${extra ? ` (${extra})` : ''}${note}`
  }
  const show = (e: React.MouseEvent, s: Span, k: PartKey) => onHover({ x: e.clientX, y: e.clientY, text: textOf(s, k) })
  // Reached with the keyboard: the same tip, under the mark.
  const focus = (e: React.FocusEvent<HTMLElement>, s: Span, k: PartKey) => {
    const r = e.currentTarget.getBoundingClientRect()
    onHover({ x: r.left, y: r.bottom, text: textOf(s, k) })
  }
  return (
    <div className="ts-fall" role="group" aria-label={`Timeline of this job: ${threadLine(splitForShow(job, now))}`}>
      {lanes.map((k) => (
        <div key={k} className="ts-lane">
          <span className="ts-lane-name">{PART_TITLE[k]}</span>
          <span className="ts-lane-track">
            {gaps.map((g, i) => (
              <span key={`g${i}`} className="ts-gap" style={{ left: at(g.s), width: width(g) }} title="Evani.App was closed: not counted" />
            ))}
            {(k === 'model'
              ? pieces.map((p, n) => ({ s: job.spans[p.i], from: p.s, to: p.e, first: n === 0 || pieces[n - 1].i !== p.i }))
              : job.spans.filter((s) => SPAN_PART[s.p] === k).map((s) => ({ s, from: s.s, to: s.e ?? end, first: true }))
            ).map(({ s, from, to, first }, i) => (
                <span
                  key={i}
                  className={`ts-mark ts-${k}${s.na ? ' ts-noanswer' : ''}${s.bg ? ' ts-bg' : ''}`}
                  style={{ left: at(from), width: width({ ...s, s: from, e: to }) }}
                  tabIndex={first ? 0 : -1}
                  role="img"
                  aria-label={textOf(s, k)}
                  onMouseMove={(e) => show(e, s, k)}
                  onMouseLeave={() => onHover(null)}
                  onFocus={(e) => focus(e, s, k)}
                  onBlur={() => onHover(null)}
                />
              ))}
          </span>
        </div>
      ))}
      {job.untimed && <p className="muted ts-untimed">{UNTIMED_TITLE}.</p>}
      <div className="ts-axis">
        <span>{clock(job.start)}</span>
        <span>{job.end ? clock(job.end) : 'now'}</span>
      </div>
    </div>
  )
}

export function JobTimeline({ projectId, runIds, title, onClose }: { projectId: string; runIds: string[]; title: string; onClose: () => void }) {
  const [jobs, setJobs] = useState<JobRecord[] | null>(null)
  const [error, setError] = useState('')
  const [hover, setHover] = useState<Hover | null>(null)
  const now = Date.now()
  const [, tick] = useState(0)
  const running = !jobs || jobs.some((j) => !j.end)
  useEffect(() => {
    let alive = true
    const load = () =>
      api
        .getTimeJobs(projectId, runIds)
        .then((j) => alive && setJobs(j))
        .catch((e) => alive && setError(errorText(e)))
    load()
    // A job still running grows with no event: look again about once a second while this is open.
    const timer = running ? setInterval(load, 1000) : undefined
    return () => {
      alive = false
      if (timer) clearInterval(timer)
    }
  }, [projectId, runIds.join('|'), running])
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [running])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const splitOf = (j: JobRecord) => splitForShow(j, now)
  const all = addSplits((jobs ?? []).map(splitOf))
  const usage = (jobs ?? []).reduce((a, j) => ({ input: a.input + j.usage.input, cacheRead: a.cacheRead + j.usage.cacheRead, cacheWrite: a.cacheWrite + j.usage.cacheWrite }), { input: 0, cacheRead: 0, cacheWrite: 0 })
  const rate = cacheRate(usage)
  const ttft = (jobs ?? []).flatMap((j) => j.ttft)
  const avgTtft = ttft.length ? ttft.reduce((a, b) => a + b, 0) / ttft.length : 0
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        e.stopPropagation()
        onClose()
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="modal ts-modal" role="dialog" aria-modal="true" aria-label="Where the time went" data-test="time-split-timeline" onMouseDown={(e) => e.stopPropagation()}>
        <header className="ts-modal-head">
          <div>
            <h2>Where the time went</h2>
            <p className="muted ts-modal-sub">{title}</p>
          </div>
          <button className="icon-button" title="Close" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </header>
        {error && <p className="ts-error">{error}</p>}
        {!jobs && !error && <p className="muted">Reading the timeline…</p>}
        {jobs && !jobs.length && <p className="muted">Nothing recorded for this job yet. Times are kept from when “Where time goes” is on.</p>}
        {jobs && jobs.length > 0 && (
          <>
            <p className="ts-summary">
              <strong>{threadLine(all) || durationText(all.total)}</strong>
            </p>
            <div className="ts-modal-two">
              <Legend split={all} />
              <ul className="ts-facts">
                {rate !== null && (
                  <li title="How much of what was sent to the model came from the prompt cache. Higher is faster and cheaper.">
                    Cache hits: <strong>{Math.round(rate * 100)}%</strong>
                  </li>
                )}
                {ttft.length > 0 && (
                  <li title="From sending a request to the model's first word, on average.">
                    First word after <strong>{(avgTtft / 1000).toFixed(1)} s</strong> on average ({ttft.length} requests)
                  </li>
                )}
                {/* Each plain name once; past three, the rest in one row, so the rows add up to Tools. */}
                {toolRows(all.byTool, 3)
                  .filter((t) => t.ms >= 1000)
                  .map((t) => (
                    <li key={t.name} data-test="ts-tool-row">
                      {sentenceCase(t.name)}: {durationText(t.ms)} over {t.n} {t.n === 1 ? 'step' : 'steps'}
                    </li>
                  ))}
              </ul>
            </div>
            {jobs.map((j) => (
              <section key={j.id} className="ts-job">
                <h3>
                  {jobTitle(j)}
                  {j.model ? ` · ${modelName(j.model)}${j.effort ? ` ${j.effort}` : ''}` : ''}
                  <span className="muted">
                    {' '}
                    · {clock(j.start)}–{j.end ? clock(j.end) : 'now'} · {durationText(splitOf(j).total)}
                    {j.how && j.how !== 'done' ? ` · ${j.how === 'cut-off' ? 'cut off' : j.how === 'error' ? 'ended with an error' : 'stopped'}` : ''}
                  </span>
                </h3>
                <Waterfall job={j} now={now} onHover={setHover} />
              </section>
            ))}
          </>
        )}
        {hover && (
          <div className="ts-tip" style={tipPlace(hover)}>
            {hover.text}
          </div>
        )}
      </div>
    </div>
  )
}

// ---- The 7/30-day page ----

type Report = TimeReport & { on: boolean; names: Record<string, string> }

const EMPTY_PARTS: PartTimes = { total: 0, model: 0, tools: 0, you: 0, app: 0, workers: 0, other: 0 }

// One slot for every day of the period (days with no work stay empty), so the spacing is the calendar's.
function DayChart({ days, from, count }: { days: Report['days']; from: number; count: number }) {
  const [hover, setHover] = useState<number | null>(null)
  const slots = useMemo(() => {
    const by = new Map(days.map((d) => [new Date(d.start).toDateString(), d.split]))
    return Array.from({ length: count }, (_, i) => {
      const d = new Date(from)
      d.setDate(d.getDate() + i)
      return { start: d.getTime(), split: by.get(d.toDateString()) ?? EMPTY_PARTS }
    })
  }, [days, from, count])
  const max = Math.max(1, ...slots.map((d) => d.split.total))
  // With nothing pointed at: the latest day with work.
  const latest = slots.map((d, i) => (d.split.total > 0 ? i : -1)).reduce((a, b) => Math.max(a, b), -1)
  const tell = (i: number) => `${dayText(slots[i].start)}: ${threadLine(slots[i].split) || 'no work'}`
  return (
    <div className="ts-days" onMouseLeave={() => setHover(null)}>
      <div className="ts-days-plot">
        {slots.map((d, i) => (
          <div
            key={d.start}
            className={`ts-day${d.split.total > 0 ? '' : ' empty'}${hover === i && d.split.total > 0 ? ' hover' : ''}`}
            onMouseEnter={() => setHover(i)}
            onFocus={() => setHover(i)}
            onBlur={() => setHover(null)}
            tabIndex={0}
            aria-label={tell(i)}
          >
            {d.split.total > 0 && (
              <div className="ts-day-stack" style={{ height: `${(d.split.total / max) * 100}%` }}>
                {[...PARTS]
                  .reverse()
                  .filter((k) => d.split[k] > 0)
                  .map((k) => (
                    <span key={k} className={`ts-dseg ts-${k}`} style={{ flexGrow: d.split[k] }} />
                  ))}
              </div>
            )}
          </div>
        ))}
      </div>
      <div className="ts-days-axis">
        <span>{dayText(slots[0].start)}</span>
        <span>{dayText(slots[slots.length - 1].start)}</span>
      </div>
      <p className="ts-days-tip muted">{hover !== null ? tell(hover) : latest >= 0 ? `Latest: ${tell(latest)}. Point at a day to see its time.` : 'Point at a day to see its time.'}</p>
    </div>
  )
}

export function WhereTimeGoesPage({ projectId, visible }: { projectId: string | null; visible: boolean }) {
  const [days, setDays] = useState<7 | 30>(7)
  const [report, setReport] = useState<Report | null>(null)
  const [error, setError] = useState('')
  const seq = useRef(0)
  const load = () => {
    const mine = ++seq.current
    api
      .getTimeReport(projectId, days)
      .then((r) => {
        if (mine === seq.current) {
          setReport(r)
          setError('')
        }
      })
      .catch((e) => mine === seq.current && setError(errorText(e)))
  }
  useEffect(() => {
    if (visible) load()
  }, [projectId, days, visible])
  useEffect(() => api.onTimeSplit((id) => visible && (!projectId || id === projectId) && load()), [projectId, days, visible])

  const r = report
  const total = r?.split.total ?? 0
  return (
    <section className="ts-page" data-testid="where-time-goes">
      <header className="ts-page-head">
        <div>
          <h2>Where time goes</h2>
          <p className="muted ts-page-sub">
            {projectId ? 'How long this project’s jobs spent on AI working, on tools and waiting.' : 'How long jobs in every project spent on AI working, on tools and waiting.'} Jobs run side
            by side, so this can be more than the hours that passed.
          </p>
        </div>
        <div className="ts-range" role="group" aria-label="Period">
          {([7, 30] as const).map((d) => (
            <button key={d} className={days === d ? 'ts-range-on' : ''} aria-pressed={days === d} onClick={() => setDays(d)}>
              {d} days
            </button>
          ))}
        </div>
      </header>
      {error && <p className="ts-error">{error}</p>}
      {r && !r.on && <p className="ts-note">Recording is off, so nothing new is added. Turn it on in Settings › Chat & agents › Where time goes.</p>}
      {!r && !error && <p className="muted">Adding up…</p>}
      {r && r.jobs === 0 && <p className="muted">No jobs recorded in the last {days} days yet.</p>}
      {r && r.jobs > 0 && (
        <>
          <div className="ts-tiles">
            <div className="ts-tile main">
              <span className="ts-tile-label">Job time</span>
              <strong>{durationText(total)}</strong>
              <span className="muted">
                {plural(r.jobs, 'job')}: {kindsText(r.byKind)}
              </span>
            </div>
            <div className="ts-tile ts-tile-ai ts-tile-wide" data-test="ts-ai-tile">
              <span className="ts-tile-label">AI working vs No AI used</span>
              <span className="ts-tile-pair">
                <span>
                  <strong>{durationText(r.split.model)}</strong>
                  <span className="muted">
                    AI working · {pct(r.split.model, total)}%
                  </span>
                </span>
                <span>
                  <strong>{durationText(total - r.split.model - (r.split.untimed ?? 0))}</strong>
                  <span className="muted">
                    No AI used · {pct(total - r.split.model - (r.split.untimed ?? 0), total)}%
                  </span>
                </span>
              </span>
            </div>
            <div className="ts-tile">
              <span className="ts-tile-label">Waiting on you</span>
              <strong>{durationText(r.split.you)}</strong>
              <span className="muted">{pct(r.split.you, total)}% of job time</span>
            </div>
            <div className="ts-tile ts-tile-wide">
              <span className="ts-tile-label">Waiting in Evani.App</span>
              <strong>{durationText(r.split.app)}</strong>
              <span className="muted">{pct(r.split.app, total)}% of job time</span>
            </div>
            <div className="ts-tile ts-tile-wide">
              <span className="ts-tile-label">Cache hits</span>
              <strong>{r.cache.rate === null ? '–' : `${Math.round(r.cache.rate * 100)}%`}</strong>
              <span className="muted">of what was sent to the model</span>
            </div>
          </div>

          <div className="ts-two">
            <section className="ts-section">
              <h3>Split</h3>
              <PartsBar split={r.split} height={12} />
              <Legend split={r.split} />
            </section>
            <section className="ts-section">
              <h3>Biggest time sinks</h3>
              <ol className="ts-sinks">
                {r.sinks.slice(0, 5).map((s) => (
                  <li key={s.key}>
                    <span>{withAiNote(sentenceCase(s.label))}</span>
                    <span className="ts-num">
                      {durationText(s.ms)} <span className="muted">· {pct(s.ms, total)}%</span>
                    </span>
                  </li>
                ))}
              </ol>
            </section>
          </div>

          <section className="ts-section">
            <h3>Job time by day</h3>
            <DayChart days={r.days} from={r.from} count={days} />
          </section>

          <div className="ts-two">
            <section className="ts-section">
              <h3>Slowest steps</h3>
              <table className="ts-table">
                <thead>
                  <tr>
                    <th>Step</th>
                    <th className="ts-num">In all</th>
                    <th className="ts-num">Times</th>
                    <th className="ts-num">Each</th>
                  </tr>
                </thead>
                <tbody>
                  {toolRows(Object.fromEntries(r.tools.map((t) => [t.label, { ms: t.ms, n: t.n }])), Infinity).map((t) => (
                    <tr key={t.name}>
                      <td>{sentenceCase(t.name)}</td>
                      <td className="ts-num">{durationText(t.ms)}</td>
                      <td className="ts-num">{t.n}</td>
                      <td className="ts-num">{durationText(t.n ? t.ms / t.n : 0)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
            <section className="ts-section">
              <h3>Time to the first word</h3>
              {r.ttft.length ? (
                <table className="ts-table">
                  <thead>
                    <tr>
                      <th>AI model</th>
                      <th className="ts-num">Average</th>
                      <th className="ts-num">Middle</th>
                      <th className="ts-num">Requests</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.ttft.map((t) => (
                      <tr key={`${t.model}|${t.effort}`}>
                        <td>
                          {modelName(t.model)}
                          {t.effort ? ` · ${t.effort}` : ''}
                        </td>
                        <td className="ts-num">{(t.avg / 1000).toFixed(1)} s</td>
                        <td className="ts-num">{(t.median / 1000).toFixed(1)} s</td>
                        <td className="ts-num">{t.n}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="muted">Not measured yet.</p>
              )}
            </section>
          </div>

          {r.waits.length > 0 && (
            <section className="ts-section">
              <h3>Waiting</h3>
              <table className="ts-table">
                <tbody>
                  {r.waits.slice(0, 8).map((w) => (
                    <tr key={w.label}>
                      <td>
                        <span className={`ts-swatch ts-${w.part}`} />
                        {withAiNote(sentenceCase(w.label))}
                      </td>
                      <td className="muted">{w.part === 'you' ? 'on you' : 'in Evani.App'}</td>
                      <td className="ts-num">{durationText(w.ms)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {!projectId && r.projects.length > 0 && (
            <section className="ts-section">
              <h3>By project</h3>
              <table className="ts-table">
                <tbody>
                  {r.projects.slice(0, 15).map((p) => (
                    <tr key={p.project}>
                      <td>{r.names[p.project] ?? 'A removed project'}</td>
                      <td className="ts-cell-bar">
                        <PartsBar split={p.split} height={6} />
                      </td>
                      <td className="ts-num">{durationText(p.ms)}</td>
                      <td className="ts-num muted">{p.jobs} jobs</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
          <p className="muted ts-foot">Only times, tool and model names and counts are kept, on this PC, for 30 days. Never what was said or which files were touched.</p>
        </>
      )}
    </section>
  )
}
