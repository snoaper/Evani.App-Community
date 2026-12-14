// The holds the owner gave in his own messages, kept for good (CEO mode, OWN-13; the second security review's M1). His
// recent words (ownerSaidCore.ts) last a day, but his hold doesn't: "no 0.5.3 without the Disk space update" was a week
// old and still his. Each of his own messages (only what ownerWordIntake.ts marks as his: his chat box, a thread's box,
// his phone, his own card answer) that holds something is kept here per project, with no expiry, newest last (at most
// OWNER_HOLDS_PER_PROJECT a project). CEO mode reads it to fail closed (see OWN-13): Evani.App can't tell which work
// each hold is about. Nothing an agent writes reaches it.
//
// Pure: no Electron (tests/ceoModeHolds.test.mjs). The store: ownerHolds.ts.

import { OWNER_HOLD_WORDS } from './heldForOwnerCore'
import { ownerHoldIn } from '../shared/ceoMode'

export interface OwnerHold {
  projectId: string
  at: number
  text: string // his own words (a card: his answer, with what it answered)
}

export const OWNER_HOLDS_PER_PROJECT = 200
const TEXT_MAX = 1000

// His phrasings the lists above miss (the second review's S4): "let's not push the new site live till I check", "keep it
// off the website for now", "wait until I review it". Read only for the holds CEO mode keeps; it only ever adds a hold.
const MORE_HOLDS =
  /\b(let'?s not|let us not|we won'?t|we will not|don'?t want (to|it to))\b[^.!?\n]{0,60}\b(push|publish|deploy|release|ship|launch|put|go|send|merge|upload|submit)\w*\b|\bkeep (it|this|that|them|the [\w-]+( [\w-]+)?)\b[^.!?\n]{0,30}\boff\b[^.!?\n]{0,20}\b(the )?(website|site|store|web|live|line|air|public|github|play store|app store|internet)\b|\b(till|until|untill|before) i('ve| have)? (check|checked|look|looked|review|reviewed|approve|approved|confirm|confirmed|ok|okay|sign off|give the (ok|okay|go-ahead|go ahead))\b/i

/** Whether one of his messages holds something ("hold it", "not yet", "don't publish", "no X without Y"). */
export const holdsSomething = (text: string): boolean => {
  const t = String(text ?? '').replace(/[’‘]/g, "'")
  return !!t.trim() && (OWNER_HOLD_WORDS.test(t) || ownerHoldIn(t) || MORE_HOLDS.test(t))
}

/**
 * Add one of his messages when it holds something; the oldest beyond a project's cap drop out. Never expires. `force`:
 * his answer is a hold by what it answered (a "Not yet" on held work), whatever its own words (the fourth review's M2).
 */
export function keepOwnerHold(list: readonly OwnerHold[], item: { projectId: string; at: number; text: string; question?: string; force?: boolean }): OwnerHold[] {
  const text = String(item.text ?? '').trim().slice(0, TEXT_MAX)
  if (!item.projectId || !text || (!item.force && !holdsSomething(text))) return [...list]
  // The same answer to the same card kept once (a card answered again after a restart, a phone and a PC answer).
  if (list.some((h) => h.projectId === item.projectId && h.at === item.at && h.text.startsWith(text))) return [...list]
  const words = item.question ? `${text} (to: ${String(item.question).slice(0, 300)})` : text
  const next = [...list, { projectId: item.projectId, at: item.at, text: words }]
  const mine = next.filter((h) => h.projectId === item.projectId)
  if (mine.length <= OWNER_HOLDS_PER_PROJECT) return next
  const drop = new Set(mine.slice(0, mine.length - OWNER_HOLDS_PER_PROJECT))
  return next.filter((h) => !drop.has(h))
}

/** A project's kept holds, newest last. */
export const holdsOf = (list: readonly OwnerHold[], projectId: string): string[] => list.filter((h) => h.projectId === projectId).map((h) => h.text)

