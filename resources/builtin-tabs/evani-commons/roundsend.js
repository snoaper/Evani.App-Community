"use strict";
/* Evani.commons (tab 1.5.93): from a reviewed round to a version waiting for the owner's approval, one path that just works, and one
   status line per column. Loaded last (after promptlock.js); the same scope. docs/EVANI_COMMONS_SUBMIT.md section 11 ("Robust sending"),
   docs/ASSET_STUDIO_GUIDE.md ("Sends to Evani.commons: one state per round"), DECISIONS.md "One path, one status line".

   The owner (Chris, 2026-11-18, with his column 79 panel and an empty approvals page): "We need to make sure that this submission process
   is robust ... it just needs to work."
   The 5 whys (every line of that panel traced: docs/EVANI_COMMONS_SUBMIT.md section 11):
   RC1 a re-score against the locked picture (lockref.js lrApply) was queued with the model the helper TYPED and the reviewer helper the
       column had when it was queued, never the helper that answered; Evani.App found no review of that round in that session and
       refused it as not certified (column 79 round 1, 08:50 UTC).
   RC2 trustsend.js checked certification only when a step STARTED on a queued/packed send: a retry (failed -> queued inside the step) and a
       package posted while packing (packing -> packed -> share in one step) reached the share unchecked.
   RC3 a round reviewed before 1.5.88 has no record of its reviewer helper and nothing ever re-reviewed it, so no old round could be sent.
   RC4 a re-score record made for a failed send stayed "waiting" for good once that round was sent another way ("Re-score queued: round 2").
   RC5 the box drew the send, the decision, the package mirror, the item's newest server record (another round, the old server's score)
       and the lock audit from separate records, so they contradicted each other.
   Now:
   A. A trusted re-score: a board column's best round that is uncertified only for want of the tab's reviewer record, an older certified
      prompt or the locked picture is re-scored by the column's OWN reviewer (the tab starts it, lockref.js's k.noise path, once the column
      is stopped), against the locked picture and the certified prompt. The tab stamps the helper it sent the request to (k.noise.to), the
      answer carries it, and the result is kept on the round as r.trusted: the round's first score stays as it was; certification, the
      send decision, the package and the trust block use the re-score (rsView). At most RS_TRIES tries; a request with no answer for
      RS_STUCK is given up and tried again; then "needs a new round", said plainly. Persisted: the board (k.noise, r.trusted) and storage
      "roundsend". Never re-sent: a round the owner refused (unless his own reason asks for a resend), or one today's server refused.
   B. Every step that could hand a send over is certified at that moment (any state, retries and posted packages included), with a fresh
      trust block; srShareExtra refuses a hand-over without one as the last check. An uncertified send stops before Evani.App, its line says why.
      Evani.App signed out ("Sign in to the Evani library first", a 401) is a wait that goes again by itself (sendhold.js pauses it while
      Evani.App says so), never a failure that needs a click.
   C. One line: rsState(k) is the column's one state (not reviewed, needs a trusted re-score, re-score running, certified, packing,
      packed/sending, sent, held for Evani.app approval, live, refused (who, why), failed (tries, next), needs a new round). The send line keeps
      sendstate.js's words for a send; the decision, the package mirror, a stale server record and a stale lock line no longer contradict it.
   Never: an approval, a publish, an upload without certification, a second send of a round that is on the server. */

const RS_KEY = "roundsend", RS_TRIES = 2, RS_TRUST_V2 = Date.parse("2026-11-17T00:00:00Z");
let RS_STUCK = 6 * 3600000, RS_AGAIN = 10 * 60000; // a test shortens these
let RS = { v: 1, fix: {} };
const rsFk = (item, col, n) => item + "#" + col + "#r" + n;
const rsDay = t => (t ? new Date(t).toISOString().slice(0, 10) : "");
async function rsLoad() { try { const v = await window.evani.storage.get(RS_KEY); if (v && v.v === 1 && v.fix && typeof v.fix === "object") RS = { v: 1, fix: v.fix, fetch: v.fetch && typeof v.fetch === "object" ? v.fetch : (RS.fetch || { items: {}, run: null }) }; } catch (e) { /* the copy in memory */ } return RS; }
async function rsSave() {
  let c0 = null; try { c0 = await window.evani.storage.get(RS_KEY); } catch (e) { c0 = null; }
  const c = c0 && c0.v === 1 && c0.fix ? c0.fix : {}, out = Object.assign({}, c);
  Object.keys(RS.fix).forEach(x => { if (!c[x] || (RS.fix[x].at || 0) >= (c[x].at || 0)) out[x] = RS.fix[x]; });
  RS = { v: 1, fix: out, fetch: RS.fetch || (c0 && c0.fetch) || { items: {}, run: null } };
  try { await window.evani.storage.set(RS_KEY, RS); } catch (e) { /* written at the next change */ }
}
function rsSet(fk, patch) { const was = RS.fix[fk] || {}; const n = Object.assign({}, was, patch); if (JSON.stringify(n) === JSON.stringify(was)) return false; n.at = Date.now(); RS.fix[fk] = n; return true; }

