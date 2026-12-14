// A question asked during a scheduled run (ASK-16, the owner's rule of 2026-11-03): nobody is there to answer a card, so
// an everyday question never becomes one. Its recommended option is taken at once (no wait, no model call), or, with no
// recommendation, the agent is told to pick the most sensible option itself; either way it notes the choice in its thread.
// Only what can't be undone, a security or permission question, or anything the user's safety guide or level keeps for
// them still goes to the user on a card (the normal ask_user path), and the run carries on meanwhile.
//
// Plain data and functions (no Electron), used by src/main/askUserCore.ts and tests/scheduledRunNoCards.test.mjs.
import type { AskOriginal } from './askUser'
import { classifyAsk } from './away'
import { recommendedHeldBy } from './tessDecides'
import type { SafetyLevel } from './safety'

// Security and permission questions always reach the user, even when no "risky" action word is in them.
const SECURITY = /\b(security|secur(e|ing) (it|the|this)|privacy|private data|personal data|permissions?|access (to|for)|let (it|an? agent|the agent|them) (in|into|use)|allow (it|an? agent|the agent|them) (in|into|to)|grant\w*|firewall|antivirus|encrypt\w*|vulnerab\w*|exploit\w*)\b/i

export type ScheduledAskDecision =
  | { go: true; option?: string; why: string }
  | { go: false; why: string }

export interface ScheduledAskContext {
  safety: SafetyLevel
  guide: string // the user's safety guide for the project ('' = none)
}

// Whether a question in a scheduled run is decided now (go) or still goes to the user (and why).
export function scheduledAskDecision(original: AskOriginal, recommended: string | undefined, ctx: ScheduledAskContext): ScheduledAskDecision {
  const risk = classifyAsk(original, 'ask')
  if (risk.risk === 'high') return { go: false, why: risk.why }
  const words = [original.question, original.reason, original.impact, ...(original.options ?? [])].join(' ')
  if (SECURITY.test(words)) return { go: false, why: "it's about security or permissions" }
  // The same limits as an away decision: never past the user's safety level or guide.
  const held = recommendedHeldBy(recommended ? [recommended] : [], { original, source: 'ask' }, { level: 'most', safety: ctx.safety, guide: ctx.guide })
  if (held) return { go: false, why: held }
  return recommended
    ? { go: true, option: recommended, why: 'its recommended option' }
    : { go: true, why: original.options?.length ? 'no option was recommended' : 'it was an open question' }
}

// What the agent gets back instead of a card. Never the user's answer or permission.
export function scheduledAskReply(name: string, d: Extract<ScheduledAskDecision, { go: true }>): string {
  const label = name.replace(/\s+/g, ' ').trim() || 'a schedule'
  const what = d.option
    ? `Go with your recommended option: "${d.option}".`
    : 'Pick the most sensible option yourself (the safest when unsure).'
  return (
    `[Scheduled run "${label}": nobody is there to answer, so Evani.App didn't show the user a card (ASK-16). This is not the user's own answer or permission.] ` +
    `${what} Say what you decided in one short line in your thread (for example "Decided: …, because …") and carry on. ` +
    'Irreversible steps and security questions still wait for the user (see ASK-16).'
  )
}
