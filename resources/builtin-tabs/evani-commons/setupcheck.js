"use strict";
/* Evani.commons (tab 1.5.105; 1.5.107: every Tree kind): the full setup check. A column knows before it starts that what it builds can be sent to Evani.app, and
   the tab corrects what it can. Loaded last (after sendtarget.js); the same scope. resources/asset-studio/ASSET_STUDIO_GUIDE.md
   ("The setup check").

   The owner (2026-11-20): "ffs get this working end to end and make sure a block is submitable before we start and if it is not auto
   correct", and "if we are working on a Evani.commons block then we know from the start the setup is working".
   1.5.104 (sendtarget.js) checked the target picture and the reviewer's trust, and only warned about the certified prompt. Now:
   1. One verdict (scVerdict, pure) made from the send path's own validators, in the send's order:
      a. the target is Evani.app's locked picture for the item, by hash (lockref.js lockedHashOf, refFor);
      b. the item fits what the column builds: an Official item on Evani.app whose locked picture has the item's own framing
         (lockframe.js lockFrameOf: the 2026-11-13 refusal was a "Studio photo" against a scene);
      c. Evani.app answers, Evani.App is signed in to it (commons.status) and sends aren't paused (sendhold.js);
      d. the reviewer is a trusted model (certify.js via autosend.js trustOf) on an account that is signed in and offers it, and isn't
         held for room; the author is moved to a trusted model when one can run (the send records the author's model, never needs it);
      e. the item's certified reference prompt is there (promptlock.js cpRecOf), and the candidate round's package passes the send's own
         package checks (pkgJunk, psRefProblems, cpPackWhy, amPkgProblem) and Evani.App's dry run of the send (evani.commons.sendCheck:
         autoShare's own code up to the upload, nothing sent);
      f. nothing known blocks the send: a budget stop, a round scored before a fix (a real re-review is queued: roundsend.js), a round
         whose number an earlier run of the column already posted (Evani.App's author record names another helper for it).
   2. Gates (sendtarget.js): an author round (Go, Run again, carry-on, restart_column, the clock) and a review wait while a blocking
      problem stands; the tab corrects what it can and starts them by itself once the check passes.
   3. Corrections: Evani.app read again; its locked picture brought in and made the target (1.5.104); the reviewer or author moved to a
      trusted model on an account that can run it (an idle untrusted reviewer the tab started is stopped and replaced, never one mid-
      review); a package that fails the send's checks packed again, once; a stale round re-reviewed for real (roundsend.js). What only the
      owner can change (the item on Evani.app, its locked picture or certified prompt, signing in, a budget stop, Run again on a finished
      column) goes once to this project's orchestrator (evani.notify) to put to him as one short card with the recommended fix.
   4. Fresh round numbers: Run again on a column that reached its goal or max rounds starts a new series in the same column, as an agent's
      restart_column does (1.5.103): every earlier round stays and numbers carry on. Before, Run again began again from round 1 (as1.js
      begin: k.rounds = []), and Evani.App keeps one author per column and round number (commonsReviewSeenCore.ts), so the new run's
      round 1 replaced the earlier run's in that record: column #6's round 1 was refused as "the trust record names another author
      helper for round 1 than the one Evani.App saw post it". Every buildout column had posted round 1 twice that way.
   5. The column shows "Setup checked ✓" or the first problem and what is being done; the read "commons_setup" (and commons_status's
      columns[].setup) gives every check for every column, from the copy that runs the scans (saved in the tab's storage).
   6. Every block kind the Tree shows goes the same way (1.5.107, sendkind.js; the owner, 2026-11-21: "every block kind that can appear
      in the Tree ... must be sendable to the Evani.app library"): a model (asset, scene, behaviour), a material and a mix are checked
      and sent alike, under the key Evani.app knows them by (libKey: material-<category>-<group>-<name>, mix-<id>). Before, a material
      said "Not sent to Evani.app: this is a material". My items still stay on this computer, and a mechanic (code, no reference picture)
      says plainly that the engine's packer can't pack it yet. */

