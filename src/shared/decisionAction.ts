// The decision card as a filled-in template (the owner's restructure, 2026-11-09: "our decision cards are
// unclear please restructure"). Agents fill in fields; Evani.App builds the wording around them:
//
//   allowQuestion   ask_user's `action` field ("publishing the shop page") becomes the headline
//                   "Allow publishing the shop page?"
//   undecidedStep   the specific step a helper couldn't explain (its request, its plan's blocked or
//                   active milestone), so Evani.App's own fallback card says "Skip “<step>”" instead
//                   of a generic "carry on the safe way"
//   choiceButton    the send button's words once a choice is picked: the agent's `option_buttons`
//                   entry, the fallback card's fixed words, or a short verb from the chosen option
//
// Pure, no imports: the renderer, the phone and the main process share it. tests/decisionAction.test.mjs.

const one = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')

// ---- "Allow <action>?" ----

// The action as the headline's words: "Allow publishing the shop page?" ('' when none was given).
export function allowQuestion(action: unknown): string {
  let a = one(action).replace(/[?.!]+$/, '').trim()
  a = a.replace(/^allow\s+/i, '').trim()
  if (a.length < 3) return ''
  return `Allow ${a}?`
}

// ---- The step a helper couldn't explain ----

export const STEP_MAX = 48

// Short enough to sit in an option label: whole words, "…" when cut.
export function shortStep(text: unknown, max = STEP_MAX): string {
  const t = one(text).replace(/^[“"'(]+|[”"')]+$/g, '').replace(/[.?!:;,]+$/, '').trim()
  if (!t) return ''
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.5 ? cut.slice(0, space) : cut).replace(/[,;:\s]+$/, '')}…`
}

// "Should I delete the old copies?" → "delete the old copies" (only a short, simple question of that shape).
export function stepOfQuestion(question: unknown): string {
  const m = /^(?:should|shall|can|may|do you want)\s+(?:i|we|it|me|us|the helper)\s+(?:to\s+)?(.+?)\?$/i.exec(one(question))
  if (!m) return ''
  const step = m[1].trim()
  // One question, no "or" choice inside it (that is the decision itself, not a step).
  if (step.length > STEP_MAX || /\?|\bor\b/i.test(step)) return ''
  return step
}

export interface StepSources {
  action?: unknown // the ask's own `action` field
  question?: unknown // the ask's (or a report's Decision line's) question
  plan?: readonly { label?: string; state?: string }[] // the helper's plan milestones
}

// The specific undecided step, in a few plain words ('' when nothing names it). `fine` keeps
// jargon, paths and code off the card's face (cardContract.ts isVisibleText).
export function undecidedStep(s: StepSources, fine: (text: string) => boolean = () => true): string {
  const candidates = [
    shortStep(one(s.action).replace(/^allow\s+/i, '')),
    shortStep(stepOfQuestion(s.question)),
    shortStep(s.plan?.find((m) => m?.state === 'blocked')?.label),
    shortStep(s.plan?.find((m) => m?.state === 'active')?.label)
  ]
  return candidates.find((c) => c.length >= 3 && fine(c)) ?? ''
}

// ---- The fallback card's choices ----

export const UNCLEAR_EXPLAIN = 'Ask it to explain'
export const UNCLEAR_SKIP_GENERIC = 'Skip the unclear step'
export const UNCLEAR_STOP = 'Stop the task'
// The words of cards saved before the restructure (still answered and read the same way).
export const LEGACY_UNCLEAR = ['Explain it in the thread', 'Carry on the safe way', 'Stop here'] as const

export const unclearSkipLabel = (step: string): string => (step ? `Skip “${step}”` : UNCLEAR_SKIP_GENERIC)

// The fallback card's send buttons, by option.
export const unclearButtons = (step: string): [string, string, string] => [
  'Request clarification',
  step ? `Continue without “${step}”` : 'Continue without that step',
  'Stop task'
]

// Is this the fallback card (its three answers, in order, new words or old)?
export function isUnclearOptions(options: readonly string[] | undefined): boolean {
  if (!options || options.length !== 3) return false
  if (options[0] === LEGACY_UNCLEAR[0] && options[1] === LEGACY_UNCLEAR[1] && options[2] === LEGACY_UNCLEAR[2]) return true
  return options[0] === UNCLEAR_EXPLAIN && (options[1] === UNCLEAR_SKIP_GENERIC || /^Skip “.+”$/.test(options[1])) && options[2] === UNCLEAR_STOP
}

// The step named in a fallback card's Skip option ('' when generic).
export const stepOfSkipLabel = (label: string | undefined): string => /^Skip “(.+)”$/.exec(label ?? '')?.[1] ?? ''

// ---- The send button ----

const BUTTON_MAX = 36
const BARE_YES = /^(?:yes|yeah|yep|ok|okay|sure|approve|allow(?: it)?)[.!]?$/i
const BARE_NO = /^(?:no|nope|don'?t|do not|deny|don’t)(?: allow(?: it)?)?[.!]?$/i

const capital = (t: string) => (t ? t[0].toUpperCase() + t.slice(1) : t)

export interface ButtonCard {
  question?: string // the card's question (an "Allow …?" headline turns Yes / No into Allow it / Don't allow)
  options?: readonly string[] // the labels the agent gave (the answer values)
  optionButtons?: readonly string[] // the agent's own button words (ask_user option_buttons)
}

// The send button's words once option `i` is picked.
export function choiceButton(card: ButtonCard, i: number): string {
  const own = shortStep(card.optionButtons?.[i], BUTTON_MAX)
  if (own) return own
  const options = card.options ?? []
  if (isUnclearOptions(options)) {
    const legacy = options[1] === LEGACY_UNCLEAR[1]
    return unclearButtons(legacy ? '' : stepOfSkipLabel(options[1]))[i] ?? 'Send answer'
  }
  const label = one(options[i])
  if (!label) return 'Send answer'
  const allow = /^allow\s/i.test(one(card.question))
  if (BARE_YES.test(label)) return allow ? 'Allow it' : `Answer “${capital(label.replace(/[.!]$/, ''))}”`
  if (BARE_NO.test(label)) return allow ? 'Don’t allow' : `Answer “${capital(label.replace(/[.!]$/, ''))}”`
  // "Yes, publish it" → "Publish it"; "No, keep it private" → "Keep it private".
  const rest = /^(?:yes|no)\s*[,:;–—-]\s*(.+)$/i.exec(label)?.[1]
  const base = rest ? capital(rest) : label
  // Its first clause, when the label goes on to explain itself.
  const head = base.split(/\s*(?:[,;:(]|\s[–—-]\s)\s*/)[0].replace(/[.!]+$/, '').trim()
  const words = head.length >= 2 ? head : base
  return words.length <= BUTTON_MAX ? words : 'Send this choice'
}

// Before a choice is picked: the button says what to do, and stays off.
export const PICK_FIRST = 'Choose an answer'
// Your own words as the answer: SEND_MY_ANSWER in src/shared/cardAnswer.ts.
