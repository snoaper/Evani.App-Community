// The card contract: what every NEW decision card must say before it reaches the user
// (ask_user cards with choices, a worker report that needs a decision, Evani.App's own
// fallback card). The user's standard (the card rule, ASK-03): a single plain yes-or-no or
// this-or-that question, why it is asking, what each option would do, and a recommendation
// with its reason. Checked by plain rules (no model, zero tokens):
//
//   question     one plain question that states the exact choice (decisionCard.ts explicitDecision)
//   reason       why it is asking, in plain words
//   options      2-5, each a plain label and what happens if the user picks it
//   recommended  one of the options, with a one-line plain reason (at most 160 characters)
//   details      technical detail (file names, paths, code, versions): only here, shown
//                under the card's closed Details section
//
// visibleTextProblems is the plain-text rule for anything on a card's face: plainWords.ts
// jargonHits (file names, paths, code, commands, technical words, requests to read
// technical things) plus version numbers and commit codes. Web addresses stay allowed.
// Cards already saved are never re-checked (the rules apply to new cards only).
// Pure: no Electron. tests/cardContract.test.mjs.

import { z } from 'zod'
import { jargonHits, type JargonKind } from './plainWords'
import { explicitDecision } from './decisionCard'
import { ASK_LIMITS, recommendedIndexes, recommendedReasonsFor } from './askUser'
import { RECOMMEND_SAFEST } from './plainCard'
import { allowQuestion, isUnclearOptions, LEGACY_UNCLEAR, undecidedStep, unclearSkipLabel, UNCLEAR_EXPLAIN, UNCLEAR_SKIP_GENERIC, UNCLEAR_STOP, type StepSources } from './decisionAction'

const text = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')

// ---- Visible text ----

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi
const VERSION_RES: RegExp[] = [
  /\bv\d+(?:\.\d+)*\b/gi, // v2, v1.2
  /\b\d+\.\d+\.\d+(?:\.\d+)*\b/g, // 1.2.3, 2.0.292
  /\b(?:version|build|release)\s+\d+(?:\.\d+)*\b/gi // version 4, build 2.1
]

const KIND_WORDS: Record<JargonKind, (hit: string) => string> = {
  file: (hit) => `names a file ("${hit}")`,
  path: (hit) => `shows a folder path ("${hit}")`,
  code: (hit) => `shows code or a command ("${hit}")`,
  jargon: (hit) => `uses the technical word "${hit}"`,
  'tech-ask': (hit) => `asks the user to read or judge something technical ("${hit}")`
}

// What makes this text unfit for a card's face, in plain words for the agent ([] when it is fine).
export function visibleTextProblems(value: unknown): string[] {
  const t = text(value)
  if (!t) return []
  const out: string[] = []
  for (const hit of jargonHits(t)) out.push(KIND_WORDS[hit.kind](hit.text.slice(0, 60)))
  const bare = t.replace(URL_RE, ' ')
  for (const re of VERSION_RES) {
    re.lastIndex = 0
    for (const m of bare.matchAll(re)) out.push(`shows a version number ("${m[0]}")`)
  }
  // A commit or change code (7 to 40 letters a-f and digits, with at least one of each).
  for (const m of bare.matchAll(/\b[0-9a-f]{7,40}\b/gi)) {
    if (/\d/.test(m[0]) && /[a-f]/i.test(m[0])) out.push(`shows a commit code ("${m[0]}")`)
  }
  return [...new Set(out)].slice(0, 4)
}

export const isVisibleText = (value: unknown): boolean => visibleTextProblems(value).length === 0

// ---- ASK-20: the situation a decision comes from ----
// The owner reads a decision later, often while away (src/shared/awayReview.ts contextOf): the card must say which job
// asks and what was happening, in plain words, not only the bare question.

export const SITUATION_MIN = 20
export const SITUATION_MAX = 400
export const SITUATION_MISSING =
  'The situation is missing: say in one or two plain sentences which job you are doing and what was happening when this came up ' +
  '(for example "I am rebuilding the disk clean-up. It found files it cannot identify, like stray pictures and notes."), so the user can judge the choice without opening your thread.'

// What is wrong with a situation line ([] when it is fine). Missing counts only when `required`.
export function situationProblems(value: unknown, required = false): string[] {
  const t = text(value)
  if (!t) return required ? [SITUATION_MISSING] : []
  const out: string[] = []
  if (t.length < SITUATION_MIN) out.push(`The situation is too short: ${SITUATION_MISSING.slice('The situation is missing: '.length)}`)
  if (t.length > SITUATION_MAX) out.push(`The situation is too long (at most ${SITUATION_MAX} characters).`)
  for (const p of visibleTextProblems(t)) out.push(`The situation ${p}: keep that under Details.`)
  return out
}

// ---- The decision card ----