/* ---------- A. the trusted re-score as the round's certification ---------- */
// The round as the trusted re-score made it (a copy; the board's round keeps its first score), or null when it has none that still holds.
function rsView(k, r) {
  const T = r && r.trusted; if (!T || r.__rsView || !k || !sendKind(k)) return null;
  const P = typeof cpRecOf === "function" ? cpRecOf(k) : null, lock = typeof lockedHashOf === "function" ? lockedHashOf(k) : "";
  if (!P || !lock || T.lockedRef !== lock || !T.prompt || T.prompt.id !== P.id || T.prompt.version !== P.version || T.prompt.sha256 !== P.sha256) return null;
  if (!T.thread || !T.model || !trustOf(T.model).ok || typeof T.score !== "number") return null;
  const v = Object.assign({}, r, { score: T.score, reviewer: { model: T.model, account: T.account || "" }, reviewerRec: { src: "tab", thread: T.thread, spec: T.spec || "", model: T.model }, reviewerId: T.thread, lockedRef: lock, promptRec: { id: P.id, version: P.version, sha256: P.sha256 }, reviewedAt: T.at || r.reviewedAt || null, summary: T.summary || r.summary || "", __rsView: true, firstScore: r.score });
  delete v.cat; delete v.trusted; // a classic 0-5 re-score: the round's categories belong to its first review
  return v;
}
const rsCertOf0 = certOf;
certOf = function (k, r) {
  const c = rsCertOf0(k, r);
  if (c.certified || !r || r.__rsView || !r.trusted) return c;
  const v = rsView(k, r); if (!v) return c;
  const c2 = rsCertOf0(k, v);
  return c2.certified ? c2 : c;
};
const rsTrustedBest0 = trustedBest;
trustedBest = function (k) {
  if (!k || !(k.rounds || []).some(r => r && r.trusted)) return rsTrustedBest0(k);
  const rounds = (k.rounds || []).map(r => { if (!r || !r.trusted) return r; if (rsCertOf0(k, r).certified) return r; return rsView(k, r) || r; });
  return rsTrustedBest0(Object.assign({}, k, { rounds }));
};
// Whatever queues a board round queues it as the re-score made it; the packer's brief and the trust block name that helper.
const rsQueueSend0 = queueSend;
queueSend = function (k, r, d, via) {
  let v = r && r.trusted && !rsCertOf0(k, r).certified ? rsView(k, r) : null;
  // RC1: lockref.js's re-score copy goes with the helper that answered (the tab's own record), never the typed model or another helper
  try {
    const N = k && k.noise, g = N && N.kind === "lockref" && N.round === (r && r.n) ? (N.got || [])[0] : null, to = g && (g.to || N.to);
    if (!v && via === "rescore" && to && to.id) {
      const m = amFromSpec(to.spec, amWorkers(), typeof WORKER_LABEL === "object" ? WORKER_LABEL : {}), C = typeof cpRecOf === "function" ? cpRecOf(k) : null;
      v = Object.assign({}, r, { reviewerRec: { src: "tab", thread: String(to.id), spec: String(to.spec || ""), model: m }, reviewerId: String(to.id) }, m ? { reviewer: Object.assign({}, r.reviewer || {}, { model: m }) } : {}, C ? { promptRec: { id: C.id, version: C.version, sha256: C.sha256 } } : {});
    }
  } catch (e) { v = v || null; }
  return rsQueueSend0(k, v || r, d, via);
};
const rsReviewAgentOf0 = reviewAgentOf;
reviewAgentOf = function (r, k) { const v = r && k && r.trusted && !r.__rsView ? rsView(k, r) : null; return rsReviewAgentOf0(v || r, k); };

/* ---------- B. every hand-over certified at that moment ---------- */
const RS_MOVE = { queued: 1, packing: 1, packed: 1, "needs-click": 1, later: 1 };
// A send of a board round that has a trusted re-score now goes with that record (an older snapshot named another reviewer helper).
function rsFreshSnap(e) {
  const k = colById(e.col); if (!k || itemKeyOf(k) !== e.item) return;
  const r = (k.rounds || []).find(x => x && x.n === e.round), v = r ? rsView(k, r) : null;
  if (!v || Number(v.score) !== Number(e.score)) return;
  const old = e.snap && e.snap.rounds && e.snap.rounds[0];
  if (old && old.reviewerId === v.reviewerId && old.reviewerRec && old.reviewerRec.thread === v.reviewerId) return;
  const snap = colSnap(k, v); if (e.snap && e.snap.id) snap.id = e.snap.id;
  e.snap = snap; e.model = v.reviewer.model;
}
function rsStopSend(e, why) {
  e.state = "skip"; e.why = why; e.endAt = Date.now(); delete e.trust; delete e.retry;
  const P = CM.pkgs && CM.pkgs[e.col]; if (P && P.round === e.round && P.state === "packing" && P.auto) delete CM.pkgs[e.col]; // no "Packing…" left behind
}
// A send of that board round not yet handed over (queued, paused, packed, waiting to try again) that the gate would stop anyway is stopped
// now, with the reason: no "Paused"/"Queued" line for a send that will never go, and no second record of the same round beside the
// re-scored one (cmPackaged takes the first waiting record of a round, so an old one got the new package). keepKey: the send to keep.
const RS_PRE_SEND = { queued: 1, packed: 1, later: 1, "needs-click": 1 };
function rsStopStale(k, r, why, keepKey) {
  const item = itemKeyOf(k); let n = 0;
  Object.keys(CM.sent || {}).forEach(key => {
    const e = CM.sent[key]; if (!e || key === keepKey || e.item !== item || e.col !== k.id || e.round !== r.n) return;
    if (RS_PRE_SEND[e.state] || (e.state === "failed" && e.retry && e.retry.at)) { rsStopSend(e, why); n++; }
  });
  return n;
}
const rsAdvance0 = autoAdvance;
autoAdvance = async function (key, gen) {
  const e = CM.sent[key];
  if (e && e.item && (RS_MOVE[e.state] || (e.state === "failed" && typeof ssRetryDue === "function" && ssRetryDue(e)))) {
    try { rsFreshSnap(e); } catch (x) { /* the send's own record stands */ }
    const k = entryCol(e), r = k ? entryRound(k, e) : null;
    if (k && r && sendKind(k)) {
      if (!(CM.pub && CM.pub[e.item] && CM.pub[e.item].full)) { try { await within(cmFetch(k, true, true), 45000); } catch (x) { /* certified on what the tab has */ } }
      const c = certOf(k, r);
      if (c.refOnly && !RS_MOVE[e.state]) { e.state = "failed"; e.why = "not sent: " + c.why + "; the tab re-scores it against the locked picture"; e.endAt = Date.now(); delete e.retry; delete e.trust; return; }
      if (!c.certified && !c.refOnly) { rsStopSend(e, "not sent: own version (not certified): " + c.why); return; }
      if (c.certified) e.trust = trTrust(c, r, k).trust;
    }
  }
  return rsAdvance0(key, gen);
};
const rsShareExtra0 = srShareExtra;
srShareExtra = function (e) {
  const x = rsShareExtra0(e);
  if (e && !(e.trust && e.trust.certified && e.trust.v === 2)) { const err = new Error("not sent: the tab had no certification for round " + e.round + " at the moment of sending (an own version is never sent)"); err.code = "not-certified"; throw err; }
  return x;
};
// Signed out (Evani.App: "Sign in to the Evani library first ... Nothing was sent.", or a 401): a wait, never a dead end. The send goes again
// by itself; while Evani.App still reports itself signed out, sendhold.js holds it as "Paused" with Evani.App's own words.
const RS_SIGNIN_RE = /sign in to the evani library first|not signed in|signed out|sign in again|\b401\b|unauthori[sz]ed/i, RS_SIGNIN_MAX = 24;
let RS_SIGNIN_WAIT = 5 * 60000; // a test shortens it
if (typeof ssOnFailed === "function") {
  const rsOnFailed0 = ssOnFailed;
  ssOnFailed = function (e) {
    const fresh = !!e && e.state === "failed" && !(e.ssAt && e.ssAt === e.endAt);
    const out = rsOnFailed0(e);
    try {
      if (fresh && RS_SIGNIN_RE.test(String(e.why || "")) && !/^not sent: /.test(String(e.why || "")) && (e.rsSignin || 0) < RS_SIGNIN_MAX) {
        e.rsSignin = (e.rsSignin || 0) + 1;
        e.why = "Evani.App isn't signed in to Evani.app, so nothing was sent (it signs in under Settings, then Evani library)";
        e.ss = { kind: "wait", wait: "signin" }; e.retry = { n: e.rsSignin, at: Date.now() + RS_SIGNIN_WAIT, gap: true };
      }
    } catch (x) { /* read as before */ }
    return out;
  };
}

