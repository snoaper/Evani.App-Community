"use strict";
/* Evani.commons (tab 1.5.104): a send knows the picture its round was scored against, and a column checks its setup before it spends work.
   Loaded last (after restartcol.js); the same scope. docs/ASSET_STUDIO_GUIDE.md ("The locked reference": sends and the setup check).

   Why (the owner, 2026-11-20, "so why is this not sending", column #7 Sun and moon discs · Photoreal in Evani.common buildout, carried on
   from apex on EXAMPLE-LAPTOP): round 1 was reviewed by gpt-6.2-astra against Evani.app's locked picture (86f0652e8a51; the tab stamped it
   on the round, lockframe.js r.target, and commons_lockcheck says "ok"), its package names that picture, and its trusted re-score by
   gpt-6.1-sol was against it too. Yet every send, every Retry and the re-score's own resend stopped with "made against a different
   reference". The cause: a send is checked on its OWN saved copy of the round (autosend.js entryCol takes e.snap first), and that copy
   (roundSnap) never kept the stamp. Without it the check fell back to the column's own stored reference record, the ChatGPT picture the
   column carried from the other PC (0f238288fc86, not even in this project), so the hashes "differed" and Retry could never succeed.
   Columns #4 Short grass and #8 Distance fog stopped the same way.
   Now:
   1. roundSnap keeps the tab's own stamp of the round's picture (target, retarget, postedAt). A send saved before this is mended from its
      board round (same number, score and capture): the stamp is copied as the tab recorded it; no hash, score or reviewer is changed.
   2. A send that failed only for that and is certified once mended is sent again by itself, once, through the normal path.
   3. A round really scored against another picture says so in plain words with what the tab is doing about it (the column's own reviewer
      re-scores it), never a Retry that can't pass.
   4. The setup check (stSetup): before an author round starts, before a review is spent and on Go, carry-on and restart, the column's
      target must be Evani.app's locked picture for the item (by hash) and its reviewer a trusted model. A wrong or missing target is
      corrected by the tab itself (it looks for the locked picture again and starts its read-only fetcher); while a blocking check fails
      nothing starts and the card says why. The card shows "Setup checked ✓" once it passes. */

const ST_REF_RE = /made against a different reference|scored against another picture than Evani\.app/i;
const ST_FETCH_EVERY = 5 * 60000;
const ST_FETCHED = {}; // item -> when this copy last read Evani.app's record for the setup check (memory only)

/* ---------- 1. the round's picture travels with its send ---------- */
function stStampOf(r) {
  const o = {};
  if (!r || typeof r !== "object") return o;
  const T = r.target;
  if (T && typeof T === "object" && (T.sha || T.path)) o.target = { sha: String(T.sha || "").slice(0, 64), path: String(T.path || "").slice(0, 300), locked: !!T.locked };
  const X = r.retarget;
  if (X && typeof X === "object" && X.sha) o.retarget = { sha: String(X.sha).slice(0, 64), score: typeof X.score === "number" ? X.score : null, model: String(X.model || "").slice(0, 60), at: +X.at || 0 };
  if (+r.postedAt) o.postedAt = +r.postedAt;
  return o;
}
const stRoundSnap0 = roundSnap;
roundSnap = function (r, k) {
  const s = stRoundSnap0(r, k);
  try { if (s && typeof s === "object") Object.assign(s, stStampOf(r)); } catch (e) { /* the copy stands as it was */ }
  return s;
};
// The board round a send was made from (same number, a score the round has, the same capture), or null.
function stBoardRound(e) {
  const k = typeof colById === "function" ? colById(e.col) : null; if (!k || itemKeyOf(k) !== e.item) return null;
  const s = e.snap && e.snap.rounds && e.snap.rounds[0], r = (k.rounds || []).find(x => x && x.n === e.round);
  if (!s || !r) return null;
  const scores = [r.score, r.trusted && r.trusted.score].filter(x => typeof x === "number");
  if (!scores.some(x => Number(x) === Number(s.score))) return null;
  if (s.capture && r.capture && String(s.capture) !== String(r.capture).slice(0, 300)) return null;
  return r;
}
// Mend a send saved before 1.5.104: its copy gets the board round's stamp. true when it changed.
function stHealSnap(e) {
  const s = e && e.snap && e.snap.rounds && e.snap.rounds[0];
  if (!s || s.target || s.retarget || s.lockedRef) return false;
  const r = stBoardRound(e); if (!r) return false;
  const add = stStampOf(r); if (!add.target && !add.retarget) return false;
  Object.assign(s, add);
  return true;
}
const stRefFailed = e => !!e && e.state === "failed" && ST_REF_RE.test(String(e.why || ""));
const stCertOf = e => { try { const k = entryCol(e), r = k ? entryRound(k, e) : null; return k && r ? certOf(k, r) : null; } catch (x) { return null; } };