export interface DecisionCard {
  question: string
  reason: string
  options: { label: string; effect: string }[]
  recommended: number // its place in options, from 0
  recommendedWhy: string
  details?: string // technical detail, shown only under Details
  situation?: string // ASK-20: which job asks and what was happening (a report block's Situation line)
}

// Loose input (an ask_user call, a parsed report block): anything may be missing or wrong.
export interface DecisionCardInput {
  question?: unknown
  reason?: unknown
  options?: { label?: unknown; effect?: unknown }[]
  recommended?: number // undefined: none named, or it named no option
  recommendedWhy?: unknown
  details?: unknown
  situation?: unknown
}

export { RECOMMEND_SAFEST }

const plainField = (what: string, min: number, max: number) =>
  z.string()
    .min(min, `${what} is missing.`)
    .max(max, `${what} is too long (at most ${max} characters).`)
    .superRefine((t, ctx) => {
      for (const p of visibleTextProblems(t)) ctx.addIssue({ code: 'custom', message: `${what} ${p}: keep that under Details.` })
    })

export const decisionCardSchema = z
  .object({
    question: plainField('The question', 8, ASK_LIMITS.question),
    reason: plainField('The reason (why you are asking)', 5, ASK_LIMITS.reason),
    options: z
      .array(z.object({ label: z.string(), effect: z.string() }))
      .min(2, 'Give at least two options (for example a Yes and a No), each with what happens if the user picks it.')
      .max(ASK_LIMITS.options, `Give at most ${ASK_LIMITS.options} options.`),
    recommended: z.number().int().optional(),
    recommendedWhy: z.string(),
    details: z.string().max(4000, 'The details are too long (at most 4000 characters).').optional(),
    situation: z.string().optional()
  })
  .superRefine((card, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message })
    // One clear question that states the exact choice (not a status, not "needs a decision").
    if (card.question && isVisibleText(card.question)) {
      if (!explicitDecision(card.question)) {
        issue('The question is not one clear question: write the exact choice as one plain question that ends with a question mark (for example "Should the shop show prices with tax included?"), not a status or "needs a decision".')
      } else if ((card.question.match(/\?/g) ?? []).length > 1) {
        issue('The question asks more than one thing: ask one question per card.')
      }
    }
    const labels = new Set<string>()
    card.options.forEach((o, i) => {
      const n = `Option ${i + 1}`
      if (!o.label) issue(`${n} has no label.`)
      else if (o.label.length > ASK_LIMITS.option) issue(`${n}'s label is too long (at most ${ASK_LIMITS.option} characters).`)
      for (const p of visibleTextProblems(o.label)) issue(`${n}'s label ${p}: keep that under Details.`)
      if (o.effect.length < 5) issue(`${n} does not say what happens if the user picks it.`)
      else if (o.effect.length > 400) issue(`${n}'s effect is too long (at most 400 characters).`)
      for (const p of visibleTextProblems(o.effect)) issue(`${n}'s effect ${p}: keep that under Details.`)
      const key = o.label.toLowerCase()
      if (key && labels.has(key)) issue(`${n} has the same label as another option.`)
      labels.add(key)
    })
    if (card.situation) for (const p of situationProblems(card.situation)) issue(p)
    if (card.recommended === undefined) issue(`No recommended option. ${RECOMMEND_SAFEST}`)
    else if (card.recommended < 0 || card.recommended >= card.options.length) {
      issue(`The recommended option is not one of the options. ${RECOMMEND_SAFEST}`)
    }
    if (card.recommended !== undefined) {
      if (card.recommendedWhy.length < 5) issue(`The recommendation has no reason. ${RECOMMEND_SAFEST}`)
      else if (card.recommendedWhy.length > ASK_LIMITS.recommendedWhy) issue(`The recommendation's reason is too long: one line, at most ${ASK_LIMITS.recommendedWhy} characters.`)
      for (const p of visibleTextProblems(card.recommendedWhy)) issue(`The recommendation's reason ${p}: keep that under Details.`)
    }
  })

export type CardCheck = { ok: true; card: DecisionCard } | { ok: false; problems: string[] }

// Is this a complete, plain decision card? Its problems are worded for the agent that wrote it.
export function checkDecisionCard(input: DecisionCardInput): CardCheck {
  const details = text(input.details)
  const situation = text(input.situation)
  const candidate = {
    question: text(input.question),
    reason: text(input.reason),
    options: (Array.isArray(input.options) ? input.options : []).map((o) => ({ label: text(o?.label), effect: text(o?.effect) })),
    recommended: typeof input.recommended === 'number' ? input.recommended : undefined,
    recommendedWhy: text(input.recommendedWhy),
    ...(details ? { details } : {}),
    ...(situation ? { situation } : {})
  }
  const parsed = decisionCardSchema.safeParse(candidate)
  if (parsed.success) return { ok: true, card: parsed.data as DecisionCard }
  return { ok: false, problems: [...new Set(parsed.error.issues.map((i) => i.message))] }
}

