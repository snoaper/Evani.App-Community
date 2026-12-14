// An agent's milestone plan as a timeline on its thread (Threads tab): a "Plan 2/5"
// pill, then one long track across the row with a shaped node per milestone, each
// joined to the next by a connector, and how far along the whole thing is. Shapes come
// from the app-wide registry (src/shared/milestones.ts); nothing here draws a shape of its own.
// Spacing and fill come from one place (src/shared/timelineGeometry.ts): steps that closed
// with recorded times get room by how long they took (others an equal share), and the
// fill is one piece from the left, as long as the percentage. Fill says the state, so
// colour is never the only cue: hollow not started, filled done, half waiting for you,
// a ring on the one it's on now, a cross when blocked, a slash where it stopped.
// Hover a node for its plain label.
// Step hint: while the agent works on the current milestone and has a task list, a small line under that
// node says what it's doing now, with a thin tick for tasks done (never moves a milestone).
// Handover markers: where a fresh worker took over the job, a small handshake on the
// connector at the progress the job had reached (src/shared/handoverMark.ts). Hover for who and why.

import { useId, type CSSProperties } from 'react'
import { NO_STAGES, shapeOf, type PlanNode, type PlanView } from '../../../shared/milestones'
import { TASK_COMPLETED } from '../../../shared/rowTimeline'
import { timelineGeometry } from '../../../shared/timelineGeometry'
import { hintFor, hintLine, type StepHint } from '../../../shared/stepHint'
import type { HandoverMarker } from '../../../shared/handoverMark'
import { useFloatTip } from './FloatTip'
import '../milestones.css'

// Exported for the Threads legend (ThreadsLegend.tsx), which draws the same nodes.
export function Node({ node }: { node: PlanNode }) {
  const shape = shapeOf(node.type)
  const clip = `mclip-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const current = node.look === 'current' || node.look === 'waiting' || node.look === 'stopped'
  const filled = node.look === 'done' || node.look === 'waiting'
  const tip = useFloatTip(node.tip)
  return (
    <span className={`mnode t-${node.type} k-${node.look}`} {...tip.bind} role="img" aria-label={node.tip} data-shape={shape.shape} data-look={node.look}>
      <svg viewBox="-3 -3 22 22" aria-hidden="true" focusable="false">
        {current && <circle className="mnode-ring" cx="8" cy="8" r="10.2" />}
        {node.look === 'waiting' && (
          <clipPath id={clip}>
            <rect x="-3" y="-3" width="11" height="22" />
          </clipPath>
        )}
        {filled && <path className="mnode-fill" d={shape.d} clipPath={node.look === 'waiting' ? `url(#${clip})` : undefined} />}
        <path className="mnode-line" d={shape.d} />
        {shape.dot && <circle className="mnode-dot" cx={shape.dot.cx} cy={shape.dot.cy} r={shape.dot.r} />}
        {node.look === 'blocked' && <path className="mnode-mark" d="M5.4 5.4L10.6 10.6M10.6 5.4L5.4 10.6" />}
        {node.look === 'stopped' && <path className="mnode-mark" d="M2.5 13.5L13.5 2.5" />}
      </svg>
      {tip.node}
    </span>
  )
}

// Two hands shaking: one worker handing the job to the next. An outline, not a filled
// shape, so it never reads as a milestone. The connector is cut where it sits (connectorGap),
// so the bar never shows through the hands, whatever the row's background.
// Handshake glyph from Lucide (https://lucide.dev, "handshake"), ISC licence,
// Copyright (c) Lucide Contributors.
export const HANDSHAKE = 'M11 17l2 2a1 1 0 1 0 3-3M14 14l2.5 2.5a1 1 0 1 0 3-3l-3.88-3.88a3 3 0 0 0-4.24 0l-.88.88a1 1 0 1 1-3-3l2.81-2.81a5.79 5.79 0 0 1 7.06-.87l.47.28a2 2 0 0 0 1.42.25L21 4M21 3l1 11h-2M3 3L2 14l6.5 6.5a1 1 0 1 0 3-3M3 4h8'

