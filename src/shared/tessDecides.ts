// EVANI AI decides while you're away. When "I'm away" would otherwise leave a
// question to the asking agent's own best judgement (src/shared/away.ts, the
// 'continue' lane), EVANI AI, your assistant, decides it instead: as an independent
// third party, the way you would, with a definite answer and a one-line reason.
//
// The order, fixed:
//   1. your lessons (src/shared/awayLessons.ts) apply first, with no model call;
//   2. risky questions keep today's path: they wait, or (Full auto) get the safe
//      answer and still wait for you. EVANI AI never approves them;
//   3. everything else that would have been "best judgement" goes to EVANI AI: one
//      bounded call on her model (src/main/tessDecideCore.ts) with the question,
//      its options and Recommended one, the project and its goal, your safety
//      level and guide, your lessons and your decision style (buildStyleProfile);
//   4. if she's unavailable, fails, runs out of time, isn't sure, or picks
//      something past your safety level or guide (tessHeldBy), the question waits
//      for you. It never falls back to the agent's own judgement.
//
// Your decision style is built here with no model involved, from your own
// answers only (ownAnswer): cards you answered yourself, your own later answers
// ("Answer differently"), and your "Right call" / "I'd have done it differently"
// clicks. Never from decisions made for you (by EVANI AI or Evani.App) or from what
// agents wrote ("who decides": src/shared/tessOrigin.ts).
//
// Pure (no Electron), so the main process, the window and the tests share it
// (tests/tessDecides.test.mjs).

import type { AskRequest, AskSource } from './askUser'
import { AWAY_QUALITY_BAR, askKinds, classifyAsk, notUndoable, safeOption, structuredRecommended, type AskRisk, type AutoPlan } from './away'
import { kindHeld, lessonText, type AwayLesson, type LessonContext } from './awayLessons'
import { SAFETY_LEVEL_INFO, type SafetyLevel } from './safety'

// How long EVANI AI may take over one decision; slower than this, it waits for you.
export const TESS_DECIDE_TIMEOUT_MS = 30_000

export type TessConfidence = 'high' | 'medium' | 'low'

// What EVANI AI decided for one question.
export interface TessDecision {
  option?: string // one of the question's options, in the agent's own words
  answer?: string // or a short answer of her own (only when free answers are allowed)
  reason: string // one plain line, to you
  confidence: TessConfidence
}

// Kept on the decision log (AutoDecision.tess).
export interface TessDecisionInfo {
  reason: string
  confidence: TessConfidence
  model?: string
  costUsd?: number
}

// What a decider returns: her decision, or why the question waits for you.
export type TessOutcome = { decision: TessDecision; model?: string; costUsd?: number } | { held: string }

const STYLE_SOURCES: readonly AskSource[] = ['ask', 'question', 'report']

