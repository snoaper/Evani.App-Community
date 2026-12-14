"use strict";
/* Evani.commons v1.3.3: the unattended run (shares one scope with as1.js-as4.js and stops.js).
   Chris, 2026-11-06: "I shouldn't have to click go ... If things fail, the orchestrator should get it going again ... I need to be able to go
   away and come back and know that it does the amount of rounds that I've asked for."
   1. One Go is the owner's consent for the whole run: every live column runs to Max rounds (one round = one finished author-and-review cycle)
      or its goal, with no further click. Go arms the run (LOOP.auto, in storage) and it stays armed until every column is finished or stopped.
   2. Nothing mid-run asks for a click. A start or wake that Evani.App refuses because its run ended (needs a click) or because its "allow
      more" card is open (over budget) PAUSES the run (LOOP.pause): the tab tries again every AUTO_PAUSE_EVERY. Only a run Evani.App really
      ended shows ONE banner with ONE Go (an agent's resume_run action reopens it too). Over budget with the owner's own No on Evani.App's
      card stops the live columns: his No is respected.
   3. A failing author or reviewer is tried again by the tab: AUTO_TRIES tries in all, spaced by AUTO_BACKOFF, each logged. An answer or a
      result saying the model or account is unavailable moves that role, in that column, to the next model in its chain (authors: the
      column's model on Evani.App's pick of Claude account, then Opus 5.5 high; reviewers: the picked model, then Opus 5.5 xhigh, then Opus
      5.5 high). After the last try only that column stops, with its reason; the others carry on. Progress (a round or a review posted)
      starts the count again.
   4. The summary at the top (#runSum): one line per column (rounds done of Max, latest score, failures and retries, a stop reason) and the
      latest events. Everything comes from storage, so it reads the same after a reload. */
const AUTO_TRIES = 3;
let AUTO_BACKOFF = [60 * 1000, 5 * 60 * 1000]; // the wait before the 2nd and the 3rd try
let AUTO_SWITCH_WAIT = 20 * 1000; // a move to another model is tried sooner
let AUTO_PAUSE_EVERY = 5 * 60 * 1000; // a paused run is tried again this often
let AUTO_STUCK_WAIT = 2 * 60 * 1000; // after Evani.App's 10 busy answers, the column tries again by itself after this
const AUTO_LOG_MAX = 200;
const UNAVAIL_RE = /model[^\n]{0,60}?(unavailable|not available|isn.t available|not found|does ?n.t exist|not supported|overloaded|not allowed)|no such model|unknown model|usage limit|rate.?limit|quota|out of credits?|insufficient (credit|balance|quota|funds)|not signed in|signed out|sign in again|log ?in again|unauthori[sz]ed|forbidden|invalid (api )?key|\b40[13]\b|\b429\b|account[^\n]{0,40}?(unavailable|not available|disabled|suspended|error|limit)/i;
const FALLBACK_WORKERS = ["opus-xhigh", "opus-high"];

const autoOn = () => !!(LOOP && LOOP.auto && LOOP.auto.on);
const secsTxt = ms => ms >= 90000 ? Math.round(ms / 60000) + " min" : Math.max(1, Math.round(ms / 1000)) + " s";
function alog(col, role, text) {
  const l = LOOP.alog || (LOOP.alog = []);
  l.unshift({ at: Date.now(), col: col || 0, role: role || "", text: clip(text, 260) });
  if (l.length > AUTO_LOG_MAX) l.length = AUTO_LOG_MAX;
}
function stat(id) { const s = LOOP.stats || (LOOP.stats = {}); return s[id] || (s[id] = { fails: 0, retries: 0, switches: 0, stop: null }); }
const pickKey = (role, k) => role + ":" + itemKey(k);