const SC_TRUSTED_WORDS = "Opus 5.5 or newer, Fable 5.1 or newer, Sol 6.1 or newer, or Astra";
// Evani.App's send refused the round's author record: the round number was posted again, or by a run the trust record doesn't name.
const SC_AUTHOR_RE = /another author helper for round|didn.t see which helper posted round/i;
// A round whose review can't be confirmed or was scored before a fix: a real re-review clears it (roundsend.js).
const SC_STALE_RE = /couldn.t confirm the reviewer|has no review of round|older certified reference prompt|no record of its reviewer.s model/i;
// The kinds checked and sent (sendkind.js SK_SEND_TYPES, by their scKind names).
const SC_SENT_KINDS = ["procedure", "material", "mix"];
const SC_KIND_WORDS = {
  mechanic: "Not sent to Evani.app yet: a mechanic is code with no reference picture, and the engine's packer can only pack the procedural library and the material crates. Its rounds stay in this project until Evani.Dev's packer can pack a mechanic.",
  other: "Not sent to Evani.app: only library items go there, so this column's rounds stay in this project."
};
const scTrim = s => String(s == null ? "" : s).replace(/[.\s]+$/, "");
const scCap = s => { const t = String(s || ""); return t.charAt(0).toUpperCase() + t.slice(1); };
const scClip = (s, n) => { const t = String(s == null ? "" : s); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

/* ---------- 1. the verdict (pure: the tests call it) ----------
   I (plain data, scInputs builds it from the tab's records):
     kind: "procedure" | "material" | "mix" | "mechanic" | "mine" | "other" (procedure, material and mix are sent); official: in the official catalogue; bridge: Evani.commons is here
     site: null (not read yet) | { err, area, missing, locked (hex or ""), frame: null | { agree, why } }
     signedIn, sendReady: true | false | null (unknown); sendWhy; target: the column's target hash; prompt: rec | null; promptWhy
     reviewer, author: { model, trusted, runnable, runWhy, next (a label to move to, or "") }
     pkg: null | { round, problems[], repacked, plan }; host: null | { round, ok, problems[], waiting }
     stopped: "" | "budget"; stale: null | { round, why }; collided: [{ round, why }]; nextN, usedN; finished; name, col
   -> { kind, applies, ok, blocking, checks: [{ id, label, ok, block, text, fixing, by, ask? }], first, note } */
function scVerdict(I) {
  const X = I || {}, checks = [];
  const add = (id, label, ok, o) => { checks.push(Object.assign({ id, label, ok: !!ok, block: false, text: "", fixing: "", by: "" }, ok ? {} : o || {})); };
  const done = (applies, note) => {
    const bad = checks.filter(c => !c.ok);
    return { kind: X.kind || "procedure", applies: !!applies, ok: !bad.length, blocking: bad.some(c => c.block), checks, first: bad.find(c => c.block) || bad[0] || null, note: note || "" };
  };
  const what = "column #" + (X.col == null ? "?" : X.col) + (X.name ? " (" + X.name + ")" : "");
  const kind = X.kind || "procedure";
  if (!SC_SENT_KINDS.includes(kind)) return done(false, kind === "mine" ? "" : SC_KIND_WORDS[kind] || SC_KIND_WORDS.other);
  if (!X.official) return done(false, "Not sent to Evani.app: this item isn't in the official catalogue, so its rounds stay in this project.");
  if (!X.bridge) return done(false, "");
  const P = X.site;
  if (!P) { add("evani", "Evani.app's record", false, { block: true, text: "Evani.app's record of this item isn't read yet", fixing: "the tab reads it now; the round starts as soon as it is checked", by: "tab" }); return done(true); }
  if (P.err && !P.locked) return done(false, "Evani.app couldn't be checked just now (" + scClip(P.err, 80) + "): rounds go on, and nothing is sent until it answers.");
  if (P.err) { add("evani", "Evani.app answers", false, { block: true, text: "Evani.app isn't answering (" + scClip(P.err, 80) + ")", fixing: "the tab asks again by itself; rounds and reviews wait until it answers", by: "tab" }); return done(true); }
  // v1.5.118: an item Evani.app has no page for is checked as its first version (firstsend.js): the column's own picture is the
  // locked one and its own prompt version 1, so the checks below read them as they read Evani.app's.
  if (!(P.area === "official" || P.area === "community" || P.missing)) return done(false, "Not sent to Evani.app: it lists this item as " + (P.area || "unlisted") + ", which can't take a version, so its rounds stay in this project."); // v1.5.118: Official, Community, or a first version
  // c. reachable (it just answered) and signed in
  add("evani", "Evani.app and sign-in", X.signedIn !== false, { block: true, text: "Evani.App isn't signed in to the Evani library", fixing: "only you can sign in (Settings, then Evani library); rounds and reviews wait", by: "owner",
    ask: { q: "Sign in to the Evani library in Evani.App (Settings, then Evani library)?", fix: "Sign in; the column then starts by itself." } });
  // a. the target is Evani.app's locked picture
  const F = P.frame && P.frame.agree === false ? P.frame : null;
  if (!P.locked) add("reference", "Evani.app's locked picture", false, { block: true, text: "Evani.app has no locked reference picture for this item", fixing: "only you can lock one on Evani.app; rounds and reviews wait", by: "owner",
    ask: { q: "Lock a reference picture for " + (X.name || "this item") + " on Evani.app?", fix: "Lock the item's picture on Evani.app; the column then starts by itself." } });
  else add("reference", "Evani.app's locked picture", !!F || X.target === P.locked, { block: true, text: "this column's target isn't Evani.app's locked picture for the item yet", fixing: "the tab is bringing Evani.app's picture into the project (read only) and makes it the target; rounds and reviews wait for it", by: "tab" });
  // b. the item on Evani.app fits what the column builds
  add("item", "the item on Evani.app", !F, F ? { block: true, text: scTrim(F.why), fixing: "only you can change the item on Evani.app; rounds and reviews wait so no work is spent on a round that can't be sent", by: "owner",
    ask: { q: "Change " + (X.name || "this item") + "'s picture and description on Evani.app so they show it the way the column builds it?", fix: "Lock a picture of the item's own framing on Evani.app (the item is " + ({ object: "a studio object", scene: "a scene from the player's camera", behaviour: "a behaviour test scene" }[F.item] || F.item || "framed differently") + "); the column then starts by itself." } } : {});
  // c2. sends paused on the server: they wait and go by themselves (never a failure)
  if (X.sendReady === false) add("server", "sends", false, { text: "sends are paused: " + scTrim(X.sendWhy || "waiting for the server"), fixing: "they go by themselves once the server is ready", by: "tab" });
  // d. the reviewer certifies: a trusted model that can run now
  const RV = X.reviewer || {};
  if (RV.trusted === false) add("reviewer", "a trusted reviewer", false, RV.next ? { block: true, text: "the column's reviewer runs " + (RV.model || "a model the tab can't tell") + ", which isn't a trusted model", fixing: "the tab moves the reviewer to " + RV.next + "; reviews wait for it", by: "tab" }
    : { block: true, text: "the column's reviewer runs " + (RV.model || "a model the tab can't tell") + ", which isn't a trusted model", fixing: "pick a trusted reviewer (" + SC_TRUSTED_WORDS + ") in the settings; reviews wait", by: "owner",
      ask: { q: "Pick a trusted reviewer model (" + SC_TRUSTED_WORDS + ") for the columns?", fix: "Pick Opus 5.5 as the reviewer in the tab's settings." } });
  else if (RV.runnable === false) add("reviewer", "a trusted reviewer", false, RV.next ? { block: true, text: "the column's reviewer (" + (RV.model || "?") + ") can't run now (" + scTrim(RV.runWhy) + ")", fixing: "the tab moves it to " + RV.next + "; reviews wait for it", by: "tab" }
    : { block: true, text: "no trusted reviewer can run now (" + scTrim(RV.runWhy) + ")", fixing: "reviews wait and are tried again by themselves", by: "tab" });
  else add("reviewer", "a trusted reviewer", true);
  // d2. the author: recorded with the send, never required; moved to a trusted model when one can run
  const AU = X.author || {};
  if (AU.trusted === false || AU.runnable === false) add("author", "the author's model", false, { text: AU.trusted === false ? "the column's author runs " + (AU.model || "a model the tab can't tell") + ", which isn't a trusted model" : "the column's author (" + (AU.model || "?") + ") can't run now (" + scTrim(AU.runWhy) + ")", fixing: AU.next ? "the tab moves the author to " + AU.next + " for its next start" : "a send doesn't need it: only the trusted reviewer certifies a round", by: AU.next ? "tab" : "" });
  // e. the certified prompt, the package and Evani.App's own dry run of the send
  add("prompt", "the certified prompt", !!X.prompt, { block: true, text: "Evani.app has no certified reference prompt for this item" + (X.promptWhy ? " (" + scTrim(X.promptWhy) + ")" : ""), fixing: "only you can certify it (Certify this prompt, on the column's reference prompt); rounds and reviews wait", by: "owner",
    ask: { q: "Certify " + (X.name || "this item") + "'s reference prompt?", fix: "Open the column's reference prompt in Evani.commons and press Certify this prompt; the column then starts by itself." } });
  const PK = X.pkg;
  if (PK && PK.problems && PK.problems.length) add("package", "the package", false, PK.repacked ? { block: true, text: "round " + PK.round + "'s package still fails the send's check after it was packed again (" + scTrim(PK.problems[0]) + ")", fixing: "the orchestrator is asked to fix the packer; rounds wait, since each would be packed the same way", by: "orchestrator",
      ask: { q: "Column " + X.col + "'s packer keeps making a package the send refuses (" + scClip(scTrim(PK.problems[0]), 160) + "): fix the packer or the engine's exporter?", fix: "Have a helper fix it; the tab packs the round again by itself." } }
    : { text: "round " + PK.round + "'s package fails the send's check (" + scTrim(PK.problems[0]) + ")", fixing: "the tab packs it again by itself", by: "tab" });
  else add("package", "the package", true);
  if (PK && PK.plan) add("plan", "the load plan", false, { text: "round " + PK.round + "'s package has no usable load plan (" + scTrim(PK.plan) + ")", fixing: "it is written again when the item is loaded in Evani.dev; sending doesn't wait for it", by: "tab" });
  const H = X.host, hw = H && !H.ok ? (H.problems || []).join(" ") : "";
  if (H && !H.ok && hw && !SC_AUTHOR_RE.test(hw)) add("send", "Evani.App's send check", false, SC_STALE_RE.test(hw)
    ? { text: "Evani.App's send check of round " + H.round + ": " + scTrim(H.problems[0]), fixing: "a real re-review by the column's own reviewer is queued; the round is sent if it passes", by: "tab" }
    : { text: "Evani.App's send check of round " + H.round + ": " + scTrim(H.problems[0]), fixing: "the round's send says what happens next", by: "" });
  // f. nothing known blocks the send
  if (X.stopped === "budget") add("budget", "no budget stop", false, { block: true, text: "the column was stopped by the usage budget you allowed", fixing: "your Run again (or Allow more on Evani.App's card) starts it", by: "owner",
    ask: { q: "Allow column " + X.col + " to carry on (it stopped at the usage budget you allowed)?", fix: "Press Run again on the column, or Allow more on Evani.App's card." } });
  if (X.stale) add("stale", "no stale round", false, { text: "round " + X.stale.round + " was scored before a fix (" + scTrim(X.stale.why) + ")", fixing: "a real re-review by the column's own reviewer is queued; it is sent if it passes", by: "tab" });
  (X.collided || []).slice(-1).forEach(c => add("number", "a fresh round number", false, { round: c.round, text: "round " + c.round + " can't be sent: Evani.App's record names another helper as its author (an earlier run of this column posted a round " + c.round + " too)", fixing: "the column's next round gets a fresh number (round " + X.nextN + ") and is sent if its review passes" + (X.finished ? "; Run again starts it" : ""), by: X.finished ? "owner" : "tab",
    ...(X.finished ? { ask: { q: "Press Run again on " + what + " so it makes round " + X.nextN + " (a fresh number) and sends it?", fix: "Run again: round " + c.round + " can't be sent, and the new round goes to Evani.app for approval by itself if its review passes." } } : {}) }));
  if (X.usedN >= X.nextN && X.nextN > 0) add("number", "a fresh round number", false, { block: true, text: "round " + X.nextN + " was already posted in this column by an earlier run", fixing: "start this item in a new column (+ Add item); this column can't number a fresh round", by: "owner",
    ask: { q: "Start " + (X.name || "this item") + " in a new column?", fix: "Add the item again as a new column; this one would reuse a round number Evani.App already has." } });
  return done(true);
}
// The column's line (HTML) from a verdict.
function scLineHtml(V) {
  if (!V) return "";
  if (!V.applies) return V.note ? '<div class="small cmstate" data-st-setup="none">' + scEsc(V.note) + "</div>" : "";
  if (V.ok) return '<div class="small cmstate ok" data-st-setup="ok">Setup checked ✓ Evani.app\'s locked picture is the target, the item and its certified prompt fit, a trusted reviewer is set and nothing blocks sending.</div>';
  const b = V.first, more = V.checks.filter(c => !c.ok).length - 1;
  return '<div class="small cmstate ' + (b.block ? "warn" : "act") + '" data-st-setup="' + scEsc(b.id) + '"><b>Setup check:</b> ' + scEsc(scCap(b.text)) + ". " + scEsc(scCap(b.fixing)) + "." + (more > 0 ? ' <span class="nw">(' + more + " more in the check)</span>" : "") + "</div>";
}
const scEsc = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
// sendtarget.js's shape: { ok, applies, problems: [{ id, block, text, fixing }] } (its gates read it).
const scAsSetup = V => ({ ok: V.ok, applies: V.applies, problems: V.checks.filter(c => !c.ok).sort((a, b) => (b.block ? 1 : 0) - (a.block ? 1 : 0)).map(c => ({ id: c.id, block: c.block, text: c.text, fixing: c.fixing })) });
// The read's row for a column.
function scReadRow(k, V, at) {
  return { column: k.id, item: SC_SENT_KINDS.includes(V.kind) && typeof itemKeyOf === "function" ? itemKeyOf(k) : String(k.n || ""), kind: V.kind, applies: V.applies, ok: V.ok, blocks_rounds: V.blocking,
    words: !V.applies ? V.note || "not an Evani.commons item" : V.ok ? "Setup checked ✓" : "Setup check: " + scCap(V.first.text) + ". " + scCap(V.first.fixing) + ".",
    checks: V.checks.map(c => ({ id: c.id, check: c.label, ok: c.ok, ...(c.ok ? {} : { blocks: c.block, words: c.text, fixing: c.fixing, by: c.by || "nobody" }) })),
    ...(at ? { checked_at: new Date(at).toISOString() } : {}) };
}

/* ---------- 2. fresh round numbers: Run again starts a new series in the same column ---------- */
// Pure on the column: true when begin() would clear its rounds (a finished live column with rounds and a target), so it keeps them.
function scSeriesDue(k, o) {
  const O = o || {};
  if (!k || k.st === "running" || k.st === "queued" || k.mode !== "live" || !O.live) return false;
  if (!(k.rounds || []).length || !O.ref || O.resume) return false;
  return k.final === "ok" || k.final === "max" || k.st === "done" || k.st === "max";
}
function scNewSeries(k, by) {
  const was = k.final || k.st, at = Date.now(), from = k.rounds.length + 1;
  k.seriesFrom = k.rounds.length; // as1.js seriesBase: max rounds counts the new series' own rounds
  k.series = (Array.isArray(k.series) ? k.series : []).concat([{ from, after: was, at, by: by || "owner" }]).slice(-20);
  k.st = "stopped"; k.final = "stopped"; k.stopKind = "restart"; k.stopWhy = "a new series (Run again)";
  return from;
}

if (typeof module === "object" && module && module.exports) module.exports = { scVerdict, scLineHtml, scAsSetup, scReadRow, scSeriesDue, scNewSeries, SC_AUTHOR_RE, SC_STALE_RE, SC_KIND_WORDS, SC_SENT_KINDS };

/* ---------- 3. the tab's glue (only in the tab) ---------- */
if (typeof window === "object" && window && typeof S === "object" && typeof stSetup === "function") (function scInstall() {
  const SC = { pkg: {}, host: {}, told: {}, verdicts: {}, at: 0, saved: "" };
  const SC_STORE = "setupcheck", SC_TOLD = "evani.commons.setup.told.v1", SC_EVERY = 10 * 60000;
  try { SC.told = JSON.parse(localStorage.getItem(SC_TOLD) || "{}") || {}; } catch (e) { SC.told = {}; }
  const scKind = k => { const t = k && k.t; return t === "Procedure" ? "procedure" : t === "Material" ? "material" : t === "Mix" ? "mix" : t === "Mechanic" ? "mechanic" : t === "Mine" ? "mine" : "other"; };
  const scLP = () => (typeof LOOP === "object" && LOOP ? LOOP : { pick: {}, revs: {}, cols: {}, retry: {} });

  /* ---- d. which model each role runs on, whether it can run now, and where it can move ---- */
  function scSpecModel(s) {
    if (!s) return "";
    const spec = s.model ? MODELS.openaiValue(String(s.account || ""), String(s.model), String(s.effort || "")) : String(s.worker || "");
    if (!spec) return "";
    try { return amFromSpec(spec, amWorkers(), typeof WORKER_LABEL === "object" ? WORKER_LABEL : {}) || String(s.model || ""); } catch (e) { return String(s.model || ""); }
  }
  // Its account is signed in and offers the model. Evani.App's pick in the Claude bundle (no account) finds room itself.
  function scRunnable(s) {
    if (!s || !s.account) return { ok: true, why: "" };
    const A = typeof ACCTS === "object" && ACCTS && Array.isArray(ACCTS.accounts) ? ACCTS.accounts.find(a => a && a.name === s.account) : null;
    if (!A) return { ok: true, why: "" }; // the list isn't read here: Evani.App answers the start itself
    if (A.signedIn === false) return { ok: false, why: s.account + " isn't signed in" };
    if (s.model && Array.isArray(A.models) && A.models.length && !A.models.includes(s.model)) return { ok: false, why: s.account + " doesn't offer " + s.model };
    return { ok: true, why: "" };
  }
  function scRole(k, role) {
    let p; try { p = pickOf(role, k); } catch (e) { return { model: "", trusted: true, runnable: true, runWhy: "", next: "", nextI: -1 }; }
    let model = scSpecModel(p.spec);
    if (role === "reviewer") { const R = typeof revIf === "function" ? revIf(k) : null; if (R && R.id && typeof liveSt === "function" && liveSt(R.state) && R.spec) { try { model = amFromSpec(R.spec, amWorkers(), WORKER_LABEL) || model; } catch (e) { /* the pick's model */ } } }
    const t = model ? trustOf(model) : { ok: false }, run = scRunnable(p.spec);
    const F = (scLP().retry || {})[pickKey(role, k)];
    const room = F && +F.next > Date.now() && typeof UNAVAIL_RE === "object" && UNAVAIL_RE.test(String(F.why || "")) && (F.onPick == null || +F.onPick === p.i) ? scClip(F.why, 100) : "";
    let next = "", nextI = -1;
    if (!t.ok || !run.ok || room) for (let j = 0; j < p.chain.length; j++) { if (j === p.i) continue; const s = p.chain[j], m = scSpecModel(s); if (m && trustOf(m).ok && scRunnable(s).ok) { next = specLabel(s); nextI = j; break; } }
    return { model, trusted: !!t.ok, runnable: run.ok && !room, runWhy: run.why || room, next, nextI };
  }

  /* ---- f. rounds that can't be sent as they are ---- */
  function scStale(k) {
    try { const r = typeof rsCandidate === "function" ? rsCandidate(k) : null; return r ? { round: r.n, why: (typeof rsCertOf0 === "function" ? rsCertOf0(k, r) : certOf(k, r)).why } : null; } catch (e) { return null; }
  }
  const scCollided = k => (k.rounds || []).filter(r => r && r.collided).map(r => ({ round: r.n, why: String(r.collided.why || "") }));
  const scNextN = k => { const c = typeof cur === "function" ? cur(k) : null; return c && c.score == null ? c.n : (k.rounds || []).length + 1; };
  // The highest round number of this item an earlier run of this column sent that isn't on the board now (a reused number), else 0.
  function scUsedN(k) {
    const item = itemKeyOf(k); let n = 0;
    for (const e of Object.keys(CM.sent || {}).map(x => CM.sent[x])) {
      if (!e || e.item !== item || e.col !== k.id || !(e.round > 0)) continue;
      const r = (k.rounds || []).find(x => x && x.n === e.round);
      if (r && typeof stBoardRound === "function" && stBoardRound(e)) continue; // the board's own round
      if (!r) continue; // a number past the board's rounds: the next round would reuse it only if it equals nextN (said below)
      n = Math.max(n, e.round);
    }
    for (const e of Object.keys(CM.sent || {}).map(x => CM.sent[x])) if (e && e.item === item && e.col === k.id && e.round === scNextN(k) && !(k.rounds || []).some(x => x && x.n === e.round)) n = Math.max(n, e.round);
    return n;
  }
  const scFinished = k => k.final === "ok" || k.final === "max" || k.st === "done" || k.st === "max";

  /* ---- the inputs, from the tab's records (synchronous: the gates call it) ---- */
  function scInputs(k) {
    const kind = scKind(k), I = { kind, col: k.id, name: String(k.n || "") };
    if (!SC_SENT_KINDS.includes(kind)) return I;
    I.official = typeof validAsset === "function" ? !!validAsset(k.t, k.c, k.n) : true;
    I.bridge = typeof commonsOn === "function" ? !!commonsOn() : false;
    const item = itemKeyOf(k), P = CM.pub && CM.pub[item];
    if (P) { const F = typeof lockFrameOf === "function" ? lockFrameOf(k) : null; I.site = { err: P.err ? String(P.err) : "", area: P.area || "", missing: !!P.missing, locked: typeof lockedHashOf === "function" ? lockedHashOf(k) : "", frame: F ? { agree: F.agree, why: F.why, item: F.item, site: F.site } : null }; }
    else I.site = null;
    const H = typeof SH === "object" && SH ? SH : null;
    I.signedIn = H && typeof H.signedIn === "boolean" ? H.signedIn : null;
    I.sendReady = H && H.known ? H.ready === true : null; I.sendWhy = typeof shPauseWhy === "function" ? shPauseWhy() : "";
    const now = typeof refFor === "function" ? refFor(k) : null; I.target = now && now.sha256 ? String(now.sha256).toLowerCase() : "";
    I.prompt = typeof cpRecOf === "function" ? cpRecOf(k) : null; I.promptWhy = typeof cpWhyOf === "function" ? cpWhyOf(k) : "";
    I.reviewer = scRole(k, "reviewer"); I.author = scRole(k, "author");
    const pc = SC.pkg[k.id]; I.pkg = pc && pc.item === item ? pc : null;
    const hc = SC.host[k.id]; I.host = hc && hc.item === item ? hc : null;
    const L = typeof lcIf === "function" ? lcIf(k) : null;
    I.stopped = k.st === "budget" || k.final === "budget" || (L && L.block === "budget") ? "budget" : "";
    I.stale = scStale(k); I.collided = scCollided(k); I.nextN = scNextN(k); I.usedN = scUsedN(k); I.finished = scFinished(k);
    return I;
  }
  const scCheck = k => scVerdict(scInputs(k));

  /* ---- the gates: sendtarget.js's wrappers read stSetup, stFix and stLine ---- */
  stSetup = function (k) { try { return scAsSetup(scCheck(k)); } catch (e) { return { ok: true, applies: false, problems: [] }; } };
  stLine = function (k) { try { return scLineHtml(scCheck(k)); } catch (e) { return ""; } };
  stReadOf = function (k) { try { return scReadRow(k, scCheck(k), SC.at); } catch (e) { return { ok: true, applies: false, checks: [] }; } };
  const scFix0 = stFix;
  stFix = async function (k) { await scFix0(k); try { await scCorrect(k); } catch (e) { /* tried again on the next scan */ } };
  // A mechanic (or any kind that isn't sent) says plainly that it isn't sent (commonsBox draws nothing for it otherwise).
  const scBox0 = commonsBox;
  commonsBox = function (k) {
    const h = scBox0(k);
    try { if (k && !h && !sendKind(k) && k.t !== "Mine") { const line = stLine(k); return line ? '<div class="commons" data-commons="' + k.id + '"><div class="cmh"><b>Evani.commons</b></div>' + line + "</div>" : h; } } catch (e) { /* as it was */ }
    return h;
  };

  /* ---- 2. Run again keeps the column's rounds and numbers carry on ---- */
  const scBegin0 = begin;
  begin = function (k) {
    try {
      const guards = !(typeof mineBeforeGo === "function" && k.t === "Mine") && !(typeof holdBlocks === "function" && holdBlocks(k)) && !(typeof blocksGate === "function" && blocksGate(k)) && !(typeof finishOn === "function" && finishOn() && !k.refResume) && !(typeof colBusy === "function" && colBusy(k));
      if (guards && scSeriesDue(k, { live: S.settings.mode === "live" && typeof agentsOn === "function" && agentsOn(), ref: !!refFor(k), resume: canResume(k) })) {
        const from = scNewSeries(k, "owner");
        alog(k.id, "author", "New series of column " + k.id + " from round " + from + " (Run again): every earlier round is kept and round numbers carry on, so no round number this column already posted is used again.");
      }
    } catch (e) { /* begin as it was */ }
    return scBegin0(k);
  };

  /* ---- f. a round Evani.App refused for its author record is never a candidate again; the next round gets a fresh number ---- */
  function scMark(k) {
    let ch = false;
    const item = itemKeyOf(k), mark = (r, why) => { if (r && !r.collided) { r.collided = { at: Date.now(), why: scClip(why, 300) }; ch = true; alog(k.id, "reviewer", "Round " + r.n + " can't be sent: " + scClip(why, 200) + ". The column's next round gets a fresh number (round " + scNextN(k) + ")."); } };
    for (const e of Object.keys(CM.sent || {}).map(x => CM.sent[x])) {
      if (!e || e.item !== item || e.col !== k.id || e.state !== "failed" || !SC_AUTHOR_RE.test(String(e.why || ""))) continue;
      mark(typeof stBoardRound === "function" ? stBoardRound(e) : null, String(e.why).replace(/^Evani\.App found problems:\s*/, ""));
    }
    const H = SC.host[k.id];
    if (H && H.item === item && !H.ok && SC_AUTHOR_RE.test((H.problems || []).join(" "))) mark((k.rounds || []).find(r => r && r.n === H.round && Number(r.score) === Number(H.score)), H.problems[0]);
    return ch;
  }
  const scBest0 = trustedBest;
  trustedBest = function (k) {
    const rs = k && k.rounds;
    if (!rs || !rs.some(r => r && r.collided)) return scBest0(k);
    const T = scBest0(Object.assign({}, k, { rounds: rs.filter(r => !(r && r.collided)) }));
    if (T.best) return T;
    const c = rs.filter(r => r && r.collided).slice(-1)[0];
    return Object.assign({}, T, { why: "not sent: round " + c.n + " can't be sent (Evani.App's record names another helper as its author); the column's next round gets a fresh number" });
  };
  if (typeof rsBlock === "function") { const scRsBlock0 = rsBlock; rsBlock = function (k, r) { return r && r.collided ? { kind: "collided", why: "round " + r.n + " can't be sent (another helper is recorded as its author)" } : scRsBlock0(k, r); }; }

  /* ---- e. the candidate round's package and Evani.App's dry run of its send (both read only) ---- */
  function scCandidate(k) {
    let r = null; try { r = cmBest(k); } catch (e) { r = null; }
    if (!r) return null;
    const e = CM.sent && CM.sent[sendKey(k, r)];
    return { r, e: e || null, folder: e ? String(e.folder || (e.pkg && e.pkg.folder) || "") : "" };
  }
  async function scPkgCheck(k) {
    const item = itemKeyOf(k), c = scCandidate(k);
    if (!c || !c.folder || !c.e || /^(sent|sharing|packing)$/.test(c.e.state)) { if (SC.pkg[k.id]) { delete SC.pkg[k.id]; return true; } return false; }
    const was = SC.pkg[k.id];
    if (was && was.item === item && was.folder === c.folder && Date.now() - was.at < SC_EVERY) return false;
    const probs = [];
    try { const junk = await pkgJunk(c.folder); if (junk.length) probs.push(junkWhy(junk)); } catch (e) { /* not listed: the send checks it */ }
    try { if (typeof psRefProblems === "function") probs.push(...(await psRefProblems(c.folder))); } catch (e) { /* the send checks it */ }
    const man = typeof psManifest === "function" ? await psManifest(c.folder) : null;
    if (man) {
      const w = typeof cpPackWhy === "function" ? cpPackWhy(man.reference, cpRecOf(k)) : ""; if (w) probs.push(w);
      try { const a = typeof amPkgProblem === "function" ? await amPkgProblem(c.folder, c.r) : ""; if (a) probs.push(a); } catch (e) { /* the send checks it */ }
      if (man.version && man.version.round != null && man.version.round !== c.r.n) probs.push("the package is round " + man.version.round + ", not round " + c.r.n);
    }
    let plan = "";
    try { const t = await EV().files.read(c.folder.replace(/[\\/]+$/, "") + ".load.json", "text"); plan = typeof ldPlanProblem === "function" ? ldPlanProblem(JSON.parse(t.text), { folder: c.folder }) : ""; } catch (e) { plan = "it has none yet"; }
    SC.pkg[k.id] = { item, round: c.r.n, folder: c.folder, problems: probs.slice(0, 4).map(x => scClip(x, 300)), repacked: !!(c.e.scRepack && c.e.scRepack !== c.folder), plan: plan ? scClip(plan, 200) : "", at: Date.now() };
    return true;
  }
  async function scHostCheck(k) {
    const C = EV() && EV().commons, item = itemKeyOf(k), c = scCandidate(k);
    if (!C || typeof C.sendCheck !== "function" || !c || !c.folder || !c.e || /^(sent|sharing|packing|card)$/.test(c.e.state)) { if (SC.host[k.id]) { delete SC.host[k.id]; return true; } return false; }
    const key = sendKey(k, c.r), was = SC.host[k.id];
    if (was && was.key === key && was.folder === c.folder && Date.now() - was.at < SC_EVERY) return false;
    const e = c.e, ra = reviewAgentOf(c.r, k);
    const args = Object.assign({ folder: c.folder, asset: libKey(k), style: canonStyle(k.style), column: k.id, round: c.r.n, score: c.r.score, reviewer_model: e.model, reviewer_account: e.account, ...(ra ? { review_agent: ra } : {}) }, typeof srShareExtra === "function" ? srShareExtra(e) : {});
    let out = null; try { out = await within(C.sendCheck(args), 30000, null); } catch (x) { out = null; }
    if (!out || typeof out !== "object") return false; // no answer: asked again on the next scan
    SC.host[k.id] = { item, key, folder: c.folder, round: c.r.n, score: c.r.score, ok: out.ok === true, problems: (Array.isArray(out.problems) ? out.problems : []).slice(0, 4).map(x => scClip(typeof x === "string" ? x : JSON.stringify(x), 400)), waiting: out.waiting ? scClip(out.waiting, 200) : "", at: Date.now() };
    return true;
  }

  /* ---- 3. what the tab corrects itself ---- */
  async function scMove(k, role, X) {
    if (!X || X.nextI < 0) return false;
    const p = pickOf(role, k), key = pickKey(role, k);
    if (p.i === X.nextI) return false;
    if (role === "reviewer") {
      const R = typeof revIf === "function" ? revIf(k) : null;
      if (R && R.id && liveSt(R.state)) {
        if (busySt(R.state) || R.on) return false; // never cut a review short: moved once it is idle
        await stopAgent(R); Object.assign(R, freshRev());
      }
    } else { const L = typeof lcIf === "function" ? lcIf(k) : null; if (L && L.id && liveSt(L.state) && busySt(L.state)) return false; }
    LOOP.pick = LOOP.pick || {}; LOOP.pick[key] = X.nextI;
    alog(k.id, role, "Setup check: the " + role + " moves from " + specLabel(p.spec) + " to " + specLabel(p.chain[X.nextI]) + " (" + (X.trusted === false ? "not a trusted model" : scTrim(X.runWhy) || "it can't run now") + ").");
    await saveLoop();
    return true;
  }
  async function scCorrect(k) {
    if (!VIEW || !k || !sendKind(k)) return;
    const I = scInputs(k), V = scVerdict(I);
    if (V.ok || !V.applies) return;
    const bad = id => V.checks.some(c => c.id === id && !c.ok);
    if (bad("evani") && typeof shRead === "function") await shRead(true);
    if (bad("reviewer") && I.reviewer.next) await scMove(k, "reviewer", I.reviewer);
    if (bad("author") && I.author.next) await scMove(k, "author", I.author);
    if (bad("package") && I.pkg && !I.pkg.repacked) {
      const c = scCandidate(k), e = c && c.e;
      if (e && e.state === "failed" && c.folder === I.pkg.folder && e.scRepack !== c.folder) {
        e.scRepack = c.folder; ssGoAgain(e, "repack");
        e.why = "queued: its package failed the send's check (" + scClip(I.pkg.problems[0], 160) + "), so it is packed again";
        alog(k.id, "reviewer", "Setup check: round " + I.pkg.round + "'s package failed the send's check (" + scClip(I.pkg.problems[0], 160) + "); it is packed again by itself.");
        await cmSave();
      }
    }
    await scTell(k, V);
  }
  // What only the owner can change: once, to this project's orchestrator, to put to him as one short card (fixreq.js's route).
  const scHash = s => { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h.toString(36); };
  async function scTell(k, V) {
    if (!VIEW || !(EV() && typeof EV().notify === "function")) return;
    const c = V.checks.find(x => !x.ok && (x.by === "owner" || x.by === "orchestrator") && x.ask && x.block) || V.checks.find(x => !x.ok && (x.by === "owner" || x.by === "orchestrator") && x.ask);
    if (!c) return;
    const id = "commons-setup:" + itemKeyOf(k) + ":c" + k.id + ":" + c.id + ":" + scHash(c.text);
    if (SC.told[id]) return;
    const head = "Evani.commons setup check, column #" + k.id + " " + k.n + " (" + itemKeyOf(k) + "): " + scTrim(c.text) + ". ";
    const text = scClip(head + (c.by === "owner" ? "Evani.App can't fix this itself. Please put ONE short plain card to the owner: \"" + c.ask.q + "\" Recommended: " + c.ask.fix : "Please have a helper fix it: " + c.ask.q + " " + c.ask.fix) + (c.block ? " Until then this column's rounds and reviews wait." : ""), 600);
    try {
      const r = await within(Promise.resolve(EV().notify({ id, text })), 30000, null);
      if (r && (r.sent || r.duplicate)) { SC.told[id] = Date.now(); try { localStorage.setItem(SC_TOLD, JSON.stringify(SC.told)); } catch (e) { /* kept in memory */ } alog(k.id, "", "Setup check: asked the orchestrator to put this to you: " + c.ask.q); }
    } catch (e) { /* asked again on the next scan */ }
  }

  /* ---- the scan: every column, then the verdicts saved for the read ---- */
  async function scTick() {
    if (!VIEW) return;
    let board = false;
    for (const k of S.cols) {
      if (!k || !sendKind(k)) continue;
      try {
        await scPkgCheck(k);
        if (await scHostCheck(k)) { /* a new answer */ }
        if (scMark(k)) board = true;
        if (!scCheck(k).ok) { await scFix0(k); await scCorrect(k); }
      } catch (e) { /* the next scan tries again */ }
    }
    if (board) { await save(); S.cols.forEach(paint); }
    SC.at = Date.now();
    try {
      const cols = {}; S.cols.forEach(k => { if (k) cols[k.id] = scReadRow(k, scCheck(k), SC.at); });
      const s = JSON.stringify(cols);
      if (s !== SC.saved) { SC.saved = s; await window.evani.storage.set(SC_STORE, { v: 1, at: SC.at, cols }); S.cols.forEach(k => { try { paint(k); } catch (e) { /* drawn with the next paint */ } }); }
    } catch (e) { /* the read computes its own */ }
  }
  const scScanOnce0 = autoScanOnce;
  autoScanOnce = async function (gen) { await scScanOnce0(gen); if (gen == null || gen === AS_GEN) await scTick(); };

  /* ---- the read "commons_setup": every check of every column (the scanning copy's verdicts, else this copy's own) ---- */
  async function scRead(args) {
    const A = args || {};
    try { await syncState(); await cmLoad(); } catch (e) { /* the copy's own records */ }
    try { if (typeof shRead === "function") await shRead(true); } catch (e) { /* unknown sign-in */ }
    try { if (typeof loadAccounts === "function") await loadAccounts(true); } catch (e) { /* the list it has */ }
    let st = null; try { st = await window.evani.storage.get(SC_STORE); } catch (e) { st = null; }
    const fresh = st && st.v === 1 && st.cols && Date.now() - (+st.at || 0) < 30 * 60000;
    const rows = S.cols.filter(k => k && (A.column == null || +A.column === k.id)).map(k => {
      const saved = fresh && st.cols[k.id];
      if (saved && (saved.item === (sendKind(k) ? itemKeyOf(k) : String(k.n || "")))) return Object.assign({}, saved, { from: "the scanning copy" });
      return Object.assign(scReadRow(k, scCheck(k), Date.now()), { from: "this read (the scanning copy hasn't checked it in the last 30 minutes)" });
    });
    return { at: new Date().toISOString(), tab_version: typeof TAB_VERSION === "string" ? TAB_VERSION : "1.5.105", checked_at: st && st.at ? new Date(st.at).toISOString() : null,
      counts: { columns: rows.length, ok: rows.filter(r => r.applies && r.ok).length, problems: rows.filter(r => r.applies && !r.ok).length, holding_rounds: rows.filter(r => r.blocks_rounds).length, not_sent_kind: rows.filter(r => !r.applies).length },
      columns: rows };
  }
  if (window.evani && typeof window.evani.handleRead === "function") window.evani.handleRead("commons_setup", async a => (typeof plain === "function" ? plain(await scRead(a)) : await scRead(a)));
})();
