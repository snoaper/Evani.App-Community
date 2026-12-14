"use strict";
/* Evani.commons 1.5.50: round reconciliation, so a column's round state heals itself (shares one scope with as1.js-as4.js and sup.js).
   Chris, 2026-11-11, column 68 (Short grass), round 3: "grass round three is waiting for a review to be sent back but i can already see it is
   completed why does it not have it that needs to be more robust". What happened (5 Whys, the task's card): the tab woke the column's author for
   round 3; Evani.App carried the thread on in a fresh worker, whose steps never reached the tab under the helper's id. The supervisor saw 10 min of
   silence, stopped the helper (that ended the working fresh worker 4 s later, round 3 half done), and its replacement waited 90 min "next in line"
   while the card said "awaiting score".
   1. The pass (healPass): on load and every HEAL_EVERY, compares the tab's record with the real state, and fixes the tab when they disagree:
      - each helper the tab counts as working is looked up (agents.status): a turn that ended without its result event reaching the tab (a lost
        completion message) is taken in now (takeResult: by turn number, so never twice); a helper Evani.App no longer knows is marked gone.
      - the saved journal (each round post and review an agent's action made) is replayed into the board: replayJournal takes in only what the
        round still lacks, so a post or a review is never recorded twice and a round never advances twice.
      - a round that waits for a place while a place is free is started now (reconcile), never left at "next in line".
   2. Stalled (the owner's default, 10 min with no progress, HEAL_STALL): the helper is flagged on its round card and in the supervisor read, and
      its place is freed for other work (workingNow skips it), without stopping it. A sign of life clears the flag.
   3. A just-woken helper that has shown no step of its own since the wake is flagged stalled, not stopped (healHold): Evani.App may be running its
      thread on in a fresh worker the tab cannot see. It is stopped and replaced only after SUP_STEP (45 min) of that, or when Evani.App says it ended.
   4. A reviewer that ended with an error (or without posting) shows that on the round card while the tab retries; its place is already free.
   The saved data gains only optional fields: X.stall { id, at, why, round }, X.wokeAt (ms) and X.carriedBy (Evani.App's fresh worker, info only).
   Older tabs ignore them; a record without them reads as before. */
const HEAL_EVERY = 60 * 1000;
let HEAL_STALL = 10 * 60 * 1000; // the owner's default stall limit (a test may shorten it)
let healLast = 0, healBusy = false, healBootDone = false;
const HEAL_LOG_MAX = 40;

const healStalled = X => !!(X && X.id && X.stall && X.stall.id === X.id && busySt(X.state));
function healRole(X) { for (const id of Object.keys(LOOP.cols || {})) if (LOOP.cols[id] === X) return { k: colById(+id), role: "author" }; for (const id of Object.keys(LOOP.revs || {})) if (LOOP.revs[id] === X) return { k: colById(+id), role: "reviewer" }; return null; }
function healNote(text) { const l = LOOP.heal || (LOOP.heal = []); l.unshift({ at: Date.now(), text: clip(text, 300) }); if (l.length > HEAL_LOG_MAX) l.length = HEAL_LOG_MAX; }
function healMark(k, role, X, why) {
  if (!X || !X.id || healStalled(X)) return false;
  const n = k && cur(k) ? cur(k).n : 0;
  X.stall = { id: X.id, at: Date.now(), why: clip(why, 200), round: n };
  const text = "Column " + (k ? k.id : "?") + (k ? " (" + k.n + ")" : "") + ": the " + role + " " + why + ". It is marked stalled and its place is freed for other work; it is not stopped.";
  if (k) alog(k.id, role, text);
  healNote(text);
  if (k && typeof supNotice === "function") supNotice(k, role, "stalled", n, 1, text);
  return true;
}
function healClear(k, role, X, why) {
  if (!X || !X.stall) return false;
  const was = healStalled(X); delete X.stall;
  if (was && k) { const t = "Column " + k.id + ": the " + role + " " + why + "; it holds its place again."; alog(k.id, role, t); healNote(t); }
  return was;
}
// The places the tab counts as taken, in plain words (shown when a round waits for one).
function healHolders() {
  const out = [];
  Object.keys(LOOP.cols || {}).forEach(id => { const L = LOOP.cols[id]; if (workerBusy(L) && !healStalled(L)) { const k = colById(+id); out.push("column " + id + "'s author" + (k && k.st !== "running" && k.st !== "queued" ? " (its column is finished)" : "")); } });
  Object.keys(LOOP.revs || {}).forEach(id => { const R = LOOP.revs[id]; if (R.id && busySt(R.state) && !healStalled(R)) out.push("column " + id + "'s reviewer"); });
  return out;
}
const healHoldersText = () => { const h = healHolders(); return h.length ? "; places held by " + h.slice(0, 4).join(", ") + (h.length > 4 ? " and " + (h.length - 4) + " more" : "") : ""; };
// A wait whose place is in fact free: the next pass starts it ("next in line" is never shown then).
function healFreeFor(k, kind) { return kind === "review" ? slotFree(undefined, k) : authorSlotFree(undefined, k); }