/* ---- the run ---- */
function autoArm(by) {
  const was = autoOn();
  LOOP.auto = { on: true, at: was ? LOOP.auto.at : Date.now(), by: by || "owner", maxR: maxR() };
  LOOP.beat = Date.now(); LOOP.gap = null;
  const paused = !!LOOP.pause; LOOP.pause = null;
  alog(0, "", was ? (paused ? "The run is open again (" + (by === "agent" ? "an agent's resume_run" : "your Go") + "): every column carries on." : "Go again: the run carries on.")
    : "Run started by " + (by === "agent" ? "an agent's resume_run" : "your Go") + ": each column makes up to " + maxR() + " more round" + (maxR() === 1 ? "" : "s") + " on top of the rounds it has finished, or stops at its goal, with no more clicks.");
  saveLoop(); paintBanner();
}
function autoDisarm(why) {
  if (!autoOn()) return;
  LOOP.auto.on = false; LOOP.auto.ended = Date.now(); LOOP.pause = null;
  alog(0, "", why);
  saveLoop(); paintBanner();
}
// A start or a wake went through: a paused run runs again.
function autoProgress() {
  if (!LOOP.pause) return;
  LOOP.pause = null; alog(0, "", "Evani.App took the next start: the run is going again.");
  saveLoop(); paintBanner();
}
function autoPause(code, msg, data) {
  if (LOOP.pause && LOOP.pause.code === code) { if (data) { LOOP.pause.data = data; saveLoop(); } return; }
  LOOP.pause = { code, at: Date.now(), next: Date.now() + AUTO_PAUSE_EVERY, why: clip(msg, 200), tries: 0 };
  if (data) LOOP.pause.data = data; // Evani.App 9374b332+: which limit
  alog(0, "", code === "budget" ? "Paused: Evani.App says the run's allowance is used up and asks you on its card. The tab tries again every " + secsTxt(AUTO_PAUSE_EVERY) + "."
    : "Paused: Evani.App ended the run (" + clip(msg, 140) + "). One Go continues every column; the tab also tries again every " + secsTxt(AUTO_PAUSE_EVERY) + ".");
  saveLoop(); paintBanner();
}
// The owner's own No on Evani.App's "allow more" card (Evani.App says "declined"): respected, the live columns stop.
async function autoDeclined(msg) {
  if (!autoOn()) return;
  autoDisarm("You said No on Evani.App's card to allow more (" + clip(msg, 140) + "). The live columns stop; Go starts them again.");
  for (const k of S.cols.filter(x => loopCol(x) && (x.st === "running" || x.st === "queued"))) await stopColumn(k, "budget");
}
function whoIs(L) {
  for (const id of Object.keys(LOOP.cols)) if (LOOP.cols[id] === L) return { k: colById(+id), role: "author" };
  for (const id of Object.keys(LOOP.revs)) if (LOOP.revs[id] === L) return { k: colById(+id), role: "reviewer" };
  return null;
}
/* onCallError's unattended half (as2.js): null = the old handling goes on (busy is tried again by the tab as before). */
function autoCallError(L, e, pending) {
  const c = e && e.code, msg = clip((e && e.message) || e || "unknown error", 300);
  if (runReplacedErr(e)) return null; // 9374b332+: another Go replaced the run while the card was open: tried again at once (onCallError)
  if (c === RPC_CLICK || c === RPC_NOT_ALLOWED) { L.block = "pause"; L.pending = pending; L.why = ""; autoPause(c === RPC_CLICK || runEndedErr(e) ? "click" : "allow", msg); return "pause"; } // "the run ended" (9374b332+): one Go reopens it
  if (c === RPC_BUDGET) {
    const d = limitData(e) || {};
    if (d.reason === "declined") { L.block = null; L.pending = pending; autoDeclined(msg); return "declined"; }
    L.block = "pause"; L.pending = pending; L.why = ""; autoPause("budget", msg, d.reason ? d : null); return "pause";
  }
  if (c === RPC_BUSY) return null;
  const w = whoIs(L);
  if (!w || !w.k) return null;
  L.pending = pending; L.attn = "";
  autoFail(w.k, w.role, msg);
  return "error";
}

/* ---- which model each role runs on ---- */
const workerOk = w => AGENTS.includes(w);
function authorBase(k) { // v1.5.36: an OpenAI pick starts on its own account, model and effort (models.js specOf); a Claude pick on its roster name and the worker account
  const r = authorResolve(k), sp = r.entry && r.entry.kind === "openai" ? MODELS.specOf(r.entry) : null;
  return sp ? { worker: "", account: sp.account, model: sp.model, effort: sp.effort || "", label: r.entry.label } : { worker: r.value, account: S.settings.wAcc || "" };
}
function authorChain(k) {
  const base = authorBase(k), out = [base];
  if (base.account && !base.model) out.push({ worker: base.worker, account: "" }); // Evani.App's pick in the Claude bundle (it moves work off an account at its limit)
  FALLBACK_WORKERS.forEach(w => { if (workerOk(w) && !out.some(x => x.worker === w && !x.account)) out.push({ worker: w, account: "" }); });
  return out.filter((x, i) => i === 0 || !(x.worker === base.worker && x.account === base.account));
}
function reviewerChain(k) {
  const base = Object.assign({}, revSpec()), out = [base];
  FALLBACK_WORKERS.forEach(w => { if (workerOk(w) && !(base.worker === w && !base.account)) out.push({ worker: w, account: "" }); });
  return out;
}
function pickOf(role, k) {
  const ch = role === "author" ? authorChain(k) : reviewerChain(k);
  const i = Math.max(0, Math.min(+((LOOP.pick || {})[pickKey(role, k)]) || 0, ch.length - 1));
  return { i, spec: ch[i], chain: ch };
}
function authorSpec(k) { const s = pickOf("author", k).spec, o = s.model ? { model: s.model } : { worker: s.worker }; if (s.model && s.effort) o.effort = s.effort; if (s.account) o.account = s.account; return o; }
function reviewerSpec(k) { const s = Object.assign({}, pickOf("reviewer", k).spec); if (!s.account) delete s.account; return s; }
const specLabel = s => s.label ? s.label + " on " + s.account : s.model ? s.model + (s.effort ? " " + s.effort : "") + " on " + (s.account || "Evani.App's pick")
  : workerLabel(s.worker) + " on " + (s.account || "Evani.App's pick of Claude account");

