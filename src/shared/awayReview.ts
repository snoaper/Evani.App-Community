// "While you were away" as a review window (src/renderer/src/components/AwayReview.tsx): what each decision
// was about, what was asked and why, what was decided, where that answer came from, and what is known to
// have happened next. Presentation only: it reads the decision records as they are (AskRequest.auto, saved
// by src/main/askUserCore.ts) and never changes how anything is decided. Nothing here invents a subject, a
// picture or an outcome: a field the record doesn't hold gets a plain "no record" line instead.
// Electron-free, so tests import it directly.

import { recommendationsOf, sourceOf, type AskRequest, type AutoDecision } from './askUser'
import type { CardFile } from './cardFiles'
import { recallAvailability, recallLine } from './awayRecall'

type Decided = AskRequest & { auto: AutoDecision }

// ---- Risk and status badges ----

// The risk levels as this window names them. "Unclear" is not a risk level: it has its own badge.
export type ReviewRisk = 'low' | 'medium' | 'high'
export const REVIEW_RISK_LABEL: Record<ReviewRisk, string> = {
  low: 'Low risk',
  medium: 'Medium risk',
  high: 'High risk'
}
export const riskOf = (r: Decided): ReviewRisk | null => (r.auto.risk === 'unknown' ? null : r.auto.risk)
export const isUnclear = (r: Decided): boolean => r.auto.risk === 'unknown'
// It got the safe answer and still waits for you.
export const stillWaiting = (r: Pick<AskRequest, 'state'>): boolean => r.state === 'pending'

// ---- Counts and filters ----

export interface ReviewCounts {
  // Every record in the window; decided: those not still waiting for you (a waiting one got the safe answer for now,
  // but nothing was decided: it is counted apart, never as a decision made).
  total: number
  decided: number
  lessons: number
  low: number
  medium: number
  high: number
  unclear: number
  waiting: number
  tess: number
  plans: number
}

export function reviewCounts(list: readonly Decided[]): ReviewCounts {
  const c: ReviewCounts = {
    total: list.length,
    decided: 0,
    lessons: 0,
    low: 0,
    medium: 0,
    high: 0,
    unclear: 0,
    waiting: 0,
    tess: 0,
    plans: 0
  }
  for (const r of list) {
    if (r.auto.lesson) c.lessons++
    if (r.auto.risk === 'unknown') c.unclear++
    else c[r.auto.risk]++
    if (stillWaiting(r)) c.waiting++
    else c.decided++
    if (r.auto.tess) c.tess++
    if (r.auto.plan) c.plans++
  }
  return c
}

export type ReviewFilter = 'all' | 'decided' | 'lesson' | 'high' | 'medium' | 'low' | 'unclear' | 'waiting'
export const REVIEW_FILTERS: { id: ReviewFilter; label: string }[] = [
  { id: 'all', label: 'All decisions' },
  { id: 'decided', label: 'Decided for you' },
  { id: 'lesson', label: 'Used your lessons' },
  { id: 'high', label: 'High risk' },
  { id: 'medium', label: 'Medium risk' },
  { id: 'low', label: 'Low risk' },
  { id: 'unclear', label: 'Unclear' },
  { id: 'waiting', label: 'Still waiting for you' }
]

export function matchesFilter(r: Decided, filter: ReviewFilter): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'decided':
      return !stillWaiting(r)
    case 'lesson':
      return !!r.auto.lesson
    case 'unclear':
      return isUnclear(r)
    case 'waiting':
      return stillWaiting(r)
    default:
      return r.auto.risk === filter
  }
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

// Everything a search looks through: the question (both wordings), the project, the thread (its task), the
// subject and the files it names, what was chosen.
export function searchText(r: Decided, project: string): string {
  const files = r.outputs?.files.map((f) => f.path).join(' ') ?? ''
  return norm(
    [r.question, r.original.question, project, r.thread, subjectOf(r, project).title, r.commons?.name ?? '', files, r.auto.choice].join(' \n ')
  )
}

// The list as shown: newest decision first, then the filter and the search (every word must appear).
export function visibleDecisions(list: readonly Decided[], filter: ReviewFilter, search: string, projectName: (id: string) => string): Decided[] {
  const words = norm(search).split(' ').filter(Boolean)
  return [...list]
    .sort((a, b) => (b.auto.at ?? 0) - (a.auto.at ?? 0))
    .filter((r) => matchesFilter(r, filter))
    .filter((r) => {
      if (!words.length) return true
      const hay = searchText(r, projectName(r.projectId))
      return words.every((w) => hay.includes(w))
    })
}

