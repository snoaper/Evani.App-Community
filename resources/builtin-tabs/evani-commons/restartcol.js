"use strict";
/* Evani.commons (v1.5.103): restart_column, an agent's way to start a stopped column again. Loaded after reviewseen.js
   (last); the same scope.

   The owner (2026-11-20): "give agents a tab action that starts a new round or series on a stopped column (costs nothing, orchestrator
   allowed), so I don't have to press Run again by hand". Before, a column that ended at max rounds stayed there until his click: Run again
   on it started a fresh series that began again from nothing (begin(): k.rounds = []).

   restart_column { column, why?, by? } (free; any agent, the orchestrator included):
   - a column stopped mid-series (Stop, a plateau, over budget, a failed helper, a hold) carries on from its last finished round, as Run
     again does (resumeCol);
   - a column that ended at max rounds or reached its goal starts a NEW SERIES in the same column: every earlier round stays exactly as it
     is (nothing is deleted or rewritten), round numbers carry on, and max rounds counts the new series' own rounds (k.seriesFrom, as1.js
     seriesBase). The series is recorded on the column (k.series: from which round, when, by an agent, why);
   - refused, with nothing changed: a running or queued column; one whose block another project or PC is working on now, or holds, or
     that was handed over (Evani.App's account-wide record, read only: evani.commons.blockCheck, docs/as-account-blocks.md); a column
     that couldn't carry on without starting from nothing (not live, no rounds, no reference picture here).
   The visible copy starts it (its author resumes), as loop_trial does; the start still claims the block first (accountblocks.js).
   A column the owner stopped himself (his Stop click) starts only on his own Yes on Evani.App's card: the first call answers ask_owner,
   Evani.App asks him, and runs it again with its own evani_owner_yes (customTabActionsCore.ts). The visible copy starts only a fresh
   note for the column's own latest restart. Refused too while the tab's agents are switched off. loop_trial that starts a column follows the same rules and cap
   (rcAgentStartRefusal; plateau.js), and a restored column comes back stopped without its copy's owner-Run time, series or restarts
   (restore.js). */

