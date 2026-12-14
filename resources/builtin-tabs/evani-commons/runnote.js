/* v1.5.101 (Evani.App, the owner's OK 2026-11-19, "Fix duplicate authors, dropped requests"): which run is current for each column, and
   the runs it superseded, kept in the column's own history (its timeline, under History).
   Why: Holy Hell columns 18, 28 and 30 (2026-11-19) had two authors on one column. Evani.App now lets only the column's current run post
   (tabAbilitiesCore.ts notCurrent): a replaced, stopped or newer duplicate author is refused, and the tab hears it as a progress event with
   currentRun (the run that counts, or null) and superseded { run, agentId, by, why, role, column }. Older Evani.App sends neither: then the
   record only follows the tracked helper's own run (its carriedBy, else its id).
   Only a record: nothing here changes scoring, rounds, who is started, woken or stopped, or which post a round takes. */
const RUN_SUP_MAX = 6;
const runRole = r => (/review/i.test(String(r || "")) ? "reviewer" : "author");
const runId = v => (typeof v === "string" ? v.trim().slice(0, 120) : "");
function runRecOf(k) {
  const R = k.runRec && typeof k.runRec === "object" ? k.runRec : (k.runRec = {});
  if (!Array.isArray(R.sup)) R.sup = [];
  return R;
}
// The column an event is about: the tracked helper's, else the one its superseded record names ("as-col<n>").
function runNoteCol(ev, f) {
  if (f && f.k) return f.k;
  const s = ev && ev.superseded, m = s && typeof s.column === "string" ? /^as-col(\d+)$/.exec(s.column) : null;
  return m && typeof colById === "function" ? colById(+m[1]) || null : null;
}
function runSetCurrent(k, role, run, at) {
  if (!run) return false;
  const R = runRecOf(k), c = R[role];
  if (c && c.run === run) return false;
  R[role] = { run, at: at || Date.now() };
  return true;
}
function runAddSuperseded(k, s, at) {
  const run = runId(s && s.run); if (!run) return false;
  const R = runRecOf(k), by = runId(s.by), role = runRole(s.role), why = String((s && s.why) || "").slice(0, 120);
  const last = R.sup[R.sup.length - 1];
  if (last && last.run === run && last.by === by) { last.n = (+last.n || 1) + 1; last.at = at; return true; } // the same refusal again: counted
  const r = typeof cur === "function" && Array.isArray(k.rounds) && k.rounds.length ? cur(k) : null;
  R.sup.push({ run, by, role, why, at, n: 1, round: r ? r.n : 0 });
  if (R.sup.length > RUN_SUP_MAX) R.sup.splice(0, R.sup.length - RUN_SUP_MAX);
  return true;
}
/* One agent event (as2.js onAgentEvent). f: findAgent(ev.agentId) (null when the tab doesn't track that helper: the current one may be an
   older author the tab never adopted). true when the column's record changed (the caller saves the board). */
function runNoteEvent(ev, f, k) {
  if (!ev || !k) return false;
  const s = ev.superseded && typeof ev.superseded === "object" ? ev.superseded : null, at = +ev.at || Date.now();
  const role = f ? (f.rev ? "reviewer" : "author") : runRole((s && s.role) || ev.role);
  let changed = false;
  // The current run: what Evani.App says, else (no refusal in this event) the tracked helper's own run while it works.
  let run = runId(ev.currentRun);
  if (!run && !s && ev.type === "progress" && f && f.L && f.L.id === ev.agentId) run = runId(ev.carriedBy) || runId(ev.agentId);
  if (run && (!s || run !== runId(s.run))) changed = runSetCurrent(k, role, run, at) || changed;
  if (s) changed = runAddSuperseded(k, Object.assign({}, s, { role: s.role || role }), at) || changed;
  return changed;
}
// An event for a helper the tab doesn't track: only its superseded record counts (as2.js).
async function runNoteOrphan(ev) {
  if (!ev || !ev.superseded || typeof ev.superseded !== "object") return false;
  if (typeof syncState === "function") await syncState();
  const k = runNoteCol(ev, null); if (!k) return false;
  if (!runNoteEvent(ev, null, k)) return false;
  await save(); if (typeof paint === "function" && VIEW) paint(k);
  return true;
}
// The column timeline's lines (as4.js, after the steps): the current run of each role, then each superseded run, oldest first.
function runNoteHtml(k) {
  const R = k && k.runRec; if (!R || typeof R !== "object") return "";
  const e = typeof esc === "function" ? esc : x => String(x);
  const when = t => (typeof whenText === "function" && t ? " · " + e(whenText(t)) : "");
  let h = "";
  ["author", "reviewer"].forEach(role => {
    const c = R[role]; if (!c || !c.run) return;
    h += '<div class="step ok runcur">✓ <span>Current ' + role + " run: <b>" + e(c.run) + "</b>" + when(c.at) + "</span></div>";
  });
  (Array.isArray(R.sup) ? R.sup : []).forEach(s => {
    if (!s || !s.run) return;
    h += '<div class="step warn runsup">! <span>Run <b>' + e(s.run) + "</b> superseded" + (s.by ? " by run <b>" + e(s.by) + "</b>" : "") +
      " (" + e(s.role || "author") + (s.why ? ": " + e(s.why) : "") + "); " + (+s.n > 1 ? s.n + " posts" : "its post") + " refused" +
      (s.round ? " · round " + s.round : "") + when(s.at) + "</span></div>";
  });
  return h;
}
