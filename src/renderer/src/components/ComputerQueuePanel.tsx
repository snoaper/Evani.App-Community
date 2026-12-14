// The computer queue (src/main/computerQueue.ts; rules and words src/shared/computerQueue.ts): its button on the Threads
// list ("Computer queue · 4 of 4 · 5 waiting"), the panel it opens (one numbered list: Running now 1…R, Waiting R+1…, first
// come first served; up/down on waiting ones, Stop on running ones, Pause/Resume and the 1–8 limit), and the line and chip a helper's
// Threads row shows. Settings › Computer & browser › Heavy jobs changes the same limit and pause (ComputerQueueSettings).
// Laid out by its own width (@container in computerQueue.css), from about 320 px up.

import { useEffect, useRef, useState } from 'react'
import { dropBefore } from '../../../shared/computerQueueDrag'
import { BOOST_ON_TIP } from '../../../shared/requestBoost'
import {
  HOLD_HELP, HOLD_LABEL, HOLD_OFF_NOTE, LIMIT_MAX, LIMIT_MIN, MODE_HELP, MODE_LABEL, MODE_SWITCH_LABEL, PAUSED_NOTE, PROJECTS_HEAD, PROJECTS_NOTE, PROJECT_REMOVE_TITLE,
  OUTSIDE_HELP, QUEUE_HELP, QUEUE_LABEL, STEP_ASIDE_HELP, buttonText, defaultNote, entrySub, minutesOf, outsideSub, projectCounts, slotsInUse, slotsShown,
  type QueueEntryView, type QueueMode, type QueueOutsideView, type QueueProjectView, type QueueView
} from '../../../shared/computerQueue'
import { OTHER_NOTE, USAGE_KEYS, USAGE_LABELS, cellTitle, percentText, type QueueUsageView, type UsageTriple } from '../../../shared/queueUsage'
import { queueActions, queueEntryOf, setQueuePanelOpen, useComputerQueue, useNamedUse, useQueueAvailable, useQueueClock, useQueuePanelOpen, useQueueUsage } from '../computerQueueStore'
import { rangeWords, sinceWords, userLine, type NamedUse, type UseUser } from '../../../shared/namedUse'
import '../computerQueue.css'

/** The Threads list's button: what the queue holds now; opens and closes the panel. */
export function ComputerQueueButton() {
  const view = useComputerQueue()
  const open = useQueuePanelOpen()
  const available = useQueueAvailable()
  if (!available) return null
  const text = buttonText(view)
  return (
    <button
      type="button"
      className={`cq-button${open ? ' open' : ''}${view.paused ? ' paused' : ''}`}
      aria-expanded={open}
      aria-controls="computer-queue-panel"
      title={`${text}. ${QUEUE_HELP}`}
      data-test="computer-queue-button"
      onClick={() => setQueuePanelOpen(!open)}
    >
      <span className="cq-dot" aria-hidden />
      <span className="cq-button-text">{text}</span>
    </button>
  )
}

/** The 1–8 stepper (the panel's and Settings' limit). */
export function LimitStepper({ view, id }: { view: QueueView; id?: string }) {
  return (
    <span className="cq-stepper" role="group" aria-label="Heavy jobs at once">
      <button type="button" title="Fewer at once" disabled={view.limit <= LIMIT_MIN} onClick={() => queueActions.setLimit(view.limit - 1)}>
        −
      </button>
      <output id={id} aria-live="polite">{view.limit}</output>
      <button type="button" title="More at once" disabled={view.limit >= LIMIT_MAX} onClick={() => queueActions.setLimit(view.limit + 1)}>
        +
      </button>
    </span>
  )
}

/** Drag and drop on the Waiting rows (the same order the arrows change; ids, never row positions). */
interface DragProps {
  dragging: boolean
  mark: 'before' | 'after' | null // the drop indicator: a line above this row, or below the last one
  onStart: (id: string, ev: React.DragEvent) => void
  onOver: (id: string, ev: React.DragEvent) => void
  onDrop: (ev: React.DragEvent) => void
  onEnd: () => void
}