// The one sentence under the title (kept from the earlier window: tests and the return notification agree with it).
export function headline(c: ReviewCounts): string {
  if (!c.total) return 'Nothing new was decided for you.'
  // Questions still waiting for you are said apart: they got the safe answer for now, but nothing was decided.
  return (
    (c.decided ? `${c.decided} question${c.decided === 1 ? ' was' : 's were'} decided for you.` : 'Nothing was decided for you yet.') +
    (c.waiting ? ` ${c.waiting} still wait${c.waiting === 1 ? 's' : ''} for you.` : '') +
    (c.plans ? ` ${c.plans} ${c.plans === 1 ? 'was a plan approval' : 'were plan approvals'}.` : '') +
    (c.tess ? ` ${c.tess} decided by EVANI AI.` : '') +
    (c.lessons ? ` ${c.lessons} used your lessons.` : ' Nothing risky was approved.')
  )
}

// ---- What it was about ----

export type SubjectKind = 'asset' | 'file' | 'picture' | 'task' | 'project' | 'tab'
export interface Subject {
  title: string
  kind: SubjectKind
  // Where the title comes from, in plain words (a tooltip): never a guess.
  from: string
}

const isPicture = (f: CardFile) => f.kind === 'image'

// The file the card itself names (a "What to check" file marked as mentioned), pictures first.
export function namedFile(r: Pick<AskRequest, 'outputs'>): CardFile | undefined {
  const named = r.outputs?.files.filter((f) => f.mentioned) ?? []
  return named.find(isPicture) ?? named[0]
}

// A picture linked to the record: one the card names first, else any picture among its files. Never one it doesn't list.
export function pictureOf(r: Pick<AskRequest, 'outputs'>): CardFile | undefined {
  const files = r.outputs?.files ?? []
  return files.find((f) => f.mentioned && isPicture(f)) ?? files.find(isPicture)
}

// The Related item card's words, from the record itself: what the item is, the round it belongs to (when the
// question or its task names one) and its file. Never a guess beyond the record's own words.
export interface RelatedLines {
  title: string
  round?: string
  file?: CardFile
}
export function relatedOf(r: Decided): RelatedLines {
  const f = pictureOf(r) ?? namedFile(r) ?? r.outputs?.files[0]
  const words = [r.question, r.original.question, r.thread].join(' ')
  const n = /\bround (\d+)\b/i.exec(words)
  const round = n ? `Round ${n[1]}` : /\breview round\b/i.test(words) ? 'Review round' : undefined
  if (r.commons?.name) return { title: r.commons.name, round, file: f }
  if (!f) return { title: 'Files it named', round }
  const isRef = /reference/i.test(f.name) || /reference (picture|image)/i.test(words)
  return { title: isPicture(f) ? (isRef ? 'Reference picture' : 'Picture') : 'File', round, file: f }
}

export const askedBy = (r: Pick<AskRequest, 'agentId' | 'thread'>): string =>
  r.agentId === 'orchestrator' || /^orchestrator$/i.test(r.thread.trim()) ? 'the orchestrator' : 'the helper'

// The subject first: the asset or the file the record names, else the task (the thread that asked), else the project.
export function subjectOf(r: Decided, project: string): Subject {
  if (r.commons?.name)
    return {
      title: r.commons.name,
      kind: 'asset',
      from: 'The Evani.commons item this card is about'
    }
  const f = namedFile(r)
  if (f)
    return {
      title: f.name,
      kind: isPicture(f) ? 'picture' : 'file',
      from: 'A file the question names'
    }
  // A question about one of Evani.App's tabs (the card's own words say so): shown with a small tab picture.
  if (/\btab\b/i.test(r.question) && /evani/i.test(`${r.question} ${r.original.question}`))
    return { title: r.question, kind: 'tab', from: 'A tab in Evani.App the question names' }
  const thread = r.thread.trim()
  if (thread && !/^orchestrator$/i.test(thread)) return { title: thread, kind: 'task', from: 'The task that asked' }
  return {
    title: project ? `${project} (orchestrator)` : 'This project’s orchestrator',
    kind: 'project',
    from: 'The project’s orchestrator asked'
  }
}

// ---- What was decided, and where the answer came from ----

