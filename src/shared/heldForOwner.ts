// Work held for the owner's yes (ORCH-33): does a helper's report or the orchestrator's reply say that finished work
// is waiting for the owner's approval ("not merged, waiting for your approval", "held on its own branch until you
// approve it", "not added to your app yet … Do you want me to add it?")? Shred project (12 Nov 2026) was held like
// that with no card, filed as finished, and found only when the owner asked. Plain rules, no model calls.
//
// Narrow on purpose: it needs both a sign that the work is held (not merged, not added, held, kept apart, waits) and
// the owner's yes as what it waits for ("until you approve", "waiting for your approval", "needs your OK"), or a
// question asking him to land it ("Do you want me to add it to your app?"). "Ready to merge, not merged" alone is a
// helper that should merge (MERGE-01), not a hold; "no need to wait for your OK" is not a hold either.
//
// Pure: no Electron, no imports (tests/heldForOwner.test.mjs).

const OWNER = String.raw`(?:you|the owner|chris|he)`
const OWNERS = String.raw`(?:your|the owner(?:'|’)s|chris(?:'|’)s|his)`
const OK_WORD = String.raw`(?:approval|ok|okay|yes|go-ahead|go ahead|say-so|sign-off|decision|answer|word|permission|confirmation)`

// What it waits for: the owner's own yes.
const WAITS_FOR_OWNER: RegExp[] = [
  new RegExp(String.raw`\b(?:until|till|once|when|before)\s+${OWNER}\s+(?:approve[sd]?|say(?:s)?\s+(?:yes|so|go)|give[sn]?\s+(?:it\s+)?(?:the\s+)?(?:ok|okay|go-ahead|nod)|ok(?:ay)?s?\s+it|agree[sd]?|confirm[sed]*|decide[sd]?)\b`, 'i'),
  new RegExp(String.raw`\b(?:wait(?:s|ing|ed)?|held|hold(?:s|ing)?|kept|keep(?:s|ing)?|parked)\s+(?:for|on)\s+${OWNERS}\s+${OK_WORD}\b`, 'i'),
  new RegExp(String.raw`\b(?:needs?|requires?|awaiting|pending)\s+${OWNERS}\s+${OK_WORD}\b`, 'i')
]
// A question that asks him to land held work: "Do you want me to add it to your app?", "Shall I merge it now?"
const ASKS_TO_LAND = /\b(?:do you want me to|would you like me to|want me to|shall I|should I|can I|is it (?:ok|okay) to|ok(?:ay)? to)\s+(?:go ahead and\s+)?(?:add|merge|land|switch on|turn on|put|bring|include|release|publish|ship)\b[^?\n]{0,80}\?/i
// Signs the work is held, somewhere in the text.
const HELD_WORK =
  /\b(?:not (?:yet )?(?:been )?(?:merged|added|committed|published|released|switched on|turned on|included|live)|not in (?:your|the) app|(?:is|are|was|stays?|kept|been|it's|it’s|ready and) held\b|held (?:on|in|back|apart|until|for)|on hold|kept (?:apart|aside|back|separate)|parked|on its own branch|(?:merge|release|publish)\s+waits?)\b/i
// "No need to wait for your OK", "merged without waiting for your approval": not a hold.
const NOT_HELD = /\b(?:no need to|doesn'?t need|does not need|don'?t need|didn'?t need|without|no longer|never)\b[^.?!\n]{0,40}\b(?:wait|approv|ok|okay|yes|go-ahead|answer)/i

// ASK-23 (the owner, 2026-11-16): a sentence that points at a card ("still waits for your answer on the card") is about
// a card that already exists, and a status line ("Waiting for you: …") only lists what waits: neither is work held with
// no card. The orchestrator's line about the public engine release, answered Yes on its card 20 minutes before, raised an
// empty held card.
const ON_A_CARD = /\b(?:cards?|ask_user)\b/i
const STATUS_LINE = /^(?:status|still (?:open|waiting)|waiting (?:on|for) you|open decisions?|waits? for you|for you)\s*:/i

// A sentence that describes an approval step that already exists elsewhere is not work held back by the speaker: the
// website's approval queue ("a brand-new block goes up as a Community item, held for your approval") or a version
// waiting for his approval on evani.app. The owner answers those where they are (evani.app's own queue), so they never
// need a held card. 24 Nov 2026: the orchestrator's status line "Your own rule says a brand-new block goes up as a
// Community item, held for your approval, and only you make it Official." raised a vague "Work in Evani.App" card.
// Only the approval step itself counts ("not published on the website yet, held until you approve it" is still a real
// hold), and it is still held when the speaker says it holds or waits itself ("…so I'm holding it until you say yes").
const APPROVAL_STEP =
  /\b(?:(?:approval|review|owner(?:'|’)?s?|your|his) queue|queued for (?:your|his|the owner(?:'|’)s) (?:approval|review)|community (?:items?|versions?|blocks?|uploads?)|go(?:es)? up (?:as|for)|(?:approval|approve[sd]?|review|yes|ok|okay)(?:\s+(?:it|them|this|that))?\s+(?:on|in|at|through)\s+(?:the\s+)?(?:web ?site|site|evani\.app)(?!\w)|evani\.app(?:'|’)s (?:queue|site|website))/i
const SPEAKER_HOLDS =
  /\b(?:I|we)(?:(?:'|’)(?:m|ve|ll|re)| am| have| will| are)?\s+(?:\w+\s+){0,2}(?:hold(?:ing)?|held|keep(?:ing)?|kept|park(?:ed|ing)?|wait(?:ing)?)\b/i
const describesApprovalStep = (s: string): boolean => APPROVAL_STEP.test(s) && !SPEAKER_HOLDS.test(s)

const QUOTED = /"[^"\n]{0,300}"|“[^”\n]{0,300}”/g

// The text's sentences, outside code blocks and block quotes, quoted words blanked.
function sentences(text: string): string[] {
  const out: string[] = []
  let fenced = false
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const line = raw.trim().replace(/^([-*+✓✔]|\d+[.)])\s+/, '').replace(/^#+\s*/, '').replace(/`([^`]*)`/g, '$1').replace(/[*_]+/g, '').trim()
    if (!line || line.startsWith('>') || line.startsWith('|')) continue
    for (const s of line.replace(QUOTED, '“…”').split(/(?<=[.!?])\s+/)) if (s.trim()) out.push(s.trim())
  }
  return out
}

// The sentence that says the work waits for the owner's yes, or null when the text holds nothing for him.
export function heldForOwnerLine(text: string | null | undefined): string | null {
  if (!text?.trim()) return null
  const all = sentences(text)
  if (!all.some((s) => HELD_WORK.test(s) && !NOT_HELD.test(s) && !describesApprovalStep(s))) return null
  for (const s of all) {
    if (NOT_HELD.test(s) || ON_A_CARD.test(s) || STATUS_LINE.test(s) || describesApprovalStep(s)) continue
    if (WAITS_FOR_OWNER.some((re) => re.test(s)) || ASKS_TO_LAND.test(s)) return s.length > 300 ? `${s.slice(0, 299)}…` : s
  }
  return null
}

export const isHeldForOwner = (text: string | null | undefined): boolean => heldForOwnerLine(text) !== null

// The orchestrator's answer when Evani.App took a line of its for held work and nothing is held: it replies with this
// (the reminders ask for it), and the held watch stands down instead of raising a card (heldForOwnerCore.ts). Its own
// plain "That was only a status line." counts too: the 24 Nov card was raised right after it said exactly that.
export const NOT_HELD_REPLY = 'Not held.'
const SAYS_NOT_HELD =
  /^\s*\**not held\b|\b(?:only|just|merely) (?:a |my )?status (?:line|update|note)\b|\bnothing (?:is |was )?(?:being )?held\b|\b(?:it|that|this) (?:is|was)n(?:'|’)?t (?:held|a hold)\b|\b(?:it|that|this) (?:is|was) not (?:held|a hold)\b|\bnot a hold\b|\bno (?:held )?card (?:is )?needed\b/i
export const saysNotHeld = (text: string | null | undefined): boolean => !!text && SAYS_NOT_HELD.test(text)

// How long a held item may wait before it is brought back to the owner and listed for the orchestrator again.
export const HELD_STALE_MS = 24 * 3600_000

// The card that stands for a held item (a 'report' card, src/main/heldForOwnerCore.ts): its key starts with this.
export const HELD_KEY_PREFIX = 'held:'
export const heldKey = (t: { projectId: string; agentId: string; endedAt: number }): string => `${HELD_KEY_PREFIX}${t.projectId}:${t.agentId}:${t.endedAt}`
export const isHeldKey = (key: string | undefined): boolean => !!key?.startsWith(HELD_KEY_PREFIX)