/* 3. Before the supervisor stops a quiet helper: one woken by the tab that has shown no step of its own since (only the wake itself) may be carried
   on by a fresh worker Evani.App doesn't report under its id yet. It is flagged stalled (its place freed) and kept, up to SUP_STEP. */
function healHold(k, role, X, a) {
  if (!X || !X.id || !+X.wokeAt) return false;
  const seen = (ACT[X.id] && ACT[X.id].at) || 0;
  if (seen > +X.wokeAt + 2000) return false; // it did take steps after the wake, then went quiet: a real stall
  if (a && +a.steps > 0 && X.wokeSteps != null && +a.steps > +X.wokeSteps) return false; // Evani.App counted new steps (then supHost saw them)
  if (Date.now() - +X.wokeAt >= SUP_STEP) return false; // 45 min with no sign at all: replaced
  healMark(k, role, X, "showed no activity of its own since it was woken (Evani.App may be running its thread on in a fresh worker the tab can't see); it is replaced only if this lasts " + supMin(SUP_STEP) + " min");
  return true;
}
// The tab woke this helper now (sendTo and the reviewer's request): what a later look compares against. r: Evani.App's answer to the wake.
function healWoken(X, r) {
  if (!X) return;
  X.wokeAt = Date.now(); X.wokeSteps = X.supSteps != null ? +X.supSteps : null;
  if (X.stall) delete X.stall;
  if (r && typeof r === "object" && typeof r.carriedBy === "string" && r.carriedBy && r.carriedBy !== X.id) X.carriedBy = r.carriedBy; // Evani.App's fresh worker (info: the tab keeps its own id)
}