// The engine's own tags at the end of a choice ("… (its own recommendation)"), said in plain words elsewhere.
const CHOICE_TAG =
  /\s*\((CEO mode|its own recommendations?|as you taught me|the safe answer: not now|your safety level allows it|a reading step, your safety level allows it|you were away|it notes what it chose in its report)\)\s*$/i
export const decisionText = (a: Pick<AutoDecision, 'choice'>): string => a.choice.replace(CHOICE_TAG, '').trim() || a.choice

export type OriginKind = 'ceo' | 'assistant' | 'lesson' | 'recommended' | 'safety-level' | 'safety-rule' | 'usage' | 'undoable' | 'judgement'
export interface Origin {
  kind: OriginKind
  label: string // short, for a badge-like line
  detail: string // one plain sentence
}

const DATE = (at: number) => new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short' })

export function originOf(r: Decided): Origin {
  const a = r.auto
  const who = askedBy(r)
  // CEO mode (OWN-13, src/shared/ceoMode.ts): the orchestrator decided it for you at once.
  if (a.ceo)
    return {
      kind: 'ceo',
      label: 'Decided in CEO mode',
      detail: 'CEO mode was on, so the orchestrator decided this for you at once. It never spends real money: purchases wait for you.'
    }
  if (a.tess) {
    const sure = a.tess.confidence === 'high' ? 'She was sure.' : a.tess.confidence === 'medium' ? 'She was fairly sure.' : 'She wasn’t very sure.'
    return {
      kind: 'assistant',
      label: 'Decided by EVANI AI, your assistant',
      detail: `EVANI AI chose the answer she thought you would give. ${sure}`
    }
  }
  if (a.lesson) {
    const l = a.lesson
    return {
      kind: 'lesson',
      label: 'Your lesson',
      detail: `You taught Evani.App what to do with ${l.about} in ${l.where} on ${DATE(l.at)}${l.example ? `, on “${l.example}”` : ''}.`
    }
  }
  if (a.sameModel)
    return {
      kind: 'usage',
      label: 'Usage rule',
      detail: 'A usage question: it carried on with the same model. Away mode never changes the model for you.'
    }
  if (a.plan || a.riskWhy.startsWith('your safety level allows it'))
    return {
      kind: 'safety-level',
      label: 'Your safety level',
      detail: 'Your safety level lets Evani.App allow this kind of step by itself.'
    }
  if (a.action === 'reject')
    return {
      kind: 'safety-rule',
      label: 'Safety rule',
      detail: `It looked ${isUnclear(r) ? 'unclear' : 'risky'}, and those are never approved for you, so ${who} got the safe answer: not now.`
    }
  if (a.undoable)
    return {
      kind: 'undoable',
      label: 'Your “can be undone” setting',
      detail: 'At Full auto, anything that can be undone goes ahead while you’re away.'
    }
  if (/\(its own recommendations?\)\s*$/i.test(a.choice))
    return {
      kind: 'recommended',
      label: `The option ${who} recommended`,
      detail: `When you don’t answer in time, the option ${who} marked as Recommended is picked, if the risk allows it.`
    }
  return {
    kind: 'judgement',
    label: `Left to ${who}`,
    detail: `No option was picked: ${who} used its own judgement and says what it chose in its report.`
  }
}