/* ---- failures and tries ---- */
const sigOf = (role, k) => role === "author" ? k.rounds.length + ":" + k.rounds.filter(r => r.steps != null).length : String(k.rounds.filter(r => r.score != null).length);
function retryOf(role, k) { const R = LOOP.retry || (LOOP.retry = {}), key = pickKey(role, k); return R[key] || (R[key] = { tries: 0, sig: null, next: 0, why: "" }); }
function autoFail(k, role, why) {
  if (!k) return null;
  LOOP.pick = LOOP.pick || {};
  const F = retryOf(role, k), sig = sigOf(role, k), st = stat(k.id), text = clip(String(why || "it failed").replace(/\s+/g, " "), 200);
  if (F.sig !== sig) { F.tries = 0; F.sig = sig; F.onModel = 0; } // progress since the last failure: a fresh count
  if (role === "reviewer" && typeof revFail === "function") return revFail(k, F, text, why); // v1.5.20: 2 retries per model, then the next trusted model (robust.js)
  F.tries++; st.fails++;
  alog(k.id, role, "The " + role + " failed (" + F.tries + " of " + AUTO_TRIES + " tries): " + text);
  if (F.tries >= AUTO_TRIES) { F.next = 0; F.stopped = true; F.why = text; autoStopCol(k, role, text); return "stopped"; }
  let wait = AUTO_BACKOFF[Math.min(F.tries - 1, AUTO_BACKOFF.length - 1)];
  // v1.5.2: a reviewer that fails twice on the same round moves to the next model in its chain (Claude Opus) for its last try, whatever the reason
  if (UNAVAIL_RE.test(String(why || "")) || (role === "reviewer" && F.tries >= 2)) {
    const p = pickOf(role, k);
    if (p.i + 1 < p.chain.length) {
      LOOP.pick[pickKey(role, k)] = p.i + 1; st.switches++; st.model = st.model || {}; st.model[role] = specLabel(p.chain[p.i + 1]); wait = AUTO_SWITCH_WAIT;
      alog(k.id, role, (UNAVAIL_RE.test(String(why || "")) ? "Model or account unavailable" : "Failed twice on this round") + ": the " + role + " moves from " + specLabel(p.spec) + " to " + specLabel(p.chain[p.i + 1]) + ".");
    }
  }
  F.next = Date.now() + wait; F.why = text; F.stopped = false;
  alog(k.id, role, "The tab tries the " + role + " again in " + secsTxt(wait) + " (try " + (F.tries + 1) + " of " + AUTO_TRIES + ").");
  saveLoop(); paintSum();
  return "retry";
}
async function autoStopCol(k, role, text, whyAll) {
  const st = stat(k.id);
  st.stop = { at: Date.now(), role, why: whyAll || "the " + role + " failed " + AUTO_TRIES + " times (last: " + clip(text, 160) + ")" };
  alog(k.id, role, "Column " + k.id + " stopped: " + st.stop.why + ". The other columns carry on.");
  await stopColumn(k, "failed");
  const X = role === "author" ? lcIf(k) : revIf(k); if (X) { X.note = whyAll ? "Stopped with the column: " + whyAll : "Stopped with the column after " + AUTO_TRIES + " failed tries"; await saveLoop(); }
  paintSum(); paintRev();
}
// The owner's Go or Run again on a column: a fresh count for it.
function autoResetCol(k) {
  const st = stat(k.id); st.stop = null;
  ["author", "reviewer"].forEach(role => { const R = LOOP.retry || {}, key = pickKey(role, k); if (R[key]) R[key] = { tries: 0, sig: null, next: 0, why: "" }; });
}
// A turn that ended without its post (or failed): counted once per turn.
function autoTurnEnded(k, role, X, why) {
  if (X.autoTurn === X.handled) return false;
  X.autoTurn = X.handled;
  autoFail(k, role, why);
  return true;
}
const retryText = k => resumeText(k).replace("the owner pressed Go again", "your last turn ended without posting (or failed), so Evani.commons is trying again by itself");
async function autoWake(k, L) {
  if (!authorSlotFree(undefined, k)) { L.slot = "wake"; L.note = slotNote(); return; }
  L.pendingKind = "retry";
  await sendTo(L, "col:" + k.id, retryText(k), () => { L.slot = ""; L.note = "Woke the column's author again (the tab's own retry)"; });
  markAuthor(k, L);
}
// Replaces a role's helper (a model switch): the old one is stopped and the next one carries on its thread when Evani.App can.
async function replaceHelper(k, role) {
  if (typeof allHeld === "function" && allHeld()) return; // v1.5.125: Hold all: the working helper is never stopped for a replacement that couldn't start
  const X = role === "author" ? lc(k) : revOf(k), old = X.id, gk = (role === "author" ? "author" : "reviewer") + ":" + itemKey(k);
  alog(k.id, role, "Starting the " + role + " on " + specLabel(pickOf(role, k).spec) + " (same column, same rounds).");
  if (role === "author") starts.add(k.id);
  try {
    if (old) { try { await EV().agents.stop(old); } catch (e) { /* already gone */ } }
    LOOP.gen[gk] = (+LOOP.gen[gk] || 0) + 1;
    if (role === "author") { const keep = X.notesSent; resetLC(X); X.notesSent = keep; } else Object.assign(X, freshRev());
    X.contFrom = old || null;
    await saveLoop();
  } finally { if (role === "author") starts.delete(k.id); }
  return role === "author" ? startWorker(k) : pumpReviewer(k);
}
async function autoRetry(k, role) {
  if (typeof allHeld === "function" && allHeld()) return; // v1.5.125: Hold all
  const want = pickOf(role, k).i;
  if (role === "author") {
    const L = lc(k); L.block = null; L.why = ""; L.attn = ""; L.busy = false; busyOk(L);
    if (k.st !== "running") return; // its round is with the reviewer (or the column stopped): nothing to try again
    if (L.id && liveSt(L.state) && (+L.pick || 0) !== want) return replaceHelper(k, "author");
    if (!workerLive(L) || L.pending === "start" || L.pending === "resume" || L.pending === "ref") { const p = L.pending; L.pending = null; return p === "ref" ? makeRefThenStart(k) : startWorker(k); }
    if (busySt(L.state)) return; // it is working again
    if (feedbackDue(k, L)) { L.fbDue = Date.now(); L.hold = false; return sendFeedback(k); }
    return autoWake(k, L);
  }
  const R = revOf(k); R.block = null; R.why = ""; R.attn = ""; R.busy = false; busyOk(R); R.nudged = null; R.fails = 0;
  if (k.st !== "queued") { R.on = null; return; }
  if (R.id && liveSt(R.state) && (+R.pick || 0) !== want) return replaceHelper(k, "reviewer");
  if (R.id && busySt(R.state)) return;
  R.on = null; // the review request goes again: to the column's reviewer, or a fresh one starts
  await saveLoop();
  return pumpReviewer(k);
}
// Clears the pause on every column and carries on (a Go, an agent's resume_run, or the pause clock).
async function autoResumeAll() {
  if (typeof allHeld === "function" && allHeld()) return; // v1.5.125: Hold all: resume_run, a Go and the pause clock carry on nothing while it is on
  for (const k of S.cols.slice()) {
    if (!loopCol(k)) continue;
    const L = lcIf(k), R = revIf(k);
    if (R && (R.block === "pause" || R.block === "click")) { R.block = null; R.why = ""; R.attn = ""; }
    if (L && (L.block === "pause" || L.block === "click")) { L.block = null; L.why = ""; if (k.st === "running" || k.st === "queued") await continueCol(k); }
  }
  await saveLoop();
  S.cols.forEach(paint); paintRev(); // v1.3.4: no stale "waiting for Go" on a column that now queues for a place
  await reconcile(true);
  S.cols.forEach(paint); paintRev();
}
// Evani.App's run is gone: the next Go (the banner's, or Go all) opens a fresh one. The tab has no way to open it without a click.
// Any live column or reviewer held for a click (Evani.App answered "needs a click"): the banner offers the one Go.
const needsGoNow = () => S.cols.some(k => { const L = lcIf(k), R = revIf(k); return loopCol(k) && ((L && L.block === "click") || (R && R.block === "click")); });
function autoNeedsGo() { return autoOn() && !!LOOP.pause && (LOOP.pause.code === "click" || LOOP.pause.code === "allow"); }