/** One number: "12%", or a red dash whose hover note says why it can't be measured. */
function UsageNum({ k, t, whose }: { k: (typeof USAGE_KEYS)[number]; t: UsageTriple | undefined; whose: 'job' | 'machine' | 'evani' | 'other' }) {
  const cell = t?.[k]
  const missing = !cell || cell.value === null
  return (
    <span className={`cq-num${missing ? ' none' : ''}`} title={cellTitle(k, cell, whose)} data-test={`cq-${whose}-${k}`}>
      {percentText(cell)}
    </span>
  )
}

/** A running job's numbers on one line: "CPU 12% · RAM 4% · GPU 0%". */
function JobUsage({ t, className }: { t: UsageTriple | undefined; className: string }) {
  return (
    <span className={className} data-test="cq-job-usage">
      {USAGE_KEYS.map((k, i) => (
        <span key={k} className="cq-use-part">
          <span className="cq-use-k">{USAGE_LABELS[k]}</span> <UsageNum k={k} t={t} whose="job" />
          {i < USAGE_KEYS.length - 1 && <span className="cq-use-dot" aria-hidden>·</span>}
        </span>
      ))}
    </span>
  )
}

const rowTitle = (whose: 'machine' | 'evani' | 'other', usage: QueueUsageView | null): string => {
  if (whose === 'machine') return 'The whole computer, like Task Manager'
  if (whose === 'other') return OTHER_NOTE
  const left = usage?.leftovers ?? []
  const base = 'Evani.App itself, its helpers (also while they run on the helper host) and every program they started'
  return left.length ? `${base}. Includes ${left.length} left over from a helper that has ended: ${left.slice(0, 5).map((l) => l.label).join(', ')}` : base
}

/** The header's totals: the whole computer, then what Evani.App and its helpers use. */
function UsageTotals({ usage }: { usage: QueueUsageView | null }) {
  return (
    <div className="cq-totals" role="table" aria-label="Computer use now" data-test="cq-totals">
      <div className="cq-tr cq-th" role="row">
        <span role="columnheader" />
        {USAGE_KEYS.map((k) => (
          <span key={k} role="columnheader">{USAGE_LABELS[k]}</span>
        ))}
      </div>
      {(['machine', 'evani', 'other'] as const).map((whose) => (
        <div key={whose} className="cq-tr" role="row">
          <span role="rowheader" className="cq-trl" title={rowTitle(whose, usage)}>
            {whose === 'machine' ? 'Computer' : whose === 'evani' ? 'Evani' : 'Other'}
          </span>
          {USAGE_KEYS.map((k) => (
            <UsageNum key={k} k={k} t={usage?.[whose]} whose={whose} />
          ))}
        </div>
      ))}
    </div>
  )
}

/** The header's two-way switch: "By task" (the line, first come first served) or "By project" (the owner's project order). */
export function ModeSwitch({ mode }: { mode: QueueMode }) {
  return (
    <span className="cq-mode" role="radiogroup" aria-label={MODE_SWITCH_LABEL} title={MODE_HELP[mode]} data-test="cq-mode">
      {(['task', 'project'] as const).map((m) => (
        <button key={m} type="button" role="radio" aria-checked={mode === m} className={mode === m ? 'on' : ''} data-test={`cq-mode-${m}`} onClick={() => mode !== m && queueActions.setMode(m)}>
          {MODE_LABEL[m]}
        </button>
      ))}
    </span>
  )
}

/**
 * By project: the ranked projects in the order the queue serves them (up and down, and a cross to take one off the ranking).
 * An idle project is a row too ("0 running"), so the owner can rank it first. The job lists are not shown in this mode.
 */
