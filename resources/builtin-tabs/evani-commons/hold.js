"use strict";
/* Evani.commons 1.5.125: Hold all (shares one scope with as1.js-as4.js, heal.js, auto.js, sup.js, autopack.js, autosend.js, autogo.js,
   fixreq.js, treerun.js). The owner, 2026-11-23, relayed by Evani.Dev's orchestrator: "Can you stop all block work for the tree? We need to
   make sure that everything's running properly before we continue", then "stop everything in this project". Before this, "Stop all after
   this round" (finish.js) still let auto-send packers, the backlog, fix requests, the watchdog and retries start or wake helpers.
   One switch, in its own storage key "holdall" ({ v: 1, on, at, by, why, off_at }), so no board merge can drop it and it survives restarts
   and updates. The owner's button at the top of the tab or the agent action hold_all turns it on or off.
   While it is on:
   - nothing new starts and nothing is woken: no author, reviewer, packer, adopter, planner or reference picture; no Go, Go all, tree run,
     restart_column, trial, auto-send, backlog, catch-up or fix request; the loop (reconcile), the watchdog, the supervisor's replacements,
     busy retries and failed-try retries do nothing. The one gate is agentStart / agentSend / the reference picture (a held call throws
     HOLD_CODE, which no caller counts as a failed try); the clocks also return early so nothing piles up;
   - helpers already working are left alone (never stopped): their posts and reviews are still taken in and saved;
   - nothing changes on the columns: a column the owner stopped stays stopped, before and after the hold.
   When it is lifted: the watchdog's records start afresh (no column counts the hold as a stall), and the loop runs once, so every eligible
   column carries on from its last finished step through its usual locked path, within At once; the watchdog resumes at most one column a
   pass (heal.js wdPass). Nothing is deleted, ever. */
const HOLD_KEY = "holdall", HOLD_CODE = -32090, HOLD_FRESH = 3000;
let HOLD = null, HOLD_READ_AT = 0, HOLD_DIRTY = true, HOLD_HOOKED = false, HOLD_SEEN = null, HOLD_BUSY = false, HOLD_TICK_AT = 0;
const allHeld = () => !!(HOLD && HOLD.on === true && +HOLD.at > 0);
const holdErr = e => !!(e && e.code === HOLD_CODE);
const holdWho = () => (HOLD && HOLD.by ? HOLD.by : "Chris");
function holdLine() {
  if (!allHeld()) return "";
  return "On hold since " + (typeof hhmm === "function" ? hhmm(HOLD.at) : new Date(HOLD.at).toISOString().slice(11, 16)) + " (" + holdWho() + (HOLD.why ? ": " + HOLD.why : "") + "). Nothing new starts; helpers already working finish their turn.";
}
function holdError(what) {
  const e = new Error("Evani.commons is on hold (Hold all, " + holdWho() + "): " + (what || "this start") + " waits until the hold is lifted. Nothing was started or sent.");
  e.code = HOLD_CODE; return e;
}
async function holdLoad(force) {
  if (!HOLD_HOOKED && window.evani && typeof window.evani.on === "function") { HOLD_HOOKED = true; window.evani.on("changed", () => { HOLD_DIRTY = true; }); }
  if (!force && !HOLD_DIRTY && Date.now() - HOLD_READ_AT < HOLD_FRESH) return HOLD;
  try {
    const v = await window.evani.storage.get(HOLD_KEY);
    HOLD = v && typeof v === "object" && v.v === 1 ? v : null; HOLD_READ_AT = Date.now(); HOLD_DIRTY = false;
  } catch (e) { /* keep the last one read: a hold once seen stays until a read says otherwise */ }
  return HOLD;
}
// The gate every start and wake goes through (commons.js agentStart / agentSend, as3.js's reference picture): a fresh read, then refuse.
async function holdGate(what) { await holdLoad(false); if (allHeld()) throw holdError(what); }
// Helpers working right now (left alone by the hold): the action's answer names them.
function holdInFlight(lp) {
  const out = [], L = lp || (typeof LOOP === "object" ? LOOP : null); if (!L) return out;
  [["author", L.cols], ["reviewer", L.revs]].forEach(([role, m]) => Object.keys(m || {}).forEach(id => {
    const X = m[id], st = String((X && X.state) || "").toLowerCase();
    if (X && X.id && (st === "working" || st === "starting")) out.push({ column: +id, role, agent: String(X.id), state: st });
  }));
  return out;
}
/* Turns it on or off. Read, write, read back (as column_note does): the switch is the owner's, so a save that didn't land is said. */
async function holdSet(on, by, why) {
  const who = String(by || "Chris").trim().slice(0, 60) || "Chris", w = String(why || "").trim().slice(0, 200);
  const v = on ? { v: 1, on: true, at: Date.now(), by: who, why: w } : { v: 1, on: false, at: 0, off_at: Date.now(), by: who, why: w };
  if (!(await setTry(HOLD_KEY, v))) throw new Error("Evani.commons could not save Hold all (" + clip((SAVE_ERR && SAVE_ERR.message) || "refused", 120) + "). Try again in a moment.");
  let back = null; try { back = await window.evani.storage.get(HOLD_KEY); } catch (e) { back = null; }
  if (!back || back.on !== v.on) throw new Error("Evani.commons saved Hold all but read back something else; try again in a moment.");
  HOLD = back; HOLD_READ_AT = Date.now(); HOLD_DIRTY = false;
  return back;
}
// What the visible copy does when the switch changes (an agent's action, the button, another window).
async function holdChanged(was, now) {
  if (typeof LOOP === "object" && LOOP) LOOP.wd = {}; // the watchdog counts afresh both ways: a hold is never a stall
  if (now) { if (typeof alog === "function") alog(0, "", "Hold all: switched on by " + holdWho() + (HOLD.why ? " (" + HOLD.why + ")" : "") + ". Nothing new starts; helpers already working are left alone."); }
  else if (was) { if (typeof alog === "function") alog(0, "", "Hold all: lifted by " + holdWho() + ". Every column that was running carries on from its last finished step, within At once."); }
  if (typeof saveLoop === "function") await saveLoop();
  holdPaint();
  if (typeof S === "object" && S && S.cols && typeof paint === "function") S.cols.forEach(paint);
  if (!now && was) await holdResume();
}
/* Lifted: every column that was running or waiting for its review, with nothing working, pending or waiting on purpose for it
   (heal.js wdIdle: a stopped or finished column never is), carries on once from its last finished step through the watchdog's own
   locked path: its author attached and woken, or started when it has none (startWorker), its round's review asked again (pumpReviewer).
   One at a time, each within At once (a column without a free place waits for one, as always); then the loop runs once. A column the
   owner stopped stays stopped. Returns the columns it carried on. */
