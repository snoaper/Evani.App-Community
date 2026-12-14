// Every card says what it is about (see ASK-23 for the rule and the owner's words of 2026-11-16). A card with choices names its subject (the job's title, or the
// thing it is about) and carries a plain "what this is about" line, so it makes sense to someone who never opened the
// thread. Evani.App's own cards (raised through askUserCore.raise, never an agent's ask_user) are checked here at the
// one place they all pass; a card that would show without them is filled in from its own words and the gap is logged
// (under the card's Details), and in tests it fails outright, so a new card type can't regress.
//
//   cardSubject          the job or thing a card is about ('' when it only says "Orchestrator" or nothing)
//   cardAbout            its plain "what this is about" line: the situation, else a plain, specific reason ('' if none)
//   cardContextProblems  what a card with choices is missing, in words for the log and the tests ([] when fine)
//   withCardContext      the card with whatever is missing filled in from its own words, and what was missing
//   cardHeaderLabel      the header's thread label, or the subject when the thread name says nothing
//   CARD_CONTEXT_AUDIT   every kind of card, where its subject and its "about" line come from (tests/cardContext.test.mjs
//                        fails when a kind of card is added without an entry here)
//
// Pure: no Electron, no imports but types.

import type { AskOriginal, AskSource } from './askUser'

// Thread names that say nothing about what a card is about.
const GENERIC_SUBJECT = /^(?:|orchestrator|your orchestrator|the orchestrator|evani\.?app|evani|thread|a thread|helper|a helper|worker|a worker|agent|an agent|new thread)$/i
// Reasons Evani.App falls back on when it knows nothing more: true, but no context.
const GENERIC_ABOUT: RegExp[] = [
  /^your orchestrator is waiting for (?:you|your ok)\.?$/i,
  /^it is finished, but it is held until you say yes\.?$/i,
  /^it needs your ok before it carries on\.?$/i,
  /^the message gives this question without further plain context\b/i,
  /^the request does not explain why\b/i,
  /^something needs your answer\.?$/i
]
// Code, paths and ids don't belong on a card's face (ASK-03).
const NOT_PLAIN = /```|`|[A-Za-z]:\\|(?:^|\s)\/(?:[\w.-]+\/)+|\b[0-9a-f]{12,}\b/

const oneLine = (s: unknown): string => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '')

export interface CardContextInput {
  thread?: string
  fyi?: boolean
  original: Pick<AskOriginal, 'question' | 'reason' | 'options' | 'situation' | 'subject'>
}

export function isGenericSubject(name: unknown): boolean {
  return GENERIC_SUBJECT.test(oneLine(name).replace(/[.:]+$/, ''))
}

export function cardSubject(c: Pick<CardContextInput, 'thread' | 'original'>): string {
  const own = oneLine(c.original?.subject)
  if (own && !isGenericSubject(own)) return own
  const thread = oneLine(c.thread)
  return thread && !isGenericSubject(thread) ? thread : ''
}

const isAboutLine = (s: string): boolean => s.length >= 12 && !NOT_PLAIN.test(s) && !GENERIC_ABOUT.some((re) => re.test(s))

export function cardAbout(c: Pick<CardContextInput, 'original'>): string {
  const situation = oneLine(c.original?.situation)
  if (situation && isAboutLine(situation)) return situation
  const reason = oneLine(c.original?.reason)
  return reason && isAboutLine(reason) ? reason : ''
}

export const SUBJECT_MISSING = 'It does not say which job or thing it is about (a thread title or a subject).'
export const ABOUT_MISSING = 'It has no plain line saying what it is about (a situation, or a specific reason).'

// Only cards with choices are checked: a heads-up with nothing to choose names itself in its headline.
export function cardContextProblems(c: CardContextInput): string[] {
  if (c.fyi || !c.original?.options?.length) return []
  const out: string[] = []
  if (!cardSubject(c)) out.push(SUBJECT_MISSING)
  if (!cardAbout(c)) out.push(ABOUT_MISSING)
  return out
}

