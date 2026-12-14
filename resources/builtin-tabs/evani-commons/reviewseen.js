"use strict";
/* Evani.commons (v1.5.103): a round's reviewer is the helper that actually posted the review, with the model Evani.App
   recorded for it at that moment. Loaded after accountblocks.js; the same scope; it only wraps.

   The owner (2026-11-20): "Evani.App refuses to send a round to my review queue with 'couldn't confirm the reviewer's model from its own
   record of that helper (the reviewer's session has no review of round 1)'. It happens for reviewers the tab did not start itself and
   for re-scores ... let a round's review count when the reviewer's result was submitted through the tab, even if the helper wasn't
   started by the tab, by recording the reviewer's real model at submit time instead of reading the helper's session file".

   Why it failed: the tab named, for a round, the column's reviewer helper as it knew it (as1.js r.reviewerId = LOOP.revs[col].id, and
   for a re-score the helper the request was SENT to, roundsend.js k.noise.to), never the helper whose call it was answering.

   Now Evani.App records, on every submit_review and submit_rescore, which helper made the call and the model its own record of that
   session says (refusing a contradicting reviewer_model, a caller it can't tie to one session, and a helper that posted rounds of that
   column), and hands both to the tab as a.evani_seen (an agent can't pass that field: the manifest's schema refuses it). The tab:
   - records a review's helper (r.reviewerId) and model (r.reviewerRec, src "app"), and a re-score's answering helper and exact model
     (g.to), which roundsend.js certifies with;
   - refuses a review or re-score by the round's own author helper (Evani.App also refuses any author of the column);
   - answers what it took (reviewed: { item, column, round, score }; for a round, posted: { item, column, round }) so Evani.App
     records exactly that and nothing else (a scoring check, an earlier pass or a refused call records nothing).
   An older Evani.App passes no record: everything stays as before. A record of the wrong shape is refused, never ignored. */

const RV_THREAD_RE = /^[A-Za-z0-9._:-]{1,80}$/; // Evani.App's commonsReviewSeenCore.ts THREAD_RE and trustsend.js trClean: one rule
// Evani.App's record of the call being answered; null when there is none (an older Evani.App). A record of another shape throws.
function rvOf(a) {
  if (!a || a.evani_seen === undefined) return null;
  const s = a.evani_seen;
  if (!s || typeof s !== "object" || typeof s.thread !== "string" || !RV_THREAD_RE.test(s.thread) || typeof s.model !== "string" || !s.model || s.model.length > 60)
    throw new Error("Not taken: Evani.App's record of who posts this can't be read here. Nothing was recorded; tell the orchestrator.");
  return { thread: s.thread, model: s.model, provider: String(s.provider || "").slice(0, 20) };
}
const rvAuthorOf = r => (r && typeof amAuthorThread === "function" ? String(amAuthorThread(r) || "") : "");
const rvSelfWhy = (k, n) => "Not taken: you authored round " + n + " of column " + k.id + ", and a round's author never scores it (it wouldn't be an independent review). Nothing was recorded; the column's own reviewer scores it.";
const rvItem = k => (typeof itemKeyOf === "function" ? itemKeyOf(k) : "");

// The submit_review being answered now (as4.js calls rvTake first) and what acceptReview took from it. Both are cleared around every
// withState, so a pass that returned early (a trial or categories pass) or threw never leaves a poster for a later load's replay.
let RV_SEEN = null, RV_DONE = null;
if (typeof withState === "function") {
  const rvWithState0 = withState;
  withState = async function () { RV_SEEN = null; RV_DONE = null; try { return await rvWithState0.apply(this, arguments); } finally { RV_SEEN = null; RV_DONE = null; } };
}
function rvTake(a, k, r) {
  const seen = rvOf(a);
  RV_SEEN = seen && k && r ? { col: k.id, n: r.n, seen } : null;
  if (seen && r && rvAuthorOf(r) === seen.thread) throw new Error(rvSelfWhy(k, r.n));
}
if (typeof acceptReview === "function") {
  const rvAccept0 = acceptReview;
  acceptReview = function (k, a) {
    const r = typeof cur === "function" ? cur(k) : null, X = RV_SEEN && r && RV_SEEN.col === k.id && RV_SEEN.n === r.n ? RV_SEEN.seen : null;
    RV_SEEN = null;
    const out = rvAccept0.apply(this, arguments);
    if (X && r) {
      r.reviewerId = X.thread; // the helper that posted it: Evani.App holds the record of this review under this id
      r.reviewerRec = trClean({ src: "app", thread: X.thread, spec: X.model, model: X.model });
      // v1.5.113: the round's reviewer model is Evani.App's exact record (X.model, "claude-opus-5-5"), never only the typed words: a
      // reviewer that typed its helper type ("opus-xhigh") or a name without a version is taken by Evani.App (nothing contradicts its
      // record), and the trust check can't count a name without its version. The typed words are kept beside it (typed).
      if (!r.reviewer || typeof r.reviewer !== "object") r.reviewer = { model: X.model, account: "" };
      else { const typed = typeof r.reviewer.model === "string" ? r.reviewer.model : ""; r.reviewer.model = X.model; if (typed && typed !== X.model) r.reviewer.typed = typed.slice(0, 60); }
      RV_DONE = { col: k.id, n: r.n, item: rvItem(k), score: r.score };
    }
    return out;
  };
}
// submit_review's answer: what was taken (only when acceptReview took this call's review of this round).
function rvAnswer(k, r) {
  const D = RV_DONE; RV_DONE = null;
  return D && k && r && D.col === k.id && D.n === r.n && D.item ? { reviewed: { item: D.item, column: D.col, round: D.n, score: typeof D.score === "number" ? D.score : null } } : {};
}
// submit_round's answer: the round it posted (Evani.App records who posted it; that helper never reviews this column).
function rvPosted(out) {
  try {
    const k = out && out.ok && out.column != null ? colById(out.column) : null;
    if (k && Number.isInteger(out.round) && rvItem(k)) return Object.assign({}, out, { posted: { item: rvItem(k), column: k.id, round: out.round } });
  } catch (e) { /* the answer as it was */ }
  return out;
}
// A re-score (a noise check, lockref.js's picture re-score or roundsend.js's trusted re-score): the answer carries the helper that
// actually answered and its exact model; the re-score is then certified with that (lrApply / queueSend read g.to).
if (typeof rescoreAction === "function") {
  const rvRescore0 = rescoreAction;
  rescoreAction = function (a) {
    const seen = rvOf(a);
    let k = null, N = null, r = null;
    if (seen) {
      k = resolveCol(a); N = k.noise; r = N ? (k.rounds || []).find(x => x && x.n === N.round) : null;
      if (r && rvAuthorOf(r) === seen.thread) throw new Error(rvSelfWhy(k, r.n));
    }
    const out = rvRescore0.apply(this, arguments);
    if (seen && k && N && r) {
      const g = (N.got || [])[N.got.length - 1];
      if (g) {
        g.seen = { thread: seen.thread, model: seen.model };
        if (g.model !== seen.model) { if (g.model) g.typed = String(g.model).slice(0, 60); g.model = seen.model; } // v1.5.113: the exact record, as for a review (lockref.js lrApply reads g.model)
        g.to = { id: seen.thread, spec: seen.model, at: Date.now(), app: true };
        if (out && typeof out === "object" && rvItem(k)) return Object.assign({}, out, { reviewed: { item: rvItem(k), column: k.id, round: r.n, score: typeof g.score === "number" ? g.score : null } });
      }
    }
    return out;
  };
}