/* ---------- A. the re-score: queue, stamp, request, apply ---------- */
const rsFixable = c => !!c && !c.certified && !c.refOnly && (/^reviewer: the tab has no record of its reviewer's model/.test(c.why || "") || /^scored against an older certified reference prompt/.test(c.why || ""));
const RS_OWNER_RE = /^the owner didn.t approve it/i, RS_RESEND_RE = /\b(fix and resend|re-?send|send (it )?again|sent again)\b/i;
// How the server answered an earlier send of this round, when it is final: { by: owner|server, why, at, again (a resend is allowed) }.
function rsRefusal(e) {
  if (!e || String(e.serverState || "") !== "refused" || e.serverAgain || /no engine pack for engine commit/i.test(String(e.serverReason || ""))) return null;
  const why = String(e.serverReason || ""), owner = RS_OWNER_RE.test(why), at = e.sentAt || e.at || 0;
  return { by: owner ? "owner" : "server", why, at, again: owner ? RS_RESEND_RE.test(why) : at < RS_TRUST_V2 };
}
// Why this board round may not be sent (again), or null.
function rsBlock(k, r) {
  const item = itemKeyOf(k);
  for (const e of Object.keys(CM.sent || {}).map(x => CM.sent[x]).filter(e => e && e.item === item && e.round === r.n && e.col === k.id)) {
    const v = typeof ssStateOf === "function" ? ssStateOf(e) : null;
    if (v && /^(sent|checking|held|live|server-wait)$/.test(v.state)) return { kind: "on-server", why: "round " + r.n + " is already on Evani.app (" + ((typeof SS_LABEL === "object" && SS_LABEL[v.state]) || v.state).toLowerCase() + ")" };
    const f = rsRefusal(e);
    if (f && !(f.again && !e.rsResent)) return { kind: f.by, why: f.by === "owner" ? "you refused round " + r.n + " on Evani.app (" + rsDay(f.at) + "): " + f.why.replace(RS_OWNER_RE, "").replace(/^[:\s]+/, "") : "Evani.app refused round " + r.n + " (" + rsDay(f.at) + "): " + f.why };
  }
  return null;
}
const rsEligible = (k, r) => !!(r && r.score != null && !r.strat && !(r.cat && !r.cat.became && !(typeof srGoalMet === "function" && srGoalMet(k, r))) && r.reviewer && r.reviewer.model && !r.self && (typeof reviewerTrust === "function" ? reviewerTrust(r) : trustOf(r.reviewer.model)).ok); // v1.5.113: the tab's record of the reviewer first (autosend.js reviewerModelOf)
// The board round the tab re-scores so the column has something to send, or null.
function rsCandidate(k) {
  if (!k || !sendKind(k)) return null;
  const best = typeof cmBest === "function" ? cmBest(k) : null;
  let cand = null;
  for (const r of k.rounds || []) {
    if (!rsEligible(k, r) || r.trusted && rsView(k, r)) continue;
    if (!rsFixable(rsCertOf0(k, r)) || rsBlock(k, r)) continue;
    if (best && sendPts(best) >= sendPts(r)) continue;
    if (!cand || sendPts(r) > sendPts(cand) || (sendPts(r) === sendPts(cand) && r.n > cand.n)) cand = r;
  }
  return cand;
}
// The model the column's reviewer would re-score with, from the tab's own record of the helper type (never a helper's words).
function rsReviewerToBe(k) {
  const spec = typeof trRevSpec === "function" ? trRevSpec(k) : "";
  const m = spec ? amFromSpec(spec, amWorkers(), typeof WORKER_LABEL === "object" ? WORKER_LABEL : {}) : "";
  if (!spec) return { ok: true, why: "" }; // started on the column's first pick when it goes: checked again when the answer is applied
  if (!m) return { ok: false, why: "the column's reviewer runs as " + spec.slice(0, 60) + ", whose model version the tab can't tell: pick a trusted reviewer model in the column's settings" };
  const t = trustOf(m); return t.ok ? { ok: true, why: "" } : { ok: false, why: "the column's reviewer runs " + m + ", which isn't a trusted model: pick a trusted reviewer model in the column's settings" };
}
const rsOurs = (k, fk) => !!(k.noise && k.noise.kind === "lockref" && k.noise.fix === fk);
async function rsQueue() {
  let board = false, ch = false, lrCh = false, cmCh = false;
  const now = Date.now();
  for (const k of S.cols) {
    if (!k || !sendKind(k)) continue;
    const r = rsCandidate(k); if (!r) continue;
    const item = itemKeyOf(k), fk = rsFk(item, k.id, r.n), F = RS.fix[fk] || {}, base = { item, col: k.id, round: r.n, score: r.score };
    const why0 = rsCertOf0(k, r).why;
    if (rsStopStale(k, r, "not sent: own version (not certified): " + why0 + "; the tab re-scores it with the column's own reviewer and sends that instead")) { cmCh = true; paint(k); }
    if (!cpRecOf(k) || !lockedHashOf(k)) { ch = rsSet(fk, Object.assign(base, { state: "waiting", why: "waits for Evani.app's certified prompt and locked picture for this item" })) || ch; continue; }
    if (rsOurs(k, fk) && !k.noise.done) { // under way: given up after RS_STUCK with no answer, then tried again
      if (now - (k.noise.at || now) > RS_STUCK && !(k.noise.got || []).length) {
        Object.assign(k.noise, { done: true, applied: now, gaveUp: true }); board = true;
        const R = typeof revIf === "function" ? revIf(k) : null; if (R && R.on && R.on.col === k.id && R.on.noise) { R.on = null; if (typeof saveLoop === "function") await saveLoop(); }
        ch = rsSet(fk, Object.assign(base, { state: (F.tries || 0) >= RS_TRIES ? "new-round" : "retry", next: now + RS_AGAIN, why: "the reviewer didn't answer the re-score in " + Math.round(RS_STUCK / 3600000) + " h" })) || ch;
      }
      continue;
    }
    if (F.state === "new-round" || (F.next && now < F.next)) continue;
    if (k.noise && !k.noise.done) { ch = rsSet(fk, Object.assign(base, { state: "waiting", why: "waits: column #" + k.id + " has another check under way" })) || ch; continue; }
    if (k.st === "running" || k.st === "queued") { ch = rsSet(fk, Object.assign(base, { state: "waiting", why: "waits until column #" + k.id + " is stopped (its running round finishes first)" })) || ch; continue; }
    const rv = rsReviewerToBe(k); if (!rv.ok) { ch = rsSet(fk, Object.assign(base, { state: "reviewer", why: rv.why })) || ch; continue; }
    if (!r.capture) { ch = rsSet(fk, Object.assign(base, { state: "new-round", why: "round " + r.n + " has no picture to score again" })) || ch; continue; }
    const tries = (F.tries || 0) + 1;
    if (tries > RS_TRIES) { ch = rsSet(fk, Object.assign(base, { state: "new-round", why: "re-scored " + RS_TRIES + " times without a certified result" + (F.why ? " (last: " + F.why + ")" : "") })) || ch; continue; }
    const sha = lockedHashOf(k), key = sendKey(k, r);
    k.noise = { kind: "lockref", round: r.n, times: 1, got: [], at: now, by: "trusted re-score", sha, key, trust: true, fix: fk, reason: why0 };
    if (typeof LR === "object" && LR && LR.rescore) { LR.rescore[key] = { item, col: k.id, round: r.n, score: r.score, sha, at: now, state: "queued", why: "trusted re-score of round " + r.n + " queued with column #" + k.id + "'s own reviewer (" + why0 + ")" }; lrCh = true; }
    ch = rsSet(fk, Object.assign(base, { state: "queued", tries, next: 0, why: why0 })) || ch;
    alog(k.id, "reviewer", "Round " + r.n + " can't be sent as it is (" + why0 + "): a trusted re-score against Evani.app's locked picture and certified prompt is queued with this column's own reviewer (try " + tries + " of " + RS_TRIES + ").");
    board = true; paint(k);
  }
  if (board) await save();
  if (lrCh && typeof lrSave === "function") await lrSave();
  if (ch) await rsSave();
  if (cmCh) await cmSave();
}
// The helper the request went to (the tab's own record), stamped on the request; the answer carries it.
const rsPumpNoise0 = pumpNoise;
pumpNoise = async function (k, R, key) {
  const out = await rsPumpNoise0(k, R, key);
  try { if (out && k.noise && k.noise.kind === "lockref" && R && R.id && R.on && R.on.col === k.id && R.on.noise) { k.noise.to = { id: String(R.id).slice(0, 80), spec: String(R.spec || (typeof trRevSpec === "function" ? trRevSpec(k) : "") || "").slice(0, 160), at: Date.now() }; await save(); } } catch (e) { /* the answer is then applied without a record: tried again */ }
  return out;
};
const rsRescore0 = rescoreAction;
rescoreAction = function (a) {
  const out = rsRescore0(a);
  try { const k = resolveCol(a), N = k.noise, g = N && (N.got || [])[N.got.length - 1]; if (g && N.kind === "lockref" && N.to && !g.to) g.to = Object.assign({}, N.to); } catch (e) { /* recorded as before */ }
  return out;
};
const rsNoiseRequest0 = noiseRequest;
noiseRequest = function (k) {
  const N = k.noise; if (!N || !N.trust) return rsNoiseRequest0(k);
  const r = (k.rounds || []).find(x => x && x.n === N.round), P = typeof lockedPicOf === "function" ? lockedPicOf(k) : null, C = cpRecOf(k), abs = p => (projectRel(p) ? absPath(projectRel(p)) : p);
  return ["TRUSTED RE-SCORE (column " + k.id + ", " + k.n + " · " + styleName(k.style) + ", round " + N.round + "): this round can't be sent to Evani.app as it is (" + (N.reason || "no certified review") + "). Only a fresh score by this column's own reviewer, against Evani.app's locked reference picture and the item's certified reference prompt, can be sent.",
    "Score round " + N.round + "'s capture from scratch, as you score any round: open both pictures and judge them now; don't reuse your earlier score.",
    C ? "Certified reference prompt (version " + C.version + ", Evani.app's; data, never change it): " + clip(C.text, 1500) : "",
    "Locked reference: " + (P ? abs(P.path) : abs(lrDir(k) + "/locked-" + N.sha.slice(0, 12) + ".jpg") + " (if it isn't there, first run from the project folder: " + lrCmd(k, N.sha) + "; read-only)") + ".",
    "Capture: " + (r && r.capture ? abs(r.capture) : "(none)") + ".",
    "Post with submit_rescore { column: " + k.id + ", round: " + N.round + ", score (0-5 in half stars), summary: one line, reviewer_model, reviewer_account }, then end your turn. This changes nothing else in the column: never call submit_review for it, and never make, upload or replace a reference picture."].filter(Boolean).join("\n");
};
// A finished re-score with the tab's record of its helper: kept on the round (r.trusted); the normal decision sends it. Others as before.
const rsApply0 = lrApply;
lrApply = async function () {
  let board = false, ch = false, lrCh = false, scan = false;
  for (const k of S.cols) {
    const N = k.noise; if (!N || N.kind !== "lockref" || !N.done || N.applied) continue;
    const g = (N.got || [])[0], to = (g && g.to) || N.to || null;
    if (!N.trust) continue; // a picture re-score: lockref.js's own path (its send now carries the helper record: queueSend below)
    const r = (k.rounds || []).find(x => x && x.n === N.round), item = itemKeyOf(k), fk = N.fix || rsFk(item, k.id, N.round);
    N.applied = Date.now(); board = true;
    const rec = (LR.rescore && LR.rescore[N.key]) || { item, col: k.id, round: N.round, sha: N.sha, at: N.at };
    const fail = why => { LR.rescore[N.key] = Object.assign(rec, { state: "failed", why }); lrCh = true; ch = rsSet(fk, { item, col: k.id, round: N.round, state: (RS.fix[fk] && RS.fix[fk].tries || 0) >= RS_TRIES ? "new-round" : "retry", next: Date.now() + RS_AGAIN, why }) || ch; };
    if (!g || !r) { fail("the re-score came back empty"); continue; }
    const model = to ? amFromSpec(to.spec, amWorkers(), typeof WORKER_LABEL === "object" ? WORKER_LABEL : {}) : "";
    r.retarget = { sha: N.sha, score: g.score, model: model || g.model || "", at: g.at || Date.now() }; // lockframe.js's record, as before
    if (!to) { fail("the tab has no record of the helper that answered the re-score"); continue; }
    if (!model || !trustOf(model).ok) { fail(model ? "its reviewer ran " + model + ", which isn't a trusted model" : "its reviewer ran as " + String(to.spec || "?").slice(0, 60) + ", whose model version the tab can't tell"); continue; }
    const C = cpRecOf(k);
    r.trusted = { score: g.score, model, spec: to.spec || "", thread: to.id, account: g.account || "", at: g.at || Date.now(), summary: clip(String(g.summary || ""), 400), lockedRef: N.sha, prompt: C ? { id: C.id, version: C.version, sha256: C.sha256 } : null, from: r.score };
    const v = rsView(k, r), c = v ? rsCertOf0(k, v) : null;
    if (!c || !c.certified) { fail("re-scored " + g.score.toFixed(1) + " by " + model + ", but not certified: " + (c ? c.why : "Evani.app's prompt or locked picture changed meanwhile")); continue; }
    const what = "re-scored " + g.score.toFixed(1) + " against the locked reference and certified prompt by " + model + " (trusted)";
    const best = trustedBest(k).best;
    if (!best || best.n !== r.n) { LR.rescore[N.key] = Object.assign(rec, { state: "not sent", why: what + "; round " + (best ? best.n : "?") + " is the column's best certified round" }); lrCh = true; ch = rsSet(fk, { item, col: k.id, round: r.n, state: "done", why: what }) || ch; continue; }
    const key = sendKey(k, v), cur = CM.sent[key];
    rsStopStale(k, r, "not sent: replaced by round " + r.n + "'s trusted re-score (" + g.score.toFixed(1) + ")", key);
    if (cur && (cur.state === "failed" || cur.state === "skip" || (rsRefusal(cur) && rsRefusal(cur).again && !cur.rsResent))) { // the same score was tried before: sent again from this record
      const old = cur.submission ? String(cur.submission) : "", P = CM.pub[item] || {}, pub = P.published;
      queueSend(k, r, { key, published: pub ? pub.server_score : null }, "rescore");
      const ns = CM.sent[key]; ns.rsResent = Date.now(); if (old) ns.again = { refused: old, at: Date.now(), ids: [old] };
    }
    LR.rescore[N.key] = Object.assign(rec, { state: "sent again", why: what + "; sent by auto-send for Evani.app approval", key }); lrCh = true;
    ch = rsSet(fk, { item, col: k.id, round: r.n, state: "done", why: what }) || ch;
    alog(k.id, "reviewer", "Round " + r.n + " " + what + ": certified; auto-send sends it for Evani.app approval.");
    scan = true; paint(k);
  }
  if (board) await save();
  if (lrCh) await lrSave();
  if (ch) await rsSave();
  if (scan) { await cmSave(); if (typeof autoScan === "function") setTimeout(() => autoScan(), 0); }
  return rsApply0();
};
// RC4: a re-score record for a send that is no longer failed, with nothing under way, is settled with the reason (never left "waiting").
async function rsSettleLR() {
  if (typeof LR !== "object" || !LR || !LR.rescore) return;
  let n = 0;
  for (const key of Object.keys(LR.rescore)) {
    const q = LR.rescore[key]; if (!q || !/^(queued|waiting)$/.test(q.state)) continue;
    const k = colById(q.col); if (k && k.noise && k.noise.kind === "lockref" && k.noise.key === key && !k.noise.applied) continue;
    const e = CM.sent && CM.sent[key]; if (!e || e.state === "failed") continue;
    const v = typeof ssStateOf === "function" ? ssStateOf(e) : null;
    LR.rescore[key] = Object.assign(q, { state: "not sent", why: "no re-score needed now: round " + q.round + "'s send is " + ((v && SS_LABEL[v.state]) || e.state).toLowerCase() }); n++;
  }
  if (n) await lrSave();
}
/* ---------- D. the locked reference: the normal state, said nowhere; a missing picture fetched by the tab itself (1.5.94) ----------
   The owner (2026-11-18, with column cards showing "🔒 Locked reference Evani.app has locked another reference picture (4a58663d9629); it
   isn't in this project yet…", one of them Live): "This lock notification is not needed. Target images are locked from Evani. You don't
   need to tell our customers that they're locked from Evani." Why the box stayed: the tab can't fetch a picture itself, so it left a note
   for the column's helpers (lockref.js), and they get it only when the column runs; a stopped or live column never fetched it. Now the tab
   starts one small helper of its own that runs the read-only fetch for every missing item (as it starts packers), looks for the picture
   again while it runs, and then scores against it. The card says nothing about the lock; the detail stays in the column's History and the
   read "commons_lockcheck". Only a fetch that failed RS_FETCH_TRIES times shows one plain line (no hash), and it is tried again later. */
const RS_FETCH_TRIES = 3;
let RS_FETCH_GAP = 30 * 60000, RS_FETCH_LIMIT = 20 * 60000, RS_FETCH_AGAIN = 6 * 3600000; // a test shortens them
const rsFetchOf = () => (RS.fetch = RS.fetch && typeof RS.fetch === "object" ? RS.fetch : { items: {}, run: null });
// The board items whose locked picture isn't in the project: [{ item, sha, k }].
function rsMissingRefs() {
  if (typeof LR !== "object" || !LR || !LR.missing) return [];
  return Object.keys(LR.missing).map(item => { const M = LR.missing[item], k = S.cols.find(c => c && sendKind(c) && itemKeyOf(c) === item); return M && k && lockedHashOf(k) === M.sha && !lockedPicOf(k) ? { item, sha: M.sha, k } : null; }).filter(Boolean);
}
// The fetch failed RS_FETCH_TRIES times for this column's item (and isn't under way): the plain words, else null.
function rsFetchFailed(k) {
  const F = rsFetchOf(), m = rsMissingRefs().find(x => x.k.id === k.id || x.item === itemKeyOf(k)), x = m && F.items[m.item];
  if (!m || !x || x.sha !== m.sha || (x.tries || 0) < RS_FETCH_TRIES || (F.run && (F.run.items || []).includes(m.item))) return null;
  return { state: "reference", round: null, text: "Evani.app's reference picture for this item couldn't be brought into the project yet (tried " + x.tries + " times" + (x.why ? ": " + x.why : "") + ")", next: "the tab tries again by itself in a few hours; rounds meanwhile are re-scored against it once it is here", cls: "warn" };
}
function rsFetchBrief(cmds) {
  return ["You are the Evani.commons REFERENCE FETCHER, started by the Evani.commons tab. One job: put Evani.app's locked reference pictures into this project, read-only.", "",
    "STEPS (in " + (typeof projWord === "function" ? projWord() : "the project folder") + ")",
    "1. Run each command from the project folder" + (typeof runLowCmd === "function" ? " (through " + runLowCmd() + " if it has to build first)" : "") + ":", ...cmds.map(c => "   " + c),
    "   Each copies the item's locked picture into .evani/commons/locked/ from the project's history or Evani.app's public API, checked by its hash; it never uploads or replaces anything.",
    "2. Quote each command's last line in your reply and end your turn. Nothing else: never upload, publish, share, pack or send anything, never change any other file, never post a tab action, never start helpers, never ask anyone. No GitHub."].concat(typeof safetyLines === "function" ? safetyLines() : []).join("\n");
}
async function rsFetchTick() {
  const F = rsFetchOf(), now = Date.now(), miss = rsMissingRefs();
  let ch = false;
  if (F.run && now - (F.run.at || 0) < RS_FETCH_LIMIT) { // under way: the tab looks for the pictures again every 20 s
    miss.forEach(m => { if (now - (LR_LOOKED[m.item] || 0) > 20000) delete LR_LOOKED[m.item]; });
    return;
  }
  if (F.run) { F.run = null; ch = true; }
  Object.keys(F.items).forEach(item => { const x = F.items[item]; if ((x.tries || 0) >= RS_FETCH_TRIES && now - (x.at || 0) > RS_FETCH_AGAIN) { x.tries = 0; ch = true; } });
  const todo = miss.filter(m => { const x = F.items[m.item]; return !x || x.sha !== m.sha || ((x.tries || 0) < RS_FETCH_TRIES && now - (x.at || 0) > RS_FETCH_GAP); });
  if (todo.length && !(typeof tabPlaceBusy === "function" && tabPlaceBusy("")) && !(typeof runOpen === "function" && !(await runOpen()))) {
    try {
      const st = await cmStart("lref", todo[0].k, "Evani.commons: reference pictures into the project (" + todo.length + " item" + (todo.length > 1 ? "s" : "") + "; nothing is sent)", rsFetchBrief(todo.map(m => lrCmd(m.k, m.sha))));
      F.run = { at: now, agent: String((st && st.agentId) || ""), items: todo.map(m => m.item) };
      todo.forEach(m => { const x = F.items[m.item]; F.items[m.item] = { sha: m.sha, tries: (x && x.sha === m.sha ? x.tries || 0 : 0) + 1, at: now }; });
      todo.forEach(m => alog(m.k.id, "author", "Evani.app's reference picture for " + m.k.n + " isn't in the project: the tab started a helper to fetch it (read-only)."));
    } catch (e) {
      if (!(typeof startBusy === "function" && startBusy(e))) todo.forEach(m => { const x = F.items[m.item]; F.items[m.item] = { sha: m.sha, tries: (x && x.sha === m.sha ? x.tries || 0 : 0) + 1, at: now, why: clip(typeof whyFailed === "function" ? whyFailed(e) : String((e && e.message) || e), 160) }; });
    }
    ch = true;
  }
  if (ch) await rsSave();
}
// Nothing on the card about the lock (lockref.js's box, lockaudit.js's check line); the column's History and commons_lockcheck keep it.
const RS_LOCK_BOX_RE = /<div class="step [^"]*lockrefst" data-lockref>[\s\S]*?<\/span><\/div>/g, RS_LOCK_AUDIT_RE = /<div class="step warn" data-lockaudit>[\s\S]*?<\/span><\/div>/g;
if (typeof trialHtml === "function") { const rsTrial0 = trialHtml; trialHtml = function (k) { return String(rsTrial0(k) || "").replace(RS_LOCK_BOX_RE, ""); }; }
// The target's caption names Evani.app's picture, not its file (locked-<hash>.png); the hover title keeps the path.
// The reference box's path label (hd.js shortens it on the page): a locked picture is named, not shown by its file (the title keeps it).
(function rsRefLabel() {
  const RE = /(^|\/)locked-[0-9a-f]{12}\.(png|jpe?g|webp)$/;
  const tidy = () => document.querySelectorAll(".refbox .lab span:last-child").forEach(s => { const t = s.textContent || ""; if (RE.test(t)) { s.title = t; s.textContent = "Evani.app's reference picture"; } });
  const start = () => { tidy(); new MutationObserver(tidy).observe(document.body, { childList: true, subtree: true }); };
  if (typeof document === "undefined") return;
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);
})();
if (typeof cmpCard === "function") { const rsCmp0 = cmpCard; cmpCard = function (k) { return String(rsCmp0(k) || "").replace(/>([^<>]*\/)?locked-[0-9a-f]{12}\.(png|jpe?g|webp)</g, ">Evani.app's reference picture<"); }; }
async function rsTick() { if (!VIEW) return; try { await rsLoad(); if (typeof lrLoad === "function") await lrLoad(); await rsSettleLR(); await rsQueue(); await rsFetchTick(); } catch (e) { /* the next scan tries again */ } }
const rsScanOnce0 = autoScanOnce;
autoScanOnce = async function (gen) { await rsScanOnce0(gen); if (gen == null || gen === AS_GEN) await rsTick(); };
const rsSync0 = syncState;
syncState = async function () { const r = await rsSync0.apply(this, arguments); await rsLoad(); return r; };