/** The saved file's holds; anything else in it is skipped. */
export function parseOwnerHolds(raw: unknown): OwnerHold[] {
  const said = (raw as { holds?: unknown } | null)?.holds
  if (!Array.isArray(said)) return []
  return said.filter((h): h is OwnerHold => !!h && typeof h.projectId === 'string' && !!h.projectId && typeof h.text === 'string' && typeof h.at === 'number')
}

// ---- Holds he gave before Evani.App kept them (the third review's M4) ----
// The store only learns from his messages after it came in, so a project's holds are "known" only once his own answer
// on the "old holds" card (ownerOldHoldsCard) says whether an older hold still stands. Until then CEO mode reads the
// project's holds as unknown (ownerHoldsKnown: null): held work waits for him, and so does publishing.

/** The saved file's "known" marks (project id -> when his holds there became known); anything else is skipped. */
export function parseHoldsKnown(raw: unknown): Record<string, number> {
  const k = (raw as { known?: unknown } | null)?.known
  const out: Record<string, number> = {}
  if (!k || typeof k !== 'object' || Array.isArray(k)) return out
  for (const [id, at] of Object.entries(k as Record<string, unknown>)) if (id && typeof at === 'number' && Number.isFinite(at)) out[id] = at
  return out
}

/** His earlier messages and card answers (from the project's saved chats), added when they hold something; no repeats. */
export function importOwnerHolds(list: readonly OwnerHold[], projectId: string, said: readonly { at: number; text: string; question?: string }[]): OwnerHold[] {
  let next = [...list]
  const seen = new Set(next.filter((h) => h.projectId === projectId).map((h) => `${h.at}\u0000${h.text}`))
  for (const s of [...said].filter((x) => x && typeof x.text === 'string' && Number.isFinite(x.at)).sort((a, b) => a.at - b.at)) {
    const added = keepOwnerHold(next, { projectId, at: s.at, text: s.text, ...(s.question ? { question: s.question } : {}) })
    if (added.length === next.length) continue
    const h = added[added.length - 1]
    const k = `${h.at}\u0000${h.text}`
    if (seen.has(k)) continue
    seen.add(k)
    next = added
  }
  return next
}

/** His answer "None still holds": the project's holds from before it are lifted (N5: his way to lift them). */
export const clearOwnerHolds = (list: readonly OwnerHold[], projectId: string, before: number): OwnerHold[] => list.filter((h) => h.projectId !== projectId || h.at > before)

export const OLD_HOLDS_KEY_PREFIX = 'ceoholds:'
export const OLD_HOLDS_KEEP = 'Yes, one still holds'
export const OLD_HOLDS_NONE = 'No, none still holds'

/**
 * The hold kept for his answer "Yes, one still holds" (the fourth review's M2): a dated stand-in, so the project reads as
 * holding until he lifts it, even when no hold of his was found in the saved chat (one given in a helper thread, by
 * voice, or before the chat was replaced).
 */
export const standInHoldText = (at: number): string =>
  `A hold you gave before ${new Date(at).toISOString().slice(0, 10)}, not named yet (your answer: “${OLD_HOLDS_KEEP}”)`

/**
 * The card that asks him, when he switches CEO mode on (`since`: when), whether a hold he gave earlier in the project is
 * still in force. Asked again on a later switch-on while it is still unanswered, and on every later switch-on while
 * CEO mode keeps holds of his there (`kept`): his way to lift them, with his own click only (M2, review 3's N5).
 */
