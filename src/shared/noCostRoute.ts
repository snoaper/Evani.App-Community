// ASK-27, the owner's rule of 20 Nov 2026 (his words are in its Bible entry): only spending money needs a card, and free
// steps that can't be undone or go outward need none either.
//
//   spendsMoney          does a card's text speak of spending money (paid credits, pay-as-you-go billing, purchases,
//                        overage, Evani Cloud Manual credits)? Any mention keeps the card: a false "yes" only leaves a card
//   ownerKept            is the card about a step ASK-27 keeps for the owner whatever it costs (see its list)?
//   noCostCardProblem    the refusal for a card whose every choice is free (or free against waiting); null when the
//                        card may be shown
//
// Narrow on purpose: only an approval (a Yes and a No) or a card whose choice is "do it" against "wait", about a route or
// an outward step (running somewhere, an account, installing, publishing, sending, deleting...). A question about what to
// build ("Add a boss fight?", "Which colour?") is direction, never refused here. The words of the rule live in the Evani
// Bible (bible/cards.ts NO_COST_RULE, SPENDING_MONEY); this file only points to them. Pure: tests/noCostRoute.test.mjs.

import { isApprovalCard, isNoOption, isYesOption, type DecisionInput } from './decisionRule'

export interface NoCostCard extends DecisionInput {
  action?: unknown
  situation?: unknown
  impact_if_unanswered?: unknown
  details?: unknown
  prompt_stage?: unknown
}

export interface NoCostContext {
  bypass?: boolean
  // The owner's own "ask before" choices (Settings › What agents may do alone): a card about what he chose to be asked
  // about is his way to ask first, so it is kept.
  askPublish?: boolean
  // The job is in ask-first mode (SAFE-29): the owner asked to be asked.
  askFirst?: boolean
}

const words = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(words) : [])

// Spending money (bible/cards.ts SPENDING_MONEY). "credits" alone counts (OpenAI credits, Evani credits); a plan's
// included allowance, "2% of its week", usage and limits never do.
const MONEY =
  /\b(?:credits?|paid|pay|pays|paying|payment|purchases?|purchasing|buy|buying|bought|subscribe|subscription|top[- ]?ups?|overage|billing|billed|bill|charges?|charged|pay[- ]as[- ]you[- ]go|per[- ]use|api[- ]key|manual model|invoice|price|priced|costs? money|spend(?:s|ing)? (?:money|credits?)|money|fees?)\b|[£$€]\s?\d/i
export const spendsMoney = (text: string): boolean => MONEY.test(text)

// Steps that stay the owner's own whatever they cost (bible/cards.ts NO_COST_RULE).
const OWNER_KEPT =
  /\b(?:sign(?:s|ing)?[- ]?in(?! button)|log(?:s|ging)?[- ]?in|restart (?:&|and) update|restart Evani\.?App|passwords?|tokens?|keys? vault|github|git push|push(?:es|ing)? (?:it |them |the \w+ )?to (?:github|origin|the remote)|evani\.?commons|approval queue|real (?:mouse|keyboard|pointer)|your (?:mouse|keyboard)|admin(?:istrator)? rights|concept)\b/i
export const ownerKept = (text: string): boolean => OWNER_KEPT.test(text)

// What the card is about: a route (where or how the job runs) or an outward or lasting step.
const ROUTE_OR_STEP =
  /\b(?:accounts?|run(?:s|ning)? (?:it |them |this |the \w+ (?:steps?|jobs?|work) )?on|move(?:s|d)? (?:it|them|the|this|work)|switch(?:es|ed)? to|helpers?|workers?|sessions?|install(?:s|ing)?|uninstall|download(?:s|ing)?|publish(?:es|ing)?|deploy(?:s|ing)?|upload(?:s|ing)?|send(?:s|ing)?|submit(?:s|ting)?|post(?:s|ing)?|email|delet(?:e|es|ing)|remov(?:e|es|ing)|eras(?:e|es|ing)|overwrit(?:e|es|ing)|route)\b/i

// A choice that only waits: "No, wait for the sign-in button", "Wait until it resets", "Later".
const WAITS = /^(?:no[,.:;]?\s+)?(?:wait|hold|later|not (?:now|yet)|keep (?:it )?waiting|pause|leave it)\b|\b(?:wait(?:s|ing)? (?:for|until|till)|until (?:the |its )?(?:reset|update|sign-in|later))\b/i

// Why an ask_user card can't be shown under ASK-27 (the words for the agent), or null.
export function noCostCardProblem(input: NoCostCard, ctx: NoCostContext = {}): string | null {
  if (ctx.askFirst) return null
  const options = list(input.options)
  const descriptions = list(input.option_descriptions)
  const everything = [input.question, input.action, input.reason, input.situation, input.impact_if_unanswered, input.details, ...options, ...descriptions].map(words).join(' ')
  if (spendsMoney(everything)) return null
  if (ctx.bypass) {
    if (ctx.askPublish && /\b(?:publish|deploy|go(?:es)? live|release)/i.test(everything)) return null
    return 'Bypass permissions is on. Choose the option that best achieves the user’s goal and continue without asking. Ask before spending money. This is not approval to spend.'
  }
  if (input.prompt_stage || options.length < 2) return null
  // The choices that go ahead (anything but the No or a wait), with what each does.
  const goes = options.map((o, i) => ({ o, d: descriptions[i] ?? '' })).filter(({ o, d }) => !isNoOption(o) && !WAITS.test(o) && !(WAITS.test(d) && !isYesOption(o)))
  const waits = options.filter((o, i) => isNoOption(o) || WAITS.test(o) || WAITS.test(descriptions[i] ?? ''))
  const asked = [input.question, input.action, ...goes.flatMap(({ o, d }) => [o, d])].map(words).join(' ')
  if (ownerKept(asked)) return null
  // The owner's own "ask before publishing" switch keeps a publish card for him.
  if (ctx.askPublish && /\b(?:publish|deploy|go(?:es)? live|release)/i.test(asked)) return null
  const approval = isApprovalCard(input)
  // "Do it" against "wait", or a Yes and a No, about a route or an outward step; or only routes to pick between.
  const routeChoice = goes.length >= 1 && ROUTE_OR_STEP.test(asked) && (approval || waits.length > 0 || goes.length === options.length)
  if (!routeChoice) return null
  // Several ways to go and no wait: a choice of direction (which design, which name) unless every option is a route.
  if (!approval && !waits.length && !goes.every(({ o, d }) => /\b(?:accounts?|run|helpers?|workers?|route|on #?\d)\b/i.test(`${o} ${d}`))) return null
  return (
    'No card was created: this choice spends no money, so it is not the owner’s to make (ASK-27). ' +
    'Take the route that completes the job (the soonest, if there are several) now, without a card or a question, ' +
    'and tell the chat in one line which way you took and why. Using a Claude or ChatGPT plan’s included allowance, even the last of its week, is not spending money. ' +
    'If a route really would spend money (paid credits, pay-as-you-go billing, a purchase, overage, Evani Cloud Manual credits), ask again saying so in the card.'
  )
}