function ProjectOrder({ projects }: { projects: QueueProjectView[] }) {
  return (
    <div className="cq-projects" data-test="cq-projects">
      <div className="cq-sec" title={PROJECTS_NOTE}>
        {PROJECTS_HEAD} <span className="muted">({projects.length})</span>
      </div>
      {projects.length ? (
        projects.map((p, i) => (
          <div key={p.projectId} className="cq-item cq-proj" data-test="cq-project" data-id={p.projectId}>
            <span className="cq-pos" title={`Project ${p.rank} in the order`}>{p.rank}</span>
            <div className="cq-main">
              <div className="cq-name">
                <span className="cq-t" title={p.name}>{p.name}</span>
                {p.boosted && <span className="cq-boost" title={BOOST_ON_TIP} aria-label={BOOST_ON_TIP} data-test="cq-project-boost">⚡</span>}
              </div>
              <div
                className={`cq-sub${p.steppingAside || p.pausedTurn ? ' cq-aside' : ''}`}
                title={p.steppingAside || p.pausedTurn ? `${projectCounts(p)}. ${STEP_ASIDE_HELP}` : projectCounts(p)}
                data-test="cq-project-count"
              >
                {projectCounts(p)}
              </div>
            </div>
            <div className="cq-actions">
              <button type="button" className="icon-button small" title="Move project up" aria-label={`Move ${p.name} up`} disabled={i === 0} onClick={() => queueActions.moveProject(p.projectId, -1)}>
                ▲
              </button>
              <button type="button" className="icon-button small" title="Move project down" aria-label={`Move ${p.name} down`} disabled={i === projects.length - 1} onClick={() => queueActions.moveProject(p.projectId, 1)}>
                ▼
              </button>
              <button type="button" className="icon-button small" title={PROJECT_REMOVE_TITLE} aria-label={`Take ${p.name} off the ranking`} data-test="cq-project-remove" onClick={() => queueActions.removeProject(p.projectId)}>
                ✕
              </button>
            </div>
          </div>
        ))
      ) : (
        <div className="cq-empty">No project is active. A project appears here when it has a heavy job or has worked in the last 24 hours.</div>
      )}
    </div>
  )
}

function Item({ e, waiting, last, now, drag, usage }: { e: QueueEntryView; waiting: boolean; last: boolean; now: number; drag?: DragProps; usage?: UsageTriple }) {
  const sub = entrySub(e)
  const time = waiting ? `waiting ${minutesOf(now - e.queuedAt)}` : minutesOf(now - (e.startedAt ?? now))
  const cls = `cq-item${e.over ? ' over' : ''}${drag ? ' cq-drag' : ''}${drag?.dragging ? ' dragging' : ''}${drag?.mark ? ` drop-${drag.mark}` : ''}`
  return (
    <div
      className={cls}
      data-test={waiting ? 'cq-waiting' : 'cq-running'}
      data-id={waiting ? e.id : undefined}
      draggable={drag ? true : undefined}
      onDragStart={drag ? (ev) => drag.onStart(e.id, ev) : undefined}
      onDragOver={drag ? (ev) => drag.onOver(e.id, ev) : undefined}
      onDrop={drag ? drag.onDrop : undefined}
      onDragEnd={drag ? drag.onEnd : undefined}
    >
      {drag && <span className="cq-grip" aria-hidden title="Drag to move">⠿</span>}
      <span className="cq-pos" title={waiting ? `Waiting, ${e.position} in line` : `Running, slot ${e.slot}`}>{e.number ?? (waiting ? e.position : e.slot)}</span>
      <div className="cq-main">
        <div className="cq-name">
          <span className="cq-t" title={e.thread || e.label}>{e.thread || e.label}</span>
          {e.boosted && <span className="cq-boost" title={BOOST_ON_TIP} aria-label={BOOST_ON_TIP} data-test="cq-boost">⚡</span>}
        </div>
        <div className="cq-sub" title={`${sub}\n${e.command}`}>{sub}</div>
        {!waiting && <JobUsage t={usage} className="cq-use cq-use-under" />}
      </div>
      {!waiting && <JobUsage t={usage} className="cq-use cq-use-side" />}
      <span className="cq-time">{time}</span>
      <div className="cq-actions">
        {waiting ? (
          <>
            {e.startNow && (
              <button type="button" className="icon-button small" title="Start now (it runs straight away, past the queue)" aria-label="Start now" data-test="cq-start-now" onClick={() => queueActions.startNow(e.id)}>
                ▶
              </button>
            )}
            <button type="button" className="icon-button small" title="Move up" aria-label="Move up" disabled={e.position === 1} onClick={() => queueActions.move(e.id, -1)}>
              ▲
            </button>
            <button type="button" className="icon-button small" title="Move down" aria-label="Move down" disabled={last} onClick={() => queueActions.move(e.id, 1)}>
              ▼
            </button>
          </>
        ) : (
          <button type="button" className="icon-button small" title="Stop this job (frees its place)" aria-label="Stop this job" onClick={() => queueActions.stop(e.id)}>
            ■
          </button>
        )}
      </div>
    </div>
  )
}

