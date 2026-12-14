// The one money check for a worker start (ASK-27, TOOL-24, SAFE-14, ORCH-12; the 2026-12-05 "Ivy & Soot" defect: an
// OpenAI orchestrator's run_worker("sonnet-high") started twice on "#3 OpenAI" with gpt-6.2-astra, paid from its OpenAI
// credits, while the brief said "included Claude plan only" and no one had said Yes to spending).
//
// A worker start spends money when it would run on:
//   openai-credits  an OpenAI (ChatGPT) account whose plan allowance is used up, so OpenAI pays for it from the account's
//                   credits (shared/codexUsage.ts codexCapacity 'credits'). The owner allowed credits for QQloop reviews
//                   and pictures only (TOOL-24, QQ-07); a worker on credits needs his own Yes for that work.
//   claude-api-key  a Claude account that uses an API key (pay per use): only ever the owner's own pick (SAFE-14).
// Included plan allowance (Claude or ChatGPT) is never spending money, even its last 2% (ASK-27): that follows SAFE-14 and
// ORCH-12 as written (workerAccount.ts decide, openAiWorkerConsentCore.ts).
//
// The owner's recorded Yes for credits, and nothing else, lets such a start go:
//   - his answer on Evani.App's own card for this work and account ("Allow … to spend your OpenAI credits?");
//   - his own answer on an agent's ask_user card in this project, lately, that allows spending the credits;
//   - his own typed request this work belongs to, when it tells Evani.App to use or spend the credits.
// An agent's words (a brief, a tool argument, an away, CEO-mode or EVANI AI answer) never count. With none on record the
// start is refused plainly, ONE card is raised for that work and account, and nothing retries by itself.
// Pure: no Electron. src/main/workerSpendGate.ts gathers the facts; tests/workerSpend.test.mjs drives it.

import { sentencesOf } from './ownerGrant'
import { PLACEMENT_KEY_PREFIX } from './away'

export type WorkerSpendRoute = 'openai-credits' | 'claude-api-key'

// What a start on this account would spend, or null when it runs on included allowance (or on nothing Evani.App knows
// to cost money). capacity: the OpenAI account's codexCapacity state; paidKey: a Claude API-key account.
export function workerSpendRoute(f: { provider: 'openai' | 'claude' | 'other'; capacity?: 'plan' | 'credits' | 'unknown' | 'unavailable'; paidKey?: boolean }): WorkerSpendRoute | null {
  if (f.provider === 'openai') return f.capacity === 'credits' ? 'openai-credits' : null
  if (f.provider === 'claude') return f.paidKey ? 'claude-api-key' : null
  return null
}

// Under the placement prefix on purpose: away mode and CEO mode treat it as a "leave the bundle" card, so they only
// ever pick its No (shared/away.ts usageCardKind 'placement', safeOption), never the Yes that spends.
export const WORKER_CREDITS_KEY_PREFIX = `${PLACEMENT_KEY_PREFIX}credits:`
// One card per piece of work and account: its job when there is one, else its task's words.
export function workerCreditsKey(project: string, account: string, job: string | undefined, task: string): string {
  const what = job ? `job:${job}` : `task:${task.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 120)}`
  return `${WORKER_CREDITS_KEY_PREFIX}${project}:${account}:${what}`
}
export const isWorkerCreditsCard = (r: { key?: string }): boolean => !!r.key?.startsWith(WORKER_CREDITS_KEY_PREFIX)

// How long the owner's answer on an agent's card counts for the work in hand (as openAiWorkerConsentCore.ts).
export const CREDITS_ANSWER_WINDOW_MS = 3 * 3600_000

const CREDITS = String.raw`(?:open\s?ai|chat\s?gpt|codex)?\s*credits?`
// Words about Evani's own credits (Evani Cloud): another thing altogether, never OpenAI's.
const OTHER_CREDITS = /\b(?:evani|cloud)\s+credits?\b/i
const NEGATED = new RegExp(String.raw`\b(?:no|not|don'?t|do not|never|without|avoid|stop|nor|instead of|rather than)\b[^.!?\n]{0,40}?\b${CREDITS}\b`, 'i')
const ALLOWS = new RegExp(
  String.raw`\b(?:use|using|spend|spending|pay|paying|run (?:it |them )?on|allow(?:ed)?|ok(?:ay)? to (?:use|spend)|fine to (?:use|spend)|go ahead (?:and|with))\b[^.!?\n]{0,40}?\b${CREDITS}\b|\b${CREDITS}\b[^.!?\n]{0,25}?\b(?:are|is)\s+(?:fine|ok(?:ay)?|allowed|approved)\b`,
  'i'
)
const YES = /^\s*(?:yes|yeah|yep|ok(?:ay)?|sure|go ahead|approved?|allow(?:ed)?|do it|please do)\b/i