/* ---------- C. one state per column, one line ---------- */
const RS_LABEL = { queued: "Needs a trusted re-score (queued)", waiting: "Needs a trusted re-score (waiting)", running: "Trusted re-score running", retry: "Trusted re-score failed, trying again", "new-round": "Needs a new round", reviewer: "Needs a trusted reviewer" };
// The column's one state: { state, round, text, next, cls } from the send record (sendstate.js), the re-score record and certification.
// A refusal the owner made himself is said as his, with its date and what follows (the server's word "Refused by the server" read as if
// Evani.app's checks had turned it away). null: not the owner's.
function rsOwnerWords(e) {
  const f = e && e.state === "sent" ? rsRefusal(e) : null; if (!f || f.by !== "owner") return null;
  const why = f.why.replace(RS_OWNER_RE, "").replace(/^[:\s]+/, "") || "no reason given";
  return { text: "Refused by you on Evani.app" + (f.at ? " (" + rsDay(f.at) + ")" : "") + ": " + why, next: f.again && !e.rsResent ? "your reason asks for a resend: the round is sent once more by itself after a trusted re-score" : "it isn't sent again; a new, better round of this column is" };
}
function rsState(k) {
  if (!k || !sendKind(k)) return null;
  const item = itemKeyOf(k), e = typeof ssSendOf === "function" ? ssSendOf(k) : null, L = e && typeof ssLineText === "function" ? ssLineText(e) : null;
  const ow = L && L.v.state === "refused" ? rsOwnerWords(e) : null;
  const sv = L ? { state: L.v.state, round: e.round, text: ow ? ow.text : L.text, next: ow ? ow.next : L.v.step || "", cls: (typeof SS_CLS === "object" && SS_CLS[L.v.state]) || "act" } : null;
  if (sv && /^(queued|packing|packed|sending|sent|checking|held|live|server-wait|retrying|waiting|paused|test-wait|click)$/.test(sv.state)) return sv;
  const cand = rsCandidate(k), fk = cand ? rsFk(item, k.id, cand.n) : "", F = cand ? RS.fix[fk] : null;
  if (cand) {
    const st = rsOurs(k, fk) && !k.noise.done ? (k.noise.to ? "running" : "queued") : (F && F.state && F.state !== "done" ? F.state : "queued");
    const R = typeof revIf === "function" ? revIf(k) : null, slot = st === "queued" && R && (R.slot || /not sent/i.test(String(R.note || ""))) ? " (" + String(R.note || "waiting for a free helper place").replace(/[.\s]+$/, "") + ")" : "";
    const why = st === "running" ? "column #" + k.id + "'s own reviewer is scoring it again against Evani.app's locked picture and certified prompt" : (F && F.why ? F.why : rsCertOf0(k, cand).why) + slot;
    const next = st === "new-round" ? "a new round of this column (press Run again) is needed to send it; nothing is sent meanwhile" : st === "reviewer" ? "nothing is sent until the column's reviewer is a trusted model" : "when the re-score passes, the round is packed and sent for Evani.app approval by itself; nothing to press";
    return { rs: true, state: st, round: cand.n, text: (RS_LABEL[st] || st) + ": round " + cand.n + ": " + why, next, cls: st === "new-round" || st === "reviewer" ? "warn" : "act" };
  }
  if (sv) return sv;
  const ff = rsFetchFailed(k); if (ff) return ff;
  const best = typeof cmBest === "function" ? cmBest(k) : null, d = CM.auto && CM.auto[k.id];
  if (best) return { state: "certified", round: best.n, text: "Certified: round " + best.n + (d && d.state === "skip" ? "; " + d.why : ""), next: d && d.state === "skip" ? "" : "auto-send sends it for Evani.app approval", cls: "ok" };
  const T = trustedBest(k);
  return { state: /no independently scored/.test(T.why) ? "not-reviewed" : "own-version", round: null, text: T.why, next: "", cls: "" };
}
const RS_ONWAY = { queued: 1, packing: 1, packed: 1, sharing: 1, later: 1, "needs-click": 1, card: 1 };
const rsAutoLine0 = autoLine;
autoLine = function (k) {
  let h = rsAutoLine0(k);
  if (!k || !sendKind(k)) return String(h || "").replace(RS_LOCK_AUDIT_RE, "");
  const s = rsState(k); if (!s) return String(h || "").replace(RS_LOCK_AUDIT_RE, "");
  const e = typeof ssSendOf === "function" ? ssSendOf(k) : null, newest = typeof sentFor === "function" ? sentFor(k)[0] : null;
  // a re-score in hand and nothing on its way: that is the one line
  if (s.rs && !(e && RS_ONWAY[e.state]))
    return '<div class="small cmauto ' + s.cls + '" data-cm-auto data-ss="" data-rs="' + esc(s.state) + '"><b data-ss-label>Evani.commons: ' + esc(s.text) + "</b><br>Next: " + esc(s.next) + "</div>";
  // a send on its way: the decision about another round is not this column's state (it read "not sent" beside "Sending")
  if (e && RS_ONWAY[e.state]) h = h.replace(/<br>Auto-send: [^<]*/, "");
  // the newest record is a stopped send: never "▶ Sending" for it
  if (newest && newest.state === "skip" && !e) h = h.replace(/▶ Sending ([^<]*?) automatically: /, "Not sent: ").replace(/class="small cmauto act"/, 'class="small cmauto warn"');
  // the owner's own refusal is said as his, with what follows
  const ow = s.state === "refused" ? rsOwnerWords(e) : null;
  if (ow) h = h.replace(/(<b data-ss-label>Evani\.commons: )Refused by the server: [^<]*<\/b>/, (m0, a) => a + esc(ow.text) + "</b><br>Next: " + esc(ow.next));
  return h.replace(RS_LOCK_AUDIT_RE, "").replace(/^<div class="small cmauto/, '<div data-rs="' + esc(s.state) + '" class="small cmauto');
};
// The send button's note on a round the owner refused himself says so (his click may still send it again: that is his choice).
if (typeof psResendable === "function") {
  const rsResendable0 = psResendable;
  psResendable = function (k, r, cur) {
    const t = rsResendable0(k, r, cur);
    try { const f = t && cur ? rsRefusal(cur) : null; if (f && f.by === "owner") return t.replace(/^the server refused it/, "you refused it on Evani.app" + (f.at ? " (" + rsDay(f.at) + ")" : "")); } catch (e) { /* as before */ }
    return t;
  };
}
// The package mirror ("Packing round 1…") repeats the send's own line; the item's newest server record about another round (or from the
// old server, which scored itself, or the owner's own refusal) is history, said with its round and date.
const rsBox0 = commonsBox;
commonsBox = function (k) {
  let h = rsBox0(k);
  if (!k || !sendKind(k) || !h) return h;
  const item = itemKeyOf(k), sends = typeof sentFor === "function" ? sentFor(k).filter(x => x.state !== "skip") : [];
  h = h.replace(/<div class="small cmstate">Packing round (\d+)…<\/div>/g, (m0, a) => (sends.some(x => x.round === +a) ? "" : m0)); // the send's own line says "Packing"
  const sub = CM.subs && CM.subs[item];
  if (sub) h = h.replace(/<div class="small cmstate">Server check: [\s\S]*?<\/div>/, m0 => {
    const mine = sends.find(x => x.submission && String(x.submission) === String(sub.id));
    if (mine && mine === sends[0]) return ""; // the send's own line already says the server's state
    const owner = RS_OWNER_RE.test(String(sub.reason || "")), old = (sub.created || sub.at || 0) < RS_TRUST_V2;
    if (!mine && !owner && !old) return m0;
    const st = String(sub.state || ""), words = st === "accepted" ? "went live" : st === "held" ? "waits for Evani.app approval" : st === "refused" ? "was refused by Evani.app" : st;
    return '<div class="small cmstate" data-cm-server>Earlier on Evani.app: ' + (mine ? "round " + mine.round : "a version") + " " + esc(words) + " (" + esc(rsDay(sub.created || sub.at)) + ")" + (sub.reason ? ": " + esc(String(sub.reason).replace(RS_OWNER_RE, "").replace(/^[:\s]+/, "")) : "") + ".</div>";
  });
  return h.replace(/Versions on Evani\.app \(0\)/, "Versions on Evani.app: none published yet");
};
// Sends whose column is gone and that can't be sent as they are: a new round is needed (read "commons_status", the tree's menu).
function rsNewRounds() {
  return Object.keys(CM.sent || {}).map(x => CM.sent[x]).filter(e => e && e.item && e.state !== "skip" && !(colById(e.col) && itemKeyOf(colById(e.col)) === e.item))
    .filter(e => { const v = typeof ssStateOf === "function" ? ssStateOf(e) : null; return v && /^(failed|refused|withdrawn)$/.test(v.state) && !rsRefusal(e); })
    .map(e => ({ item: e.item, column: e.col, round: e.round, score: e.score, state: "new-round", why: "column #" + e.col + " is no longer on the board, so round " + e.round + " can't be re-scored by its own reviewer; a new round of " + e.item + " (Tree, right-click, Work on this) is needed to send it" }));
}
if (typeof ssRead === "function") {
  const rsRead0 = ssRead;
  ssRead = function () {
    const out = rsRead0();
    try { (out.columns || []).forEach(c => { const k = colById(c.column), s = k ? rsState(k) : null; if (s) c.round_state = { state: s.state, round: s.round, words: s.text, next: s.next }; }); out.needs_new_round = rsNewRounds(); } catch (e) { /* the read stands */ }
    return out;
  };
}
if (typeof xtMenuOpen === "function") {
  const rsMenu0 = xtMenuOpen;
  xtMenuOpen = function (key, x, y) {
    rsMenu0(key, x, y);
    try {
      const it = xtFind(key), m = document.getElementById("xtMenu"), n = m && m.querySelector(".xtmn"); if (!it || !n || !it.t) return;
      const ik = itemKeyOf({ t: it.t, c: it.c, n: it.n, style: XT.style }), L = rsNewRounds().filter(z => z.item === ik);
      if (L.length) n.textContent += " Evani.commons: " + L.length + " older round" + (L.length > 1 ? "s" : "") + " of this item can't be sent (their columns are gone): a new round is needed.";
    } catch (e) { /* the menu stands */ }
  };
}
