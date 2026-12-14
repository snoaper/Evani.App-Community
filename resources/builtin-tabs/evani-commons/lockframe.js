"use strict";
/* Evani.commons (v1.5.81): a locked target must have the item's own framing. Loaded right after as4.js (its wrappers sit outside
   autogo.js's and authorsend.js's, and around as4.js's withState); the same scope. docs/ASSET_STUDIO_GUIDE.md ("The locked reference": framing) and docs/EVANI_COMMONS.md section 5.

   Why (2026-11-14, Volumetric-looking clouds, column 79): the card's target was the tab's own sky scene (blue sky over grey staging, the
   class's words in refclass.js), then, once the Check Evani.app read brought the item's locked hash, lockref.js swapped it for Evani.app's
   locked picture by its hash alone: an old studio still (one cloud on a grey backdrop) the website itself judged as a studio OBJECT. The
   website says so in its item read (ref_class, judged_as, the locked prompt), but the tab kept only the hash, so nothing compared the two.
   Now (the smallest honest behaviour):
   1. The item read's own words are kept with the lock: CM.pub[item].kind = { ref_class, judged_as, studio, sha, at } (studio: the locked
      prompt carries the studio markers of ref_classes.json "flag"). Only a record read for the SAME locked hash counts.
   2. The framing comes from ONE source, the item's reference class (refclass.js refClass: classes.js / ref_classes.json; every sky item is
      a scene, Wind gust effects a behaviour). When Evani.app's locked picture is framed otherwise (judged_as, else its studio wording), the
      lock is HELD for that item: the column keeps scoring against its own target of its own framing (never quietly against a picture of
      another framing), its card says so plainly, nothing is re-scored against the website's picture, and auto-send doesn't send it (the
      server would judge it as the other kind). It ends by itself once Evani.app locks a picture of the item's framing (the owner's step on
      Evani.app): from then the locked picture is the target, as before.
   3. Every score is tied to the target it was scored against: a review stamps its round with the target's hash and path (r.target), and a
      lockref re-score of a round records its result on that round (r.retarget). A round whose target isn't the column's target now shows
      its score as against an earlier target, never as the column's score for the new one; the locked-reference check (lockaudit.js) then
      re-scores the best trusted one with the column's own reviewer once the column is stopped (the running round is left to finish).
   4. commons_lockcheck lists every held item ("framing" with the item's class and the website's), so a disagreement can't go unseen. */

const LF_STUDIO = () => (typeof RCLS === "object" && RCLS && RCLS.flag && RCLS.flag.studio_markers) || ["Studio photo of", "neutral grey backdrop", "studio-photo-"];
const LF_CLASSES = ["object", "scene", "behaviour"];
const lfIsStudio = s => { const t = String(s || "").toLowerCase(); return !!t && LF_STUDIO().some(m => t.includes(String(m).toLowerCase())); };
// The kind record of one item read (the website's own words), for the hash it was read with.
function lfKindOf(it, sha) {
  if (!it || typeof it !== "object") return null;
  const rc = LF_CLASSES.includes(it.ref_class) ? it.ref_class : "", ja = LF_CLASSES.includes(it.judged_as) ? it.judged_as : "";
  const prompt = typeof it.prompt === "string" ? it.prompt : "", file = typeof it.reference_path === "string" ? it.reference_path : "";
  if (!rc && !ja && !prompt) return null;
  return { ref_class: rc, judged_as: ja, studio: lfIsStudio(prompt) || lfIsStudio(file), sha: String(sha || ""), at: Date.now() };
}
/* The framing check (pure: the tests call it). item: the tab's class for the column (refClass); K: the kind record; sha: the item's
   locked hash now. Returns null when nothing is known for this lock, else { agree, item, site, why }. */
function lfCompare(itemClass, K, sha) {
  if (!K || !sha || K.sha !== sha) return null;
  const site = K.judged_as || (K.studio ? "object" : K.ref_class) || "";
  if (!site) return null;
  const agree = site === itemClass && (!K.ref_class || K.ref_class === itemClass);
  const words = { object: "a studio object", scene: "a scene from the player's camera", behaviour: "a behaviour test scene" };
  return { agree, item: itemClass, site, site_class: K.ref_class || "", why: agree ? "" : "Evani.app's locked picture for this item is framed as " + (words[site] || site) + (K.studio ? " (its locked prompt is the studio wording)" : "") + ", but the item is " + (words[itemClass] || itemClass) + "." };
}
// The column's framing check against Evani.app's lock (null: no lock, or not read yet).
function lockFrameOf(k) {
  try {
    if (!k || !sendKind(k) || typeof CM !== "object" || !CM || !CM.pub) return null;
    const P = CM.pub[itemKeyOf(k)], sha = P && /^[0-9a-f]{64}$/.test(String(P.ref || "")) ? String(P.ref) : "";
    return lfCompare(typeof refClass === "function" ? refClass(k) : "object", P && P.kind, sha);
  } catch (e) { return null; }
}
const lfHeld = k => { const F = lockFrameOf(k); return !!(F && !F.agree); };
const LF_HOLD_NOTE = "Rounds keep scoring against this column's own target of the item's own framing; nothing is re-scored or sent against the website's picture until Evani.app locks one of the item's framing (the owner's step on Evani.app).";