// Why that answer: EVANI AI's own line, or the record's reason (it starts with the wait, said once in the header instead).
export function reasonText(a: AutoDecision): string {
  const text = a.tess?.reason?.trim() || a.reason
  return text.replace(/^You were away and didn['’]t answer within [^.]+\.\s*/i, '').trim() || text
}

// ---- Context and what changed: the record's own words ----

const sentence = (s: string): string => {
  const t = s.trim()
  if (!t) return ''
  return t[0].toUpperCase() + t.slice(1) + (/[.!?…)]$/.test(t) ? '' : '.')
}

// The Context card (ASK-20): what the decision is about, never how long it waited (that is "Why I decided this").
//   job    the job that asked, its plain title on its own line at the top (the thread's title, the orchestrator, or
//          Evani.App's own check), with where that comes from as its tooltip
//   lines  two or three short sentences: the situation (the card's own situation line; on older cards, which had none,
//          its reason), then what each option meant, from the card's own option descriptions. Nothing is invented: a
//          card that carried neither says so in one line.
export interface ContextLines {
  job: string
  jobFrom: string
  lines: string[]
}

const OWN_CARD_SOURCES = new Set(['resource', 'failed', 'device', 'qqloop', 'qqreview', 'research', 'reset', 'restart', 'permission', 'blocked'])
const CONTEXT_EFFECT_MAX = 180
const clipText = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,;:\s]+$/, '')}…`
}
// The away timer, wherever an older record put it: never part of the context.
const AWAY_TIMER = /\byou were away and didn['’]t answer within [^.]*\.?\s*/gi

export function contextOf(r: Decided, project: string): ContextLines {
  const o = r.original
  const thread = r.thread.trim()
  const own = OWN_CARD_SOURCES.has(sourceOf(r)) && r.agentId !== 'orchestrator'
  const orchestrator = askedBy(r) === 'the orchestrator'
  const job = orchestrator
    ? `${project || 'This project'}’s orchestrator`
    : thread || (own ? 'Evani.App' : 'A helper in this project')
  const jobFrom = orchestrator
    ? 'The project’s orchestrator asked this itself'
    : own
      ? 'One of Evani.App’s own checks asked this'
      : `The job (thread) that asked${project ? `, in ${project}` : ''}`
  const lines: string[] = []
  const situation = (o.situation ?? '').replace(AWAY_TIMER, '').trim()
  const reason = (o.reason || r.summary || '').replace(AWAY_TIMER, '').trim()
  if (situation) lines.push(sentence(situation))
  else if (reason) lines.push(sentence(reason))
  // A commons item the card is about is plain words (a file name is not: the Related item box shows those).
  if (!situation && r.commons?.name) lines.push(`It is about the Evani.commons item “${r.commons.name}”.`)
  const options = o.options?.length ? o.options : (r.options ?? [])
  const effects = o.optionDescriptions ?? []
  const meant = options
    .map((label, i) => ({ label: r.options?.[i] ?? label, effect: (effects[i] ?? '').trim() }))
    .filter((x) => x.effect)
    .map((x) => `“${x.label}” meant: ${sentence(clipText(x.effect, CONTEXT_EFFECT_MAX))}`)
  lines.push(...meant)
  const who = own ? 'Evani.App' : orchestrator ? 'The orchestrator' : 'The helper'
  if (!situation && !reason && !meant.length) lines.push(`${who} gave no more detail.`)
  else if (options.length && !meant.length) lines.push(`${who} didn’t say what each answer would do.`)
  return { job, jobFrom, lines }
}

// "Your original question": the card as the owner would have seen it, beside the headline: its exact question (when
// it was worded differently), why it was asked, what would happen if nobody answered, and each option with what it
// does, the recommended one marked with its reason.
export interface AskedCard {
  question?: string // only when it differs from the headline
  reason?: string
  impact?: string
  options: { label: string; effect?: string; recommended: boolean; chosen: boolean }[]
  recommendedWhy?: string
}

// Evani.App's own fixed "if nobody answers" line on report decisions: it says nothing to the owner, so it is left out.
const PLAIN_IMPACT_NOISE = /^your answer is sent to the (thread|helper)\.?$/i

export function askedCardOf(r: Decided): AskedCard {
  const o = r.original
  const exact = o.question.trim()
  const options = (r.options?.length ? r.options : o.options) ?? []
  const effects = o.optionDescriptions ?? []
  const recs = recommendationsOf(r)
  const recSet = new Set(recs.map((x) => x.index))
  const chosen = new Set<number>(r.answerOptions ?? [])
  options.forEach((label, i) => {
    if (r.auto.option && (label === r.auto.option || o.options?.[i] === r.auto.option)) chosen.add(i)
  })
  const reason = (o.reason || r.summary || '').trim()
  const impact = (o.impact ?? '').trim()
  return {
    ...(exact && exact !== r.question.trim() ? { question: exact } : {}),
    ...(reason ? { reason } : {}),
    ...(impact && !PLAIN_IMPACT_NOISE.test(impact) ? { impact } : {}),
    options: options.map((label, i) => ({
      label,
      ...(effects[i]?.trim() ? { effect: effects[i].trim() } : {}),
      recommended: recSet.has(i),
      chosen: chosen.has(i)
    })),
    ...(recs[0]?.why ? { recommendedWhy: recs[0].why } : {})
  }
}

// The "What changed" card's first line: the risk level and why the record gave it. Unclear is said as such.
export function riskLine(r: Decided): { level: string; why: string } {
  const risk = riskOf(r)
  return {
    level: `Risk level: ${risk ? REVIEW_RISK_LABEL[risk].replace(/ risk$/, '') : 'Unclear'}`,
    why: sentence(r.auto.riskWhy)
  }
}

// "Why I decided this": the record's reason without the risk sentence "What changed" already shows (the reason
// starts with it: "It was medium risk: <why>, so ..."). When nothing else is left, where the answer came from.
export function decisionReason(r: Decided): string {
  const text = reasonText(r.auto)
  const why = r.auto.riskWhy.trim()
  if (!why) return text
  const lead = new RegExp(`^It (?:was|looked|couldn['’]t be placed)[^:]*: ${why.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:, so |[.,]\\s*|$)`, 'i')
  const rest = text.replace(lead, '').trim()
  // The recommended option: its own reason is the question's background ("Why this was asked") and the badge says
  // whose recommendation it was, so the reason here is why it could be picked at all.
  if (/^its recommended options? (?:was|were) picked/i.test(rest)) return 'Nobody answered in time, and the risk was low enough to go with the recommended option.'
  return rest ? sentence(rest) : originOf(r).detail
}

// ---- What happened next: only what the record proves ----

export interface Outcome {
  known: boolean
  lines: { text: string; tone: 'ok' | 'wait' | 'info' }[]
  // The plain line for what isn't recorded.
  unknown: string
}

const dateTime = (at: number) =>
  new Date(at).toLocaleString([], {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit'
  })

export function outcomeOf(r: Decided): Outcome {
  const a = r.auto
  const who = askedBy(r)
  const lines: Outcome['lines'] = []
  if (stillWaiting(r))
    lines.push({
      text: 'Nothing was approved. The question is still open and waits for you.',
      tone: 'wait'
    })
  if (r.delivery === 'tool')
    lines.push({
      text: `The answer reached ${who} while it was waiting for it.`,
      tone: 'ok'
    })
  else if (r.delivery === 'thread' || r.delivery === 'orchestrator')
    lines.push({
      text: `The answer was sent to ${who} as a message.`,
      tone: 'ok'
    })
  else if (r.delivery === 'app') lines.push({ text: 'Evani.App acted on the answer itself.', tone: 'ok' })
  if (r.state === 'resolved' && r.resolvedWhy) lines.push({ text: `Later: ${r.resolvedWhy}`, tone: 'info' })
  if (a.followUp)
    lines.push({
      text: `You answered it yourself on ${dateTime(a.followUp.at)}: “${a.followUp.text}”`,
      tone: 'info'
    })
  // Recall & apply new answer (OWN-14): the new answer, when, and how it reached the job. The decision above stays as it was.
  if (a.override) {
    lines.push({ text: `You changed the answer on ${dateTime(a.override.at)}: “${a.override.answer}”`, tone: 'info' })
    lines.push({ text: recallLine(a.override, who), tone: a.override.waiting ? 'wait' : 'ok' })
  }
  if (a.feedback?.verdict === 'right') lines.push({ text: 'You marked it as the right call.', tone: 'info' })
  if (a.feedback?.verdict === 'different')
    lines.push({
      text: 'You said you’d have done it differently.',
      tone: 'info'
    })
  const known = lines.length > 0
  return {
    known,
    lines,
    unknown: known ? `Evani.App has no record of what ${who} did after that.` : 'Evani.App has no record of what happened next.'
  }
}

// ---- What you can do now ----

export interface Availability {
  can: boolean
  why?: string // plain reason when it can't
}

export function undoAvailability(r: Decided): Availability {
  const a = r.auto
  if (a.undo && !a.followUp && !a.override && !stillWaiting(r)) return { can: true }
  if (a.followUp || a.override)
    return {
      can: false,
      why: 'You already sent your own answer, so there is nothing to undo here.'
    }
  if (stillWaiting(r)) return { can: false, why: 'Nothing was done yet: it still waits for you.' }
  return {
    can: false,
    why: 'Undo isn’t offered: only commits and merges can be undone.'
  }
}

// "Recall & apply new answer" (src/shared/awayRecall.ts): once per decision, and never while it still waits for you.
export function answerAvailability(r: Decided): Availability {
  return recallAvailability(r)
}

export function teachAvailability(r: Decided): Availability {
  if (sourceOf(r) === 'permission')
    return {
      can: false,
      why: 'A step your safety level allowed isn’t taught here: change it in Settings, under Safety.'
    }
  if (r.auto.feedback) return { can: false }
  return { can: true }
}

export const whenText = dateTime
