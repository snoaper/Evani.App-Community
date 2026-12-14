// "Continue as is" on QQloop's round-limit card (QQ-04, the owner's exception of 15 Nov 2026: "it's great that it says
// one more round or this and accepts, but it should also say, continue as is").
//
// At the round cap only the owner himself may accept the work as it stands: the helper then carries on (finishes,
// merges or delivers as it otherwise would) without another review round, and what the reviewer still saw is recorded,
// never hidden: on the task's row and in its report as "accepted as is by the owner", with each remaining finding.
// Agents never offer or take this (QQ-02, QQ-04): no helper, no orchestrator, no "I'm away", no EVANI AI, no timer and
// no default can choose it; only the owner's own click on the card (on the PC or his paired phone), or his own words in
// that card's Comment box. The recommendation stays what the review supports ("One more round" while a big problem shows).
//
// Pure (tests/qqAcceptAsIs.test.mjs). Type-only imports.

import type { QQIssue, QQState } from './qqLoop'

export const QQ_CONTINUE_AS_IS = 'Continue as is'
export const QQ_ACCEPTED_AS_IS = 'accepted as is by the owner'

// What was still open when the owner accepted it, saved with the review.
export interface QQAcceptedAsIs {
  at: number
  via: 'card' | 'phone' | 'comment' // his click on the card, on his phone, or his words in its Comment box
  findings: string[] // one plain line each: "Big problem · title bar: Title reads 'OBJECT NAME | LMG PROP'…"
  cap: number // the round limit it was accepted at: another round (+, "One more round") ends the acceptance
}

// Is this review the owner's accepted-as-is one now? Only while it still stands capped at the limit he accepted it at:
// a round added later means it is reviewed again, and a later cap asks him again.
export const qqIsAcceptedAsIs = (s: Pick<QQState, 'stage' | 'cap' | 'acceptedAsIs'> | undefined | null): boolean =>
  !!s && s.stage === 'capped' && !!s.acceptedAsIs && s.acceptedAsIs.cap === s.cap

// Who answered the card. Only the owner's own answer counts: Evani.App marks a card it answered for him while he was
// away (`auto`, or EVANI AI's `decidedBy: 'tess'`); his own later answer to such a card is `auto.followUp`.
export interface CardAnswerFacts {
  state: string
  decidedBy?: 'user' | 'tess' | 'auto'
  auto?: { followUp?: unknown } | null
}
export function qqAcceptAsIsAllowed(r: CardAnswerFacts): boolean {
  if (r.state !== 'answered' || r.decidedBy !== 'user') return false
  return !r.auto || !!r.auto.followUp
}

const cut = (t: string, n: number): string => {
  const s = String(t ?? '').replace(/\s+/g, ' ').trim()
  if (s.length <= n) return s
  const w = s.slice(0, n - 1).replace(/\s+\S*$/, '')
  return `${(w || s.slice(0, n - 1)).replace(/[,;:(\s]+$/, '')}…`
}

// The reviewer's remaining findings, one plain line each, whole enough to find later (at most 12).
export function qqFindingLines(open: readonly QQIssue[] | undefined, max = 12): string[] {
  return (open ?? []).slice(0, max).map((i) => {
    const area = cut(String(i.area ?? '').split(/[\\/]/).pop() ?? '', 60)
    const word = i.visual ? (i.severity === 'blocker' ? 'Big problem' : i.severity === 'major' ? 'Smaller problem' : 'Polish') : i.severity
    return `${word}${area ? ` · ${area}` : ''}: ${cut(i.problem, 300)}`
  })
}

// The saved review once the owner accepted it: it stays capped (it never passed), with his acceptance and what was open.
export function qqStateAcceptedAsIs(s: QQState, o: { now: number; via: QQAcceptedAsIs['via'] }): QQState {
  const findings = qqFindingLines(s.open)
  return { ...s, acceptedAsIs: { at: o.now, via: o.via, findings, cap: s.cap }, why: qqAcceptedWhy(findings.length) }
}

export const qqAcceptedWhy = (n: number): string =>
  `Accepted as is by the owner at the round limit${n ? `, with ${n} finding${n === 1 ? '' : 's'} still open` : ''}. It did not pass review.`

// The row's line (Threads, the request's timeline and its help card).
export const qqAcceptedLine = (a: QQAcceptedAsIs): string =>
  `Accepted as is by the owner${a.findings.length ? ` · ${a.findings.length} finding${a.findings.length === 1 ? '' : 's'} still open` : ''}`

// What the helper that holds the work is told: carry on without another round, and report it honestly.
export function qqAcceptedAsIsText(a: Pick<QQAcceptedAsIs, 'findings'>): string {
  const list = a.findings.length ? `\nThe reviewer's remaining findings (copy them into your report):\n${a.findings.map((f) => `- ${f}`).join('\n')}` : ''
  return `The owner chose "${QQ_CONTINUE_AS_IS}" on QQloop's round-limit card: he accepts the work as it stands. Don't fix anything more for the review and don't call request_review again for this work. ` +
    `Carry on and finish as you otherwise would (your checks, merge or delivery). In your report say plainly that it was ${QQ_ACCEPTED_AS_IS} at the round limit and did not pass review, and list the reviewer's remaining findings.${list}`
}

// A helper that asks for a review again after the owner accepted it: none runs.
export const QQ_ACCEPTED_CLOSED_TEXT = `QQloop: the owner accepted this work as it is at the round limit ("${QQ_CONTINUE_AS_IS}"), so no review runs. Finish as you otherwise would; in your report say it was ${QQ_ACCEPTED_AS_IS} and list the reviewer's remaining findings.`

// The note on the job's ending (jobEndings.ts) and the request's row.
export const qqAcceptedNote = (a: QQAcceptedAsIs): string =>
  `review: ${QQ_ACCEPTED_AS_IS} at the round limit${a.findings.length ? `; still open: ${a.findings.slice(0, 3).map((f) => cut(f, 140)).join('; ')}${a.findings.length > 3 ? ` (and ${a.findings.length - 3} more)` : ''}` : ''}`

// The owner's own words in the round-limit card's Comment box: clear words only ("continue as is", "accept it as it
// is", "carry on as is", "leave it as it is and finish", "good enough, carry on"). Anything less clear, or a "don't",
// stays a comment for the orchestrator and the card stays open.
const SAYS = [
  /\b(?:continue|carry on|go on|keep going|proceed|finish|ship it|merge it)\b[^.!?]{0,30}\bas (?:it )?is\b/i,
  /\baccept(?:ed)?\b[^.!?]{0,20}\bas (?:it )?is\b/i,
  /\b(?:leave|keep) it as (?:it )?is\b[^.!?]{0,40}\b(?:continue|carry on|finish|go on|merge|ship|deliver)/i,
  /\bgood enough\b[^.!?]{0,30}\b(?:continue|carry on|finish|go on|merge|ship|deliver)/i
]
const NOT = /\b(?:don't|do not|never|not)\s+(?:\w+\s+){0,2}?(?:continue|carry on|accept|finish|merge|ship)\b/i
export function ownerSaysContinueAsIs(words: string): boolean {
  const t = String(words ?? '').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim()
  if (!t || t.length > 600 || NOT.test(t)) return false
  return SAYS.some((re) => re.test(t))
}