/* ---------- 2. sends stopped only by the missing stamp go again, once ---------- */
async function stMend() {
  let changed = false;
  for (const key of Object.keys(CM.sent || {})) {
    const e = CM.sent[key]; if (!e || !e.item) continue;
    if (stHealSnap(e)) changed = true;
    if (!stRefFailed(e) || e.stMended) continue;
    const c = stCertOf(e); if (!c || !c.certified) continue;
    e.stMended = Date.now();
    ssGoAgain(e, "the tab's record of the picture round " + e.round + " was scored against was mended: it was Evani.app's locked picture");
    const k = colById(e.col);
    if (k && itemKeyOf(k) === e.item) alog(k.id, "reviewer", "Round " + e.round + " was scored against Evani.app's locked picture after all (the send had lost the tab's record of it): sent again by itself.");
    changed = true;
  }
  if (changed) { await cmSave(); S.cols.forEach(paint); }
  return changed;
}
// Every send is mended just before its step (the owner's Retry included), so the check reads the round's own stamp.
const stAdvance0 = autoAdvance;
autoAdvance = async function (key, gen) {
  try { const e = CM.sent && CM.sent[key]; if (e) stHealSnap(e); } catch (x) { /* the send's own record stands */ }
  return stAdvance0(key, gen);
};

/* ---------- 3. plain words for a round that really was scored against another picture ---------- */
// What the tab is doing about it, from the re-score records: { text, next, warn }.
function stRefWords(k, e) {
  const key = typeof ssKeyOf === "function" ? ssKeyOf(e) : "";
  const q = (typeof LR === "object" && LR && LR.rescore && (LR.rescore[key] || LR.rescore[sendKeyOf(e.item, e.round, e.score)])) || null;
  const N = k && k.noise && k.noise.kind === "lockref" && k.noise.round === e.round && !k.noise.applied ? k.noise : null;
  const head = "Not sent yet: round " + e.round + " was scored against another picture than Evani.app's reference for this item";
  if (N && N.to) return { text: head + ". The column's own reviewer is scoring it again against Evani.app's picture now", next: "it is sent by itself if the new score passes; nothing to press" };
  if (N || (q && /^(queued|waiting)$/.test(q.state))) return { text: head + ". A new score against Evani.app's picture is queued with the column's own reviewer" + (q && q.state === "waiting" ? " (" + String(q.why || "").replace(/^waits:\s*/, "waits: ") + ")" : ""), next: "it is sent by itself if the new score passes; nothing to press" };
  if (q && /^(not sent|failed|removed)$/.test(q.state)) return { text: head + ". Its new score couldn't be sent: " + String(q.why || "").replace(/[.\s]+$/, ""), next: "a new round of this column is needed: press Run again", warn: true };
  return { text: head, next: "the tab scores it again against Evani.app's picture with the column's own reviewer once the column is stopped; nothing to press" };
}
const stAutoLine0 = autoLine;
autoLine = function (k) {
  const h = stAutoLine0(k);
  try {
    if (!k || !sendKind(k)) return h;
    const e = typeof ssSendOf === "function" ? ssSendOf(k) : null;
    if (!stRefFailed(e)) return h;
    stHealSnap(e); // the line reads the mended copy (saved with the next scan's stMend)
    const c = stCertOf(e);
    if (c && c.certified) return '<div class="small cmauto act" data-cm-auto data-ss="queued" data-st-ref="mended"><b data-ss-label>Evani.commons: Sending round ' + esc(String(e.round)) + " again: it was scored against Evani.app's own picture after all</b><br>Next: it goes by itself; nothing to press</div>";
    const w = stRefWords(k, e);
    return '<div class="small cmauto ' + (w.warn ? "warn" : "act") + '" data-cm-auto data-ss="failed" data-st-ref="rescore"><b data-ss-label>Evani.commons: ' + esc(w.text) + "</b><br>Next: " + esc(w.next) + "</div>";
  } catch (x) { return h; }
};