/* ---------- 1. keep the website's words with the lock (the item read) ---------- */
const LF_READ = {}; // item key -> the kind record of the last item read in this copy (memory only)
if (typeof cmItemCall === "function") {
  const lfItemCall0 = cmItemCall;
  cmItemCall = async function (args) {
    const r = await lfItemCall0(args);
    try { const it = r && r.item, key = String(args.asset) + "@" + String(args.style), sha = typeof lockedRefOf === "function" ? lockedRefOf(it) : ""; const K = lfKindOf(it, sha); if (K) LF_READ[key] = K; else delete LF_READ[key]; } catch (e) { /* the read itself stands */ }
    return r;
  };
}
if (typeof cmFetchNow === "function") {
  const lfFetchNow0 = cmFetchNow;
  cmFetchNow = async function (k, full, noSave) {
    const key = itemKeyOf(k); delete LF_READ[key];
    await lfFetchNow0(k, full, noSave);
    const K = LF_READ[key], P = CM.pub[key];
    if (K && P && !P.err && P.ref === K.sha && JSON.stringify(P.kind || null) !== JSON.stringify(K)) { P.kind = K; if (!noSave) await cmSave(); }
  };
}

/* ---------- 2. a lock of another framing is held: the column keeps its own target ---------- */
if (typeof lockedHashOf === "function") {
  const lfLockedHash0 = lockedHashOf;
  lockedHashOf = function (k) { const h = lfLockedHash0(k); return h && lfHeld(k) ? "" : h; }; // refFor, the packer's brief, lrResolve and the check skip a held lock
}
if (typeof lrRefused === "function") {
  const lfRefused0 = lrRefused;
  lrRefused = function (e, sha) { const k = typeof entryCol === "function" ? entryCol(e) : null; return k && lfHeld(k) ? false : lfRefused0(e, sha); }; // never re-scored or re-packed against it
}
if (typeof autoDecide === "function") {
  const lfDecide0 = autoDecide;
  autoDecide = async function (k, opts) {
    const d = await lfDecide0(k, opts);
    const F = d && d.state === "send" ? lockFrameOf(k) : null;
    return F && !F.agree ? Object.assign({}, d, { state: "skip", why: "not sent: " + F.why + " The server would judge the round as that, so it waits for Evani.app's picture of the item's framing." }) : d;
  };
}
if (typeof autoAdvance === "function") { // a send already queued for a held item stops before its packer, with the reason on its column
  const lfAdvance0 = autoAdvance;
  autoAdvance = async function (key, gen) {
    const e = CM.sent[key];
    if (e && (e.state === "queued" || e.state === "packed")) {
      const k = typeof entryCol === "function" ? entryCol(e) : null, F = k ? lockFrameOf(k) : null;
      if (F && !F.agree) { e.state = "skip"; e.why = "not sent: " + F.why + " It waits for Evani.app's picture of the item's framing."; e.endAt = Date.now(); return; }
    }
    return lfAdvance0(key, gen);
  };
}
/* Every copy that answers an agent (jobs, review_queue, submit_review ...) runs withState in a hidden copy, which never read the
   Evani.commons record or the locked pictures: there refFor answered the tab's own picture while the card, the briefs and the packer
   used the locked one (column 79's reviewers were given another picture than its card showed). The record and the locked pictures are
   read first, as the board is (about the board's size again; a lock the visible copy just read reaches the next answer). */
if (typeof withState === "function") {
  const lfWith0 = withState;
  withState = async function (fn, write) {
    if (!VIEW) { try { if (typeof cmLoad === "function") await cmLoad(); if (typeof lrLoad === "function") await lrLoad(); } catch (e) { /* the call goes on with what this copy has */ } }
    return lfWith0(fn, write);
  };
}
// The column's line (its trial box) and the Evani.commons box line say it plainly.
function lockFrameLine(k) { const F = lockFrameOf(k); return F && !F.agree ? F.why + " " + LF_HOLD_NOTE : ""; }
if (typeof trialHtml === "function") {
  const lfTrial0 = trialHtml;
  trialHtml = function (k) { const t = lockFrameLine(k); return lfTrial0(k) + (t ? '<div class="step warn lockframe" data-lockframe>🔒 <span><b>Locked target of another kind</b> ' + esc(t) + "</span></div>" : ""); };
}