// The owner's own words allow spending OpenAI credits: one sentence that says to use or spend them, not a question, not
// "don't", and not about Evani credits.
// Curly apostrophes (a phone's "Don’t") read as straight ones, so a "don’t" is never missed.
const plainQuotes = (t: unknown): string => String(t ?? '').replace(/[’‘ʼ]/g, "'")
export function ownerAllowsCredits(text: string | null | undefined): boolean {
  return sentencesOf(plainQuotes(text)).some((s) => !/\?\s*$/.test(s) && ALLOWS.test(s) && !NEGATED.test(s) && !OTHER_CREDITS.test(s))
}

// The owner's answer on an agent's card allows the credits: its words do ("Yes, use the credits"), or a bare yes answers a
// question that is about spending OpenAI credits ("Spend the OpenAI credits on the review?").
export function cardAnswerAllowsCredits(c: { question: string; answer: string }): boolean {
  if (ownerAllowsCredits(c.answer)) return true
  const q = plainQuotes(c.question), a = plainQuotes(c.answer)
  return YES.test(a) && !NEGATED.test(a) && /\bcredits?\b/i.test(q) && !OTHER_CREDITS.test(q) && !NEGATED.test(q)
}

export interface SpendCard {
  state: string
  decidedBy?: string
  auto?: unknown
  answer?: unknown
  answeredAt?: number
  updatedAt?: number
}
// The owner's own answer (on the PC or his phone), never an away, CEO-mode, EVANI AI or automatic one.
export const answeredByOwner = (r: SpendCard): boolean => r.state === 'answered' && r.decidedBy === 'user' && !r.auto && !!r.answer

export interface SpendConsentFacts {
  card?: SpendCard // Evani.App's own credits card for this work and account
  ownerAnswers: readonly { question: string; answer: string; at: number }[] // his own answers on agents' cards in this project
  ownerRequest?: string // his own typed request this work belongs to
  now: number
}
export type SpendConsentBy = 'card' | 'answer' | 'message'
export type SpendConsent = { go: true; by: SpendConsentBy } | { go: false; state: 'ask' | 'waiting' | 'declined' }

export function workerSpendConsent(f: SpendConsentFacts): SpendConsent {
  const recent = f.ownerAnswers.filter((a) => f.now - a.at <= CREDITS_ANSWER_WINDOW_MS && a.at <= f.now + 60_000)
  const chosen = recent.filter(cardAnswerAllowsCredits).sort((a, b) => b.at - a.at)[0]
  if (f.card) {
    if (f.card.state === 'pending') return chosen ? { go: true, by: 'answer' } : { go: false, state: 'waiting' }
    if (answeredByOwner(f.card) && /^\s*yes\b/i.test(String(f.card.answer))) return { go: true, by: 'card' }
    // A No, a dismissal, an away answer: nothing is spent, unless he allowed it himself after that.
    const closed = f.card.answeredAt ?? f.card.updatedAt ?? 0
    return chosen && chosen.at > closed ? { go: true, by: 'answer' } : { go: false, state: 'declined' }
  }
  if (chosen) return { go: true, by: 'answer' }
  if (ownerAllowsCredits(f.ownerRequest)) return { go: true, by: 'message' }
  return { go: false, state: 'ask' }
}

const quoted = (task: string) => `"${task.replace(/\s+/g, ' ').trim().slice(0, 80)}"`
// What to do instead, in the words the start tool answers with (an OpenAI orchestrator reads it too).
const CLAUDE_INSTEAD = 'To keep it on included allowance, start it as a Claude worker (a worker name such as sonnet-high, with model left out): it runs in the owner\'s Claude bundle, or waits there for its reset.'

