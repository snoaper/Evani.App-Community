// The lightning (⚡) on a request's row in the Threads tab (owner's request, 2026-11-01: "a lightning flash, which could be
// toggled on and off, and that would prioritise the work of that task, the grouping of those tasks… both the jobs
// underneath would have priority against any other job across all projects"). On: every heavy job of that request goes
// first in the Computer queue, above every other request and project, By task or By project; other running work steps
// aside at its next safe point (the same stepping aside as By project: src/main/computerQueueCore.ts). Pause, the limit,
// "one always runs" and the CPU-room check apply as before.
//
// Which jobs belong to a request: the same grouping the Threads tab uses for its rows (shownPromptGroups, threadTopics.ts):
// the jobs shown under the row are the ones boosted, so a helper filed under the wrong request but shown in this row is
// boosted with it. Pure: no Electron (tests/computerQueueBoost.test.mjs).

import type { PromptGroup } from './promptGroups'
import { stillGoing } from './workerEnd'
import { handingOver } from './workerSwitch'

export const BOOST_ON_TIP = "Top priority: this is the one top-priority request, so its jobs go first (only one request can have this at a time)"
export const BOOST_MOVE_TIP = "Another request has top priority. Switch this on to give it top priority instead (only one request can have it at a time)"
export const BOOST_OFF_TIP = "Give this request's jobs top priority in the computer queue (they go before every other job, in every project)"
export const BOOST_DONE_TIP = 'This request has finished: nothing is left to prioritise'
// The card shown before the lightning goes on (owner's request, 2026-11-01). Switching it off never asks.
export const BOOST_CARD_TITLE = 'Switch on top priority?'
export const BOOST_CARD_TEXT = 'Heads up: top priority can use extra resources and usage. Other jobs may have to pause, and some of their work may need to be done again.'
export const BOOST_CARD_CANCEL = 'Cancel'
export const BOOST_CARD_OK = 'OK'
export const BOOST_CARD_NEVER = "Don't show this again"

/** What a click on the lightning does: switch off straight away, ask first (switching on), or switch on without the card (owner chose "Don't show this again"). */
export type BoostClick = 'off' | 'ask' | 'on'
export const boostClick = (isOn: boolean, noCard: boolean): BoostClick => (isOn ? 'off' : noCard ? 'on' : 'ask')

export type BoostChoice = 'cancel' | 'ok' | 'never'
/** What a button of the card does: Cancel leaves the lightning off and changes nothing (null); OK switches it on; "Don't show this again" switches it on and saves that the card is not shown again. */
export const boostChoiceResult = (c: BoostChoice): { on: true; noCard: boolean } | null => (c === 'cancel' ? null : { on: true, noCard: c === 'never' })

export const BOOST_LINE = '⚡ top priority'
export const BOOST_SWITCH_LABEL = 'Top priority for this request'

/** One request row of the Threads tab, as the queue needs it. */
export interface BoostRow {
  id: string // the row's id (PromptGroup.id)
  runs: string[] // every worker id of the jobs shown under the row
  done: boolean // every task of it has finished: its boost switches itself off
}

/** The boosted request row: only one request, in any project, has the lightning on at a time. */
export interface BoostView {
  projectId: string
  row: string
  at: number
}

/** The id of one row inside one project. */
export const boostKey = (projectId: string, row: string): string => `${projectId}\n${row}`

/** Every task of the row has finished (ended, nothing handed over or carried on, or archived). A row with no task yet is not done. */
export function rowDone(group: Pick<PromptGroup, 'threads'>, now: number): boolean {
  return group.threads.length > 0 && group.threads.every((t) => !!t.head.archived || (!!t.head.endedAt && !handingOver(t.head, now) && !stillGoing(t.head)))
}

/** The rows of a project's Threads tab, for the queue: the request rows only (a legacy thread has no request to boost). */
export function boostRows(groups: readonly PromptGroup[], now: number): BoostRow[] {
  return groups
    .filter((g) => !!g.request)
    .map((g) => ({ id: g.id, runs: g.threads.flatMap((t) => t.segments.map((s) => s.id)), done: rowDone(g, now) }))
}
