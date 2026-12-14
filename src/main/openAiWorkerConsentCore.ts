// A worker start that asks for OpenAI (SAFE-14, ORCH-12): an OpenAI model such as gpt-6.1-sol, or a brief whose
// "Usage account" line names an OpenAI account. The owner's own choice is the approval, and nothing else is:
//   - his answer on Evani.App's own card for this work ("Start … on your ChatGPT account?", key WORKER_OPENAI_KEY_PREFIX);
//   - his own answer on an agent's ask_user card that picks ChatGPT/OpenAI ("Yes, use ChatGPT"), lately in this project;
//   - his own typed request this work belongs to, when it asks for ChatGPT/OpenAI ("start it on my ChatGPT account").
// (His account pick on the worker in Threads is the trusted choice workerAccount.ts already reads.) An agent's words
// (a brief's line, a tool argument, an away or EVANI AI decision) never count. With none of those on record, Evani.App
// raises ONE card and the start is refused plainly, never as a Claude-bundle wait: a model the bundle doesn't offer
// never gets room by a reset (the 2026-11-04 loop of "No account in your Claude bundle can cover this job" followed by
// "Your Claude bundle has room again").
// Pure: no Electron. workerAccount.ts gathers the facts; tests/openAiWorkerConsent.test.mjs drives it directly.

import { sentencesOf } from '../shared/ownerGrant'
import type { AskOriginal, AskRequest } from '../shared/askUser'
import { OPENAI_NO, OPENAI_YES, WORKER_OPENAI_KEY_PREFIX, YES_USE } from '../shared/openAiHeldStart'

// A placement card (away.ts usageCardKind 'placement'): while the owner is away it is never answered Yes.
// The card also shows as a row in the Threads tab's Waiting section (src/shared/openAiHeldStart.ts), with the same options.
export { OPENAI_NO, OPENAI_YES, WORKER_OPENAI_KEY_PREFIX }
// How long the owner's answer on an agent's card counts for the work in hand.
export const OWNER_ANSWER_WINDOW_MS = 3 * 3600_000

const OPENAI = String.raw`(?:chat\s?gpt|open\s?ai|codex|gpt[-\s]?\d[\w.-]*)`
const OPENAI_WORD = new RegExp(String.raw`\b${OPENAI}`, 'i')
const NEGATED = new RegExp(String.raw`\b(?:no|not|don'?t|do not|never|without|avoid|instead of|rather than|stop|nor)\b[^.!?\n]{0,40}?\b${OPENAI}`, 'i')
const ASKED = new RegExp(
  String.raw`\b(?:use|using|on|run|runs|running|start|switch|move|put|via|with|over to|try)\b[^.!?\n]{0,60}?\b${OPENAI}|\b${OPENAI}[^.!?\n]{0,25}?\b(?:account|subscription|plan|login|sign-?in)\b`,
  'i'
)
const YES = /^\s*(?:yes|yeah|yep|ok(?:ay)?|sure|go ahead|approved?|allow(?:ed)?|do it|please do)\b/i
const KEEPS_CLAUDE = /\b(?:claude|keep|stay|wait)\b/i

// Is it an OpenAI model id (one an OpenAI account offers, or a GPT/Codex name)? A Claude model never is.
export function isOpenAiModelId(model: string | null | undefined, offered: readonly string[] = []): boolean {
  const m = String(model ?? '').trim().toLowerCase()
  if (!m || /^claude\b|^(?:opus|sonnet|haiku)\b/.test(m)) return false
  return offered.some((o) => o.toLowerCase() === m) || /^(?:gpt|codex)[-\w.]*$/.test(m)
}

// The owner's own words ask for ChatGPT/OpenAI: one sentence that says to use it, not a question and not "don't".
// Curly apostrophes (a phone's "Don’t use ChatGPT") read as straight ones, so a "don’t" is never missed.
const plainQuotes = (t: unknown): string => String(t ?? '').replace(/[’‘ʼ]/g, "'")
export function ownerAsksForOpenAi(text: string | null | undefined): boolean {
  return sentencesOf(plainQuotes(text)).some((s) => !/\?\s*$/.test(s) && ASKED.test(s) && !NEGATED.test(s))
}