const clip = (text: unknown, max: number) => {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}
const normal = (t: string) =>
  t
    .toLowerCase()
    .replace(/[`"'“”‘’*_]+/g, '')
    .replace(/[\s.!?,;:]+/g, ' ')
    .trim()

// ---- Your decision style ----

// Answered by you yourself: by a click or your words in Evani.App (or told to EVANI AI
// in your own words). Never something decided for you while you were away.
export function ownAnswer(r: Pick<AskRequest, 'state' | 'answer' | 'auto' | 'decidedBy' | 'source'>): boolean {
  if (!STYLE_SOURCES.includes(r.source ?? 'ask')) return false
  if (r.state !== 'answered' || !r.answer) return false
  // Decided for you (by EVANI AI or Evani.App): its answer isn't yours, even if you answered
  // it again afterwards (that later answer counts on its own: auto.followUp).
  if (r.auto) return false
  return !r.decidedBy || r.decidedBy === 'user' // saved before decidedBy: an answer with no auto decision was yours
}

// Which of the question's options an answer picked (its place), or undefined.
export function pickedOption(r: Pick<AskRequest, 'answer' | 'original' | 'options'>, answer = r.answer ?? ''): number | undefined {
  const a = normal(answer)
  if (!a) return undefined
  for (const list of [r.original.options ?? [], r.options ?? []]) {
    const i = list.findIndex((o) => {
      const n = normal(o)
      return !!n && (a === n || a.startsWith(`${n} `))
    })
    if (i >= 0) return i
  }
  return undefined
}

export interface StyleExample {
  project?: string
  question: string
  answer: string
  recommended?: string // the Recommended option, when the card had one
  tookRecommended?: boolean
  overrode?: string // what had been decided for you, when this was your later answer
}

export interface StyleProfile {
  answered: number // questions you answered yourself
  withRecommended: number // ...that had a Recommended option
  tookRecommended: number // ...and you took it
  tookSafe: number // you picked a "not now / wait / skip" option
  ownWords: number // you wrote your own answer instead of picking an option
  overrides: number // you answered a decision made for you differently, afterwards
  rightCalls: number // "Right call" on a decision made for you
  differently: { question: string; said: string }[] // "I'd have done it differently", newest first
  examples: StyleExample[] // your recent answers, newest first (this project's first)
}

export interface StyleOptions {
  projectId?: string // this project's answers come first in the examples
  projectName?: (projectId: string) => string | undefined
  maxExamples?: number
  maxNotes?: number
}

// Your decision style, from your own answers only.
export function buildStyleProfile(list: readonly AskRequest[], o: StyleOptions = {}): StyleProfile {
  const p: StyleProfile = { answered: 0, withRecommended: 0, tookRecommended: 0, tookSafe: 0, ownWords: 0, overrides: 0, rightCalls: 0, differently: [], examples: [] }
  const examples: (StyleExample & { at: number; here: boolean })[] = []
  const notes: { question: string; said: string; at: number }[] = []
  for (const r of list) {
    if (!STYLE_SOURCES.includes(r.source ?? 'ask')) continue
    const question = clip(r.question || r.original.question, 140)
    const project = o.projectName?.(r.projectId)
    const here = !!o.projectId && r.projectId === o.projectId
    const recIndex = typeof r.recommended === 'number' ? r.recommended : undefined
    const recommended = recIndex !== undefined ? (r.original.options?.[recIndex] ?? r.options?.[recIndex]) : undefined
    if (ownAnswer(r)) {
      p.answered++
      const picked = pickedOption(r)
      const options = r.original.options?.length ? r.original.options : (r.options ?? [])
      if (picked === undefined) p.ownWords++
      else if (safeOption([options[picked] ?? ''])) p.tookSafe++
      const took = recommended !== undefined && picked === recIndex
      if (recommended !== undefined) {
        p.withRecommended++
        if (took) p.tookRecommended++
      }
      examples.push({
        ...(project ? { project } : {}),
        question,
        answer: clip(r.answer, 140),
        ...(recommended !== undefined ? { recommended: clip(recommended, 80), tookRecommended: took } : {}),
        at: r.answeredAt ?? r.updatedAt ?? r.createdAt,
        here
      })
    }
    const a = r.auto
    if (!a) continue
    // Your own later answer to something decided for you: on its card in the chat, or with "Recall & apply new answer"
    // in "While you were away" (OWN-14; the same example either way, as before that button was renamed).
    const later = a.followUp?.text ? a.followUp : a.override?.answer ? { text: a.override.answer, at: a.override.at } : null
    if (later) {
      p.overrides++
      examples.push({ ...(project ? { project } : {}), question, answer: clip(later.text, 140), overrode: clip(a.choice, 80), at: later.at, here })
    }
    // Your verdict on it (your own clicks).
    if (a.feedback?.verdict === 'right') p.rightCalls++
    else if (a.feedback?.verdict === 'different') {
      const f = a.feedback
      const shown = typeof f.option === 'number' ? (r.options?.[f.option] ?? r.original.options?.[f.option]) : undefined
      const said = f.wait ? 'Leave it for me to decide' : [shown, f.text].filter(Boolean).join('. ')
      if (said) notes.push({ question, said: clip(said, 160), at: f.at })
    }
  }
  const max = o.maxExamples ?? 8
  p.examples = examples
    .sort((x, y) => Number(y.here) - Number(x.here) || y.at - x.at)
    .slice(0, max)
    .map(({ at: _at, here: _here, ...e }) => e)
  p.differently = notes
    .sort((x, y) => y.at - x.at)
    .slice(0, o.maxNotes ?? 5)
    .map(({ question, said }) => ({ question, said }))
  return p
}

const pct = (n: number, of: number) => (of ? `${Math.round((100 * n) / of)}%` : '')

// The style in plain lines, for EVANI AI's prompt.
export function styleProfileText(p: StyleProfile): string {
  const lines: string[] = []
  if (!p.answered && !p.overrides && !p.differently.length && !p.rightCalls) {
    return "- No answers from the user yet: go by their safety level, guide, the project's goal and the quality bar."
  }
  lines.push(`- They answered ${p.answered} question${p.answered === 1 ? '' : 's'} themselves.`)
  if (p.withRecommended)
    lines.push(`- ${p.withRecommended} had a Recommended option; they took it ${p.tookRecommended} time${p.tookRecommended === 1 ? '' : 's'} (${pct(p.tookRecommended, p.withRecommended)}).`)
  if (p.tookSafe) lines.push(`- They chose a "not now / wait / skip" option ${p.tookSafe} time${p.tookSafe === 1 ? '' : 's'}.`)
  if (p.ownWords) lines.push(`- They wrote their own answer instead of picking an option ${p.ownWords} time${p.ownWords === 1 ? '' : 's'}.`)
  if (p.rightCalls) lines.push(`- ${p.rightCalls} decision${p.rightCalls === 1 ? '' : 's'} made for them while away got "Right call".`)
  if (p.overrides) lines.push(`- They changed ${p.overrides} decision${p.overrides === 1 ? '' : 's'} made for them afterwards.`)
  if (p.differently.length) {
    lines.push('- "I\'d have done it differently" (their own words, newest first):')
    for (const n of p.differently) lines.push(`  - Asked "${n.question}", they'd have done: "${n.said}"`)
  }
  if (p.examples.length) {
    lines.push('- Their recent answers (newest first):')
    for (const e of p.examples) {
      const where = e.project ? `[${e.project}] ` : ''
      const rec = e.recommended ? (e.tookRecommended ? ' (the Recommended option)' : ` (Recommended was "${e.recommended}")`) : ''
      const over = e.overrode ? ` (changing "${e.overrode}", decided for them)` : ''
      lines.push(`  - ${where}"${e.question}" → "${e.answer}"${rec}${over}`)
    }
  }
  return lines.join('\n')
}