/* ---------- 3. every score tied to its target ---------- */
// The target a column scores against now: { sha, path } (the hash when the tab has it, else the picture's project path).
function lfTargetNow(k) {
  const R = typeof refFor === "function" ? refFor(k) : null; if (!R) return null;
  const path = String((typeof projectRel === "function" && projectRel(R.path)) || R.path || "");
  return { sha: String(R.sha256 || ""), path, locked: !!R.locked };
}
if (typeof acceptReview === "function") {
  const lfAccept0 = acceptReview;
  acceptReview = function (k, a) {
    try { const r = cur(k), T = lfTargetNow(k); if (r && T && (T.sha || T.path)) r.target = T; } catch (e) { /* scored as before */ }
    return lfAccept0(k, a);
  };
}
// The picture a round was scored against, when the tab knows it: { sha, path, how }.
function lfRoundTarget(k, r) {
  if (!r) return null;
  if (r.retarget && r.retarget.sha) return { sha: String(r.retarget.sha), path: "", how: "re-scored against it" };
  if (r.lockedRef) return { sha: String(r.lockedRef), path: "", how: "re-scored against the locked picture" };
  if (r.target && (r.target.sha || r.target.path)) return { sha: String(r.target.sha || ""), path: String(r.target.path || ""), how: "the target when it was reviewed" };
  return null;
}
// Was this round scored against another target than the column's now? true / false / null (not known: rounds before 1.5.81).
function scoreOnOtherTarget(k, r) {
  const A = lfRoundTarget(k, r), N = lfTargetNow(k); if (!A || !N) return null;
  if (A.sha && N.sha) return A.sha !== N.sha;
  if (A.path && N.path) return A.path !== N.path;
  return null;
}
// The card's score note: "" when the round was scored against today's target (or it isn't known).
function targetScoreNote(k, r) {
  if (!r || r.score == null) return "";
  const N = lfTargetNow(k), X = r.retarget;
  if (X && N && N.sha && X.sha === N.sha && typeof X.score === "number") return '<small class="wsc-oldtgt ok" data-retarget title="Round ' + r.n + ' was scored ' + esc(String(r.score)) + ' against an earlier target, then scored again against this one by its own reviewer.">re-scored ' + X.score.toFixed(1) + " for this target</small>";
  if (scoreOnOtherTarget(k, r) !== true) return "";
  return '<small class="wsc-oldtgt" data-oldtarget title="Scored against an earlier target picture. It isn\'t this column\'s score for the target it has now; the best trusted round is scored again against it when the column is stopped (a running round finishes first).">earlier target</small>';
}
if (typeof laAgainst === "function") {
  const lfAgainst0 = laAgainst;
  laAgainst = function (k, r, locked) { const A = lfRoundTarget(k, r); return A && A.sha ? { sha: A.sha, how: A.how } : lfAgainst0(k, r, locked); }; // a stamped round knows its own picture
}
if (typeof lrApply === "function") {
  const lfApply0 = lrApply;
  lrApply = async function () {
    const due = S.cols.filter(k => k.noise && k.noise.kind === "lockref" && k.noise.done && !k.noise.applied).map(k => ({ id: k.id, N: k.noise }));
    await lfApply0();
    let changed = false;
    for (const d of due) {
      const k = colById(d.id), g = (d.N.got || [])[0], r = k && (k.rounds || [])[d.N.round - 1];
      if (!k || !g || !r || !d.N.applied) continue;
      r.retarget = { sha: d.N.sha, score: g.score, model: g.model || "", at: g.at || Date.now() }; changed = true; paint(k); // the round's score against the new target (its first score stays as it was)
    }
    if (changed) await save();
  };
}

/* ---------- 4. the check lists a held lock ---------- */
if (typeof laCheck === "function") {
  const lfCheck0 = laCheck;
  laCheck = function () {
    const rep = lfCheck0();
    for (const k of S.cols) {
      const F = lockFrameOf(k); if (!F || F.agree) continue;
      // scoring_now_ok: the column scores against its own target, the one of the item's framing (lockaudit's line stays quiet; ours says why)
      rep.items.push({ item: itemKeyOf(k), column: k.id, on_board: true, locked: String((CM.pub[itemKeyOf(k)] || {}).ref || "").slice(0, 12), scoring_now_ok: true, held: true, framing: { item: F.item, website: F.site, website_class: F.site_class }, why: F.why, rounds: [] });
      rep.held = (rep.held || 0) + 1;
    }
    return rep;
  };
}