/* ---- the clock (every tick of the visible tab's clock, also while it rests) ---- */
let autoBusy = false, autoAt = 0; // autoAt: when the running step began (v1.4.0: supTick lets a stuck one go)
const slotWaiting = () => S.cols.some(k => { const L = lcIf(k), R = revIf(k); return loopCol(k) && ((L && L.slot) || (R && R.slot)); });
async function autoTick() {
  if (!VIEW || !agentsOn() || !autoOn() || autoBusy) return;
  if (typeof allHeld === "function" && allHeld()) return; // v1.5.125: Hold all: no try is run, counted or moved on
  autoBusy = true; const myStep = autoAt = Date.now();
  try {
    const now = Date.now();
    if (autoBeat(now)) await saveLoop(); // alive (a later gap is noticed: autoGapCheck)
    if (LOOP.pause && now >= (+LOOP.pause.next || 0)) { // 1. a paused run: try again now and then
      LOOP.pause.next = now + AUTO_PAUSE_EVERY; LOOP.pause.tries = (+LOOP.pause.tries || 0) + 1;
      await saveLoop(); await autoResumeAll(); return;
    }
    for (const k of S.cols.slice()) { // 2. tries that are due
      if (!loopCol(k) || !(k.st === "running" || k.st === "queued")) continue;
      for (const role of ["reviewer", "author"]) {
        const F = LOOP.retry && LOOP.retry[pickKey(role, k)];
        if (!F || !F.next || F.stopped || now < F.next) continue;
        F.next = 0; stat(k.id).retries++;
        alog(k.id, role, role === "reviewer" && typeof revTriesText === "function" ? revTriesText(k, F) : "Trying the " + role + " again (try " + (F.tries + 1) + " of " + AUTO_TRIES + ") on " + specLabel(pickOf(role, k).spec) + ".");
        await saveLoop();
        await autoRetry(k, role);
        await saveLoop(); paint(k); paintRev();
      }
    }
    let unstuck = false;
    for (const k of S.cols) { // 3. Evani.App stayed busy ten times: the column tries again by itself after a while
      [lcIf(k), revIf(k)].forEach(X => { if (!X || !X.stuck) return; if (!X.stuckAt) X.stuckAt = now; else if (now - X.stuckAt >= AUTO_STUCK_WAIT) { X.stuck = false; X.stuckAt = 0; X.busy = false; busyOk(X); unstuck = true; alog(k.id, X === revIf(k) ? "reviewer" : "author", "Evani.App was busy for a long time: trying again."); } });
    }
    if (unstuck) { await saveLoop(); await reconcile(true); return; }
    if (slotWaiting()) { await refreshSlots(); if (slotFree()) await reconcile(false); } // 4. a free place and work waiting for one: it goes now
  } finally { if (autoAt === myStep) { autoBusy = false; autoAt = 0; } }
}
// An agent's resume_run action (the hidden copy) left a note in storage: the visible tab carries on.
async function autoCheckResume() {
  let r = null; try { r = await EV().storage.get("autoResume"); } catch (e) { r = null; }
  if (!r || !(+r.at > (+LOOP.resumeSeen || 0))) return;
  LOOP.resumeSeen = +r.at;
  if (r.opened && (r.reused || (Array.isArray(r.leftOut) && r.leftOut.length))) alog(0, "", "An agent reopened the run" + (r.reused ? " on the accounts of your last Go" : "") + (Array.isArray(r.leftOut) && r.leftOut.length ? "; not covered: " + r.leftOut.join(", ") + " (a helper there asks you on Evani.App's card)" : "") + ".");
  if (r.opened || r.open) { autoArm("agent"); await autoResumeAll(); }
}
/* v1.3.3: while the run is on, the tab notes in storage that it is alive (once a minute). Opened again after a long silence, it says how long
   nothing ran: the tab was hidden in this project's tab bar (Evani.App keeps no copy of a hidden tab) or Evani.App was closed. Evani.App
   5588c4f2+ keeps a background copy while the owner is on another project, so a project switch leaves no gap. */