/* ---------- 4. the setup check: before a round starts, and before a review is spent ---------- */
// Pure on the tab's records. { ok, applies, problems: [{ id, block, text, fixing }] }. applies: the item is on Evani.app with a locked picture.
function stSetup(k) {
  const out = { ok: true, applies: false, problems: [] };
  if (!k || !sendKind(k)) return out;
  const item = itemKeyOf(k), P = CM.pub && CM.pub[item];
  if (!P) return out; // Evani.app's record isn't read yet: stTouch reads it; the send path checks again before anything goes
  if (P.err) { out.problems.push({ id: "evani", block: false, text: "Evani.app didn't answer the last check (" + clip(String(P.err), 80) + ")", fixing: "the tab asks again by itself" }); out.ok = false; return out; }
  const locked = typeof lockedHashOf === "function" ? lockedHashOf(k) : "";
  if (!locked) return out; // no locked picture on Evani.app: an own version, nothing to match
  out.applies = true;
  const F = typeof lockFrameOf === "function" ? lockFrameOf(k) : null;
  if (!(F && F.agree === false)) { // a held lock of another framing has its own line (lockframe.js)
    const now = typeof refFor === "function" ? refFor(k) : null, sha = now && now.sha256 ? String(now.sha256).toLowerCase() : "";
    if (sha !== locked) out.problems.push({ id: "reference", block: true, text: "this column's target isn't Evani.app's reference picture for the item yet", fixing: "the tab is bringing Evani.app's picture into the project (read-only); rounds and reviews wait for it" });
  }
  if (typeof cpRecOf === "function" && !cpRecOf(k)) out.problems.push({ id: "prompt", block: false, text: "Evani.app has no certified reference prompt for this item" + (typeof cpWhyOf === "function" && cpWhyOf(k) ? " (" + String(cpWhyOf(k)).replace(/[.\s]+$/, "") + ")" : ""), fixing: "rounds can be made, but only the owner can certify the prompt on Evani.app before one is sent" });
  const rv = typeof rsReviewerToBe === "function" ? rsReviewerToBe(k) : { ok: true };
  if (!rv.ok) out.problems.push({ id: "reviewer", block: true, text: rv.why, fixing: "reviews wait until the column's reviewer is a trusted model" });
  out.ok = !out.problems.length;
  return out;
}
const stBlocked = S0 => S0.problems.find(p => p.block) || null;
// Correct what the tab can: read Evani.app's record when it is old, and look for (or fetch) the locked picture at once.
async function stFix(k) {
  if (!k || !sendKind(k)) return;
  const item = itemKeyOf(k), P = CM.pub && CM.pub[item];
  try {
    if ((!P || Date.now() - (P.at || 0) > PUB_EVERY) && Date.now() - (ST_FETCHED[item] || 0) > ST_FETCH_EVERY && typeof cmFetch === "function") {
      ST_FETCHED[item] = Date.now();
      await within(cmFetch(k, true, true), 20000);
    }
    const s = stSetup(k);
    if (s.problems.some(p => p.id === "reference") && VIEW) {
      if (typeof LR_LOOKED === "object") delete LR_LOOKED[item];
      if (typeof lrResolve === "function") await lrResolve();
      if (typeof rsFetchTick === "function" && !lockedPicOf(k)) await rsFetchTick();
    }
  } catch (e) { /* tried again on the next start or scan */ }
}
function stNote(k, s) {
  const b = stBlocked(s); if (!b) return "";
  return "Setup check: " + b.text + ". " + b.fixing.charAt(0).toUpperCase() + b.fixing.slice(1) + ".";
}
// The gates. Synchronous first (Go's click opens the run inside startWorker), the correction after.
const stStart0 = startWorker;
startWorker = async function (k) {
  const s = stSetup(k);
  if (stBlocked(s)) { const L = lc(k); L.note = stNote(k, s); L.stWait = Date.now(); paint(k); stFix(k).then(() => stResume(k)); return; } // started by stResume once it passes
  if (k && sendKind(k)) stFix(k); // a stale record is read again for the next check; this start goes on
  return stStart0(k);
};
const stFeedback0 = sendFeedback;
sendFeedback = async function (k, now) {
  const s = stSetup(k);
  if (stBlocked(s) && !k.final) { const L = lc(k), t = stNote(k, s); if (L.note !== t) { L.note = t; paint(k); } stFix(k); return false; }
  return stFeedback0(k, now);
};
const stPumpRev0 = pumpReviewer;
pumpReviewer = async function (k) {
  if (k && typeof nextReviewItem === "function" && nextReviewItem(k)) {
    const s = stSetup(k);
    if (stBlocked(s)) { const R = revOf(k), t = stNote(k, s); if (R.note !== t) { R.note = t; paint(k); } stFix(k); return; } // no review is spent on the wrong picture
  }
  return stPumpRev0(k);
};

