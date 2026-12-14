"use strict";
/* Evani.commons (v1.5.58): THE send rule. One pure function, used by every path that decides whether a round goes to
   Evani.app: auto-send's decision and the catch-up (autogo.js autoDecide), the packages waiting for Share (packsend.js psSendReady), the
   locked-reference re-score and re-pack (lockref.js) and the "likely to pass" hint on the Share button and in the "commons" read (cmGate,
   which autogo.js points here). Loaded after autosend.js; no other file is needed to run it, so the unit test loads it in plain Node
   (tools/studio/commons-tab-test/send-rule.mjs). docs/ASSET_STUDIO_GUIDE.md 2.4, docs/EVANI_COMMONS.md section 5.

   The owner's rule (Chris, 2026-11-12: "everything that gets to the target goal or higher than what is already online is automatically
   submitted, no need to ask"; his answer on which: "Either one: reaches the goal, or beats what is online"):

     a round is sent when   its independent, trusted reviewer's score REACHES THE COLUMN'S GOAL
                       or   it BEATS THE VERSION PUBLISHED on Evani.app (nothing published counts as beaten: any score goes),
     and never otherwise.

   - "Reaches the goal": the round's total out of 100 is at or above goal x 20 (the goal is stored in stars: 3.5 = 70/100); a classic
     (half-star) round reads its stars against the goal. The same test the column's own stop rule uses (categories.js catGoalMet).
   - "Beats what is online": its total /100 is strictly higher than the published version's, compared to the tenth they are shown
     with (a tie is held, no margin). Both with their five category scores: each total is worked out from them (weights 25, 25, 20,
     15 and 15, as radar.js and the one bar make it), and a round whose written total says otherwise never beats it; the areas
     that went down are named, never a veto (Chris, 2026-12-07, replacing his 2026-11-09 "equal or better in all five": "Yes,
     the higher total wins"; a tie: "Count it as not better and hold it back"). Otherwise its total /100 is above the published
     score x 20 (a classic round: its stars above the published stars). A published version without a score counts as 0.
   - No first-version floor (Chris, 2026-11-09: "no minimum score"): the floor argument of older callers is ignored.
   - Only an independent score from a TRUSTED reviewer model counts (autosend.js TRUSTED_REVIEWERS); the author's own never does.
   - The website's approval is the only human step and the final gate: everything sent waits there for the owner's Approve. v1.5.88: the
     server no longer scores anything; only a CERTIFIED round (trusted-models.js, certify.js) is ever offered to this rule (trustedBest),
     and the package check Evani.App runs is never overridden by it. */

const SR_CAT_IDS = ["silhouette", "structure", "material", "colour", "lighting"];
const SR_WEIGHTS = { silhouette: 25, structure: 25, material: 20, colour: 15, lighting: 15 };
// Five category scores (each 0-20) as a total /100 in tenths, or null when one can't be read. Worked out exactly
// (1.5.201): Σ cat·weight / 2, so two exactly equal totals (half-point categories included) never round apart.
function srTenths(c) {
  if (!c || !SR_CAT_IDS.every(id => c[id] >= 0 && c[id] <= 20)) return null;
  return Math.round(SR_CAT_IDS.reduce((t, id) => t + c[id] * SR_WEIGHTS[id], 0) / 2);
}
// Five finite category scores, or null.
function srCats(s) {
  if (!s || typeof s !== "object") return null;
  const o = {};
  for (const id of SR_CAT_IDS) { const v = s[id]; if (typeof v !== "number" || !isFinite(v)) return null; o[id] = v; }
  return o;
}
const srAnd = a => (a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]);
const srNum = v => (typeof v === "number" && isFinite(v) ? v : null);
const srStar = v => EvaniScore100.stars(Number(v)); // 1.5.161: a score kept out of 5, in words out of 100 (score100.js); words only
const sr100 = v => String(Math.round(v * 10) / 10).replace(/\.0$/, "");

/* The rule. Pure: no state, no clock, no network.
   in  { stars        the round's score in half stars (0-5), null when it has none
         total        its categories total out of 100, null or absent for a classic round
         cats         its five category scores { silhouette, structure, material, colour, lighting }, when it has them
         goal         the column's goal in stars (3.5 = 70/100); null or absent when the caller has no column (then only "beats" can pass)
         independent  false: the author's own score (never counts); anything else: an independent reviewer's
         trusted      false: the reviewer model isn't on the trusted list (trustWhy says why); absent: the caller checked it already
         published    undefined: Evani.app wasn't read yet; null: nothing is published; else { stars, cats } of the published version }
   out { send         true: the round qualifies and is sent; false: it is not sent
         by           "goal" | "beats" | "first" (nothing published) | "" (not sent)
         goalMet, beats   the two halves of the rule, for the caller's own words
         points, goalPoints   the round's number and the goal out of 100 (goalPoints null without a goal)
         reason       one plain line; a passing one starts "likely to pass: " (the Share hint's old words, kept) } */
