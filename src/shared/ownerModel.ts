// The owner's own model decision for one waiting task, backed by his answered card (OWN-10, OWN-01).
//
// 2026-11-20, Holy Hell: four Fable look tasks waited for Fable's weekly limit (days away). The owner answered "Yes, Opus
// carries on now" on the project's card and "Switch to Opus" to "When Fable runs out on every account, should jobs on Fable
// wait or switch to Opus?", yet no agent route could carry that out: run_worker_on_account was refused as a copy of a task
// being picked back up, thread_restart said there was nothing to restart, thread_archive refused a thread being picked
// back up. Here: an agent may hand Evani.App the owner's card (its id); Evani.App checks the card itself (this project,
// answered by the owner's own click, its answer naming that model or saying to keep waiting), and records the choice on
// the task. The task's one pick-up then carries on in the same thread on that model (or keeps waiting, when he kept it):
// never a second copy. An agent's own words never count.
//
// Pure: no Electron, no state.
import { FALLBACK_EFFORT, isFableModel, type ModelFallback } from './modelFallback'

export interface OwnerModelChoice {
  model: string // the model the owner chose for this task (its own model when `keep`)
  effort?: string
  keep?: boolean // he kept it on its own model: it waits for that model's room, with no fallback
  card: string // the card his answer is on
  at: number // when he answered
}

// The card facts the check reads (an AskRequest's).
export interface OwnerCardFacts {
  id: string
  projectId: string
  state: string
  answer?: string
  answeredAt?: number
  auto?: unknown
  decidedBy?: 'user' | 'tess' | 'auto'
  question?: string
  original?: { question?: string; options?: string[] }
}

const FAMILY = /\b(fable|opus|sonnet|haiku)\b/gi
export const modelFamily = (m: string | undefined | null): string | undefined => (m ? /fable|opus|sonnet|haiku/i.exec(m)?.[0].toLowerCase() : undefined)
const familiesIn = (text: string): string[] => [...new Set([...text.matchAll(FAMILY)].map((x) => x[1].toLowerCase()))]
const WAIT_WORDS = /\b(wait|waits|waiting|keep|kept|stay|stays|hold)\b/i
const YES = /^\s*(yes|yeah|yep|ok|okay|sure|go ahead|do it|please do)\b/i
const NO = /^\s*(no|nope|don'?t|do not|not now)\b/i

// The model id for a family the owner named, beside the run's own model (its id when it is the same family).
export const MODEL_IDS: Record<string, string> = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5' }

export type CardCheck = { ok: true; choice: OwnerModelChoice } | { ok: false; why: string }

// Does this answered card back moving `runModel` work to `want` (a family or model id), or keeping it (want = its own)?
// `want` undefined: whatever the answer names. Checked against the card itself, never the agent's words.
export function ownerCardBacks(card: OwnerCardFacts | undefined, o: { projectId: string; runModel: string; want?: string; effort?: string; now: number }): CardCheck {
  if (!card) return { ok: false, why: 'There is no card with that id. Give the id of the owner\'s answered card in this project (owner_card).' }
  if (card.projectId !== o.projectId) return { ok: false, why: 'That card belongs to another project; only a card in this project backs a change here.' }
  if (card.state !== 'answered' || !card.answer?.trim()) return { ok: false, why: 'That card has no answer from the owner yet.' }
  // Only his own click: never one Evani.App or EVANI AI gave while he was away.
  if (card.auto || (card.decidedBy && card.decidedBy !== 'user')) return { ok: false, why: 'That card was answered by Evani.App while the owner was away, not by the owner, so it can\'t back a model change.' }
  const answer = card.answer.trim()
  const asked = [card.original?.question, card.question].filter(Boolean).join(' ')
  const from = modelFamily(o.runModel)
  const want = modelFamily(o.want) ?? (o.want ? o.want.toLowerCase() : undefined)
  if (NO.test(answer) && !familiesIn(answer).length) return { ok: false, why: `The owner answered "${clip(answer)}" on that card: it doesn't back a change.` }
  const named = familiesIn(answer)
  // The model his answer chose: the one it names (the last other than the run's own when it names several: "Switch from
  // Fable to Opus"); a bare "Yes" takes the one model the question names besides the run's own.
  let chosen = named.filter((f) => f !== from).pop() ?? (named.includes(from ?? '') ? from : undefined)
  if (!chosen && YES.test(answer)) { const q = familiesIn(asked).filter((f) => f !== from); if (q.length === 1) chosen = q[0] }
  if (!chosen) return { ok: false, why: `The owner's answer on that card ("${clip(answer)}") names no model, so it can't back a model change.` }
  if (want && chosen !== want) return { ok: false, why: `The owner's answer on that card ("${clip(answer)}") chose ${cap(chosen)}, not ${cap(want)}.` }
  const at = card.answeredAt ?? o.now
  if (chosen === from) {
    // Its own model named: only an answer that says to keep or wait for it keeps it there.
    if (!WAIT_WORDS.test(answer)) return { ok: false, why: `The owner's answer on that card ("${clip(answer)}") doesn't say to keep it on ${cap(chosen)}.` }
    return { ok: true, choice: { model: o.runModel, keep: true, card: card.id, at } }
  }
  const model = MODEL_IDS[chosen]
  if (!model) return { ok: false, why: `${cap(chosen)} isn't a model a task can be moved to here (Opus or Sonnet).` }
  // Fable's move is always to extra-high (OWN-10); another keeps the effort the agent asked, else extra-high.
  return { ok: true, choice: { model, effort: isFableModel(o.runModel) ? FALLBACK_EFFORT : o.effort ?? FALLBACK_EFFORT, card: card.id, at } }
}

const clip = (s: string) => s.replace(/\s+/g, ' ').slice(0, 80)
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

// The model a task's pick-up runs on: the owner's own choice for it first (a switch, or keep: no fallback), else the
// automatic fallback (OWN-10: Fable with no room anywhere moves to Opus extra-high). Undefined: its own model.
// ownRoomNow: does the task's own model have measured room on some account now? The owner's switch away from Fable
// answered "Fable has no room anywhere: should Opus carry on?", so it holds only while that is true: once any account
// has Fable room again it has ended, and the task picks up on Fable, the owner's choice for the work (2026-11-20: after
// Account 3's reset, Holy Hell's four Fable look tasks must not move to Opus at the next restart).
export function pickUpModel(run: { model?: string; task?: string; ownerModel?: OwnerModelChoice }, fallback: () => ModelFallback | undefined, ownRoomNow?: (model: string) => boolean): ModelFallback | undefined {
  const own = run.ownerModel
  if (own && run.model) {
    if (own.keep) return modelFamily(own.model) === modelFamily(run.model) ? undefined : fallback()
    if (isFableModel(run.model) && ownRoomNow?.(run.model)) return fallback()
    if (modelFamily(own.model) !== modelFamily(run.model)) {
      const effort = own.effort ?? FALLBACK_EFFORT
      const what = run.task ? `"${run.task.replace(/\s+/g, ' ').trim().slice(0, 80)}"` : 'This task'
      return { model: own.model, effort, from: run.model, notice: `${what} carries on on ${cap(modelFamily(own.model) ?? own.model)} instead of ${cap(modelFamily(run.model) ?? run.model)}, as the owner chose on his card.` }
    }
  }
  return fallback()
}
