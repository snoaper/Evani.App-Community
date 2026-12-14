// The Threads legend (owner's request, 2026-11-08: "a little button ... which just says legend ... and when you
// click it, it's just a pop-up and it shows all the legends, basically for the shapes"): what every shape on a
// thread row means, in plain words. The pop-up (components/ThreadsLegend.tsx) draws each entry with the same
// component the rows use; this file only holds the words, keyed by the rows' own status types so a new status
// cannot be added without a legend entry (the Records below stop compiling; tests/threadsLegend.test.mjs fails).
//
//   Step shapes  one per milestone type  (shared/milestones.ts MILESTONE_SHAPES: the name and shape are read from it)
//   Step states  how a shape is filled   (shared/milestones.ts NodeLook; its words from lookWords)
//   Status chips the row's one status    (shared/runStatus.ts RunStatusKind)
//   Marks        on the line between steps
//
// Not covered: the section headings (Waiting, Needs help ...), by the owner's choice. Plain logic, no React.

import { MILESTONE_SHAPES, MILESTONE_TYPES, lookWords, type MilestoneType, type NodeLook } from './milestones'
import type { RunStatusKind } from './runStatus'

export const LEGEND_STEP_SHAPES: Record<MilestoneType, string> = {
  research: 'Looking things up and working out what is needed.',
  plan: 'Deciding how to do it.',
  build: 'Making the change.',
  test: 'Running the checks to see it works.',
  review: 'Looking the result over.',
  fix: 'Putting right something that was wrong.',
  release: 'Handing the finished work over.',
  other: 'Any other step.'
}

export const LEGEND_STEP_STATES: Record<NodeLook, string> = {
  todo: 'Not started yet: an empty outline.',
  current: 'The step it is on now: a ring round the shape.',
  done: 'Finished: the shape is filled in.',
  waiting: 'Waiting for you: half filled, with a ring.',
  blocked: 'Stuck on something: crossed out.',
  stopped: 'Stopped before it got there: a slash through it.',
  skipped: 'Left out on purpose: faded.'
}
// The order the states read in: the life of a step, then the ways it can stop.
export const LEGEND_STEP_STATE_ORDER: NodeLook[] = ['todo', 'current', 'done', 'waiting', 'blocked', 'stopped', 'skipped']

// One sample of each status chip: the word as a row shows it (src/shared/runStatus.ts words) and what it means.
export const LEGEND_CHIPS: Record<RunStatusKind, { text: string; meaning: string }> = {
  running: { text: 'Running', meaning: 'Working right now. The green dot pulses gently.' },
  quiet: { text: 'Quiet', meaning: 'Alive, but nothing new for a few minutes. Often a long step.' },
  stuck: { text: 'Stuck', meaning: 'Nothing for a long while and no sign of life. It may need a nudge.' },
  you: { text: 'Waiting for you', meaning: 'It has a question, or needs your go-ahead.' },
  others: { text: 'Waiting for other work', meaning: 'Queued for its tab, or waiting for other work or a free computer slot. It carries on by itself.' },
  paused: { text: 'Paused', meaning: 'Held on purpose. It carries on when you press Resume.' },
  stopped: { text: 'Stopped', meaning: 'Ended before it finished.' },
  finished: { text: 'Finished', meaning: 'Done, superseded by a newer round, or archived (taken out of the list).' }
}
export const LEGEND_CHIP_ORDER: RunStatusKind[] = ['running', 'quiet', 'stuck', 'you', 'others', 'paused', 'stopped', 'finished']

export const LEGEND_MARKS = {
  handover: { text: 'A fresh worker took over the job here, at the point it had reached.' },
  review: { text: 'A review of the work was sent in here. Faded and dashed: a partial one.' }
} as const

export interface LegendRow {
  key: string
  label: string
  meaning: string
}
export interface LegendSection {
  id: 'shapes' | 'states' | 'chips' | 'marks'
  title: string
  rows: LegendRow[]
}

// Every entry, in reading order. The labels come from the rows' own tables (names and shapes from
// MILESTONE_SHAPES, state words from lookWords).
export function legendSections(): LegendSection[] {
  return [
    {
      id: 'shapes',
      title: 'Step shapes',
      rows: MILESTONE_TYPES.map((t) => ({ key: t, label: `${MILESTONE_SHAPES[t].name} · ${MILESTONE_SHAPES[t].shape}`, meaning: LEGEND_STEP_SHAPES[t] }))
    },
    {
      id: 'states',
      title: 'How a step is drawn',
      rows: LEGEND_STEP_STATE_ORDER.map((l) => ({ key: l, label: lookWords(l)[0].toUpperCase() + lookWords(l).slice(1), meaning: LEGEND_STEP_STATES[l] }))
    },
    {
      id: 'chips',
      title: 'Status under a thread',
      rows: LEGEND_CHIP_ORDER.map((k) => ({ key: k, label: LEGEND_CHIPS[k].text, meaning: LEGEND_CHIPS[k].meaning }))
    },
    {
      id: 'marks',
      title: 'Marks on the line',
      rows: [
        { key: 'handover', label: 'Handover', meaning: LEGEND_MARKS.handover.text },
        { key: 'review', label: 'Review', meaning: LEGEND_MARKS.review.text }
      ]
    }
  ]
}