const AUTO_BEAT_EVERY = 60 * 1000, AUTO_GAP_MIN = 3 * 60 * 1000;
function autoBeat(now) {
  if (!autoOn() || now - (+LOOP.beat || 0) < AUTO_BEAT_EVERY) return false;
  LOOP.beat = now; return true;
}
function autoGapCheck(env) {
  const now = Date.now(), last = +LOOP.beat || 0;
  if (env && env.background === true) { // Evani.App 5588c4f2+: its background copy (the page isn't open in this project)
    const t = "Evani.App runs the tab in the background (its page isn't open here): every column carries on.";
    if (autoOn() && !((LOOP.alog || [])[0] && LOOP.alog[0].text === t)) alog(0, "", t);
  }
  if (!autoOn() || !last || now - last < AUTO_GAP_MIN) { if (autoOn()) LOOP.beat = now; return; }
  LOOP.gap = { from: last, to: now };
  alog(0, "", "Nothing ran from " + whenText(last) + " to " + whenText(now) + ": the tab was closed (hidden in this project's tab bar, or Evani.App was closed). It carries on now.");
  LOOP.beat = now;
}

/* ---- the summary at the top ---- */
function sumLine(k) {
  const scored = k.rounds.filter(r => r.score != null), st = (LOOP.stats || {})[k.id] || null, L = lcIf(k), R = revIf(k);
  const parts = [(typeof roundShownOf === "function" ? roundShownOf(k) : scored.length) + " of " + (typeof capShownOf === "function" ? capShownOf(k) : maxR()) + " rounds"]; // v1.5.122: the run's own cap (finished rounds + Max rounds at its start)
  parts.push(k.lastScore == null ? "no score yet" : "latest " + EvaniScore100.stars(k.lastScore));
  parts.push("goal " + goalTxt(k));
  parts.push(st && st.fails ? st.fails + " failure" + (st.fails === 1 ? "" : "s") + ", " + st.retries + " retr" + (st.retries === 1 ? "y" : "ies") + " used" : "no failures");
  if (st && st.takeovers) parts.push(st.takeovers + " takeover" + (st.takeovers === 1 ? "" : "s")); // v1.4.0 (sup.js)
  if (st && st.model) Object.keys(st.model).forEach(role => parts.push(role + " now on " + st.model[role]));
  { const pt = typeof plateauText === "function" && !k.final ? plateauText(k) : ""; if (pt) parts.push(pt.replace(/, change approach on: .*$/, "")); } // v1.5.20
  const sc = colState(k, st, L, R), state = sc.state, cls = sc.cls;
  return '<div class="ln ' + cls + '"><span class="tag">Column ' + k.id + "</span><b>" + esc(k.n) + "</b> · " + esc(styleName(k.style)) + '<span class="sep">—</span>' + esc(parts.join(" · ")) + (state ? '<span class="sep">·</span><span class="st">' + esc(state) + "</span>" : "") + "</div>";
}
/* v1.5.122 (the owner, 2026-11-22: "See i did not stop anything"): "stopped by Chris after this round" showed on every stopped column that
   carried a reason (a Run again whose start a hold turned away, a tree run's stop, another PC holding the block), and "stopped by you" on one
   the tab stopped. Now "stopped by Chris after this round" means his Stop all after this round switch stopped it (FIN_WHY), "stopped by you"
   his own Stop (k.stopBy, as2.js stopColumn), and any other stop says the tab's own reason. */
