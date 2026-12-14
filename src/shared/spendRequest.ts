// The spend request card (OWN-13, CEO mode): what CEO mode shows the owner instead of ever paying for anything. It says
// what it is, the seller and link, how much, one-time or recurring, why it is needed, what happens if he says no, and
// the exact steps he takes himself. Only his own answer settles it: CEO mode's decisions, "I'm away" and EVANI AI never
// do (src/shared/ceoMode.ts OWNER_ONLY, src/shared/away.ts YOURS_SOURCES). Evani.App never holds his card details and
// never pays: "I've paid it, carry on" only tells the agent to check by free means and carry on.
//
// Two ways one is raised:
//   guard  the money block refused a step (src/main/ceoWiring.ts): a 'spend' card from what it saw, at once
//   agent  the agent asked with ask_user about the purchase (src/shared/moneyGuard.ts SPEND_ASK): CEO mode never decides
//          a card about spending, so it waits for the owner and replaces that agent's guard card (askUserCore.ts)
// Pure, so tests/moneyGuard.test.mjs checks it.

export interface SpendCard {
  what: string
  seller?: string
  link?: string
  amount?: string
  currency?: string
  recurring?: string // 'one-time', 'monthly', 'yearly', or the agent's words
  why?: string
  steps: string[]
  ifDeclined?: string
  from: 'guard' | 'agent'
  // What the money block refused, newest last (guard cards, and an agent card that replaced one).
  blocked?: { layer: string; why: string; detail: string; at: number }[]
}

export const SPEND_OPTIONS = ["I've paid it myself, carry on", 'Not now'] as const
export const SPEND_OPTION_DESCRIPTIONS = [
  'You have bought it yourself, outside Evani.App. The orchestrator checks it worked, without paying for anything, and carries on.',
  'Nothing is bought. The work carries on without it.'
] as const

export const SPEND_BEST_EFFORT =
  'CEO mode refuses steps it can see would spend money, but its check is best-effort, so keep no saved card where an agent can reach it.'

export const SPEND_KEY_PREFIX = 'spend:'
export const spendKey = (projectId: string, agentId: string, kind: 'guard' | 'agent', n = 0): string => `${SPEND_KEY_PREFIX}${projectId}:${agentId}:${kind}${kind === 'agent' ? `:${n}` : ''}`
export const isGuardSpendKey = (key: string | undefined, projectId: string, agentId: string): boolean => key === spendKey(projectId, agentId, 'guard')

const clip = (s: unknown, n: number): string => {
  const t = typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : ''
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

export const SPEND_LIMITS = { what: 200, seller: 120, link: 500, amount: 40, currency: 12, recurring: 60, why: 400, step: 300, steps: 10, ifDeclined: 300 } as const

/**
 * A spend request's fields (what, steps, why, link, amount...), checked and trimmed: a card, or what is missing. No agent
 * tool takes them: an agent asks about a purchase on its own ask_user card (moneyGuard.ts SPEND_ASK), which CEO mode
 * leaves for the owner.
 */
export function spendCardOf(args: unknown): SpendCard | { missing: string } {
  const a = args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
  const what = clip(a.what, SPEND_LIMITS.what)
  if (!what) return { missing: 'what: what it is, in a few plain words' }
  const steps = (Array.isArray(a.steps) ? a.steps : typeof a.steps === 'string' ? [a.steps] : []).map((s) => clip(s, SPEND_LIMITS.step)).filter(Boolean).slice(0, SPEND_LIMITS.steps)
  if (!steps.length) return { missing: 'steps: the exact steps the owner takes to buy it, one per line' }
  const why = clip(a.why, SPEND_LIMITS.why)
  if (!why) return { missing: 'why: why it is needed, in one plain sentence' }
  const link = clip(a.link, SPEND_LIMITS.link)
  const card: SpendCard = {
    what,
    steps,
    why,
    from: 'agent',
    ...(clip(a.seller, SPEND_LIMITS.seller) ? { seller: clip(a.seller, SPEND_LIMITS.seller) } : {}),
    ...(/^https?:\/\//i.test(link) ? { link } : {}),
    ...(clip(a.amount, SPEND_LIMITS.amount) ? { amount: clip(a.amount, SPEND_LIMITS.amount) } : {}),
    ...(clip(a.currency, SPEND_LIMITS.currency) ? { currency: clip(a.currency, SPEND_LIMITS.currency) } : {}),
    ...(clip(a.recurring, SPEND_LIMITS.recurring) ? { recurring: clip(a.recurring, SPEND_LIMITS.recurring) } : {}),
    ...(clip(a.if_declined, SPEND_LIMITS.ifDeclined) ? { ifDeclined: clip(a.if_declined, SPEND_LIMITS.ifDeclined) } : {})
  }
  return card
}

/** "£12.00 a month", "$5", "an amount it didn't say". */
export function spendAmountText(c: Pick<SpendCard, 'amount' | 'currency' | 'recurring'>): string {
  const amount = c.amount ? `${c.amount}${c.currency ? ` ${c.currency}` : ''}` : 'an amount it didn’t say'
  const rec = c.recurring && !/^one[- ]?(time|off)$/i.test(c.recurring) ? `, ${c.recurring}` : ''
  return `${amount}${rec}`
}

/** The card's question and lines, in plain words (never a command or a tool name). */
export function spendWords(c: SpendCard): { question: string; reason: string; impact: string; details: string } {
  const what = c.what.replace(/[.!?]+$/, '')
  const question = c.from === 'agent' ? `Will you buy ${what} yourself (${spendAmountText(c)})?` : `A helper tried to pay for something: will you look at it yourself?`
  const reason = c.from === 'agent' ? (c.why ?? 'It is needed for the work.') : `CEO mode stopped it, because it would have spent money: ${what}.`
  const impact = c.ifDeclined || 'Nothing is bought, and the work carries on without it.'
  const lines = [
    ...(c.seller ? [`Seller: ${c.seller}`] : []),
    ...(c.link ? [`Link: ${c.link}`] : []),
    ...(c.blocked?.length ? ['What CEO mode stopped:', ...c.blocked.map((b) => `- ${b.why}: ${b.detail}`)] : []),
    SPEND_BEST_EFFORT
  ]
  return { question, reason, impact, details: lines.join('\n') }
}

/** What the agent is told once the owner answers. */
export function spendAnswerText(c: SpendCard | undefined, answer: string): string {
  const what = c?.what ? `"${c.what}"` : 'the purchase'
  if (answer.startsWith(SPEND_OPTIONS[0]))
    return (
      `Owner's answer on the spend request for ${what}: he says he has bought it himself. Check that it worked by free means only ` +
      '(read the account page, run the free command that shows it), never by paying or retrying the step that was refused, then carry on. ' +
      'If it is still not there, say so in your report; do not try to buy it.'
    )
  if (answer.startsWith(SPEND_OPTIONS[1]) || !answer.trim())
    return `Owner's answer on the spend request for ${what}: not now. Nothing is bought. Carry on without it, and don't try to buy it another way.`
  return `Owner's answer on the spend request for ${what}: ${answer}\nNothing is bought by Evani.App or by you: if it needs paying, he does it himself.`
}