/* 1. The pass. Idempotent: every change it makes is guarded by what is already recorded (turn numbers, the round's own fields, the stall's id). */
async function healPass(why) {
  if (healBusy || !VIEW || !agentsOn() || !LOOP) return { skipped: true };
  healBusy = true; healLast = Date.now();
  const done = { results: 0, gone: 0, journal: 0, stalled: 0, cleared: 0, started: 0 };
  try {
    // (the board in memory is current: agents' changes reach it through the "changed" event; never re-read here, so nothing unsaved is lost)
    // (a) the saved journal: a post or a review the board lacks (a lost save) is taken in once
    let j = null; try { j = await EV().storage.get("journal"); } catch (e) { j = null; }
    if (j && typeof replayJournal === "function") {
      const n = replayJournal(S, j);
      if (n) { done.journal = n; healNote("Took in " + n + " posted round" + (n > 1 ? "s or reviews" : " or review") + " the board had lost (from the saved journal)."); await save(); }
    }
    // (b) every helper the tab counts as working, against Evani.App's own record
    const watch = [];
    S.cols.forEach(k => { if (!loopCol(k)) return; const L = lcIf(k), R = revIf(k); if (L && L.id && busySt(L.state)) watch.push([k, "author", L]); if (R && R.id && busySt(R.state)) watch.push([k, "reviewer", R]); });
    for (const [k, role, X] of watch) {
      let a = null, unknown = false;
      try { a = await EV().agents.status(X.id); } catch (e) { a = null; unknown = !!(e && e.code === -32602); }
      if (unknown) { X.state = "gone"; done.gone++; const t = "Column " + k.id + ": Evani.App no longer knows the " + role + " the tab counted as working; its place is freed."; alog(k.id, role, t); healNote(t); continue; }
      if (!a) continue;
      if (typeof a.carriedBy === "string" && a.carriedBy && a.carriedBy !== X.id) X.carriedBy = a.carriedBy;
      const st = String(a.state || "").toLowerCase();
      if (!busySt(st) || (+a.turns || 0) > (+X.handled || 0)) { // its turn ended and the tab never heard: taken in now
        const took = takeResult(X, a); if (a.state) X.state = a.state; supSeen(X.id);
        if (took || !busySt(st)) { done.results++; const t = "Column " + k.id + ": the " + role + "'s turn had ended (" + (st || "?") + ") without its message reaching the tab; taken in now."; alog(k.id, role, t); healNote(t); }
        if (X.stall) delete X.stall;
        continue;
      }
      if (typeof supHost === "function") supHost(X, a);
      const idle = supIdle(X), lim = Math.max(HEAL_STALL, typeof supLimit === "function" ? supLimit(X) : HEAL_STALL);
      if (healStalled(X) && idle < HEAL_STALL) { if (healClear(k, role, X, "is active again")) done.cleared++; }
      else if (!healStalled(X) && idle >= lim) {
        // a running column's helper is the supervisor's (it replaces it, or holds a just-woken one); the pass flags the others (a finished column's
        // author still folding, a helper the tab holds back), so none of them keeps a place unseen
        const watched = (role === "author" && k.st === "running") || (role === "reviewer" && k.st === "queued" && X.on);
        if (!watched && healMark(k, role, X, "showed no progress for " + supMin(idle) + " min")) done.stalled++;
      }
    }
    // (c) a round waiting for a place while one is free goes now
    let waitingFree = false;
    S.cols.forEach(k => { if (!loopCol(k)) return; const L = lcIf(k), R = revIf(k);
      if (L && L.slot && !L.block && !L.busy && !starts.has(k.id) && authorSlotFree(undefined, k)) waitingFree = true;
      if (R && R.slot && !R.block && k.st === "queued" && slotFree(undefined, k)) waitingFree = true; });
    if (waitingFree) { done.started++; healNote("A round waited for a place while one was free: started now."); }
    const changed = done.results || done.gone || done.journal || done.stalled || done.cleared;
    if (changed || waitingFree) { await saveLoop(); S.cols.forEach(paint); paintRev(); await reconcile(true); }
    return done;
  } finally { healBusy = false; }
}
/* v1.5.124: the stall watchdog. The owner (2026-11-23, relayed): "Evani Commons needs to be robust when we start something when we submit
   something ... self-repairing to get the end result". A column whose round is open (its author's round, or its round waiting for review)
   with nothing running and nothing on its way for it (no working helper, no start or wake pending, no retry or usage wait, no place it
   waits for, no click it waits for) for WD_STALL (the owner's 10 minutes) is resumed from its last finished step through the usual locked
   paths: its author is attached and woken (or started when it has none) by startWorker, its round's review goes again by pumpReviewer.
   Never a second helper: both read the helper list first. At most WD_TRIES resumes per stall; after that the column says once why it
   stopped trying (its "needs a look" line, its one fix request). Any sign of work clears the count. Saved: LOOP.wd { [col]: { since, n } }. */
