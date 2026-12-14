// The repaired card: see ASK-18 (src/shared/bible/cards.ts). The card gate (cardGateCore.ts) calls
// repairAskCard for a second unclear ask_user card, so the owner gets the agent's real decision.
//
//   ownChoices  keeps the agent's labels when they are plain, fills in missing or technical lines,
//               keeps its recommendation (else picks a No or a "keep it as it is" label); null unless
//               the result passes askCardProblems and, for an approval, decisionCardProblem.
//   yesNo       the fallback: REPAIR_YES / REPAIR_NO on repairedQuestion, REPAIR_NO recommended.
//
// Nothing here answers a card. Pure, no model, zero tokens. tests/cardRepair.test.mjs.

import { ASK_LIMITS, recommendedIndexes } from './askUser'
import { askCardProblems, isVisibleText, situationProblems, type AskCardArgs } from './cardContract'
import { explicitDecision } from './decisionCard'
import { allowQuestion } from './decisionAction'
import { decisionCardProblem, isApprovalCard, isNoOption, isYesOption } from './decisionRule'
import { isApprovalAsk } from './unclearQuestion'

export interface RepairedAsk {
  question: string
  reason: string
  options: string[]
  option_descriptions: string[]
  recommended: string
  recommended_reason: string
  situation?: string // ASK-20: the agent's own situation line, kept when plain
}

const words = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(words) : [])
const plain = (t: string, min: number, max: number): boolean => t.length >= min && t.length <= max && isVisibleText(t)

export const REPAIR_YES = 'Yes, go ahead'
export const REPAIR_NO = 'No, skip it'
export const SAFEST_WHY = 'It’s the safest choice: nothing changes until you say yes.'
export const SAFEST_KEEP_WHY = 'It’s the safest choice: it changes the least, and you can still pick the other later.'
const THEIR_PICK_WHY = 'It’s the choice it suggested.'
// A choice that leaves things as they are ("Keep the current colours", "Not now", "Leave it"): the safest, when none is named.
const SAFE_CHOICE = /^(?:keep|leave|not now|wait|stay|cancel|stop|skip)\b|\b(?:as (?:it|they) (?:is|are)|unchanged|current (?:one|version|look|colou?rs?|setting))\b/i

const subjectOf = (who: 'helper' | 'orchestrator') => (who === 'orchestrator' ? 'your orchestrator' : 'this helper')

// A question a Yes or a No answers ("Should I …?", "Allow …?", "Do you want …?").
const YES_NO = /^(?:should|shall|can|could|may|might|do|does|did|is|are|was|were|will|would|has|have|allow|want|ok|okay)\b/i

// One plain question, at most the card's length, that a person can answer without the agent's context.
function goodQuestion(t: string, yesNo: boolean): string {
  const q = explicitDecision(t)
  if (!q || q.length > ASK_LIMITS.question || !isVisibleText(q) || (q.match(/\?/g) ?? []).length !== 1) return ''
  return !yesNo || YES_NO.test(q) ? q : ''
}

// The last plain question inside longer text ("I've checked the files. Should I publish the page?").
function lastQuestion(t: string, yesNo: boolean): string {
  const parts = t.split(/(?<=[.!?])\s+/).filter((s) => s.endsWith('?'))
  for (let i = parts.length - 1; i >= 0; i--) {
    const q = goodQuestion(parts[i], yesNo)
    if (q) return q
  }
  return ''
}

// The agent's own question, when it can be used on the card ('' when it can't).
export function ownQuestion(args: AskCardArgs, yesNo: boolean): string {
  const allow = allowQuestion(args.action)
  if (allow && goodQuestion(allow, true)) return allow
  const asked = words(args.question)
  return goodQuestion(asked, yesNo) || lastQuestion(asked, yesNo)
}