/**
 * A heavy program a helper started outside the queue: counted toward the limit, shown under Running now. No Stop here
 * (the queue never stops what it didn't start); the processes list closes it. Its numbers: the panel's own sampler when
 * it has them, else the processes list's last look (CPU and RAM).
 */
function OutsideItem({ o, now, usage }: { o: QueueOutsideView; now: number; usage?: UsageTriple }) {
  const sub = outsideSub(o)
  const t: UsageTriple = usage ?? {
    cpu: o.cpu === undefined ? { value: null, note: 'Not measured yet.' } : { value: o.cpu },
    ram: o.ram === undefined ? { value: null, note: 'Not measured yet.' } : { value: o.ram },
    gpu: { value: null, note: 'Measured while this panel is open; the first numbers come in a second or two.' }
  }
  return (
    <div className="cq-item cq-outside" data-test="cq-outside" data-id={o.id} title={OUTSIDE_HELP}>
      <span className="cq-pos cq-pos-out" aria-hidden>•</span>
      <div className="cq-main">
        <div className="cq-name">
          <span className="cq-t" title={o.label}>{o.label}</span>
        </div>
        <div className="cq-sub" title={`${sub}
${OUTSIDE_HELP}`}>{sub}</div>
        <JobUsage t={t} className="cq-use cq-use-under" />
      </div>
      <JobUsage t={t} className="cq-use cq-use-side" />
      <span className="cq-time">{minutesOf(now - o.startedAt)}</span>
      <div className="cq-actions" />
    </div>
  )
}

/** The panel: opened from the Threads button (or Settings' "Open the queue"). */
// ---- Who is using this computer (SAFE-32) ----
// The top users of the processor, memory and graphics card across the whole PC, each by a plain name with whose it is,
// how much and since when; Windows and security programs say what only the owner can change. Display only.

const WHO_HELP =
  'Everything using this computer, by name: Windows and its virus scanner, the graphics driver, Evani.App, each helper by its job, other projects and other programs. ' +
  'Evani.App never changes Windows or security settings: the ones marked “Only you” are yours to change.'

function amountOf(u: UseUser, what: 'cpu' | 'memory' | 'gpu'): string {
  if (what === 'cpu') return u.cores === null ? '–' : `${u.cores < 0.05 ? '<0.1' : u.cores.toFixed(1)} ${u.cores >= 0.95 && u.cores < 1.05 ? 'core' : 'cores'}`
  if (what === 'memory') return u.memMb >= 1024 ? `${(u.memMb / 1024).toFixed(1)} GB` : `${Math.round(u.memMb)} MB`
  return `${u.gpuPercent ?? 0}%${u.gpuMemMb ? ` · ${u.gpuMemMb >= 1024 ? `${(u.gpuMemMb / 1024).toFixed(1)} GB` : `${u.gpuMemMb} MB`}` : ''}`
}

function WhoRow({ u, what, at }: { u: UseUser; what: 'cpu' | 'memory' | 'gpu'; at: number }) {
  const since = sinceWords(u.sinceMs, at)
  const job = u.job && u.job.running !== null ? (u.job.running ? 'job running' : 'job ended') : ''
  const sub = [u.who, since, job].filter(Boolean).join(' · ')
  return (
    <div className={`cq-who-row cq-who-${u.kind}`} data-test="cq-who-row" title={userLine(u, at, what)}>
      <div className="cq-who-line">
        <span className="cq-who-name">{u.name}</span>
        <span className="cq-who-amt">{amountOf(u, what)}</span>
      </div>
      <div className="cq-who-sub">
        <span className="cq-who-subt">{sub}</span>
        {u.ownerOnly && <span className="cq-who-only" title={`Only you can change this: ${u.ownerOnly}`}>Only you</span>}
        {u.job?.running === false && <span className="cq-who-ended">ended</span>}
      </div>
    </div>
  )
}