/* ---------- what the column says ---------- */
// The column's setup line ("" for none). setupcheck.js (1.5.105) gives the full check's line in its place.
function stLine(k) {
  if (!k || !sendKind(k)) return "";
  const s = stSetup(k); if (!s.applies && s.ok) return "";
  const b = s.problems[0];
  return s.ok ? '<div class="small cmstate ok" data-st-setup="ok">Setup checked ✓ Evani.app\'s reference picture is this column\'s target' + (typeof cpRecOf === "function" && cpRecOf(k) ? ", the certified prompt is in place" : "") + " and its reviewer is a trusted model.</div>"
    : '<div class="small cmstate ' + (b.block ? "warn" : "") + '" data-st-setup="' + esc(b.id) + '">Setup check: ' + esc(b.text) + ". " + esc(b.fixing.charAt(0).toUpperCase() + b.fixing.slice(1)) + ".</div>";
}
// A column's setup check as the reads give it (setupcheck.js gives every check in its place).
function stReadOf(k) { const s = stSetup(k); return { ok: s.ok, applies: s.applies, problems: s.problems.map(p => ({ id: p.id, blocks: p.block, words: p.text, fixing: p.fixing })) }; }
const stBox0 = commonsBox;
commonsBox = function (k) {
  const h = stBox0(k);
  try {
    if (!k || !h || !/<\/div>$/.test(h)) return h;
    const line = stLine(k);
    return line ? h.slice(0, -6) + line + "</div>" : h;
  } catch (e) { return h; }
};
// The read "commons_status" names each column's setup check too.
if (typeof ssRead === "function") {
  const stRead0 = ssRead;
  ssRead = function () {
    const out = stRead0();
    try { (out.columns || []).forEach(c => { const k = colById(c.column); if (!k) return; c.setup = stReadOf(k); }); } catch (e) { /* the read stands */ }
    return out;
  };
}
// A start the check held: it goes once the check passes (the column wasn't stopped meanwhile).
function stResume(k) {
  const L = typeof lcIf === "function" ? lcIf(k) : null;
  if (!L || !L.stWait || stBlocked(stSetup(k))) return false;
  L.stWait = 0;
  if (k.final === "stopped" || k.final === "budget") return false; // startWorker attaches to (or wakes) an author already there; it never starts a second
  startWorker(k);
  return true;
}
async function stTick() {
  if (!VIEW) return;
  try {
    await stMend();
    for (const k of S.cols) { if (!k || !sendKind(k)) continue; if (stBlocked(stSetup(k))) await stFix(k); stResume(k); }
  } catch (e) { /* the next scan tries again */ }
}
const stScanOnce0 = autoScanOnce;
autoScanOnce = async function (gen) { await stScanOnce0(gen); if (gen == null || gen === AS_GEN) await stTick(); };

if (typeof module === "object" && module && module.exports) module.exports = { stStampOf, stHealSnap, stSetup };
