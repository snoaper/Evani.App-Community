// A Workshop column's final result, as its card shows it (4 Dec 2026; docs/evani-commons.md 5.68, Bible REPO-45).
// The owner, 4 Dec 2026: every round must end "submitted or not, and give the reasons". The machine keeps the round's one
// result on its column (RoundOutcome, commonsMachine.ts settle); this turns it into the badge the card draws: its kind,
// one short label, the plain line and the reasons, each a line of its own. Read only: it never words a result itself
// beyond the label and the score line, and a column at work on a newer round has no badge (its result is not in yet).
import type { RoundOutcome } from '../../platform/protocol/commonsRecords.ts'

export type ResultKind = 'submitted' | 'withheld' | 'failed' | 'kept'
export interface ResultBadge {
  kind: ResultKind
  // The round it is about (its number) and the short label the badge says ("Submitted", "Withheld", "Failed", "Kept here").
  n: number
  label: string
  // The result's own plain line, as the machine wrote it.
  words: string
  // The reasons, one per line, most telling first: the scores, what lost, the fixes tried and the 5 Whys.
  reasons: string[]
  // This round's score and Evani.app's version's, out of 100 (null: none), when the result has them: the card says which
  // is higher in its badge and draws the two side by side (tab 1.5.199).
  scores?: { round: number | null; live: number | null }
}

export const RESULT_LABELS: Record<ResultKind, string> = { submitted: 'Submitted', withheld: 'Withheld', failed: 'Failed', kept: 'Kept here' }
const MAX_REASONS = 8
const MAX_LINE = 300

const clip = (v: unknown, max = MAX_LINE): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() : ''
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s
}
const of100 = (n: unknown): string | null => (typeof n === 'number' && Number.isFinite(n) ? `${Math.round(n * 10) / 10}/100` : null)

// The score line: this round against the version on Evani.app (a first version has nothing online to beat).
function scoreLine(o: RoundOutcome): string | null {
  const s = o.scores
  if (!s) return null
  const mine = of100(s.round)
  const live = of100(s.live)
  if (mine === null && live === null) return null
  if (live === null) return `This round scored ${mine}; nothing was on Evani.app to beat`
  if (mine === null) return `Evani.app’s version scores ${live}; this round has no score`
  if (o.state !== 'withheld') return `This round scored ${mine}, Evani.app’s version ${live}`
  // Held back: the words follow the two numbers, compared to the tenth they are shown with (the owner, 2026-12-07: "67.8 is
  // better than 58.5"); never "did not beat it" beside a higher number.
  const a = Math.round((s.round as number) * 10)
  const b = Math.round((s.live as number) * 10)
  if (a < b) return `This round scored ${mine}, Evani.app’s version ${live}: it did not beat it`
  if (a === b) return `This round scored ${mine}, Evani.app’s version ${live}: the same score, and a tie never replaces it`
  return `This round scored ${mine}, Evani.app’s version ${live}: higher, but held for the reason above`
}

// The badge for a column's current round, or null: no result yet, or the result is of an earlier round.
export function resultBadgeOf(c: { round?: string | null; outcome?: RoundOutcome | null }): ResultBadge | null {
  const o = c.outcome
  if (!o || typeof o !== 'object' || !(o.state in RESULT_LABELS)) return null
  if ((o.round ?? null) !== (c.round ?? null)) return null
  const reasons: string[] = []
  const add = (v: unknown): void => {
    const s = clip(v)
    if (s && !reasons.includes(s) && reasons.length < MAX_REASONS) reasons.push(s)
  }
  add(scoreLine(o))
  if (o.state === 'withheld') for (const l of o.lost ?? []) add(`What lost: ${clip(l)}`)
  if (o.state === 'failed') {
    if (typeof o.fixes === 'number' && o.fixes > 0) add(`Automatic fixes tried: ${o.fixes}`)
    for (const w of o.whys ?? []) add(w)
  }
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const scores = o.scores ? { round: num(o.scores.round), live: num(o.scores.live) } : null
  return { kind: o.state, n: Number.isFinite(o.n) ? o.n : 0, label: RESULT_LABELS[o.state], words: clip(o.words, 400), reasons, ...(scores ? { scores } : {}) }
}