function stopWords(k) {
  if (typeof FIN_WHY === "string" && k.stopWhy === FIN_WHY) return "stopped by Chris after this round";
  if (k.stopBy === "owner") return "stopped by you";
  const why = String(k.stopWhy || "").replace(/^stopped:?\s*/i, "").replace(/[.\s]+$/, "");
  return why ? "stopped: " + why : "stopped";
}
/* v1.5.22: a column's state text and colour: the one source for its row and for the collapsed summary's counts. */
function colState(k, st, L, R) {
  let state = "", cls = "";
  if (k.final === "ok") { state = "goal reached"; cls = "ok"; }
  else if (k.final === "max") { state = "done: max rounds"; cls = "ok"; }
  else if (k.final === "failed") { state = "stopped: " + (st && st.stop ? st.stop.why : "it failed " + AUTO_TRIES + " times"); cls = "bad"; }
  else if (k.final === "stopped" && k.stopKind === "plateau") { state = "stopped: " + k.stopWhy; cls = "warn"; } // v1.5.20
  else if (k.final === "stopped") { state = stopWords(k); cls = "warn"; } // v1.5.6; v1.5.122: only his own Stop or switch says so
  else if (k.final === "budget") { state = "stopped: " + stopShort(); cls = "bad"; }
  else if (k.st === "queued") state = "round " + cur(k).n + " with its reviewer";
  else if (k.st === "running") {
    const F = (LOOP.retry || {})[pickKey("author", k)], G = (LOOP.retry || {})[pickKey("reviewer", k)];
    const due = [F, G].filter(x => x && x.next && !x.stopped).sort((a, b) => a.next - b.next)[0];
    state = due ? "retry in " + secsTxt(Math.max(0, due.next - Date.now())) : L && L.slot ? "waiting for a free place" : "round " + (cur(k) ? cur(k).n : 1) + " being made";
  } else if (k.st === "idle") state = "not started";
  if (R && R.slot && k.st === "queued") state += " (waiting for a free place)";
  return { state, cls };
}
// The state group a column counts in (from colState's text, so the counts always match the rows).
function sumGroup(state) {
  if (/waiting for a free place/.test(state)) return "waiting for a place";
  if (/being made|with its reviewer/.test(state)) return "being made";
  if (/^retry in/.test(state)) return "retrying";
  if (/^done: max rounds/.test(state)) return "done (max rounds)";
  if (/^goal reached/.test(state)) return "reached the goal";
  if (/^stopped by (you|Chris)/.test(state)) return "stopped by you";
  if (/^stopped/.test(state)) return "stopped";
  return "not started";
}
const SUM_ORDER = ["being made", "retrying", "waiting for a place", "reached the goal", "done (max rounds)", "stopped by you", "stopped", "not started"];
// The collapsed summary's lines 2 and 3 (plain text, escaped by the caller), from the same column states the rows use.
function sumDigest(cols) {
  const n = {}, making = [];
  cols.forEach(k => {
    const st = (LOOP.stats || {})[k.id] || null, s = colState(k, st, lcIf(k), revIf(k)).state, g = sumGroup(s);
    n[g] = (n[g] || 0) + 1;
    if (g === "being made") making.push(k.n + " (round " + (cur(k) ? cur(k).n : 1) + ")");
  });
  return { counts: SUM_ORDER.filter(g => n[g]).map(g => n[g] + " " + g).join(" · "), making: making.length ? "Being made: " + making.join(", ") : "Being made: nothing right now" };
}
const sumOpen = () => !!(S && S.settings && S.settings.sumOpen);
function sumToggle() {
  S.settings.sumOpen = !sumOpen(); paintSum();
  if (typeof syncState === "function") syncState().then(save).catch(() => {}); // tab-local UI setting, saved like the header controls
}
function paintSum() {
  if (!VIEW) return;
  const el = $("#runSum"); if (!el) return;
  if (REST) { REST_DIRTY = true; return; }
  const A = LOOP && LOOP.auto, cols = S.cols.filter(k => k.mode === "live" && (k.st !== "idle" || k.rounds.length));
  if (!agentsOn() || !A || !cols.length) { el.hidden = true; return; }
  el.hidden = false;
  const p = LOOP.pause;
  const head = A.on ? (p ? (autoNeedsGo() ? "Unattended run · paused: Evani.App ended the run. One Go (below) continues every column." : "Unattended run · paused: waiting for Evani.App (" + esc(clip(p.why, 120)) + "). Tries again by itself.")
    : cardOpen() ? "Unattended run · waiting for your answer on Evani.App's card to allow more; the helpers start the moment you say Yes"
    : "Unattended run · on since " + esc(whenText(A.at)) + " · each column adds up to " + maxR() + " round" + (maxR() === 1 ? "" : "s") + " to what it has done, or stops at " + EvaniScore100.stars(hdrGoal()) + (S.cols.some(k => ownGoal(k) != null) ? " (some columns have their own goal)" : "") + " · no clicks needed")
    : "Unattended run · finished " + (A.ended ? esc(whenText(A.ended)) : "");
  const log = (LOOP.alog || []).slice(0, 8).map(e => '<li><span class="small">' + esc(whenText(e.at)) + "</span> " + (e.col ? '<span class="tag">Column ' + e.col + "</span> " : "") + esc(e.text) + "</li>").join("");
  const gp = A.on && LOOP.gap && Date.now() - (+LOOP.gap.to || 0) < 6 * 3600 * 1000 ? LOOP.gap : null; // a recent stretch when the tab was closed
  const gapLn = gp ? '<div class="ln warn"><span class="st">Nothing ran from ' + esc(whenText(gp.from)) + " to " + esc(whenText(gp.to)) + ": the tab was closed (hidden in this project's tab bar, or Evani.App was closed). Keep the tab in the tab bar while a run is on.</span></div>" : "";
  const open = sumOpen(), tg = '<button type="button" class="rstog" id="sumTog" aria-expanded="' + open + '"><span class="arr">' + (open ? "▾" : "▸") + "</span> " + (open ? "Show less" : "Show all") + "</button>";
  if (!el._tog) { el._tog = true; el.addEventListener("click", e => { if (e.target.closest && e.target.closest("#sumTog")) sumToggle(); }); }
  if (open) { morph(el, '<div class="rsh rsrow">' + '<span class="rst">' + head + "</span>" + tg + "</div>" + gapLn + cols.map(sumLine).join("") + (log ? '<details class="rslog"><summary>What happened (latest first)</summary><ul>' + log + "</ul></details>" : "")); return; }
  const d = sumDigest(cols);
  morph(el, '<div class="rsh rsrow c"><span class="rst" title="' + esc(head.replace(/<[^>]*>/g, "")) + '">' + head + "</span>" + tg + "</div>" + '<div class="rs1" id="sumCounts" title="' + esc(d.counts) + '">' + esc(d.counts + (gp ? " · ⚠ nothing ran from " + whenText(gp.from) + " to " + whenText(gp.to) : "")) + "</div>" + '<div class="rs1" id="sumMaking" title="' + esc(d.making) + '">' + esc(d.making) + "</div>");
}
// A role in this column failed and waits for its next try: nothing else may start or wake it before then.
function autoWaiting(k, role) {
  if (!autoOn()) return false;
  const F = (LOOP.retry || {})[pickKey(role, k)];
  return !!(F && !F.stopped && F.next && Date.now() < F.next);
}
// The column's own lines while a role waits for its next try.
function autoLines(k) {
  if (!autoOn()) return "";
  let h = "";
  ["author", "reviewer"].forEach(role => {
    const F = (LOOP.retry || {})[pickKey(role, k)];
    if (F && !F.stopped && F.next) h += '<div class="step warn">↻ <span>The ' + role + " failed (" + (role === "reviewer" && typeof REV_RETRIES === "number" ? (+F.onModel || 0) + " of " + (REV_RETRIES + 1) + " tries on this model" : F.tries + " of " + AUTO_TRIES + " tries") + "): " + esc(F.why) + ". The tab tries again in " + secsTxt(Math.max(0, F.next - Date.now())) + " on " + esc(specLabel(pickOf(role, k).spec)) + ".</span></div>";
  });
  return h;
}
/* resume_run (an agent's action, the hidden copy): the orchestrator's way to get a run going again after Evani.App ended it (a tab update or a
   restart). It opens the run only when none is open (an open run, the owner's, is never replaced), then leaves a note in storage; the visible
   tab sees it ("changed") and carries on every column. */