// The owner's answer on an agent's card picks ChatGPT/OpenAI: its words do ("Yes, use ChatGPT"), or a bare yes answers a
// question that is only about OpenAI ("Start the helper on your ChatGPT account?"; a question naming Claude too is unclear).
export function cardAnswerChoosesOpenAi(c: { question: string; answer: string }): boolean {
  if (ownerAsksForOpenAi(c.answer)) return true
  const q = plainQuotes(c.question), a = plainQuotes(c.answer)
  return YES.test(a) && !KEEPS_CLAUDE.test(a) && !NEGATED.test(a) && OPENAI_WORD.test(q) && !/\bclaude\b/i.test(q) && !NEGATED.test(q)
}

// The owner's own answer (on the PC or his phone), never an away, EVANI AI or automatic one (askUserCore.ts ownerAnswered).
export const answeredByOwner = (r: Pick<AskRequest, 'state' | 'decidedBy' | 'auto' | 'answer'>): boolean =>
  r.state === 'answered' && r.decidedBy === 'user' && !r.auto && !!r.answer

// The one OpenAI account the owner's words name by its label ("Account #3 OpenAI this account"), or undefined (none, or
// more than one). Case, spaces and punctuation don't matter.
const squash = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
export function namedOpenAiAccount(words: string | null | undefined, accounts: readonly { id: string; label?: string }[]): string | undefined {
  const said = squash(String(words ?? ''))
  if (!said) return undefined
  const hits = accounts.filter((a) => a.label && squash(a.label).length >= 3 && said.includes(squash(a.label)))
  return hits.length === 1 ? hits[0].id : undefined
}

// One card per piece of work: its job when there is one, else its task's words.
export function workerOpenAiKey(project: string, job: string | undefined, task: string): string {
  const what = job ? `job:${job}` : `task:${task.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 120)}`
  return `${WORKER_OPENAI_KEY_PREFIX}${project}:${what}`
}

export interface OwnerCardAnswer {
  question: string
  answer: string
  at: number
}
export interface ConsentFacts {
  card?: Pick<AskRequest, 'state' | 'decidedBy' | 'auto' | 'answer' | 'answeredAt' | 'updatedAt'> // Evani.App's own card for this work
  ownerAnswers: readonly OwnerCardAnswer[] // the owner's own answers on agents' cards in this project
  ownerRequest?: string // the owner's own typed request this work belongs to
  now: number
}
export type ConsentBy = 'card' | 'answer' | 'message'
// words: the owner's own words that chose it (they may name one OpenAI account: namedOpenAiAccount).
export type Consent = { go: true; by: ConsentBy; at?: number; words?: string } | { go: false; state: 'ask' | 'waiting' | 'declined' }

export function openAiStartConsent(f: ConsentFacts): Consent {
  const recent = f.ownerAnswers.filter((a) => f.now - a.at <= OWNER_ANSWER_WINDOW_MS && a.at <= f.now + 60_000)
  const chosen = recent.filter(cardAnswerChoosesOpenAi).sort((a, b) => b.at - a.at)[0]
  if (f.card) {
    if (f.card.state === 'pending') return chosen ? { go: true, by: 'answer', at: chosen.at, words: chosen.answer } : { go: false, state: 'waiting' }
    if (answeredByOwner(f.card) && /^\s*yes\b/i.test(String(f.card.answer))) return { go: true, by: 'card', ...(f.card.answeredAt ? { at: f.card.answeredAt } : {}), words: String(f.card.answer) }
    // A No, a dismissal, an away answer: it stays on Claude, unless the owner chose OpenAI himself after that.
    const closed = f.card.answeredAt ?? f.card.updatedAt ?? 0
    return chosen && chosen.at > closed ? { go: true, by: 'answer', at: chosen.at, words: chosen.answer } : { go: false, state: 'declined' }
  }
  if (chosen) return { go: true, by: 'answer', at: chosen.at, words: chosen.answer }
  if (ownerAsksForOpenAi(f.ownerRequest)) return { go: true, by: 'message', words: String(f.ownerRequest) }
  return { go: false, state: 'ask' }
}

