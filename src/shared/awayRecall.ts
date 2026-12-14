// "Recall & apply new answer" (OWN-14): in "While you were away" the owner changes an answer that was decided for
// him, and the new answer goes back to the job that raised the question.
//   still running   one message into its live session; no new job starts
//   finished        its session is resumed with the message as the first prompt
//   can't reopen    a new job starts with the original task and the message
// This file is the words and the record's reading (pure, so the window and the tests load it): the message the job
// gets, the names the window shows, and what the record says happened. Delivery is src/main/awayRecallCore.ts; the
// record is written by src/main/askUserCore.ts (recall).
//
// No extra permission: the message is Evani.App's own notice quoting the owner's answer. It never carries the
// owner-message header (src/shared/ownerWord.ts), so a job can't read it as his approval of anything but the answer
// to that one question; a header look-alike typed into the answer is neutralised like any quoted text.

import type { AskRequest, AutoDecision, AwayOverride, RecallHow } from './askUser'
import type { ThreadMessage } from './types'
import { neutraliseOwnerMarks } from './ownerWord'
import { RECALL_JOB_WORDS } from './bible/owner' // words: the Evani Bible (OWN-14)

type Decided = Pick<AskRequest, 'id' | 'state' | 'options' | 'original' | 'answerOptions'> & { auto: AutoDecision }

// ---- The names the window shows ----

export const RECALL_BUTTON = 'Recall & apply new answer'
export const CHANGED_BY_YOU = 'Changed by you'
export const RECALL_HOW_LABEL: Record<RecallHow, string> = {
  running: 'Sent to running job',
  restarted: 'Job restarted',
  new: 'New job started'
}
export const RECALL_WAITING_LABEL = 'Waiting to send'

// The second tag of a changed decision: how the new answer reached the job, or that it still waits to go.
export const recallTag = (o: Pick<AwayOverride, 'how' | 'waiting'>): string => (o.waiting ? RECALL_WAITING_LABEL : RECALL_HOW_LABEL[o.how])

// The same in a sentence, for the tag's tooltip and the decision's "What changed" card.
export function recallLine(o: Pick<AwayOverride, 'how' | 'waiting'>, who: string): string {
  if (o.waiting) return `Your new answer hasn’t reached ${who} yet: ${o.waiting.replace(/[.\s]+$/, '')}. It sends itself.`
  if (o.how === 'running') return `Your new answer went to ${who} as one message while it was still working.`
  if (o.how === 'restarted') return `${cap(who)} had finished, so it was started again with your new answer.`
  return `${cap(who)} had finished and couldn’t be reopened, so a new job started with its task and your new answer.`
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

// ---- What you can pick ----

// The original choices, as the card showed them, each marked when it is the one that was decided for you (picking that
// one again changes nothing, so it isn't offered).
export function recallChoices(r: Decided): { label: string; index: number; chosen: boolean }[] {
  const options = r.options?.length ? r.options : (r.original.options ?? [])
  const chosen = new Set<number>(r.answerOptions ?? [])
  options.forEach((o, i) => {
    if (r.auto.option && (o === r.auto.option || r.original.options?.[i] === r.auto.option)) chosen.add(i)
  })
  return options.map((label, index) => ({ label, index, chosen: chosen.has(index) }))
}

// What the window sends: one of the original choices (its place), your own instruction, or both (the choice, then
// your words about it).
export interface RecallInput {
  option?: number
  text?: string
}

// Checked against the choices the form showed. Returns the new answer in words, or an error in plain words.
export function checkRecallInput(r: Decided, input: { option?: unknown; text?: unknown } | null | undefined, limit: number): { answer: string; option?: number } | { error: string } {
  const choices = recallChoices(r)
  const text = String(input?.text ?? '').trim().slice(0, limit)
  const picked = typeof input?.option === 'number' && Number.isInteger(input.option) ? input.option : undefined
  if (picked !== undefined) {
    const choice = choices[picked]
    if (!choice) return { error: 'That choice isn’t one of this question’s.' }
    if (choice.chosen && !text) return { error: 'That is the answer it already got. Pick another choice, or write your own instruction.' }
    return { answer: text ? `${choice.label}. ${text}` : choice.label, option: picked }
  }
  if (!text) return { error: 'Pick one of the choices or write your own instruction first.' }
  return { answer: text }
}

// ---- The message the job gets ----

export const RECALL_LEAD = '[Evani.App: the owner changed an answer you were given while they were away]'

const oneLine = (s: string) => String(s ?? '').replace(/\s+/g, ' ').trim()
// Quoted text never carries an owner mark, and can't close its own quotes early.
const quoted = (s: string, max: number) => {
  const t = neutraliseOwnerMarks(oneLine(s)).replace(/"/g, '”')
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

// The original question, the earlier answer, the new answer, then what to do with it (the Bible's words, OWN-14).
// `by`: who decided the earlier answer. Evani.App's own notice from its first word to its last: no owner header.
export function recallText(o: { question: string; id: string; earlier: string; answer: string; by: 'EVANI AI' | 'Evani.App' }): string {
  return [
    RECALL_LEAD,
    `Your question: "${quoted(o.question, 400)}" (ask_user ${oneLine(o.id)})`,
    `The earlier answer, decided by ${o.by} while the owner was away: "${quoted(o.earlier, 400)}"`,
    `The owner's new answer, given in Evani.App's "While you were away" review: "${quoted(o.answer, 4000)}"`,
    RECALL_JOB_WORDS
  ].join('\n')
}

// The one line the orchestrator's chat shows for it (the message itself is for the agent).
export const recallShown = (answer: string): string => `${RECALL_BUTTON}: ${quoted(answer, 300)}`

// ---- Reading the record ----

// How a recalled answer stands, from its message in the thread queue (the record follows it): a fresh helper took it
// ('new'), the orchestrator was handed it to start one ('new'), or it still waits to go; else as it was sent.
export function recallStateOf(m: Pick<ThreadMessage, 'agentId' | 'state' | 'waitingFor' | 'deliveryError' | 'freshFrom' | 'toOrchestrator'>, sent: RecallHow): Pick<AwayOverride, 'how' | 'agentId' | 'waiting'> {
  if (m.freshFrom) return { how: 'new', agentId: m.agentId }
  if (m.toOrchestrator) return { how: 'new' }
  if (m.state === 'queued' && m.waitingFor === 'retry' && m.deliveryError) return { how: sent, waiting: oneLine(m.deliveryError).slice(0, 240) }
  return { how: sent }
}

// Can the answer still be changed? Once: a second recall would cross the first one in the job.
export function recallAvailability(r: Pick<AskRequest, 'state'> & { auto: Pick<AutoDecision, 'followUp' | 'override'> }): { can: boolean; why?: string } {
  if (r.auto.override) return { can: false, why: 'You already changed this answer.' }
  if (r.auto.followUp) return { can: false, why: 'You already answered it yourself.' }
  if (r.state === 'pending') return { can: false, why: 'It still waits for you: answer it in the chat (Show in chat).' }
  return { can: true }
}
