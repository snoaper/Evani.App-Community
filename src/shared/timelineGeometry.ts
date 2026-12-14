// Where everything sits on a thread's timeline bar (MilestoneBar.tsx): one place for the fill and the markers, so
// they always agree with the percentage the bar shows.
//
// The track has one slot per milestone (its node, then the connector leaving it). A slot starts out an equal
// share. Milestones that closed with recorded times (src/shared/milestones.ts stampMilestones) share the room
// those steps take between them by how long each really took (a long build gets a long stretch, a quick check a
// short one), never less than a floor so a quick step's node still has room. Steps not closed yet, and older plans
// with no times, keep equal shares: nothing is known about how long they will take.
//
// The fill is one piece from the left of the track, as long as the share of the bar that is done (the view's own
// percentage: its segments added up, each slot counting as one), whichever steps those are. Before this, each
// slot painted its own fill beside its own node, so a request whose only finished step was its last (an archived
// task whose plan steps were never ticked, then delivered) showed its colour at the right end.
//
// Pure: the same view gives the same geometry. Tests: tests/timelineGeometry.test.mjs.

import type { MilestoneTimes, PlanView } from './milestones'

// The least share of the timed room a closed step keeps, as a part of an even split (0.5: a quarter-minute step
// beside an hour-long one still gets half of what an even share would give it, so its node has room on a narrow card;
// milestones.css also never lets a slot get narrower than its node).
export const TIMED_FLOOR = 0.5

export interface TimelineGeometry {
  slots: number[] // each milestone's share of the track (node + connector), 0 to 1, adding up to 1
  starts: number[] // where each slot (and so its node) starts on the track, 0 to 1
  fill: number // how much of the track is filled, from its left edge, 0 to 1 (= the view's percentage / 100)
  fills: number[] // what that one fill paints on each slot's connector, 0 to 1 (full, part, then empty)
  timed: boolean // some slots were sized by recorded step times
}

const durationOf = (t: MilestoneTimes | undefined, prevDone: number | undefined): number => {
  if (!t || typeof t.doneAt !== 'number') return 0
  const start = typeof t.startedAt === 'number' ? t.startedAt : prevDone
  return typeof start === 'number' && t.doneAt > start ? t.doneAt - start : 0
}

export function timelineGeometry(view: Pick<PlanView, 'nodes' | 'segments'> & { times?: (MilestoneTimes | undefined)[] }): TimelineGeometry {
  const n = view.nodes.length
  if (!n) return { slots: [], starts: [], fill: 0, fills: [], timed: false }
  const seg = (i: number) => Math.min(1, Math.max(0, Number(view.segments[i]) || 0))
  const slots = new Array<number>(n).fill(1 / n)
  // Closed steps with a real recorded duration: done (or skipped) nodes whose slot is full.
  const durations = view.nodes.map((node, i) => {
    if (!(node.look === 'done' || node.look === 'skipped') || seg(i) < 0.999) return 0
    return durationOf(view.times?.[i], view.times?.[i - 1]?.doneAt)
  })
  const timedIdx = durations.flatMap((d, i) => (d > 0 ? [i] : []))
  const timed = timedIdx.length >= 2
  if (timed) {
    // Those steps keep the room they had together (one share each), split by how long each took, above a floor.
    const room = timedIdx.length / n
    const total = timedIdx.reduce((a, i) => a + durations[i], 0)
    const floor = TIMED_FLOOR / timedIdx.length
    for (const i of timedIdx) slots[i] = room * (floor + (1 - TIMED_FLOOR) * (durations[i] / total))
  }
  const starts: number[] = []
  let at = 0
  for (const w of slots) {
    starts.push(at)
    at += w
  }
  // The share that is done, counted the way the view's percentage counts it (each slot one share).
  const fill = Math.min(1, view.nodes.reduce((a, _, i) => a + seg(i), 0) / n)
  // Rounded to a millionth, so a full or half slot reads exactly 1 or 0.5 (no 0.4999999 from the sums).
  const fills = slots.map((w, i) => (w > 0 ? Math.round(Math.min(1, Math.max(0, (fill - starts[i]) / w)) * 1e6) / 1e6 : 0))
  return { slots, starts, fill, fills, timed }
}