const quoted = (task: string) => `"${task.replace(/\s+/g, ' ').trim().slice(0, 80)}"`

// What the start tool answers when it can't start on OpenAI yet (never a "waits for the reset": nothing loops).
export function consentRefusal(state: 'ask' | 'waiting' | 'declined', task: string, accountLabel: string): string {
  if (state === 'declined')
    return `The owner said No to OpenAI for this work, so ${quoted(task)} stays in your Claude bundle. Start it again without an OpenAI model and without the OpenAI "Usage account" line; don't ask him about OpenAI again for this work.`
  if (state === 'waiting')
    return `The owner hasn't answered the card about running ${quoted(task)} on ${accountLabel} yet. Don't start it again or ask him yourself: Evani.App tells you when he answers.`
  return `Running ${quoted(task)} on ${accountLabel} (OpenAI) needs the owner's own Yes, and none is on record for this work. Evani.App has put one card in front of him (his ChatGPT account, or No to keep it on Claude). Don't start it again, don't ask him yourself and don't wait in a loop: Evani.App tells you when he answers.`
}

// Evani.App's own card: one plain question, Yes and No, and the No keeps it on Claude.
// accounts: the signed-in ChatGPT accounts it could run on (one Yes each, naming it, so the owner picks the account), up
// to four. thread: the helper's task, so its Waiting row (src/shared/openAiHeldStart.ts) and the card name the work.
export function workerOpenAiCard(o: { key: string; projectId: string; task: string; accountLabel: string; model?: string; accounts?: readonly string[] }): {
  source: 'report'
  key: string
  projectId: string
  agentId: 'orchestrator'
  thread: string
  choicesOnly: true
  original: AskOriginal
} {
  const labels = [...new Set([o.accountLabel, ...(o.accounts ?? [])])].slice(0, 4)
  // Each Yes names its account, so the start goes to exactly the one he picked (namedOpenAiAccount reads the answer).
  const yeses = labels.map((l) => `${YES_USE}${l}`)
  return {
    source: 'report',
    key: o.key,
    projectId: o.projectId,
    agentId: 'orchestrator',
    thread: o.task.replace(/\s+/g, ' ').trim().slice(0, 120),
    choicesOnly: true,
    original: {
      question: `Start the helper ${quoted(o.task)} on your ChatGPT account?`,
      reason: `Your orchestrator wants this helper on OpenAI${o.model ? ` (${o.model})` : ''}, which is outside your Claude bundle, so it needs your Yes first.`,
      impact: 'Nothing moves to OpenAI without your Yes; the helper waits until you answer, and nothing retries by itself.',
      options: [...yeses, OPENAI_NO],
      optionDescriptions: [...yeses.map((_, i) => `The helper starts on ${labels[i]}${o.model ? ` with ${o.model}` : ''} and uses its included usage.`), 'The helper stays in your Claude bundle and starts there instead.']
    }
  }
}

// What the orchestrator is told once the owner answers that card (one message, in a turn of its own).
export function workerOpenAiAnswerText(r: Pick<AskRequest, 'state' | 'decidedBy' | 'auto' | 'answer' | 'original'>): string {
  const asked = r.original?.question ?? 'the card about OpenAI'
  if (answeredByOwner(r) && /^\s*yes\b/i.test(String(r.answer))) {
    // His pick names the account (the card's Yes, or the picker on its row in Waiting): the start goes there.
    const named = String(r.answer).startsWith(YES_USE) ? String(r.answer).slice(YES_USE.length).trim() : ''
    const where = named && named !== 'ChatGPT' ? named : 'his ChatGPT account'
    return `[Evani.App] The owner picked ${where} for "${asked}". Start that helper again now, once, with the same start tool, worker, brief and model: it starts on ${where}. Don't ask him again and don't start it twice.`
  }
  return `[Evani.App] The owner's answer to "${asked}" was No${r.answer ? ` ("${String(r.answer).slice(0, 60)}")` : ''}: keep that helper in the Claude bundle. Start it again without an OpenAI model and without the OpenAI "Usage account" line; don't ask him about OpenAI again for this work.`
}