// The question for the repaired card: the agent's own when it can be used, else one built from its step.
export function repairedQuestion(args: AskCardArgs, p: { who: 'helper' | 'orchestrator'; step?: string; yesNo: boolean }): string {
  const own = ownQuestion(args, p.yesNo)
  if (own) return own
  const subject = subjectOf(p.who)
  const step = p.step && plain(p.step, 3, 120) ? p.step : ''
  return step ? `Should ${subject} go ahead with “${step}”?` : `Should ${subject} go ahead with the step it is asking about?`
}

function repairedReason(args: AskCardArgs, who: 'helper' | 'orchestrator'): string {
  const own = words(args.reason)
  if (plain(own, 5, ASK_LIMITS.reason)) return own
  return `${who === 'orchestrator' ? 'Your orchestrator' : 'This helper'} needs your answer before it takes this step. What it wrote is under Details.`
}

// 1. The agent's own choices, made plain. null when they can't be used as they are.
function ownChoices(args: AskCardArgs, p: { who: 'helper' | 'orchestrator'; step?: string }, approval: boolean): RepairedAsk | null {
  const options = list(args.options)
  if (options.length < 2 || options.length > ASK_LIMITS.options) return null
  if (options.some((o) => !plain(o, 1, ASK_LIMITS.option)) || new Set(options.map((o) => o.toLowerCase())).size !== options.length) return null
  const given = list(args.option_descriptions)
  const descriptions = options.map((o, i) => {
    const d = given.length === options.length ? given[i] : ''
    if (plain(d, 5, 400)) return d
    if (isNoOption(o)) return 'It does not take this step. Nothing changes, and it tells you what it skipped.'
    return `It goes ahead with “${o}”.`
  })
  const named = recommendedIndexes(options, args.recommended)[0]
  const no = options.findIndex(isNoOption)
  const safe = no >= 0 ? no : options.findIndex((o) => SAFE_CHOICE.test(o))
  const pick = named !== undefined ? named : safe
  if (pick < 0) return null // no recommendation and no safe choice to recommend: the Yes/No card instead
  const ownWhy = words(args.recommended_reason)
  const why =
    named !== undefined ? (plain(ownWhy, 5, ASK_LIMITS.recommendedWhy) ? ownWhy : THEIR_PICK_WHY) : no >= 0 ? SAFEST_WHY : SAFEST_KEEP_WHY
  // Choices other than a Yes and a No need the agent's own question: a built "Should it go ahead …?" wouldn't fit them.
  const yesNoChoices = options.some(isYesOption) && options.some(isNoOption)
  if (!yesNoChoices && !ownQuestion(args, false)) return null
  const card: RepairedAsk = {
    question: repairedQuestion(args, { ...p, yesNo: yesNoChoices }),
    reason: repairedReason(args, p.who),
    options,
    option_descriptions: descriptions,
    recommended: options[pick],
    recommended_reason: why
  }
  if (askCardProblems(card).length) return null
  if (approval && decisionCardProblem(card).problem) return null
  return card
}

// 2. A Yes and a No on the agent's own question; the No is the safest choice and is recommended.
function yesNo(args: AskCardArgs, p: { who: 'helper' | 'orchestrator'; step?: string }): RepairedAsk {
  return {
    question: repairedQuestion(args, { ...p, yesNo: true }),
    reason: repairedReason(args, p.who),
    options: [REPAIR_YES, REPAIR_NO],
    option_descriptions: [
      'It goes ahead with this step, and nothing more.',
      'It does not take this step. Nothing changes; it carries on with the rest and tells you what it skipped.'
    ],
    recommended: REPAIR_NO,
    recommended_reason: SAFEST_WHY
  }
}

// The repaired card for an unclear ask_user call: always a plain, complete decision the owner can answer.
export function repairAskCard(args: AskCardArgs, p: { who: 'helper' | 'orchestrator'; step?: string }): RepairedAsk {
  const approval = isApprovalAsk(args) || isApprovalCard(args)
  const card = ownChoices(args, p, approval) ?? yesNo(args, p)
  // ASK-20: the agent's own situation line stays with its question when it is plain (the review window shows it).
  const situation = words(args.situation)
  return situation && !situationProblems(situation).length ? { ...card, situation } : card
}