const RC_KEY = "restartGo";
const rcPlain = e => String((e && e.message) || e || "").slice(0, 160);
const RC_MAX_AGENT = 3; // agent restarts of one column since the owner's own last Go / Run again (as3.js k.ownerRunAt)
// What an agent may restart (the orchestrator's decision on the owner's brief, 2026-11-20): a column that ended at max rounds (a new
// series) or on a failure (it carries on). Everything else needs the owner's own click: his Stop, a budget stop, the goal reached, a
// plateau or trial stop, a column paused for a new reference picture, his "Stop all after this round".
const rcKind = k => (k.final === "max" || k.st === "max" ? "series" : k.final === "failed" || k.st === "failed" ? "failed" : "");
const rcEnded = k => rcKind(k) === "series";
// A column the owner stopped with his own Stop click (as3.js -> as2.js stopColumn(k, "stopped", "owner")). The owner (2026-11-20, on
// the card "Should an agent be allowed to restart a column you stopped yourself with Stop?"): "yes but only if I am the one telling it
// to restart". An agent's word can't show that, so restart_column answers ask_owner and Evani.App puts its own card in front of him;
// only his Yes there (evani_owner_yes, set by Evani.App alone: customTabActionsCore.ts OWNER_YES_ARG) lets it carry on.
const rcOwnerStopped = k => !rcKind(k) && (k.final === "stopped" || k.st === "stopped") && k.stopBy === "owner";
const RC_YES_MS = 10 * 60 * 1000;
// His Yes is for one column: the one his card named (Evani.App passes it back as y.column) and the call names by number.
const rcYes = a => { const y = a && a.evani_owner_yes; return !!(y && typeof y === "object" && y.by === "owner" && +y.at > 0 && Math.abs(Date.now() - +y.at) <= RC_YES_MS && Number.isInteger(+y.column) && +y.column === +a.column); };
function rcOwnerOnly(k, yes) {
  const L = typeof lcIf === "function" ? lcIf(k) : null;
  if (k.st === "budget" || k.final === "budget" || (L && L.block === "budget")) return "it was stopped by the usage budget you allowed";
  if (typeof holdBlocks === "function" && holdBlocks(k)) return "it is paused until its new reference picture is saved";
  if (typeof allHeld === "function" && allHeld()) return "Hold all is on"; // v1.5.125
  if (typeof finishOn === "function" && finishOn()) return "\"Stop all after this round\" is on";
  if (rcOwnerStopped(k)) return yes ? "" : "you stopped it yourself";
  if (!rcKind(k)) return k.final === "ok" || k.st === "done" ? "it reached its goal" : "it was stopped" + (k.stopKind ? " (" + k.stopKind + ")" : "") + ", not at max rounds or on a failure";
  // since: the owner's own last Go / Run again. One later than now isn't his (a clock or a forged copy): then every agent restart
  // counts. (Clamping it to now would count none of them, since each was recorded at an earlier now.)
  const o = +k.ownerRunAt || 0, since = o > Date.now() ? 0 : o, n = [].concat(Array.isArray(k.series) ? k.series : [], Array.isArray(k.restarts) ? k.restarts : []).filter(x => x && x.by === "agent" && +x.at > since).length;
  if (n >= RC_MAX_AGENT) return "agents have already restarted it " + n + " times since your own last Run";
  return "";
}
// The owner switched this tab's agents off (or this copy runs for another project): no agent starts a column then.
const RC_AGENTS_OFF = "Not started: agents are switched off in this tab, so no agent starts a column now. Nothing was changed; the owner's own Run again starts it.";
// An agent's start of a stopped column (restart_column, loop_trial start:true): why it is refused, or "" (v1.5.103).
// `yes`: the owner's own Yes on Evani.App's card for this call (restart_column only; loop_trial never has one).
function rcAgentStartRefusal(k, yes) {
  if (typeof agentsOn === "function" && !agentsOn()) return RC_AGENTS_OFF;
  const own = rcOwnerOnly(k, !!yes);
  return own ? "Not started: column " + k.id + " needs the owner's own Run again (" + own + "). Nothing was changed; an agent restarts only a column that ended at max rounds or on a failure, at most " + RC_MAX_AGENT + " times between his own runs" + (rcOwnerStopped(k) ? ", or one he stopped himself once he says Yes on Evani.App's card (restart_column asks him)" : "") + "." : "";
}
async function rcHeld(k) {
  const C = typeof EV === "function" && EV() ? EV().commons : null;
  if (!C || typeof C.blockCheck !== "function" || !k.t || !k.n) return ""; // an older Evani.App: the start's own claim still gates it
  let c = null;
  try { c = await C.blockCheck({ t: k.t, c: k.c, n: k.n, style: canonStyle(k.style), col: k.id }); }
  catch (e) { return "Evani.App couldn't check who holds this block just now (" + rcPlain(e) + "), so nothing was started. Try again in a minute."; }
  if (!c || c.ok !== false) return "";
  if (c.wait) return "Not started: " + c.wait.project + (c.wait.pc ? " on " + c.wait.pc : "") + " is working on this block now" + (c.wait.col >= 0 ? " (its column #" + c.wait.col + ")" : "") + ". Nothing was changed; only one run writes to a block, so this column can start once that run finishes.";
  if (c.adopt) return "Not started: " + c.adopt.project + (c.adopt.pc ? " on " + c.adopt.pc : "") + " holds this block now (its column #" + c.adopt.col + ", " + c.adopt.st + "). Nothing was changed; Work on this in the Tree picks it up from its latest work.";
  return "Not started: Evani.App didn't grant this block. Nothing was changed.";
}
async function rcAction(a, cx) {
  // A call that named the column by its asset only: his Yes names the column his card showed.
  if (a && a.evani_owner_yes && a.column == null && Number.isInteger(+a.evani_owner_yes.column)) a = Object.assign({}, a, { column: +a.evani_owner_yes.column });
  const yes = rcYes(a);
  // With his Yes, the column is found by its number only (never by the asset name, which could find another column he stopped).
  if (yes) a = { column: +a.column, ...(a.why ? { why: a.why } : {}), ...(a.by ? { by: a.by } : {}), evani_owner_yes: a.evani_owner_yes };
  const by = yes ? "the owner's Yes (an agent asked)" : cx && cx.by === "owner" ? "the owner" : "an agent";
  const k0 = await withState(() => resolveCol(a), false);
  if (k0.st === "running" || k0.st === "queued") throw new Error("Column " + k0.id + " is already " + k0.st + "; nothing to restart.");
  // A column he stopped himself, and nothing else in the way: Evani.App asks him first (nothing is changed until his Yes).
  if (!yes && rcOwnerStopped(k0) && !rcAgentStartRefusal(k0, true))
    return { ok: false, column: k0.id, ask_owner: { column: k0.id, question: "Allow restarting column " + k0.id + " (" + String(k0.n || "").slice(0, 60) + ") that you stopped?", detail: "You stopped column " + k0.id + " yourself. An agent asks to start it again from its last finished round" + (a.why ? " (" + String(a.why).slice(0, 200) + ")" : "") + ". Every round is kept." }, next: "Evani.App asks the owner; the column starts only on his Yes." };
  const own0 = rcAgentStartRefusal(k0, yes);
  if (own0) throw new Error(own0);
  const held = await rcHeld(k0);
  if (held) throw new Error(held);
  const res = await withState(() => {
    const k = resolveCol(a);
    if (k.st === "running" || k.st === "queued") throw new Error("Column " + k.id + " is already " + k.st + "; nothing to restart.");
    const own = rcAgentStartRefusal(k, yes);
    if (own) throw new Error(own);
    if (k.mode !== "live" || S.settings.mode !== "live") throw new Error("Column " + k.id + " isn't a live column here, so it can't carry on; nothing was changed.");
    if (!(k.rounds || []).length) throw new Error("Column " + k.id + " has no rounds yet: Go on it starts its first series. Nothing was changed.");
    if (!refFor(k)) throw new Error("Column " + k.id + " has no reference picture here, so it can't carry on; nothing was changed.");
    const series = rcEnded(k), was = k.final || k.st, last = (k.rounds || []).filter(r => r && r.score != null).slice(-1)[0] || null;
    const why = String(a.why || "").slice(0, 300), who = String(a.by || "").slice(0, 40), at = Date.now();
    if (series) {
      k.seriesFrom = k.rounds.length; // the new series' rounds count from here (as1.js seriesBase); every earlier round stays
      k.series = (Array.isArray(k.series) ? k.series : []).concat([{ from: k.rounds.length + 1, after: was, at, by: "agent", ...(who ? { who } : {}), ...(why ? { why } : {}) }]).slice(-20);
      k.st = "stopped"; k.final = "stopped"; k.stopKind = "restart"; k.stopWhy = "a new series was asked for by " + by;
    } else k.restarts = (Array.isArray(k.restarts) ? k.restarts : []).concat([{ at, by: yes ? "owner" : "agent", ...(yes ? { via: "owner-yes" } : {}), after: was, ...(who ? { who } : {}), ...(why ? { why } : {}) }]).slice(-20);
    if (yes) delete k.stopBy; // his Yes started it: no longer a column he stopped
    k.stepNote = (series ? "New series (from round " + (k.rounds.length + 1) + ") asked for by " : "Restart asked for by ") + by + (why ? ": " + why : "") + ". Every earlier round is kept.";
    if (typeof alog === "function") alog(k.id, "author", (series ? "New series of column " + k.id + " from round " + (k.rounds.length + 1) + " (it had " + (was === "max" ? "reached max rounds" : "reached its goal") + ")" : "Column " + k.id + " restarted from its last finished round") + ", started by " + by + " (restart_column)" + (why ? ": " + why : "") + ". Every earlier round is kept.");
    return { id: k.id, n: k.n, series, rounds: k.rounds.length, last, at };
  }, true);
  // The note carries the restart's own time (its k.series / k.restarts entry): the visible copy starts only that restart.
  try { await window.evani.storage.set(RC_KEY, { col: res.id, at: res.at, by: yes ? "owner" : "agent" }); } catch (e) { /* the visible copy also sees the board change */ }
  const run = typeof resumeRunAction === "function" ? await resumeRunAction() : null;
  return { ok: true, column: res.id, asset: res.n, kind: res.series ? "new series" : "carry on", rounds_kept: res.rounds, ...(res.series ? { series_from_round: res.rounds + 1 } : {}), last_score: res.last ? res.last.score : null, started_by: yes ? "agent, on the owner's Yes" : "agent", run: run && run.run ? run.run : "no run opened",
    next: "The visible tab starts the column's own author " + (res.series ? "on round " + (res.rounds + 1) + " (a new series; max rounds counts from there)" : "from its last finished round") + " as soon as it sees this; read 'columns' or 'jobs' for its progress." };
}
if (window.evani && typeof window.evani.handleAction === "function") window.evani.handleAction("restart_column", async (a, cx) => { if (typeof holdLoad === "function") await holdLoad(true); return rcAction(a, cx); }); // v1.5.125: the hold as stored now (rcOwnerOnly refuses under Hold all)

