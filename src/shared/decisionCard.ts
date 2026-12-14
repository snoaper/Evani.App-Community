// Display-only clarity for agent questions. Never change option order, answers,
// permissions or request state. Shared by fresh cards and saved requests.
import { recommendationsOf, sourceOf, type AskRequest } from './askUser'
import { isPlainText } from './plainWords'
import { cardAboutLine } from './cardContext'

export const RECOMMENDATION_DROPPED = 'A suggested choice was given that does not match one of the answers, so no recommendation is shown.'

const text = (value: unknown): string => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
const plain = (value: unknown): string => {
  const t = text(value)
  return t && isPlainText(t) && !/(?:…|\.{3})$/.test(t) ? t : ''
}

// A status paragraph or heading is not a question. Do not infer an action from
// "needs a decision", an unavailable tool, a failed check, or a clipped report.
export function explicitDecision(value: unknown): string {
  const t = plain(value).replace(/^(?:needs? (?:a |your )?decision|question|decision for you)\s*:\s*/i, '')
  if (!t.endsWith('?') || t.length < 8 || t.length > 900) return ''
  if (/^(?:shall I|should I|can I|may I)\s+(?:go ahead|proceed|continue|do (?:it|that|this))\??$/i.test(t)) return ''
  if (/^(?:what do you (?:think|want)|which (?:one|option)|is (?:this|that|it) (?:ok|okay|right))\??$/i.test(t)) return ''
  if (/^(?:should|can|may|shall) I (?:delete|remove|keep|use|change|approve) (?:it|this|that)\?$/i.test(t)) return ''
  if (/^(?:approve|delete|remove|keep|use|change) (?:it|this|that)\?$/i.test(t)) return ''
  // A long status followed by a question still depends on unseen context.
  if (/^(?:I (?:did|have|could|was)|needs?\b|awaiting\b)/i.test(t)) return ''
  return t
}

export function decisionCardView(r: AskRequest) {
  if (!['ask', 'question', 'report'].includes(sourceOf(r))) return undefined
  const original = r.original ?? { question: '', reason: '', impact: '' }
  // All engines use source words. A saved rewrite cannot supply missing facts
  // or turn an unavailable check into an approval/completion question.
  const question = explicitDecision(original.question)
  const report = sourceOf(r) === 'report'
  const summary = report
    ? plain(original.reason)
    : [plain(original.reason), plain(original.impact)].filter(Boolean).join(' ')
  const options = Array.isArray(r.options) ? r.options : []
  const originals = Array.isArray(original.options) ? original.options : []
  const sameCount = originals.length === options.length
  const descriptions = Array.isArray(original.optionDescriptions) && original.optionDescriptions.length === originals.length
    ? original.optionDescriptions : []
  const choices = options.map((label, index) => {
    // Retain the complete source label when an old display label was clipped.
    // Never realign, drop or derive choices; the enclosing control sends index.
    const full = originals[index]
    return {
      label: plain(full) || `Choice ${index + 1} (plain wording unavailable)`,
      description: sameCount && plain(descriptions[index]) || 'The request gives no separate explanation of this choice’s effect.'
    }
  })
  const recommendations = (question ? recommendationsOf(r).filter((rec) => typeof originals[rec.index] === 'string') : []).map((rec) => ({
    ...rec, why: plain(rec.why) || 'The agent did not supply a plain reason for this recommendation.'
  }))
  const notices: string[] = []
  if (question && !plain(original.reason)) notices.push('The request does not explain why this decision is needed. Ask for that context before choosing.')
  if (!sameCount) notices.push(originals.length
    ? 'The saved choices do not match the original request. Ask the agent to clarify before choosing.'
    : 'The original request did not supply these saved choices. Ask the agent to state the choices and their effects before choosing.')
  // A recommendation that can't be shown is dropped quietly (ASK-23, the owner, 2026-11-16): never a line about it on
  // the card's face; it is noted under Details instead.
  const detailNotes: string[] = []
  if ((r.recommended !== undefined || r.recommendedList?.length) && !recommendations.length) {
    detailNotes.push(question ? RECOMMENDATION_DROPPED : 'A recommendation was not shown because the question was not clear.')
  }
  // New cards were checked against the card contract (cardRules, src/shared/cardContract.ts), so they
  // always have a plain question; if one ever doesn't, it still says plainly what to do. Cards saved
  // before the contract keep their old words.
  const ruled = r.cardRules === 1
  return {
    question: question || (ruled ? UNSHOWN_QUESTION : 'What should the agent clarify before you can decide?'),
    summary: question
      ? summary || 'The request does not explain why this choice is needed. You can ask for that context in your reply.'
      : ruled
        ? UNSHOWN_SUMMARY
        : report
          ? 'The report mentions a decision but gives status information or an unfinished question instead of the exact choice. Reply asking for the question, choices and their effects; the report is under Details.'
          : 'The request does not give a complete, understandable question. Reply asking what you need to decide and what each choice would do.',
    // ASK-20 / ASK-23: what the card is about (its situation), on its face, when the summary doesn't already say it.
    about: cardAboutLine({ original, summary: question ? summary : '', question }),
    choices, recommendations, notices, detailNotes, clarification: !question
  }
}

export const UNSHOWN_QUESTION = 'Its question couldn’t be shown clearly. What should it do next?'
export const UNSHOWN_SUMMARY = 'Its own words are under Details. Reply to tell it what to do, or open the thread to ask it.'