async function holdResume() {
  const done = [];
  if (!(typeof S === "object" && S && Array.isArray(S.cols)) || typeof wdIdle !== "function") return done;
  for (const k of S.cols.slice()) {
    if (allHeld()) break; // held again meanwhile: the rest wait
    if (!wdIdle(k)) continue;
    const role = k.st === "running" ? "author" : "reviewer", X = role === "author" ? lc(k) : revOf(k);
    if (role === "author") { X.listFails = 0; if (!(X.id && busySt(X.state))) X.pending = X.pending || "start"; }
    else { X.nudged = null; if (!(X.id && busySt(X.state))) X.on = null; }
    if (typeof alog === "function") alog(k.id, role, "Hold all was lifted: the column carries on from its last finished step.");
    try { if (role === "author") await startWorker(k); else await pumpReviewer(k); } catch (e) { /* the loop and the watchdog look again */ }
    done.push(k.id);
  }
  if (!allHeld() && typeof reconcile === "function") await reconcile(true);
  return done;
}
async function holdTick(force) {
  if (!VIEW || HOLD_BUSY) return;
  const t = Date.now(); if (!force && t - HOLD_TICK_AT < 5000) return;
  HOLD_TICK_AT = t; HOLD_BUSY = true;
  try {
    await holdLoad(true);
    const now = allHeld();
    if (HOLD_SEEN === null) { HOLD_SEEN = now; holdPaint(); return; } // the first read after the page opened: nothing changed
    if (now !== HOLD_SEEN) { const was = HOLD_SEEN; HOLD_SEEN = now; await holdChanged(was, now); }
  } finally { HOLD_BUSY = false; }
}
function holdPaint() {
  const b = document.getElementById("holdAll"), line = document.getElementById("holdLine"), on = allHeld();
  if (b) {
    b.textContent = on ? "On hold · Lift hold" : "Hold all";
    b.title = on ? "Nothing new starts while the hold is on. Press to lift it: every column that was running carries on from its last finished step." : "Stop starting anything new (authors, reviewers, packers, sends, retries). Helpers already working finish their turn; nothing is lost.";
    b.classList.toggle("on", on);
  }
  if (line) { line.hidden = !on; line.textContent = on ? holdLine() : ""; }
}
function holdBoot() {
  const b = document.getElementById("holdAll");
  if (b) b.onclick = async () => {
    try { const was = allHeld(); await holdSet(!was, "Chris", ""); HOLD_SEEN = allHeld(); await holdChanged(was, HOLD_SEEN); }
    catch (e) { if (typeof note === "function") note(String((e && e.message) || e)); }
  };
  holdLoad(true).then(() => { HOLD_SEEN = allHeld(); holdPaint(); }).catch(() => {});
  setInterval(() => { holdTick(false).catch(() => {}); }, 1000);
}
// The agent action hold_all { on (default true), by, why }: on or off, and what that means now.
async function holdAction(a) {
  const on = !(a && a.on === false), was = (await holdLoad(true), allHeld());
  const v = await holdSet(on, a && a.by, a && a.why);
  let lp = null; try { lp = await window.evani.storage.get("loop"); } catch (e) { lp = null; }
  const working = holdInFlight(lp);
  return {
    ok: true, on: !!v.on, was_on: was,
    at: v.on ? new Date(v.at).toISOString() : null, off_at: v.off_at ? new Date(v.off_at).toISOString() : null, by: v.by, why: v.why || "",
    next: v.on
      ? "Held: nothing new starts and nothing is woken (authors, reviewers, packers, auto-send, backlog, tree runs, fix requests, the watchdog, retries). Helpers working now are left alone and finish their turn; their posts are still taken in. Columns are not changed. Undo: hold_all { on: false }."
      : "Lifted: within a few seconds the tab's page carries on every column that was running, from its last finished step, within At once; the watchdog counts afresh and resumes at most one column a minute. Columns that were stopped stay stopped.",
    working_now: working
  };
}
// The read's extra (holdall in the supervisor read): the switch as it is.
function holdRead() { return { on: allHeld(), at: allHeld() ? new Date(HOLD.at).toISOString() : null, by: HOLD ? HOLD.by || "" : "", why: HOLD ? HOLD.why || "" : "", line: holdLine() }; }