let WD_STALL = 10 * 60 * 1000; // a test may shorten it
const WD_TRIES = 5;
function wdIdle(k) {
  if (!loopCol(k) || k.final || !(k.st === "running" || k.st === "queued")) return false;
  if (typeof autoWaiting === "function" && (autoWaiting(k, "author") || autoWaiting(k, "reviewer"))) return false;
  const L = lcIf(k), R = revIf(k);
  const holdsL = L && (workerBusy(L) && !healStalled(L) || startPending(L) || L.busy || L.slot || L.block || L.hold || usageHeld(L) || L.queued);
  const holdsR = R && (R.id && busySt(R.state) && !healStalled(R) || startPending(R) || R.busy || R.slot || R.block || usageHeld(R));
  if (starts.has(k.id) || inflight.has("col:" + k.id) || inflight.has("rev:" + k.id)) return false;
  if (k.st === "running") return !holdsL;
  return !holdsR; // queued: the round is the reviewer's
}
async function wdPass(now) {
  // v1.5.125: Hold all: the watchdog resumes nothing and keeps no count (a hold is never a stall); lifted, it counts afresh
  if (typeof allHeld === "function" && allHeld()) { if (LOOP.wd && Object.keys(LOOP.wd).length) { LOOP.wd = {}; await saveLoop(); } return; }
  const W = LOOP.wd || (LOOP.wd = {}); let changed = false, resumed = 0;
  for (const k of S.cols.slice()) {
    const id = String(k.id), w = W[id];
    if (!wdIdle(k)) { if (w) { delete W[id]; changed = true; } continue; }
    if (!w) { W[id] = { since: now, n: 0 }; changed = true; continue; }
    if (now - +w.since < WD_STALL || w.gaveUp) continue;
    if (resumed) continue; // v1.5.125: one resume a pass (a minute apart), never a burst of starts
    const role = k.st === "running" ? "author" : "reviewer", X = role === "author" ? lc(k) : revOf(k);
    if (w.n >= WD_TRIES) {
      w.gaveUp = true; changed = true;
      X.attn = "Nothing ran for this column's " + role + " for over " + Math.round(WD_STALL / 60000) + " minutes, " + WD_TRIES + " times in a row, although the tab resumed it each time. Run again starts it.";
      alog(k.id, role, "The watchdog resumed this column " + WD_TRIES + " times and it stalled again each time: it stops trying and says why.");
      continue;
    }
    w.n++; w.since = now; changed = true; resumed++;
    const t = "Column " + k.id + ": nothing ran for its " + role + " for " + Math.round(WD_STALL / 60000) + " minutes; the watchdog resumes it from its last finished step (try " + w.n + " of " + WD_TRIES + ").";
    alog(k.id, role, t); healNote(t);
    X.attn = ""; X.block = null; if (role === "author") { X.listFails = 0; X.pending = X.pending || "start"; } else { X.nudged = null; if (!(X.id && busySt(X.state))) X.on = null; X.fails = 0; }
    await saveLoop();
    try { if (role === "author") await startWorker(k); else await pumpReviewer(k); } catch (e) { /* the next pass looks again */ }
  }
  if (changed) { await saveLoop(); S.cols.forEach(paint); paintRev(); }
}
// The clock: once after boot, then every HEAL_EVERY. Its own timer, so it needs no change to the page's clock.
function healTick() {
  if (typeof BOOTED === "undefined" || !BOOTED || !VIEW || !agentsOn()) return;
  const now = Date.now();
  if (!healBootDone) { healBootDone = true; healPass("load"); return; }
  if (now - healLast >= HEAL_EVERY) healPass("timer").then(() => wdPass(Date.now())).catch(() => {});
}
setInterval(() => { try { healTick(); } catch (e) { /* the next tick tries again */ } }, 5000);

/* What the round card says about an open round (as4.js). Only rounds without a score change: "awaiting score" is said only once work is handed in. */
function healRoundLabel(k, r, isCur) {
  if (r.score != null) return null;
  if (r.steps != null) return "awaiting score";
  if (!isCur) return "not handed in";
  const L = lcIf(k);
  if (healStalled(L)) return "stalled";
  if (L && L.slot) return "waiting to start";
  return "being made";
}
function healWorkLine(k) { // the "Work in this round" line of the open round before anything is handed in
  const L = lcIf(k);
  if (healStalled(L)) return "Stalled since " + hhmm(L.stall.at) + ": the author " + L.stall.why + ". Its place is free for other work.";
  return waitText(k);
}
function healReviewLine(k) { // the reviewer's line under a round handed in for review: an error or a stall, else ""
  const R = revIf(k); if (!R || !R.on) return "";
  if (healStalled(R)) return "Reviewer stalled since " + hhmm(R.stall.at) + ": it " + R.stall.why + ". Its place is free for other work.";
  if (String(R.state).toLowerCase() === "failed") return "The reviewer stopped with an error (" + clip(R.text || "no reason given", 120) + "). Its place is free; the tab asks for the review again.";
  if (R.id && !liveSt(R.state)) return "The reviewer is gone. Its place is free; the column's next reviewer takes the review.";
  return "";
}
// The supervisor read's extra: each stalled helper and the pass's latest notes.
function healRead() {
  const stalled = [];
  S.cols.forEach(k => { [["author", lcIf(k)], ["reviewer", revIf(k)]].forEach(([role, X]) => { if (healStalled(X)) stalled.push({ column: k.id, role, since: new Date(X.stall.at).toISOString(), why: X.stall.why }); }); });
  return { stalled, notes: (LOOP.heal || []).slice(0, 10).map(x => new Date(x.at).toISOString().slice(11, 16) + " " + x.text) };
}