// A name in the card's own question: “Shred project” or "Shred project".
const quotedName = (q: string): string => /[“"]([^”"\n]{3,90})[”"]/.exec(q)?.[1]?.trim() ?? ''

// Fill in what is missing from the card's own words, never inventing facts: the subject from a quoted name in its
// question (else "<project>"), the "about" line from its question. `projectName` names the project as a last resort.
export function withCardContext<T extends CardContextInput>(c: T, projectName?: string): { card: T; problems: string[] } {
  const problems = cardContextProblems(c)
  if (!problems.length) return { card: c, problems }
  const original = { ...c.original }
  if (problems.includes(SUBJECT_MISSING)) {
    const name = quotedName(oneLine(original.question)) || (oneLine(projectName) ? `Work in ${oneLine(projectName)}` : 'Work in this project')
    original.subject = name
  }
  if (problems.includes(ABOUT_MISSING)) {
    const subject = original.subject || cardSubject(c)
    original.situation = `This is about ${subject || 'work in this project'}: ${oneLine(original.question).replace(/\?$/, '')}.`
  }
  return { card: { ...c, original }, problems }
}

// The header's thread label: the thread's own name, or the subject when the name only says "Orchestrator".
export function cardHeaderLabel(c: Pick<CardContextInput, 'thread' | 'original'>): string {
  const thread = oneLine(c.thread)
  const subject = oneLine(c.original?.subject)
  if (subject && !isGenericSubject(subject) && isGenericSubject(thread)) return thread ? `${thread} · ${subject}` : subject
  return thread
}

// The face's "what this is about" line: the situation when it has one and the summary doesn't already say it.
export function cardAboutLine(c: { original?: Pick<AskOriginal, 'situation'>; summary?: string; question?: string }): string {
  const s = oneLine(c.original?.situation)
  if (!s || NOT_PLAIN.test(s)) return ''
  const shown = `${oneLine(c.question)} ${oneLine(c.summary)}`
  return shown.includes(s) ? '' : s
}

// ---- The audit: every kind of card Evani.App can show, and where its context comes from ----
// 'agent': written by an agent (ask_user, a report's decision block): ASK-20 already makes it say its situation.
// 'app': built by Evani.App itself: its builder gives a subject and an "about" line; raise() checks it.
// 'heads-up': nothing to choose; its headline names the thing.
export const CARD_CONTEXT_AUDIT: Record<AskSource | 'away', { by: 'agent' | 'app' | 'heads-up'; subject: string; about: string }> = {
  ask: { by: 'agent', subject: 'the asking thread’s title', about: 'its situation (ASK-20) and reason' },
  question: { by: 'app', subject: 'the job the orchestrator’s reply names, else the project', about: 'the plain lines before its question' },
  report: { by: 'app', subject: 'the thread’s title (held work: the job its line names)', about: 'the report’s situation, or what finished and why it is held' },
  permission: { by: 'app', subject: 'the asking thread’s title', about: 'the step in plain words and what it does' },
  blocked: { by: 'app', subject: 'the asking thread’s title', about: 'the folder lock stopped a save outside the project' },
  schedule: { by: 'app', subject: 'the scheduled task’s name', about: 'it was due while Evani.App wasn’t running' },
  ready: { by: 'app', subject: 'the thread’s title', about: 'its What’s different line' },
  xpost: { by: 'app', subject: 'X', about: 'the post itself and who drafted it' },
  xlogin: { by: 'app', subject: 'X', about: 'why the sign-in is needed' },
  publish: { by: 'app', subject: 'the asking thread’s title', about: 'what would go to claude.ai' },
  studio: { by: 'app', subject: 'the app under review', about: 'App Studio shows the old and new versions' },
  research: { by: 'app', subject: 'the research topic', about: 'the research is done; pick an approach' },
  device: { by: 'app', subject: 'the test device’s name', about: 'what the device needs' },
  build: { by: 'heads-up', subject: 'the app built', about: 'its result' },
  brief: { by: 'app', subject: 'the brief’s title', about: 'its own card in the chat' },
  mail: { by: 'app', subject: 'the mail account or message', about: 'what the mail step needs' },
  realinput: { by: 'app', subject: 'the asking thread’s title', about: 'the test wants the real mouse and keyboard' },
  desktop: { by: 'app', subject: 'the app it wants to use', about: 'what the agent would do in that app (desktop control)' },
  failed: { by: 'app', subject: 'the thread’s title', about: 'it ended early and could not be picked up' },
  reset: { by: 'app', subject: 'the account', about: 'it ran out of usage and has a free reset' },
  evani: { by: 'app', subject: 'the item to publish', about: 'what would go to the Evani library' },
  commons: { by: 'app', subject: 'the asset version', about: 'what would be shared and the server check' },
  resource: { by: 'app', subject: 'the heaviest job', about: 'the computer is busy because of Evani’s jobs' },
  qqloop: { by: 'app', subject: 'the reviewed job', about: 'the review’s suggested change' },
  qqreview: { by: 'app', subject: 'the reviewed job', about: 'the review’s finding' },
  restart: { by: 'app', subject: 'Restart & update', about: 'what the update brings' },
  lookguard: { by: 'app', subject: 'the Evani.dev look', about: 'the look’s limits or bake to approve' },
  tabaccess: { by: 'app', subject: 'the tab', about: 'what the agent needs it for' },
  browsersite: { by: 'app', subject: 'the website', about: 'what the helper wants it for' },
  modeluse: { by: 'app', subject: 'the asking thread’s title', about: 'what the paid model would make and its cost' },
  spend: { by: 'app', subject: 'the asking thread’s title', about: 'what would be bought, how much, why, and the owner’s own steps (CEO mode)' },
  adminjob: { by: 'app', subject: 'the asking job’s title', about: 'Evani.App’s fixed words on what a yes allows, with the job’s own plan quoted' },
  register: { by: 'app', subject: 'the weekly file clean-up', about: 'files helpers left unsorted' },
  away: { by: 'heads-up', subject: 'each decision’s job (ASK-20)', about: 'what was chosen while you were away and why' }
}