// A QQloop review submission: a magnifier with a tick (an outline like the handshake; dimmer
// and dashed when it was a partial review).
function ReviewMark({ marker }: { marker: HandoverMarker }) {
  const tip = useFloatTip(marker.tip)
  return (
    <span className={`mhand mreview${marker.partial ? ' partial' : ''}`} {...tip.bind} role="img" aria-label={marker.tip} data-review="true" data-milestone={marker.milestone} data-fraction={marker.fraction.toFixed(3)} style={{ ['--at' as string]: marker.fraction }}>
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <circle className="mhand-hands" cx="10.5" cy="10.5" r="6.5" />
        <path className="mhand-hands" d="M15.5 15.5L21 21M7.8 10.6l2 2 3.6-3.8" />
      </svg>
      {tip.node}
    </span>
  )
}

export function HandoverMark({ marker }: { marker: HandoverMarker }) {
  return marker.review ? <ReviewMark marker={marker} /> : <HandshakeMark marker={marker} />
}

function HandshakeMark({ marker }: { marker: HandoverMarker }) {
  const tip = useFloatTip(marker.tip)
  return (
    <span className={marker.pending ? "mhand pending" : "mhand"} {...tip.bind} role="img" aria-label={marker.tip}data-milestone={marker.milestone} data-fraction={marker.fraction.toFixed(3)} style={{ ['--at' as string]: marker.fraction }}>
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path className="mhand-hands" d={HANDSHAKE} />
      </svg>
      {tip.node}
    </span>
  )
}

// A connector with markers on it gets a clean gap under each one: a mask with one cut per
// marker (same position maths as .mhand's left in milestones.css), the cuts intersected.
function connectorGap(here: HandoverMarker[]): CSSProperties | undefined {
  if (!here.length) return undefined
  const cut = (m: HandoverMarker): string => {
    const c = `(var(--mhand-size) / 2 + ${m.fraction} * (100% - var(--mhand-size)))`
    return `linear-gradient(to right, black calc(${c} - var(--mhand-gap)), transparent 0, transparent calc(${c} + var(--mhand-gap)), black 0)`
  }
  const mask = here.map(cut).join(', ')
  return { maskImage: mask, WebkitMaskImage: mask, maskComposite: 'intersect', WebkitMaskComposite: 'source-in' }
}

// What the agent is on inside the current milestone, from its own task list (src/shared/stepHint.ts):
// a short line under the node ("Writing tests…") and a thin tick for tasks done of all. Text and numbers
// carry it; the tick only repeats them. It never moves the bar.
function StepHintLine({ hint, right }: { hint: StepHint; right: boolean }) {
  const fraction = hint.total > 0 ? hint.done / hint.total : 0
  return (
    <span className={`mhint${right ? ' right' : ''}`} data-test="milestone-hint" data-done={hint.done} data-total={hint.total}>
      {hint.text && <span className="mhint-text">{hint.text}</span>}
      <span className="mhint-count">
        <span className="mhint-tick" aria-hidden="true">
          <span style={{ width: `${(fraction * 100).toFixed(1)}%` }} />
        </span>
        {hint.done}/{hint.total}
      </span>
    </span>
  )
}