// What the start answers when it would spend credits without the owner's Yes (never a "waits for the reset" loop).
export function workerSpendRefusal(state: 'ask' | 'waiting' | 'declined', task: string, accountLabel: string): string {
  if (state === 'declined')
    return `Nothing was started: the owner said No to spending ${accountLabel}'s OpenAI credits on ${quoted(task)}. ${CLAUDE_INSTEAD} Don't ask him about credits again for this work.`
  if (state === 'waiting')
    return `Nothing was started: the owner hasn't answered the card about spending ${accountLabel}'s OpenAI credits on ${quoted(task)} yet. Don't start it again or ask him yourself: Evani.App tells you when he answers. ${CLAUDE_INSTEAD}`
  return `Nothing was started: ${quoted(task)} would run on ${accountLabel}'s OpenAI credits (its ChatGPT plan allowance is used up), and spending credits needs the owner's own Yes, which isn't on record for this work. Evani.App has put one card in front of him. Don't start it again, don't ask him yourself and don't wait in a loop: Evani.App tells you when he answers. ${CLAUDE_INSTEAD}`
}

// A Claude API-key account (pay per use) the owner didn't pick for this work: never a start's own choice.
export function paidKeyRefusal(task: string, accountLabel: string): string {
  return `Nothing was started: ${accountLabel} is a Claude API-key account (pay per use), and work goes there only when the owner picks it himself. Start ${quoted(task)} again without naming an account: Evani.App puts it in his Claude bundle.`
}

// A carried-on OpenAI helper's account (main/accountContinuation.ts): included plan room first, on its own account, then
// the best other one; credits only when no plan room is anywhere (and then this check asks the owner before any spend).
// fits(id, credits): the account can take it (counting its credits as room or not); best(credits): the best other account.
export function freeRoomFirst(current: string, fits: (id: string, credits: boolean) => boolean, best: (credits: boolean) => string | undefined): string | undefined {
  if (fits(current, false)) return current
  return best(false) ?? (fits(current, true) ? current : best(true))
}

export const CREDITS_YES = 'Yes, spend '
export const CREDITS_NO = 'No, don’t spend credits'

// Evani.App's own card: one plain question, Yes and No; the No spends nothing.
export function workerCreditsCard(o: { key: string; projectId: string; task: string; accountLabel: string; model?: string }): {
  source: 'report'
  key: string
  projectId: string
  agentId: 'orchestrator'
  thread: string
  choicesOnly: true
  original: { question: string; reason: string; impact: string; options: string[]; optionDescriptions: string[] }
} {
  const yes = `${CREDITS_YES}${o.accountLabel}’s credits`
  return {
    source: 'report',
    key: o.key,
    projectId: o.projectId,
    agentId: 'orchestrator',
    thread: o.task.replace(/\s+/g, ' ').trim().slice(0, 120),
    choicesOnly: true,
    original: {
      question: `Allow the helper ${quoted(o.task)} to spend your OpenAI credits?`,
      reason: `${o.accountLabel}’s ChatGPT plan allowance is used up, so this helper${o.model ? ` (${o.model})` : ''} would be paid for from the account’s credits.`,
      impact: 'Nothing is spent without your Yes: the helper doesn’t start, and nothing retries by itself.',
      options: [yes, CREDITS_NO],
      optionDescriptions: [
        `The helper starts on ${o.accountLabel} and pays from its OpenAI credits until the plan allowance resets.`,
        'Nothing is spent. The helper waits for the plan to reset, or runs in your Claude bundle instead.'
      ]
    }
  }
}

// What the orchestrator is told once the owner answers that card (one message, in a turn of its own).
export function workerCreditsAnswerText(r: SpendCard & { original?: { question?: string } | null }): string {
  const asked = r.original?.question ?? 'the card about OpenAI credits'
  if (answeredByOwner(r) && /^\s*yes\b/i.test(String(r.answer)))
    return `[Evani.App] The owner said Yes to "${asked}". Start that helper again now, once, with the same start tool, worker, brief and model; a helper that was carrying on picks up with its next message. Don't ask him again and don't start it twice.`
  return `[Evani.App] The owner's answer to "${asked}" was No${r.answer ? ` ("${String(r.answer).slice(0, 60)}")` : ''}: spend no OpenAI credits on that work. ${CLAUDE_INSTEAD} Don't ask him about credits again for this work.`
}
