// The owner's card answer lifts a stop (2026-11-08, thread aad9972c12b9513da: archived "You stopped it" after a hand-over
// the owner had just answered "Yes, carry on building it" for; thread_restart and run_worker_on_account then refused it).
//
// Only the owner's own answer on a card, as Evani.App recorded it (askUserCore.ts ownerAnswered: decidedBy 'user', never
// an away or EVANI AI decision), with that card's id, lifts a stop, and only for a thread the card names (its id or its
// task, or the card was that thread's own question), when the answer says to carry on that work. An agent's or the
// orchestrator's own words (a message, a tool argument, a report) never reach here, whatever they say: a real Stop stays
// binding (TOOL-01). A thread the owner archived himself stays archived: only his Restore lifts that (ownerArchive.ts).
//
// Pure: no Electron (tests/ownerStopLift.test.mjs). The wiring: activity.ts liftStopsForOwnerCard.

import { stopHolds, type WorkerEnd } from './workerEnd'

export interface LiftCard {
  cardId: string
  agentId: string // whose card it was: a thread's run id, or 'orchestrator'
  question: string // the card's question (and its reason and context): what the owner answered
  answer: string // the owner's own answer
  askedAt?: number // when the card was raised: only a stop from before it (and within a day) can be the one it asks about
}

export interface LiftRun {
  id: string
  task?: string
  end?: Pick<WorkerEnd, 'kind' | 'by' | 'restored' | 'at'>
  archived?: { byUser?: boolean }
}

const norm = (s: string): string => s.toLowerCase().replace(/[‘’`]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim()

const NO = /^(?:no|nope|nah|don'?t|do not|stop|leave|cancel|not|never|archive|drop|skip|abandon|wait|hold)\b/
const NOT_CARRY = /\b(?:don'?t|do not|not|never|no need to|stop)\s+(?:\w+\s+)?(?:carry|continue|resume|restart|go on|keep|pick|start|finish)/
const CARRY = /\b(?:carry on|carry it on|continue|resume|restart|keep going|keep (?:on )?(?:building|working)|pick (?:it |this |that )?(?:back )?up|start (?:it |this |that )?again|go on with|finish (?:it|this|that|the (?:job|work|task|build))|get (?:it |this |that )?going)\b/
const YES = /^(?:yes|yep|yeah|yup|ok|okay|sure|approve[d]?|go ahead|go on|do it|please do)\b/
const AGAINST = /\b(?:archive|stop|drop|cancel|abandon|delete|remove|leave it|close)\b/

// Does the owner's answer say to carry that work on? Its own words (carry on, continue, resume, restart…), or a plain yes
// to a card that asked exactly that (and asked nothing about stopping or archiving it).
export function saysCarryOn(question: string, answer: string): boolean {
  const a = norm(answer)
  if (!a || NO.test(a) || NOT_CARRY.test(a)) return false
  if (CARRY.test(a)) return true
  const q = norm(question)
  return YES.test(a) && CARRY.test(q) && !AGAINST.test(q.replace(CARRY, ' '))
}

const DAY_MS = 24 * 3600_000
const ABOUT_STOP = /\bstop(?:ped|s)?\b|\bhanded (?:it )?over\b|\bhand-?over\b|\barchived\b/
const COMMON = new Set(['make', 'with', 'that', 'this', 'from', 'into', 'about', 'build', 'building', 'their', 'there', 'them', 'then', 'than', 'what', 'when', 'were', 'have', 'your', 'the', 'and', 'for', 'add', 'fix'])
const wordsOf = (s: string): string[] => norm(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !COMMON.has(w))

// The threads (run ids) this card answer lifts a stop for: stopped and not yet restored or lifted, not archived by the
// owner himself, and the card's own: its asker, or named by its id or task title. Cards are written in plain words
// (ASK-03) and rarely name either, so an orchestrator's card that asks about a stop ("The meadow Scene job stopped just
// as its helper handed over… Shall I carry on building it?") is about the one thread stopped before it was raised, or,
// with several, the one whose task shares the most words with the card (a tie lifts none). Empty when the answer
// doesn't say to carry on.
export function stopLiftTargets(runs: readonly LiftRun[], card: LiftCard): string[] {
  if (!card.cardId || !saysCarryOn(card.question, card.answer)) return []
  const q = norm(card.question)
  const held = runs.filter((r) => stopHolds(r) && !r.archived?.byUser)
  const named = held.filter((r) => {
    if (r.id === card.agentId) return true
    if (r.id.length >= 8 && q.includes(r.id.toLowerCase())) return true
    const task = norm(r.task ?? '')
    return task.length >= 12 && q.includes(task)
  })
  if (named.length) return named.map((r) => r.id)
  if (card.agentId !== 'orchestrator' || !ABOUT_STOP.test(q)) return []
  const before = held.filter((r) => card.askedAt === undefined || (r.end?.at !== undefined && r.end.at <= card.askedAt && card.askedAt - r.end.at <= DAY_MS))
  if (before.length === 1) return [before[0].id]
  const qWords = new Set(wordsOf(q))
  const scored = before.map((r) => ({ id: r.id, n: new Set(wordsOf(r.task ?? '').filter((w) => qWords.has(w))).size })).sort((a, b) => b.n - a.n)
  return scored.length && scored[0].n > 0 && (scored.length === 1 || scored[0].n > scored[1].n) ? [scored[0].id] : []
}

// The line its lift is logged with (and kept on the thread's end).
export const liftLine = (runId: string, card: LiftCard): string =>
  `The owner's answer on card ${card.cardId} ("${card.answer.replace(/\s+/g, ' ').trim().slice(0, 120)}") lifted the stop on ${runId}.`