// completed: the task (or every task of the request) really finished (src/shared/rowTimeline.ts): the
// pill reads "Task Completed" instead of the count, shortened with "…" and its tooltip when tight.
// archived: the job was archived: the pill reads "Archived", never the count it had then (a stale "Plan 2/5").
export default function MilestoneBar({ view, markers = [], hint = null, label = 'Plan', completed = false, archived = false }: { view: PlanView; markers?: HandoverMarker[]; hint?: StepHint | null; label?: string; completed?: boolean; archived?: boolean }) {
  // Only where it was noted and while the agent works on it (hintFor); never when waiting on you.
  const shown = hintFor(hint, view)
  // No plan to show (noPlanView): the empty track alone, so the row keeps its timeline's place.
  // A finished task that never saved stages says so in plain words in the track's place.
  if (!view.total) {
    const none = view.summary === NO_STAGES
    return (
      <div className="mplan no-plan" title="" role="group" aria-label={`${label}: ${view.summary}`} data-test="milestone-bar" data-empty="true">
        <span className="mplan-pill">
          <span className="mplan-pill-word">{label} </span>–
        </span>
        {none ? (
          <span className="mplan-none" title={NO_STAGES} data-test="milestone-none">{NO_STAGES}</span>
        ) : (
          <ol className="mplan-line" aria-hidden="true">
            <li className="mstep">
              <span className="mseg-slot">
                <span className="mseg" data-fill="0.000" />
              </span>
            </li>
          </ol>
        )}
        <span className="mplan-pct">–</span>
      </div>
    )
  }
  const done = completed && view.nodes.every((n) => n.look === 'done' || n.look === 'skipped')
  // Where the fill and every node sit, from the view and its recorded step times (one place: timelineGeometry.ts).
  const geo = timelineGeometry(view)
  return (
    // title="": the row's own tooltip (its report) doesn't cover the nodes' labels.
    <div className={`mplan${view.live ? ' live' : ''}${shown ? ' has-hint' : ''}${done ? ' completed' : ''}`} title="" role="group" aria-label={`${label}: ${done ? `${TASK_COMPLETED} · ` : archived ? 'Archived · ' : ''}${view.summary}${shown ? `. Now: ${hintLine(shown)}` : ''}`} data-test="milestone-bar" data-completed={done ? 'true' : undefined}>
      {done ? (
        <span className="mplan-pill mplan-pill-done" title={`${TASK_COMPLETED} · ${view.done} of ${view.total} done`} data-test="milestone-completed">
          {TASK_COMPLETED}
        </span>
      ) : archived ? (
        <span className="mplan-pill mplan-pill-done" title={`Archived · ${view.done} of ${view.total} steps were ticked off`} data-test="milestone-archived">
          Archived
        </span>
      ) : (
        <span className="mplan-pill">
          <span className="mplan-pill-word">{label} </span>
          {view.done}/{view.total}
        </span>
      )}
      <ol className="mplan-line" data-timed={geo.timed ? 'true' : undefined} data-fill={geo.fill.toFixed(3)}>
        {view.nodes.map((node, i) => {
          // One fill from the left of the track, as long as the share done (timelineGeometry.ts): what it paints here.
          const fill = geo.fills[i] ?? 0
          const holds = node.look === 'waiting' || node.look === 'stopped' || node.look === 'blocked'
          const here = markers.filter((m) => m.milestone === i)
          return (
            // Its slot's share of the track: equal, or by how long a closed step really took (recorded times).
            <li key={i} className={`mstep k-${node.look}${i === view.current ? ' is-current' : ''}`} aria-current={i === view.current ? 'step' : undefined} style={{ flexGrow: +(geo.slots[i] * view.nodes.length).toFixed(4) }} data-at={geo.starts[i].toFixed(3)}>
              <Node node={shown && i === view.current ? { ...node, tip: `${node.tip} — ${hintLine(shown)}` } : node} />
              {shown && i === view.current && <StepHintLine hint={shown} right={i * 2 >= view.nodes.length} />}
              <span className="mseg-slot">
                <span className={`mseg${holds ? ' holds' : ''}`} aria-hidden="true" data-fill={fill.toFixed(3)} style={connectorGap(here)}>
                  {/* `fill` is a share of the whole slot (its node, the gap and this connector), so the colour ends exactly
                      that far along the slot: the node and gap count first, then the connector (milestones.css --mstep-gap). */}
                  <span className="mseg-fill" style={{ width: fill >= 1 ? '100%' : fill <= 0 ? '0%' : `max(0px, calc(${fill.toFixed(4)} * (100% + var(--mnode-size) + var(--mstep-gap)) - var(--mnode-size) - var(--mstep-gap)))` }} />
                </span>
                {here.map((m, k) => (
                  <HandoverMark key={k} marker={m} />
                ))}
              </span>
            </li>
          )
        })}
      </ol>
      <span className="mplan-pct">{view.percent}%</span>
    </div>
  )
}