// ---- The call ----

export interface TessDecideInput {
  project: string
  goal?: string
  thread: string // who asked: "Orchestrator" or the thread's task
  who: 'orchestrator' | 'thread'
  question: string // the agent's own words
  reason?: string
  impact?: string
  context?: string // the agent's words around it (a report or reply excerpt)
  summary?: string // the card's plain summary
  options: string[] // the agent's own words
  recommended?: string
  recommendedWhy?: string
  freeAnswer: boolean // a short answer of her own is allowed
  risk: AskRisk
  riskWhy: string
  safety: SafetyLevel
  guide?: string
  lessons: string[] // your lessons for this project, in plain words
  style: string // styleProfileText
  waitedMinutes: number
}

// `undoable`: decided under away.ts's "anything that can be undone goes ahead" rule (Full auto with "Allow all except
// what can't be undone"): commits, merges and Restart & update may be approved; the rest never.
import { tessDecideSystem } from './bible/tess' // words: the Evani Bible
export { tessDecideSystem }
export const TESS_DECIDE_SYSTEM = tessDecideSystem()

const quoteBlock = (t: string | undefined, max: number) => clip(String(t ?? '').replace(/</g, '‹'), max)

export function tessDecidePrompt(i: TessDecideInput): string {
  const lines = [
    `Project: ${quoteBlock(i.project, 80)}`,
    ...(i.goal ? [`Project goal (the user's words): ${quoteBlock(i.goal, 600)}`] : []),
    `Asked by: ${i.who === 'orchestrator' ? "the project's orchestrator" : `a worker thread ("${quoteBlock(i.thread, 120)}")`}`,
    `How risky Evani.App rates it: ${i.risk === 'unknown' ? 'unclear' : i.risk} (${i.riskWhy}).`,
    '',
    '<question from the agent>',
    `Question: ${quoteBlock(i.question, 600)}`,
    ...(i.reason ? [`Why it asks: ${quoteBlock(i.reason, 400)}`] : []),
    ...(i.impact ? [`If nobody answers: ${quoteBlock(i.impact, 300)}`] : []),
    ...(i.summary ? [`In plain words: ${quoteBlock(i.summary, 300)}`] : []),
    ...(i.context ? [`Around it: ${quoteBlock(i.context, 1200)}`] : []),
    '</question from the agent>',
    '',
    i.options.length ? `Options:\n${i.options.map((o, n) => `${n + 1}. ${quoteBlock(o, 200)}`).join('\n')}` : 'Options: none (give a short answer of your own).',
    ...(i.recommended ? [`The agent's Recommended option: "${quoteBlock(i.recommended, 200)}"${i.recommendedWhy ? ` because ${quoteBlock(i.recommendedWhy, 200)}` : ''}. Weigh it; don't just copy it.`] : []),
    `Free answer allowed: ${i.freeAnswer ? 'yes' : 'no'}.`,
    '',
    `The user's safety level: ${SAFETY_LEVEL_INFO[i.safety]?.label ?? i.safety}.`,
    ...(i.guide ? [`The user's safety guide (their words): ${quoteBlock(i.guide, 800)}`] : []),
    ...(i.lessons.length ? ["The user's lessons for questions while away (their own clicks):", ...i.lessons.map((l) => `- ${quoteBlock(l, 200)}`)] : []),
    '',
    "The user's decision style (from their own answers only):",
    i.style,
    '',
    `The user has been away for at least ${i.waitedMinutes} minute${i.waitedMinutes === 1 ? '' : 's'}. Decide now, as JSON.`
  ]
  return lines.join('\n')
}