// The visible copy: an agent's restart starts the column (its author resumes). A column that can't carry on is never started from
// nothing here: it says why and waits for the owner's Run again.
async function rcCheckGo() {
  if (!VIEW || !agentsOn()) return;
  let g = null; try { g = await window.evani.storage.get(RC_KEY); } catch (e) { g = null; }
  if (!g || !(+g.at > (+LOOP.restartSeen || 0))) return;
  LOOP.restartSeen = +g.at; await saveLoop();
  const k = colById(+g.col); if (!k || k.st === "running" || k.st === "queued") return;
  // v1.5.103 (round-3 review): only a fresh note (GO_NOTE_MS, plateau.js), for this column's own latest restart as recorded on it.
  // A column removed and brought back meanwhile has no such entry (restore.js drops them), so only its owner starts it.
  const entries = [].concat(Array.isArray(k.series) ? k.series : [], Array.isArray(k.restarts) ? k.restarts : []).filter(x => x && +x.at > 0);
  const latest = entries.reduce((m, x) => (+x.at > +m ? +x.at : m), 0);
  if (Date.now() - +g.at > (typeof GO_NOTE_MS === "number" ? GO_NOTE_MS : 10 * 60 * 1000) || latest !== +g.at) return;
  if (!canResume(k)) { k.stepNote = "Restart asked for by an agent, but the column can't carry on here (it needs a live column with a reference picture and its rounds): press Run again."; paint(k); await save(); return; }
  begin(k);
  paint(k); paintRev(); await save();
}
if (typeof trialCheckGo === "function") {
  const rcTrialCheckGo0 = trialCheckGo;
  trialCheckGo = async function () { await rcCheckGo(); return rcTrialCheckGo0.apply(this, arguments); };
}