export function WhoUses({ named }: { named: NamedUse | null }) {
  const cols: { what: 'cpu' | 'memory' | 'gpu'; title: string; list: UseUser[]; empty: string }[] = named
    ? [
        { what: 'cpu', title: 'Processor', list: named.top.cpu, empty: 'Nothing busy.' },
        { what: 'memory', title: 'Memory', list: named.top.memory, empty: 'Not known yet.' },
        { what: 'gpu', title: 'Graphics card', list: named.top.gpu, empty: 'Nobody much, or not reported per program here.' }
      ]
    : []
  const threads = named?.threads
  const avg = named && named.busyCores !== null ? Math.round((100 * named.busyCores) / Math.max(1, named.cores)) : null
  return (
    <div className="cq-who" data-test="cq-who" aria-label="Who is using this computer">
      <div className="cq-sec" title={WHO_HELP}>
        Who is using this computer
        {named?.sinceMs ? <span className="muted"> (the last {Math.max(1, Math.round(named.sinceMs / 60_000))} min)</span> : null}
      </div>
      {!named && <div className="cq-empty">Looking… (Evani.App reads this from its own regular look, so it can take a minute.)</div>}
      {threads && threads.full.length > 0 && (
        <div className="cq-who-threads" data-test="cq-who-threads">
          {threads.full.length} of {threads.busy.length} processor threads are fully busy ({rangeWords(threads.full)}){avg !== null ? `, while the whole processor averages ${avg}%` : ''}.
        </div>
      )}
      {named && (
        <div className="cq-who-cols">
          {cols.map((c) => (
            <div key={c.what} className="cq-who-col" data-test={`cq-who-${c.what}`}>
              <div className="cq-who-h">{c.title}</div>
              {c.list.length ? c.list.map((u) => <WhoRow key={u.key} u={u} what={c.what} at={named.at} />) : <div className="cq-empty">{c.empty}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function ComputerQueuePanel() {
  const view = useComputerQueue()
  const open = useQueuePanelOpen()
  const available = useQueueAvailable()
  const outside = view.outside ?? []
  const now = useQueueClock(open && view.running.length + view.waiting.length + outside.length > 0)
  const usage = useQueueUsage(open && available)
  const named = useNamedUse(open && available)
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    if (open) ref.current?.scrollIntoView?.({ block: 'nearest' })
  }, [open])
  // Drag and drop on the Waiting rows. Held by job id; a drag whose job left the line (admitted, stopped) counts as no
  // drag at all (its row is gone, so no dragend may ever come), and a drop then does nothing.
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<string | null | undefined>(undefined) // undefined: nowhere (or a no-op)
  const waitingIds = view.waiting.map((e) => e.id)
  const liveId = dragId !== null && waitingIds.includes(dragId) ? dragId : null
  const endDrag = () => {
    setDragId(null)
    setDropAt(undefined)
  }
  useEffect(() => {
    if (dragId !== null && liveId === null) endDrag()
  }, [dragId, liveId])
  const at = liveId !== null && dropAt !== undefined && (dropAt === null || waitingIds.includes(dropAt)) ? dropAt : undefined
  const overRow = (id: string, ev: React.DragEvent) => {
    if (liveId === null) return
    ev.preventDefault()
    ev.stopPropagation()
    ev.dataTransfer.dropEffect = 'move'
    const r = ev.currentTarget.getBoundingClientRect()
    setDropAt(dropBefore(waitingIds, liveId, id, ev.clientY > r.top + r.height / 2))
  }
  const overGap = (ev: React.DragEvent) => {
    // Empty room under the last row (or between rows): the end of the line.
    if (liveId === null) return
    ev.preventDefault()
    ev.dataTransfer.dropEffect = 'move'
    setDropAt(dropBefore(waitingIds, liveId, waitingIds[waitingIds.length - 1], true))
  }
  const drop = (ev: React.DragEvent) => {
    ev.preventDefault()
    ev.stopPropagation()
    if (liveId !== null && at !== undefined) queueActions.moveTo(liveId, at)
    endDrag()
  }
  const dragFor = (e: QueueEntryView, i: number): DragProps => ({
    dragging: liveId === e.id,
    mark: at === undefined ? null : at === e.id ? 'before' : at === null && i === waitingIds.length - 1 ? 'after' : null,
    onStart: (id, ev) => {
      ev.dataTransfer.effectAllowed = 'move'
      ev.dataTransfer.setData('text/plain', id)
      setDragId(id)
      setDropAt(undefined)
    },
    onOver: overRow,
    onDrop: drop,
    onEnd: endDrag
  })
  if (!open || !available) return null
  const holding = view.holding !== false
  const mode: QueueMode = view.mode === 'project' ? 'project' : 'task'
  const byProject = mode === 'project'
  return (
    <section className="cq-panel" id="computer-queue-panel" aria-label="Computer queue" ref={ref} data-test="computer-queue-panel">
      <div className="cq-head">
        <h3>Computer queue</h3>
        <ModeSwitch mode={mode} />
        {/* The owner's on/off switch, right beside Pause queue (the owner's ask: "next to pause queue"). */}
        <label className="cq-hold" title={`${HOLD_LABEL}. ${HOLD_HELP}`} data-test="cq-hold">
          <input type="checkbox" role="switch" aria-label={HOLD_LABEL} checked={holding} onChange={(ev) => queueActions.setHolding(ev.target.checked)} />
          <span className="cq-hold-text">{holding ? 'Queue: On' : 'Queue: Off'}</span>
        </label>
        <button type="button" className={view.paused ? 'primary' : ''} disabled={!holding} title={holding ? undefined : HOLD_OFF_NOTE} onClick={() => queueActions.setPaused(!view.paused)}>
          {view.paused ? 'Resume queue' : 'Pause queue'}
        </button>
        <button type="button" className="icon-button small" title="Close" aria-label="Close" onClick={() => setQueuePanelOpen(false)}>
          ✕
        </button>
      </div>
      <div className="cq-top">
        <div className="cq-top-main">
          <p className="cq-help">{QUEUE_HELP}</p>
          {!holding && <div className="cq-paused" data-test="cq-hold-off">{HOLD_OFF_NOTE}</div>}
          {holding && view.paused && <div className="cq-paused">{PAUSED_NOTE}</div>}
          <div className="cq-controls">
            <span className="cq-lbl">Heavy jobs at once</span>
            <LimitStepper view={view} />
            <span className="cq-default">{defaultNote(view)}</span>
          </div>
        </div>
        <UsageTotals usage={usage} />
      </div>
      {byProject && <ProjectOrder projects={view.projects ?? []} />}
      {!byProject && (
      <div className="cq-lists">
        <div className="cq-list">
          <div className="cq-sec">
            Running now <span className="muted">({slotsInUse(view)} of {slotsShown(view)})</span>
          </div>
          {view.running.map((e) => <Item key={e.id} e={e} waiting={false} last={false} now={now} usage={usage?.jobs[e.id]} />)}
          {outside.map((o) => <OutsideItem key={o.id} o={o} now={now} usage={usage?.jobs[o.id]} />)}
          {!view.running.length && !outside.length && <div className="cq-empty">Nothing heavy is running.</div>}
        </div>
        <div className="cq-list" onDragOver={overGap}
          onDragLeave={(ev) => { if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) setDropAt(undefined) }}
          onDrop={drop}
          data-test="cq-waiting-list">
          <div className="cq-sec">
            Waiting <span className="muted">({view.waiting.length})</span>
          </div>
          {view.heldNote && <div className="cq-held-note" role="status" data-test="cq-held-note">{view.heldNote}</div>}
          {view.waiting.length ? view.waiting.map((e, i) => <Item key={e.id} e={e} waiting last={i === view.waiting.length - 1} now={now} drag={dragFor(e, i)} />) : <div className="cq-empty">Nobody is waiting.</div>}
        </div>
      </div>
      )}
      <WhoUses named={named} />
    </section>
  )
}

/** A helper's Threads row (its line is rowLine, ThreadsPanel.tsx): the chip beside it: "Waiting for computer" (amber) or "Using computer". */
export function QueueRowChip({ projectId, runId }: { projectId: string; runId: string }) {
  const view = useComputerQueue()
  const e = queueEntryOf(view, projectId, runId)
  if (!e) return null
  return (
    <button
      type="button"
      className={`cq-chip${e.state === 'waiting' ? ' wait' : ''}`}
      title="Open the computer queue"
      data-test="cq-row-chip"
      onClick={(ev) => {
        ev.stopPropagation()
        setQueuePanelOpen(true)
      }}
    >
      {e.state === 'waiting' ? QUEUE_LABEL : 'Using computer'}
    </button>
  )
}