// What the agent's own options are (its words), else the card's plain labels.
export const decideOptions = (r: Pick<AskRequest, 'original' | 'options'>): string[] => (r.original.options?.length ? r.original.options : (r.options ?? []))

export interface DecideContext {
  projectName: string
  goal?: string
  safety: SafetyLevel
  guide?: string
  lessons: readonly AwayLesson[]
  list: readonly AskRequest[] // every request, for your decision style
  projectNameOf?: (projectId: string) => string | undefined
  waitedMinutes: number
}

// Everything EVANI AI is given for one question.
export function decideInput(r: AskRequest, plan: AutoPlan, c: DecideContext): TessDecideInput {
  const rec = structuredRecommended(r)
  const recWhy = rec !== undefined && r.recommendedWhy ? r.recommendedWhy : undefined
  const lessons = c.lessons.filter((l) => !l.projectId || l.projectId === r.projectId).slice(0, 8).map(lessonText)
  const profile = buildStyleProfile(c.list, { projectId: r.projectId, projectName: c.projectNameOf })
  return {
    project: c.projectName,
    ...(c.goal ? { goal: c.goal } : {}),
    thread: r.thread,
    who: r.agentId === 'orchestrator' ? 'orchestrator' : 'thread',
    question: r.original.question,
    ...(r.original.reason ? { reason: r.original.reason } : {}),
    ...(r.original.impact ? { impact: r.original.impact } : {}),
    ...(r.original.context ? { context: r.original.context } : {}),
    ...(r.summary && r.summary !== r.original.reason ? { summary: r.summary } : {}),
    options: decideOptions(r),
    ...(rec ? { recommended: rec } : {}),
    ...(recWhy ? { recommendedWhy: recWhy } : {}),
    freeAnswer: !r.choicesOnly,
    risk: plan.risk,
    riskWhy: plan.riskWhy,
    safety: c.safety,
    ...(c.guide ? { guide: c.guide } : {}),
    lessons,
    style: styleProfileText(profile),
    waitedMinutes: c.waitedMinutes
  }
}