export function ownerOldHoldsCard(projectId: string, projectName: string, found: readonly string[], since: number, kept = false) {
  const shown = found.slice(-3).map((t) => `“${t.length > 120 ? `${t.slice(0, 119)}…` : t}”`)
  const name = projectName || 'this project'
  return {
    source: 'report' as const,
    key: `${OLD_HOLDS_KEY_PREFIX}${projectId}:${since}`,
    projectId,
    agentId: 'orchestrator',
    ownerOnly: true as const,
    choicesOnly: true,
    original: kept
      ? {
          subject: 'Your holds',
          question: `Do the holds you gave in ${name} still stand?`,
          reason: 'CEO mode keeps every hold you gave and never lifts one itself. This is where you can lift them.',
          impact: 'Until you lift them, CEO mode leaves held work and every publish, deploy or release here to you.',
          situation: `You switched ${name} to CEO mode, and it is keeping ${found.length === 1 ? 'one hold' : `${found.length} holds`} of yours there.`,
          ...(shown.length ? { details: `Holds kept here: ${shown.join('; ')}.` } : {}),
          options: [OLD_HOLDS_KEEP, OLD_HOLDS_NONE],
          optionDescriptions: [
            'Your holds stay in force: held work and anything that publishes, deploys or releases keep waiting for you.',
            'Every hold CEO mode keeps for you in this project is lifted. It may then release work a rule held and publish as your publish switch allows.'
          ]
        }
      : {
          subject: 'Your earlier holds',
          question: `Is any hold you gave earlier in ${name} still in force?`,
          reason: 'CEO mode never releases your holds, but it only knows the ones you gave since this update.',
          impact: 'Until you answer, CEO mode leaves held work and every publish, deploy or release to you.',
          situation: `You switched ${name} to CEO mode. Holds you gave before it kept them, like “no 0.5.3 without the Disk space update”, aren’t on its list yet.`,
          ...(shown.length ? { details: `Holds found in your earlier messages here: ${shown.join('; ')}.` } : {}),
          options: [OLD_HOLDS_KEEP, OLD_HOLDS_NONE],
          optionDescriptions: [
            'Your holds stay in force: held work and anything that publishes, deploys or releases keep waiting for you, until you lift them here the next time you switch CEO mode on. Tell the orchestrator which one when you like.',
            'Every hold you gave in this project before now is lifted. CEO mode may then release work a rule held and publish as your publish switch allows.'
          ]
        },
    recommended: 0,
    recommendedWhy: 'It is the safe choice: nothing you held is released.'
  }
}

// ---- Holds he gives by answering a card (the fourth review's M2) ----

// A card about publishing, deploying or releasing, by its kind or its question.
const RELEASE_CARD = /\b(releas(e|es|ed|ing)\b(?! notes?)|publish\w*|deploy\w*|ship(s|ped|ping)?\b|go(es|ing)? live|put (it |this |them )?live|launch\w*|roll(s|ed|ing)? (it |this )?out|make (it |this )?public|merge\w*|switch(ed|ing)? on|turn(ed|ing)? on)\b/i
// An answer that says not now (No, Not yet, Later, Wait, Hold, Don't, Skip, Keep it ...).
const NOT_NOW = /^\s*(no\b|nope|not (yet|now|today|until)|later|wait|hold|don'?t|do not|skip|keep (it|this|them)|leave (it|this|them)|park|stop|cancel|never)/i

/**
 * The hold to keep for his own answer on a card, or null (the fourth review's M2): a "Not yet" or a dismiss on a held-work
 * card; a no on a card about publishing, deploying or releasing; and any answer whose words hold something. Only the
 * owner's own answer is passed here (attention.ts, askUserCore.ts): never CEO mode's, "I'm away" or an agent's.
 */
export function heldAnswerHold(r: { key?: string; source?: string; original?: { question?: string; subject?: string } | null; question?: string }, answer: string | undefined, dismissed = false): { text: string; force: boolean } | null {
  const question = String(r.original?.question ?? r.question ?? '').trim()
  const said = String(answer ?? '').trim()
  // His answer on the "earlier holds" card is kept by its own handler (ownerOldHoldsAnswered).
  if ((r.key ?? '').startsWith(OLD_HOLDS_KEY_PREFIX)) return null
  if ((r.key ?? '').startsWith('held:')) {
    if (!dismissed && /^yes\b/i.test(said)) return null
    return { text: dismissed ? 'Not yet (the held-work card was dismissed)' : said || 'Not yet', force: true }
  }
  if (dismissed) return null
  if (!said) return null
  const aboutRelease = r.source === 'publish' || r.source === 'evani' || RELEASE_CARD.test(`${question} ${r.original?.subject ?? ''}`)
  if (aboutRelease && NOT_NOW.test(said)) return { text: said, force: true }
  return holdsSomething(said) ? { text: said, force: false } : null
}
