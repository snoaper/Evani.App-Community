// Evani.commons: THE one way a score is shown to anyone, out of 100 ("80/100").
//
// The owner (Chris, 2026-11-26, on the Workshop's Completed cards that read "4 ★", "3 stars" and "56.3/100" side by side):
// "score out of 100 should be standard,".
//
// Display only. Nothing here is stored, compared or sent: a goal, a hand-in, a "beats Evani.app" check and a send
// still read the stored numbers as they always did (a round's `total` out of 100, or its `stars` out of 5).
// - A score stored out of 100 (`total`) is shown as it is.
// - A score stored out of 5 (`stars`: a mechanic's code review in half stars, an older round, a version's server
//   score) is shown times 20: 4 → 80/100, 4.5 → 90/100, 3 → 60/100. It is never scored again.
// - At most one decimal, and never a trailing ".0": 56.25 → 56.3, 80.0 → 80.
//
// Mirrors that can't import this file use the very same rule, and tests/commonsScore100.test.mjs runs them all over
// one table: resources/builtin-tabs/evani-commons/view/score100.js (the tab) and platform/site/score100.js (the website).

/** A stored score: a total out of 100, stars out of 5, or both (the total wins). */
export type StoredScore = { total?: number | null; stars?: number | null } | null | undefined

const real = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/** A score kept out of 5, out of 100 (×20). */
export const of100FromStars = (stars: number): number => stars * 20

/** A stored score as one number out of 100 (its total, else its stars ×20); null when it has neither. */
export function score100(s: StoredScore): number | null {
  if (!s) return null
  if (real(s.total)) return s.total
  if (real(s.stars)) return of100FromStars(s.stars)
  return null
}

/** A number out of 100 in words: at most one decimal, no trailing ".0" ("56.3", "80"). */
export const num100 = (n: number): string => String(Math.round(n * 10) / 10)

/** A number out of 100 as the owner reads it: "56.3/100". */
export const text100 = (n: number): string => `${num100(n)}/100`

/** A stored score as the owner reads it ("80/100"), or `none` when it has no score. */
export const scoreText100 = (s: StoredScore, none = ''): string => {
  const n = score100(s)
  return n === null ? none : text100(n)
}

/** A bare score kept out of 5 (a code review's stars, a version's server score) as the owner reads it ("90/100"). */
export const starsText100 = (stars: number | null | undefined, none = ''): string => (real(stars) ? text100(of100FromStars(stars)) : none)