// The problems as one message for the agent.
export const problemsText = (problems: readonly string[]): string =>
  problems.map((p, i) => `${i + 1}. ${p}`).join(' ')

// ---- ask_user calls ----

export interface AskCardArgs {
  action?: unknown // template: "publishing the shop page" builds the headline "Allow publishing the shop page?"
  question?: unknown
  reason?: unknown
  impact_if_unanswered?: unknown
  options?: unknown
  option_descriptions?: unknown
  recommended?: unknown
  recommended_reason?: unknown
  recommended_reasons?: unknown
  option_buttons?: unknown // template: the send button's words for each option ("Publish it", "Keep it private")
  situation?: unknown // ASK-20: which job asks and what was happening
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(text) : [])

// A question followed by a short plain fact ("Should I test the models now? It uses about $4 of
// your credits.") is clear to a person: the fact moves to the start of the reason, so the card
// asks the one question and still says it. Nothing else changes, and nothing moves when the
// question already ends with its question mark, asks more than one thing, or the fact is long.
const TRAILING_FACT_MAX = 200
export function tidyAskArgs<T extends AskCardArgs>(given: T): T {
  const args = fillAskTemplate(given)
  const question = text(args?.question)
  if (!question || question.endsWith('?')) return args
  const marks = question.match(/\?/g) ?? []
  if (marks.length !== 1) return args
  const at = question.indexOf('?') + 1
  const head = question.slice(0, at).trim()
  const fact = question.slice(at).trim()
  if (!fact || fact.length > TRAILING_FACT_MAX || !/^[A-Z0-9"“'(£$€]/.test(fact)) return args
  const reason = text(args.reason)
  const joined = reason ? `${/[.!]$/.test(fact) ? fact : `${fact}.`} ${reason}` : fact
  if (joined.length > ASK_LIMITS.reason) return args
  return { ...args, question: head, reason: joined }
}

// The template fields filled in: an `action` builds the "Allow <action>?" headline (it wins over a
// question, so an approval always reads the same way). Nothing else changes.
export function fillAskTemplate<T extends AskCardArgs>(args: T): T {
  const headline = allowQuestion(args?.action)
  return headline ? { ...args, question: headline } : args
}

// An ask_user call's fields as a decision card (the first recommended option, if several).
export function decisionFromAsk(args: AskCardArgs): DecisionCardInput {
  const options = strings(args.options)
  const descriptions = strings(args.option_descriptions)
  const first = recommendedIndexes(options, args.recommended)[0]
  const why = text(args.recommended_reason) || (first !== undefined ? recommendedReasonsFor(options, args.recommended_reasons)[first] ?? '' : '')
  return {
    question: args.question,
    reason: args.reason,
    options: options.map((label, i) => ({ label, effect: descriptions.length === options.length ? descriptions[i] : '' })),
    ...(first !== undefined ? { recommended: first } : {}),
    recommendedWhy: why,
    ...(text(args.situation) ? { situation: args.situation } : {})
  }
}

// What an agent's ask_user card is missing ([] when it may be shown). Cards with choices
// get the whole contract; a question with no choices (a piece of information only the user
// has) must still be one plain question with a plain reason. The line under it (what
// happens if nobody answers) is on the card's face too.
// `helper`: a helper's card with choices must also say its situation (ASK-20); the orchestrator's may.
export function askCardProblems(args: AskCardArgs, opts: { helper?: boolean } = {}): string[] {
  const options = strings(args.options)
  const impact = visibleTextProblems(args.impact_if_unanswered).map((p) => `What happens if nobody answers ${p}: keep that under Details.`)
  if (options.length >= 2) {
    const check = checkDecisionCard(decisionFromAsk(args))
    const situation = opts.helper && !text(args.situation) ? [SITUATION_MISSING] : []
    return [...(check.ok ? [] : check.problems), ...situation, ...impact]
  }
  const out: string[] = []
  if (options.length === 1) out.push('A card with choices needs at least two options (for example a Yes and a No), each with what happens if the user picks it.')
  const question = text(args.question)
  const questionProblems = visibleTextProblems(question)
  for (const p of questionProblems) out.push(`The question ${p}: keep that under Details.`)
  if (!questionProblems.length && !explicitDecision(question)) {
    out.push('The question is not one clear question: write exactly what you need from the user as one plain question that ends with a question mark, not a status or "needs a decision".')
  } else if ((question.match(/\?/g) ?? []).length > 1) out.push('The question asks more than one thing: ask one question per card.')
  for (const p of visibleTextProblems(args.reason)) out.push(`The reason (why you are asking) ${p}: keep that under Details.`)
  out.push(...situationProblems(args.situation))
  return [...out, ...impact]
}

// ---- When an agent still can't make it clear ----
// After two tries, the user gets this fixed card instead: a plain decision about what the
// helper should do with the step it couldn't explain, never "What should the agent clarify?".
// It names that step wherever it can be found (decisionAction.ts undecidedStep: its request,
// its plan's blocked or active step): "Skip “<step>”" says what stays unfinished. Its own
// words go under Details.

export { UNCLEAR_EXPLAIN, UNCLEAR_STOP, UNCLEAR_SKIP_GENERIC as UNCLEAR_SAFE, LEGACY_UNCLEAR, unclearSkipLabel }

// The undecided step, kept off the card when it isn't plain (paths, code, jargon).
export const plainStep = (sources: StepSources): string => undecidedStep(sources, isVisibleText)

// `viaOrchestrator`: the last resort of ASK-17. The helper's question went to the orchestrator first and nobody
// took it in time (none running, paused, or no answer): the card says plainly what the helper is stuck on.
export function unclearDecisionCard(p: { who?: 'helper' | 'orchestrator'; tried?: boolean; step?: string; viaOrchestrator?: boolean } = {}): DecisionCard {
  const orchestrator = p.who === 'orchestrator'
  const subject = orchestrator ? 'Your orchestrator' : 'This helper'
  const step = p.step && isVisibleText(p.step) ? p.step : ''
  const where = orchestrator ? 'chat' : 'thread'
  const via = p.viaOrchestrator && !orchestrator
  return {
    question: step
      ? `${subject} needs your decision on “${step}”. What should it do?`
      : via
        ? `${subject} is stuck on one step of its task and needs your decision. What should it do?`
        : `${subject} needs a decision it couldn’t explain clearly. What should it do?`,
    reason: via
      ? 'It couldn’t word its question clearly, and your orchestrator didn’t sort it out in time, so it comes to you. Nothing changes until you pick. What it asked is under Details.'
      : p.tried === false
        ? 'It mentioned a decision without spelling it out, so nothing changes until you pick. Its own words are under Details.'
        : 'It tried twice to explain the choice and it still wasn’t clear, so nothing changes until you pick. Its own words are under Details.',
    options: [
      { label: UNCLEAR_EXPLAIN, effect: `It writes the choice out in plain words in its ${where} and waits for your answer there.` },
      {
        label: unclearSkipLabel(step),
        effect: step
          ? `“${step}” stays unfinished. It finishes the rest of the task and lists what it skipped.`
          : 'That step stays unfinished. It finishes the rest of the task and lists what it skipped.'
      },
      { label: UNCLEAR_STOP, effect: 'It stops now. What it has finished is kept; the rest stays undone.' }
    ],
    recommended: 1,
    recommendedWhy: p.tried === false
      ? 'Skipping leaves out only that step: nothing that can’t be undone happens, and finished work is kept.'
      : 'It already tried twice to explain. Skipping leaves out only that step, and nothing that can’t be undone happens.'
  }
}

// What each of the fixed card's answers means for the agent that gets it, by place (new words or old).
export const UNCLEAR_MEANINGS: readonly string[] = [
  "explain the decision in plain words (the exact question, each choice and what it does, and the one you recommend and why) and wait for the user's answer",
  "skip the step you were unsure about and anything that can't be undone, finish the rest, and list what you skipped",
  'stop now, keep what is finished, and report what is left'
]
export const UNCLEAR_ANSWER_NOTE = [UNCLEAR_EXPLAIN, 'Skip …', UNCLEAR_STOP].map((label, i) => `"${label}": ${UNCLEAR_MEANINGS[i]}.`).join(' ')

// Is this card the fixed one (its three answers, in order)?
export const isUnclearCard = isUnclearOptions

// Added to the answer the agent reads: what the user's pick on the fixed card means for it ('' otherwise).
// The answer may carry the user's own words after it ("Stop the task (and tidy up)").
export function unclearAnswerNote(options: readonly string[] | undefined, answer: string | undefined): string {
  if (!isUnclearCard(options) || !answer) return ''
  const said = answer.trim()
  const i = options!.findIndex((o) => said === o || said.startsWith(`${o} (`))
  if (i < 0) return ''
  return ` (This was Evani.App's card for a decision you couldn't make clear. "${options![i]}" means: ${UNCLEAR_MEANINGS[i]}.)`
}

// A decision card as ask_user arguments (the fixed card above, when an ask_user call stays unclear).
export function askArgsOfCard(card: DecisionCard): { question: string; reason: string; options: string[]; option_descriptions: string[]; recommended: string; recommended_reason: string } {
  return {
    question: card.question,
    reason: card.reason,
    options: card.options.map((o) => o.label),
    option_descriptions: card.options.map((o) => o.effect),
    recommended: card.options[card.recommended].label,
    recommended_reason: card.recommendedWhy
  }
}