async function resumeRunAction() {
  const E = window.evani;
  let open = false, opened = false, why = "";
  try { const ab = await E.abilities(); open = !!(ab && ab.run && ab.run.open); } catch (e) { open = false; }
  let reused = false, leftOut = [];
  if (!open) {
    if (!(E.run && typeof E.run.start === "function")) why = "this Evani.App has no tab run";
    else {
      try {
        const r = await E.run.start({}); opened = true;
        // Evani.App 5588c4f2+: an agent's Go reuses exactly the accounts of the owner's last Go (reused: true); any it couldn't are in leftOut
        reused = !!(r && r.reused); leftOut = r && Array.isArray(r.leftOut) ? r.leftOut.map(x => clip(x, 60)).slice(0, 8) : [];
      } catch (e) { why = clip((e && e.message) || e, 200); }
    }
  }
  await E.storage.set("autoResume", { at: Date.now(), open, opened, reused, leftOut });
  return { ok: open || opened, run: open ? "already open: nothing replaced" : opened ? "opened (an agent's Go" + (reused ? ", on the accounts of the owner's last Go" : "") + ")" : "not opened: " + why,
    ...(leftOut.length ? { left_out: leftOut, left_out_note: "Not covered by this run: a helper on one of these asks the owner on Evani.App's card." } : {}),
    next: open || opened ? "The Evani.commons tab carries on every column by itself (when it is loaded in this project, or in Evani.App's background copy while the run is open)." : "Evani.App needs the owner's Go in the tab." };
}
/* The pause banner's one Go: inside the owner's click it opens a fresh run, then every live column carries on where it stood. It never starts an
   idle column or restarts a finished one (that stays Go all's and each column's own job). */
function goResume(limitStops) {
  if (LOOP.pause) runAt = 0; // a paused run: this click opens a fresh one even right after an earlier Go
  const run = agentsOn() ? openRun() : null;
  if (!agentsOn()) { refreshAbilities().then(() => { if (agentsOn()) { continueRev(); autoResumeAll(); } }); return; } // v1.3.4: the loop was off (an abilities answer failed): ask again, then carry on
  continueRev();
  if (limitStops) S.cols.forEach(k => { if (loopCol(k) && k.st === "budget") { begin(k); paint(k); } }); // the stop banner's Go: columns a limit stopped carry on too
  Promise.resolve(run).then(() => autoResumeAll()).catch(() => {});
}