function sendRule(i) {
  const I = i || {}, stars = srNum(I.stars), total = srNum(I.total), goal = srNum(I.goal);
  const no = reason => ({ send: false, by: "", goalMet: false, beats: false, points: null, goalPoints: goal == null ? null : goal * 20, reason });
  if (stars == null) return no("no independent score yet");
  if (I.independent === false) return no("only an independent reviewer's score counts, never the author's own");
  if (I.trusted === false) return no(String(I.trustWhy || "the reviewer model isn't on the trusted list"));
  const cat = total != null, points = cat ? total : stars * 20, goalPoints = goal == null ? null : goal * 20;
  const mineTxt = cat ? sr100(points) + "/100" : srStar(stars);
  const goalMet = goalPoints != null && (cat ? points >= goalPoints - 1e-9 : stars >= goal);
  const goalTxt = goalPoints == null ? "" : "the goal " + sr100(goalPoints) + "/100";
  const out = (send, by, beats, reason) => ({ send, by, goalMet, beats, points, goalPoints, reason });
  const P = I.published;
  if (P === undefined) {
    // The site wasn't read: reaching the goal needs no comparison; beating what is online can't be told yet.
    if (goalMet) return out(true, "goal", false, "likely to pass: " + mineTxt + " reaches " + goalTxt + " (you approve it on the website)");
    return out(false, "", false, "check Evani.app first (Check Evani.app)");
  }
  if (P === null) {
    return goalMet
      ? out(true, "goal", true, "likely to pass: " + mineTxt + " reaches " + goalTxt + ", and nothing is published yet")
      : out(true, "first", true, "likely to pass: nothing is published yet, so any score can be shared (" + (cat ? mineTxt : srStar(stars)) + ")");
  }
  const pubStars = srNum(P.stars) == null ? 0 : P.stars, pubTxt = srStar(pubStars);
  // Does it beat the published version, and the words for it either way.
  let beats = false, beatWhy = "", notWhy = "";
  const mine = cat ? srCats(I.cats) : null, theirs = cat ? srCats(P.cats) : null;
  if (mine && theirs) {
    // 2026-12-07: the totals decide, each worked out from its five category scores; the areas that went down are named only.
    const worse = SR_CAT_IDS.filter(id => mine[id] < theirs[id]), a = srTenths(mine), b = srTenths(theirs);
    const down = worse.length ? ", though worse in " + srAnd(worse) : "", pubT = b == null ? "" : sr100(b / 10) + "/100";
    if (a == null || b == null) notWhy = "its category scores can't be read (each must be 0 to 20), so it is not compared";
    else if (Math.round(points * 10) !== a) notWhy = "its total " + mineTxt + " does not match its five category scores (" + sr100(a / 10) + "/100), so it is not compared";
    else if (a > b) { beats = true; beatWhy = "total " + mineTxt + " beats the published " + pubT + down; }
    else if (a === b) notWhy = "total " + mineTxt + " equals the published " + pubT + ": only a higher score can replace it";
    else notWhy = "total " + mineTxt + " is below the published " + pubT + (worse.length ? " (worse in " + srAnd(worse) + ")" : "");
  } else if (cat) {
    const pt = pubStars * 20, tail = "the published " + pubTxt + " (it has no category scores)";
    if (points > pt) { beats = true; beatWhy = "total " + mineTxt + " beats " + tail; }
    else notWhy = "total " + mineTxt + " isn't above " + tail;
  } else if (stars > pubStars) { beats = true; beatWhy = srStar(stars) + " beats the published " + pubTxt; }
  else if (stars === pubStars) notWhy = srStar(stars) + " equals the published " + pubTxt + ": only a higher score can replace it";
  else notWhy = srStar(stars) + " is below the published " + pubTxt;
  if (goalMet) return out(true, "goal", beats, "likely to pass: " + mineTxt + " reaches " + goalTxt + (beats ? " and " + beatWhy : " (the published version is " + pubTxt + "; you decide on the website)") + " (you approve it on the website)");
  if (beats) return out(true, "beats", true, "likely to pass: " + beatWhy + " (you approve it on the website)");
  return out(false, "", false, notWhy + (goalPoints == null ? "" : ", and " + mineTxt + " is below " + goalTxt));
}

/* The rule's input for a round as the tab records it: r = { score, cat: { total, scores }, self, reviewer: { model } }, the goal in stars,
   and pub = undefined | null | the published version as cmPubOf keeps it ({ server_score, cats }). trustOf: autosend.js's check of the
   reviewer model, when the caller wants the trusted list applied here (absent: the caller already picked a trusted round). Pure. */
function sendRuleInput(r, goalStars, pub, trustOf) {
  const R = r || {}, c = R.cat && R.cat.total != null && isFinite(+R.cat.total) ? R.cat : null;
  const t = typeof trustOf === "function" ? trustOf(R.reviewer && R.reviewer.model) : null;
  return {
    stars: srNum(R.score), total: c ? +c.total : null, cats: c ? c.scores || null : null, goal: srNum(goalStars),
    independent: !(R.self || !(R.reviewer && R.reviewer.model)),
    ...(t ? { trusted: !!t.ok, trustWhy: t.ok ? "" : "not sent: " + t.why } : {}),
    published: pub === undefined ? undefined : pub === null ? null : { stars: srNum(pub.server_score), cats: pub.cats || null },
  };
}
// A round's one number for ranking and "strictly better than what was already sent": its total /100, or a classic round's stars x 20.
function sendPoints(r) { return r && r.cat && r.cat.total != null && isFinite(+r.cat.total) ? +r.cat.total : r && r.score != null && isFinite(+r.score) ? +r.score * 20 : -1; }

if (typeof module === "object" && module && module.exports) module.exports = { sendRule, sendRuleInput, sendPoints, srCats, SR_CAT_IDS };