// Her reply, checked: one of the options (its exact words), or a short answer
// when free answers are allowed. Null when it can't be used.
export function parseTessDecision(raw: string, options: readonly string[], freeAnswer: boolean): TessDecision | null {
  const text = String(raw ?? '')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let j: Record<string, unknown>
  try {
    j = JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
  if (!j || typeof j !== 'object') return null
  const confidence: TessConfidence = j.confidence === 'high' || j.confidence === 'medium' || j.confidence === 'low' ? j.confidence : 'low'
  const reason = clip(j.reason, 220).replace(/^why[^:]*:\s*/i, '')
  if (!reason) return null
  const said = typeof j.option === 'string' ? j.option : typeof j.option === 'number' ? String(j.option) : ''
  let option: string | undefined
  if (said.trim()) {
    const n = normal(said)
    option = options.find((o) => normal(o) === n)
    // "2" or "2. Green": the option's number.
    const num = /^\s*(\d+)\b/.exec(said)
    if (!option && num && Number(num[1]) >= 1 && Number(num[1]) <= options.length) option = options[Number(num[1]) - 1]
    if (!option) option = options.find((o) => normal(o).startsWith(n) && n.length >= 8)
  }
  const answer = typeof j.answer === 'string' ? clip(j.answer, 300) : ''
  if (option) return { option, reason, confidence }
  if (freeAnswer && answer) return { answer, reason, confidence }
  return null
}

// Why her decision can't be used, so the question waits for you (null: use it).
// She is never past your safety level or guide, and never approves anything risky.
export function tessHeldBy(d: TessDecision, r: Pick<AskRequest, 'original' | 'source'>, ctx: LessonContext): string | null {
  if (d.confidence === 'low') return "EVANI AI wasn't sure what you'd pick"
  const said = d.option ?? d.answer ?? ''
  // A "not now" kind of answer goes ahead with nothing.
  if (safeOption([said])) return null
  if (riskyAnswer(said, ctx)) return 'its answer would have approved something risky, which only you decide'
  for (const k of askKinds(r.original, r.source ?? 'ask')) {
    const why = kindHeld(k, ctx)
    if (why) return why
  }
  return null
}

// An answer that would approve something risky: at Full auto with "Allow all except what can't be undone"
// (away.ts undoableAway), only what can't be undone counts (a commit, a merge or Restart & update can be).
function riskyAnswer(said: string, ctx: LessonContext): boolean {
  const answer = { question: said, reason: '', impact: '' }
  if (classifyAsk(answer).risk !== 'high') return false
  return !(ctx.level === 'full' && ctx.safety === 'all' && !notUndoable(answer, 'question'))
}

// Why the card's own Recommended option(s) can't be picked for you now, so it waits for you (null:
// pick them). The same limits as her decisions: never past your safety level or guide, and never an
// answer that would approve something risky.
export function recommendedHeldBy(words: readonly string[], r: Pick<AskRequest, 'original' | 'source'>, ctx: LessonContext): string | null {
  for (const said of words) {
    if (safeOption([said])) continue
    if (riskyAnswer(said, ctx)) return 'its recommended answer would approve something risky, which only you decide'
  }
  for (const k of askKinds(r.original, r.source ?? 'ask')) {
    const why = kindHeld(k, ctx)
    if (why) return why
  }
  return null
}

// ---- The words ----

// At the start of what an agent gets from EVANI AI's decision.
export const TESS_TAG =
  "[Decided by EVANI AI, the user's assistant, while the user is away. This is not the user's own answer or permission; the user may still change it.]"

const NEVER_APPROVES_UNDOABLE =
  "The user's standing rule while away: anything that can be undone goes ahead (commits, merges and rebases on this computer, Restart & update). " +
  'It never approves pushing changes out, deploying, publishing, posting, sending messages, deleting data, installing or downloading programs, tools, plugins or models, spending money or closing Evani.App: leave any of those ready for the user.'

const NEVER_APPROVES =
  'It never approves committing, pushing, deploying, publishing, posting, sending messages, deleting data, installing or downloading programs, tools, plugins or models, spending money or restarting Evani.App: leave any of those ready for the user.'

const minutesText = (m: number) => `${m} minute${m === 1 ? '' : 's'}`

// What the agent is told. `guideNote`: your safety guide, as agents get it.
export function tessAnswerText(d: TessDecision, minutes: number, guideNote?: string, undoable = false): string {
  const chosen = d.option ? `go with "${d.option}"` : `answer: "${d.answer}"`
  const text =
    `${TESS_TAG} The user is away and didn't answer within ${minutesText(minutes)}, so EVANI AI decided for them: ${chosen}. Its reason: ${d.reason} ` +
    `Go with that, unless something has changed that makes it unsafe now; if so, don't, and list it under "Waiting for the user". ${AWAY_QUALITY_BAR} ` +
    `Record what you did under "Decided while you were away" in your report, and say EVANI AI decided it, so the user can change it later. ${undoable ? NEVER_APPROVES_UNDOABLE : NEVER_APPROVES}`
  return guideNote ? `${text}\n\n${guideNote}` : text
}

// What the card shows: what she chose...
export const tessChoiceText = (d: TessDecision): string => d.option ?? d.answer ?? ''

// ...and why, as one line to you ("you usually pick...").
export function tessReasonText(d: TessDecision): string {
  const r = d.reason.trim()
  // "You usually..." reads on after "Why (EVANI AI):" as "you usually..."; names stay as they are.
  const fixed = /^you(r|'|’)?\b/i.test(r) ? r.charAt(0).toLowerCase() + r.slice(1) : r
  return /[.!?]$/.test(fixed) ? fixed : `${fixed}.`
}

// "3 decided by EVANI AI": how many of these she decided.
export const decidedByTess = (list: readonly Pick<AskRequest, 'auto'>[]): number => list.filter((r) => !!r.auto?.tess).length
