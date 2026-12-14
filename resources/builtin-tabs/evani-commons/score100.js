"use strict";
/* Evani.commons 1.5.161: THE one way the tab shows a score, out of 100 ("80/100"). Loaded first (index.html), so the old
   page's renderers and the new view (view/) both use it.

   The owner (Chris, 2026-11-26, on the Workshop's Completed cards that read "4 ★", "3 stars" and "56.3/100" side by
   side): "score out of 100 should be standard,".

   Display only: nothing here is stored, compared or sent. Goals, hand-ins, "beats Evani.app" and sends still read the
   stored numbers as before (a round's `total` out of 100, or its `stars` out of 5).
   - A score stored out of 100 (`total`) is shown as it is.
   - A score stored out of 5 (`stars`: a mechanic's code review in half stars, an older round, a version's server score)
     is shown times 20: 4 → 80/100, 4.5 → 90/100, 3 → 60/100. It is never scored again.
   - At most one decimal and never a trailing ".0": 56.25 → 56.3, 80.0 → 80.
   The same rule as platform/protocol/commonsScore100.ts (Evani.App and the website's server) and platform/site/score100.js
   (the website's pages); tests/commonsScore100.test.mjs runs all three over one table. */
var EvaniScore100 = (function () {
  const real = n => typeof n === "number" && isFinite(n);
  // A score kept out of 5, out of 100 (×20).
  const fromStars = stars => stars * 20;
  // A stored score ({ total, stars }) as one number out of 100: its total, else its stars ×20; null when it has neither.
  const of = s => (!s ? null : real(s.total) ? s.total : real(s.stars) ? fromStars(s.stars) : null);
  // A number out of 100 in words: "56.3", "80".
  const num = n => String(Math.round(n * 10) / 10);
  // A number out of 100 as the owner reads it: "56.3/100".
  const text = n => num(n) + "/100";
  // A stored score as the owner reads it, or `none` when it has no score.
  const score = (s, none) => { const n = of(s); return n === null ? (none === undefined ? "" : none) : text(n); };
  // A bare score kept out of 5 (a code review's stars, a server score) as the owner reads it: "90/100".
  const stars = (v, none) => (real(v) ? text(fromStars(v)) : none === undefined ? "" : none);
  return Object.freeze({ fromStars, of, num, text, score, stars });
})();
