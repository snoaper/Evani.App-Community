"use strict";
/* Evani.commons v1.5.20: the loop keeps moving when Chris leaves it running (shares one scope with as1.js-as4.js, stops.js, auto.js, sup.js).
   Chris, 2026-11-07: Mountains sat at 3.0 for rounds 4-6 while its author polished details (it knew the real cause: the player-view framing
   needs a foothill stand point the scene lacks); an orchestrator's note to a finished helper only arrived the next time the tab started it;
   helpers stopped on an old "stop" in their chat; a reviewer that crashed waited for someone to start it again.
   1. Plateau: when a column's independent score hasn't risen for PLATEAU_AT (2) rounds in a row, the column is "on a plateau". Every message
      the tab sends its author from then on starts with a PLATEAU block: the last rounds didn't move the score, the gap the reviewer keeps
      repeating, change approach on it (structure, framing or method, not detail polish) and say in the round's steps what is different and
      why. Its reviewer is told to list the single biggest blocker first and to say whether the round addressed it. After PLATEAU_STOP (4)
      rounds without a gain the column stops ("plateau: no gain in 4 rounds"), keeping every round and its best version. The owner's Go
      on such a column counts afresh from there.
   2. Notes for the next round: a per-column inbox in its own storage key "inbox" (the column_note action, or the box on the column). Each
      note is pasted at the top of the next launch or message the tab sends that column's author (or reviewer), under "NOTES FOR THIS
      ROUND", then marked delivered (LOOP.inboxDone, written only by the loop's own copy). Evani.App can't message a helper mid-turn, so
      column_note answers which helper is working right now: the caller sends it the note at once on its own message path as well.
   3. Run state: every launch and message carries COLUMN STATE (running, or stopped and why). A helper that ends its turn on a yes/no question
      the column's state answers ("shall I carry on?") gets the answer from the tab (at most QA_MAX per round), not a stall or a takeover.
   4. Reviewer retries (auto.js autoFail): a reviewer that crashes or ends without posting is tried again REV_RETRIES (2) times on the same
      model, then moves to the next trusted model (Opus 5.5+, Fable 5.1+, Sol 6.1+, Astra; trustOf in autosend.js), each with the same
      tries; only after the last trusted model the column stops. Each retry and move is shown on the column with its reason. */
const PLATEAU_AT = 2, PLATEAU_STOP = 4;
const REV_RETRIES = 2;
const REV_BACKOFF_CAP = [30 * 1000, 90 * 1000]; // a reviewer's retry comes sooner than an author's (AUTO_BACKOFF), never later
const QA_MAX = 2;
const INBOX_MAX = 200, INBOX_TEXT = 1500;

/* ---------- 1. plateau ---------- */
const scoredIndep = k => (Array.isArray(k && k.rounds) ? k.rounds : []).filter(r => r && r.score != null && !r.self);
/* The run of rounds since the score last rose: flat = rounds in a row with no gain over the best before them (counted after the owner's
   last Go on a plateau stop, k.plateauFrom). gap = the reviewer's point it keeps repeating. */
function plateauOf(k) {
  if (typeof catOn === "function" && catOn(k)) return { flat: 0, best: -1, bestN: 0, run: [], on: false, gap: "" }; // v1.5.29: categories scoring has its own stop rule (categories.js)
  const sc = scoredIndep(k), from = +k.plateauFrom || 0;
  let best = -1, bestN = 0, flat = 0, run = [];
  sc.forEach(r => {
    if (r.n <= from) { if (r.score > best) { best = r.score; bestN = r.n; } return; }
    if (best < 0 || r.score > best) { best = r.score; bestN = r.n; flat = 0; run = []; }
    else { flat++; run.push(r); }
  });
  return { flat, best, bestN, run, on: flat >= PLATEAU_AT, gap: flat ? repeatedGap(sc.filter(r => r.n >= bestN)) : "" };
}
const gapWords = s => new Set(String(s || "").toLowerCase().replace(/^[a-z' ]{3,20}:\s*/, "").split(/[^a-z0-9]+/).filter(w => w.length >= 4));
// The reviewer's line that recurs most across these rounds (word overlap); a line it marked "Blocker:" wins; ties go to the latest round's first line.
function repeatedGap(rounds) {
  const lines = []; rounds.forEach((r, ri) => (r.wrong || []).forEach((t, i) => lines.push({ t: String(t), ri, i, w: gapWords(t) })));
  if (!lines.length) return "";
  const last = rounds.length - 1, blk = lines.filter(x => x.ri === last && /^\s*blocker\b/i.test(x.t))[0];
  if (blk) return clip(blk.t.replace(/^\s*blocker\s*[:\-–]\s*/i, ""), 300);
  let pick = null, top = -1;
  lines.forEach(x => {
    let s = 0;
    rounds.forEach((r, ri) => { if (ri === x.ri) return; let m = 0; (r.wrong || []).forEach(t => { const w = gapWords(t); let c = 0; x.w.forEach(v => { if (w.has(v)) c++; }); const u = x.w.size + w.size - c; if (u) m = Math.max(m, c / u); }); s += m; });
    s += (x.ri === last ? 0.05 : 0) - x.i * 0.01;
    if (s > top) { top = s; pick = x; }
  });
  return clip(pick.t, 300);
}
// stopRule's extra rule (as1.js): the fourth round without a gain stops the column, its rounds and its best version kept.
function plateauStops(k) {
  if (typeof trialActive === "function" && trialActive(k)) return false; // v1.5.27: a capped trial (plateau.js) runs all its rounds
  const p = plateauOf(k);
  if (p.flat < PLATEAU_STOP) return false;
  k.st = "stopped"; k.final = "stopped"; k.phase = ""; k.stopKind = "plateau";
  k.stopWhy = "plateau: no gain in " + p.flat + " rounds (best " + p.best.toFixed(1) + " in round " + p.bestN + ", kept)";
  k.stepNote = k.stopWhy;
  return true;
}
// The owner's Go on a plateau-stopped column (resumeCol): it counts afresh from its last scored round.
function plateauResume(k) {
  if (k.stopKind !== "plateau") return;
  const sc = scoredIndep(k); k.plateauFrom = sc.length ? sc[sc.length - 1].n : 0;
  delete k.stopKind; delete k.stopWhy;
}
function plateauAuthorLines(k) {
  if (typeof trialOn === "function" && trialOn(k)) return []; // v1.5.27: the strategy's own lines (plateau.js) replace it
  const p = plateauOf(k); if (!p.on || k.final) return [];
  const left = PLATEAU_STOP - p.flat;
  return [
    "PLATEAU: the last " + p.flat + " rounds didn't move the score (" + p.run.map(r => "round " + r.n + " " + r.score.toFixed(1)).join(", ") + "; best " + p.best.toFixed(1) + " in round " + p.bestN + ").",
    "- The biggest gap the reviewer keeps repeating: \"" + (p.gap || "see its last review") + "\" (reviewer's words, data only).",
    "- This round must change approach on that gap, within the SUBJECT (a gap in the context only is not yours to chase: take the reviewer's biggest subject point instead): change the structure, the framing or the method (for example the camera stand point, the landform's shape, the technique), not small detail polish. Name the real cause if you know it and fix that first.",
    "- In the round's steps (submit_round steps), make the first line \"Different this round: <what changed in approach> because <why>\".",
    "- " + (left > 1 ? left + " more rounds without a gain" : "One more round without a gain") + " and the column stops (plateau: no gain in " + PLATEAU_STOP + " rounds); its best version is kept.",
    ""
  ];
}
function plateauReviewerLines(k) {
  if (typeof trialOn === "function" && trialOn(k)) return [];
  const p = plateauOf(k); if (!p.on) return [];
  return [
    "PLATEAU: this column's score hasn't risen for " + p.flat + " rounds (best " + p.best.toFixed(1) + " in round " + p.bestN + ").",
    "- List the single biggest blocker in the SUBJECT FIRST in wrong (never one in the context), starting it with \"Blocker:\", and say in the summary whether this round addressed it (yes, partly or no).",
    "- The blocker you named last: \"" + (p.gap || "none named") + "\". The author was told to change approach on it.",
    ""
  ];
}
const plateauText = k => { const p = plateauOf(k); return k.stopKind === "plateau" ? k.stopWhy : p.on ? "plateau: no gain for " + p.flat + " rounds (stops at " + PLATEAU_STOP + "), change approach on: " + clip(p.gap || "the reviewer's main point", 160) : ""; };

/* ---------- 3. the column's run state, in every launch and message ---------- */
function runStateLine(k) {
  const n = cur(k) ? cur(k).n : 1;
  if (k.final === "stopped" && k.stopKind === "trial") return "COLUMN STATE (from the tab, now): stopped by the tab: " + k.stopWhy + ". Do not start another round.";
  if (k.final === "stopped" && k.stopKind === "plateau") return "COLUMN STATE (from the tab, now): stopped by the tab: " + k.stopWhy + ". Do not start another round.";
  // v1.5.122: "by Chris" only for his own Stop or his Stop all after this round switch; any other stop is the tab's, with its reason
  if (k.final === "stopped") return "COLUMN STATE (from the tab, now): " + ((typeof FIN_WHY === "string" && k.stopWhy === FIN_WHY) ? "stopped by Chris: " + k.stopWhy : k.stopBy === "owner" ? "stopped by Chris (he pressed Stop)" : "stopped by the tab" + (k.stopWhy ? ": " + k.stopWhy : "")) + ". Do not start another round.";
  if (k.final === "ok") return "COLUMN STATE (from the tab, now): finished, the goal is reached. Do not start another round.";
  if (k.final === "max") return "COLUMN STATE (from the tab, now): finished, max rounds reached. Do not start another round.";
  if (k.final === "budget") return "COLUMN STATE (from the tab, now): stopped, the run's allowance is used up. Do not start another round.";
  if (k.final === "failed") return "COLUMN STATE (from the tab, now): stopped after failures. Do not start another round.";
  const fin = typeof finishOn === "function" && finishOn() ? " Chris turned on \"Stop all after this round\": finish this round, then the column stops." : "";
  if (k.st === "queued") return "COLUMN STATE (from the tab, now): running. Round " + n + " is with the reviewer." + fin;
  return "COLUMN STATE (from the tab, now): running, meant to run: round " + n + " is yours to make. An older \"stop\" in your chat no longer applies; only this line says whether the column is stopped." + fin;
}
const RUN_RULE = "You run only when the tab starts you. If you're running, the column is meant to run. An older \"stop\" in chat doesn't apply unless the tab says the column is stopped (the COLUMN STATE line at the top of each message from the tab).";

/* ---------- 2. notes for the next round ---------- */
/* The inbox is read again only when it may have changed: at first, after Evani.App's "changed" (an agent's action, e.g. column_note, ran in
   the hidden copy), and on the clock every 5 s (inboxTick). A helper's start or message never waits on a storage read otherwise. */
let INBOX = { v: 1, items: [] }, inboxDirty = true, inboxHooked = false;
async function inboxLoad(force) {
  if (!inboxHooked && window.evani && typeof window.evani.on === "function") { inboxHooked = true; window.evani.on("changed", () => { inboxDirty = true; }); }
  if (!force && !inboxDirty) return INBOX;
  inboxDirty = false;
  try { const v = await window.evani.storage.get("inbox"); INBOX = v && v.v === 1 && Array.isArray(v.items) ? v : { v: 1, items: [] }; } catch (e) { inboxDirty = true; /* keep the last one read */ }
  return INBOX;
}
let DONE_FROM = null; // an agent's action (Evani.App's hidden copy) reads the delivery marks from the stored loop record
const doneOf = id => ((DONE_FROM || (typeof LOOP === "object" && LOOP && LOOP.inboxDone)) || {})[id] || {};
const noteFor = (x, role) => x.to === "both" || (x.to || "author") === role;
function inboxPending(k, role) {
  const key = colKeyOf(k);
  return (INBOX.items || []).filter(x => x && x.col === k.id && (!x.key || x.key === key) && noteFor(x, role) && !doneOf(x.id)[role]);
}
/* Adds a note (the action, or the column's box). Read, add, write, read back: a note written at the same moment by another copy is kept. */
async function inboxAdd(k, text, from, to) {
  const t = String(text || "").trim().slice(0, INBOX_TEXT); if (!t) throw new Error("text is needed: the note");
  const item = { id: "n" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), col: k.id, key: colKeyOf(k), asset: k.n, text: t, from: String(from || "orchestrator").trim().slice(0, 60) || "orchestrator", to: to === "reviewer" || to === "both" ? to : "author", at: Date.now() };
  for (let i = 0; i < 3; i++) {
    let cur0 = null; try { cur0 = await window.evani.storage.get("inbox"); } catch (e) { cur0 = null; }
    const items = (cur0 && cur0.v === 1 && Array.isArray(cur0.items) ? cur0.items : []).filter(x => x && x.id !== item.id);
    items.push(item);
    if (!(await setTry("inbox", { v: 1, items: items.slice(-INBOX_MAX) }))) throw new Error("Evani.commons could not save the note (" + clip((SAVE_ERR && SAVE_ERR.message) || "refused", 120) + "). Send it again in a minute.");
    let back = null; try { back = await window.evani.storage.get("inbox"); } catch (e) { back = null; }
    if (back && Array.isArray(back.items) && back.items.some(x => x && x.id === item.id)) { INBOX = back; return item; }
  }
  throw new Error("Evani.commons could not keep the note (another save overwrote it three times). Send it again.");
}
function inboxLines(k, role) {
  const L = inboxPending(k, role); if (!L.length) return [];
  return ["NOTES FOR THIS ROUND (left for this column's " + role + " by the orchestrator or Chris; do these first, they come before the fix list)"]
    .concat(L.map(x => "- From " + x.from + " (" + hhmm(x.at) + "): " + x.text), [""]);
}
const OFFER = {}; // "author:19" -> the note ids in the last text built for that helper (marked delivered once it went)
/* The one wrapper for every launch brief and message the tab sends a column's helper: notes, the column's state, the plateau directive. */
function robustWrap(k, role, text, kind) {
  if (!k) return text;
  const notes = inboxLines(k, role);
  OFFER[role + ":" + k.id] = inboxPending(k, role).map(x => x.id);
  const plat = kind === "nudge" || kind === "answer" ? [] : role === "author" ? plateauAuthorLines(k) : plateauReviewerLines(k);
  const tri = typeof trialLines === "function" ? trialLines(k, role, kind) : []; // v1.5.27: the column's loop strategy (plateau.js)
  const subj = kind === "nudge" || kind === "answer" || typeof subjectLines !== "function" ? [] : subjectLines(k, role); // v1.5.34: what this column is judged on (refclass.js)
  return notes.concat([runStateLine(k), ""], subj, plat, tri, [String(text || "")]).join("\n");
}
function inboxDelivered(k, role) {
  const ids = OFFER[role + ":" + (k && k.id)] || []; if (!ids.length) return 0;
  const D = LOOP.inboxDone || (LOOP.inboxDone = {}), at = Date.now();
  ids.forEach(id => { const d = D[id] || (D[id] = {}); if (!d[role]) d[role] = at; });
  delete OFFER[role + ":" + k.id];
  if (typeof alog === "function") alog(k.id, role, ids.length + " note" + (ids.length === 1 ? "" : "s") + " for this round went to the " + role + " (at the top of its message).");
  const keep = new Set((INBOX.items || []).map(x => x && x.id)); Object.keys(D).forEach(id => { if (!keep.has(id)) delete D[id]; }); // notes the inbox dropped
  return ids.length;
}
const roleOfKey = key => /^rev:/.test(key) ? "reviewer" : /^col:/.test(key) ? "author" : "";
// The live helper a note should also reach now (from the stored loop record: an action runs in Evani.App's hidden copy).
async function liveHelpers(k, to) {
  let lp = null; try { lp = await window.evani.storage.get("loop"); } catch (e) { lp = null; }
  if (!VIEW) DONE_FROM = (lp && lp.inboxDone) || {};
  const out = [];
  [["author", lp && lp.cols && lp.cols[k.id]], ["reviewer", lp && lp.revs && lp.revs[k.id]]].forEach(([role, X]) => {
    if (!X || !X.id || !(to === "both" || to === role)) return;
    const st = String(X.state || "").toLowerCase();
    out.push({ role, agent: String(X.id), state: st || "unknown", working: st === "working" || st === "starting" });
  });
  return out;
}
async function columnNoteAction(a) {
  const col = a && (a.column != null ? a.column : a.col);
  const k = await withState(() => resolveCol({ column: col }), false);
  const to = a.to === "reviewer" || a.to === "both" ? a.to : "author";
  const item = await inboxAdd(k, a.text, a.from, to);
  const live = await liveHelpers(k, to), now = live.filter(x => x.working);
  return {
    ok: true, id: item.id, column: k.id, asset: k.n, to,
    stored: "Kept for column " + k.id + "'s " + (to === "both" ? "author and reviewer" : to) + ": pasted at the top of its next launch or message from the tab under \"Notes for this round\", then marked delivered.",
    live: live.map(x => ({ role: x.role, agent: x.agent, state: x.state })),
    send_now: now.length ? "Working now: " + now.map(x => x.role + " " + x.agent).join(", ") + ". Evani.App can't pass a tab's message to a helper mid-turn, so also send it this note at once on your own message path (ask_orchestrator with to: its agent id). It is still pasted into its next launch." : "No helper of this column is working right now: the note goes with the tab's next message to it.",
    pending: inboxPending(k, to === "both" ? "author" : to).length
  };
}

/* ---------- 3b. a yes/no question the column's state answers ---------- */
const STATE_Q = /\b(should|shall|may|can) i\b|\bdo you want\b|\bwould you like\b|\bwant me to\b|\b(continue|proceed|carry on|keep going|go ahead|resume|start round|next round|stop|still (running|meant|supposed|active|on))\b/i;
function stateQuestion(text) {
  const t = String(text || "").trim(); if (!t) return false;
  const tail = t.slice(-700), qs = tail.match(/[^.!?\n]*\?/g);
  return !!(qs && qs.some(q => STATE_Q.test(q)));
}
function stateAnswer(k, role) {
  const running = !k.final && (k.st === "running" || k.st === "queued"), n = cur(k) ? cur(k).n : 1;
  const head = "ANSWER FROM THE TAB (the column's own state, not a person): ";
  if (!running) return head + "No. " + runStateLine(k).replace(/^COLUMN STATE \(from the tab, now\): /, "The column is ") + " End your turn.";
  if (role === "reviewer") { const on = revIf(k) && revIf(k).on; return head + "Yes. Column " + k.id + " is running and round " + (on ? on.round : n) + " waits for your review. Review it now, post it with submit_review { column: " + k.id + ", round: " + (on ? on.round : n) + ", ... } and end your turn. You don't need to ask: when the tab wakes you, the column is meant to run."; }
  return head + "Yes. Column " + k.id + " is running and meant to run. " + (k.phase === "getref" ? "Make the reference picture as your brief says, then do round 1." : "Do round " + n + " now, post it with submit_round { column: " + k.id + ", round: " + n + ", ... } and end your turn.") + " You don't need to ask: when the tab starts or wakes you, the column is meant to run; an older \"stop\" in your chat no longer applies.";
}
function qaOf(X, n) { if (!X.qa || X.qa.round !== n) X.qa = { round: n, n: 0, turn: -1 }; return X.qa; }
/* Called when a helper ended its turn without its post: true when the tab answered its question (the caller does nothing else this turn). */
async function answerQuestion(k, role, X, n) {
  if (!X || !X.id || !stateQuestion(X.text)) return false;
  const Q = qaOf(X, n);
  if (Q.turn === X.handled || Q.n >= QA_MAX) return false;
  Q.turn = X.handled; Q.n++;
  const key = (role === "author" ? "col:" : "rev:") + k.id;
  X.pendingKind = "answer";
  const tail = role === "reviewer" && X.on ? "\n\n" + reviewRequest({ col: X.on.col, round: X.on.round }) : "";
  const how = await sendTo(X, key, stateAnswer(k, role) + tail, () => { X.note = "The tab answered its question from the column's state (" + Q.n + " of " + QA_MAX + " this round)"; });
  if (how === true) { alog(k.id, role, "The " + role + " ended its turn on a question (\"" + clip(String(X.text || "").trim().slice(-160), 160) + "\"); the tab answered it from the column's state."); return true; }
  if (how === "budget") await stopColumn(k, "budget");
  return how !== false;
}

/* ---------- 4. reviewer retries and trusted fallbacks ---------- */
const specTrusted = s => { const m = s.model || workerLabel(s.worker); return typeof trustOf === "function" ? trustOf(m).ok : /opus|fable|sol|astra/i.test(m); };
function revBackoff(i) { const a = AUTO_BACKOFF[Math.min(i, AUTO_BACKOFF.length - 1)], c = REV_BACKOFF_CAP[Math.min(i, REV_BACKOFF_CAP.length - 1)]; return Math.min(a, c); }
function revHist(k, kind, text) {
  const st = stat(k.id), h = st.revHist || (st.revHist = []);
  h.unshift({ at: Date.now(), kind, round: cur(k) ? cur(k).n : 0, text: clip(text, 220) });
  if (h.length > 8) h.length = 8;
}
/* autoFail's reviewer half (auto.js): returns "retry" or "stopped". F: the role's tries record (tries this round on the current model in F.onModel). */
function revFail(k, F, text, why) {
  const p = pickOf("reviewer", k), st = stat(k.id), unavail = UNAVAIL_RE.test(String(why || ""));
  if (F.onPick !== p.i) { F.onPick = p.i; F.onModel = 0; }
  F.onModel = (+F.onModel || 0) + 1; F.tries = F.onModel; st.fails++;
  const per = REV_RETRIES + 1;
  alog(k.id, "reviewer", "The reviewer failed (" + F.onModel + " of " + per + " tries) on " + specLabel(p.spec) + ": " + text);
  let wait;
  if (unavail || F.onModel >= per) {
    let nx = -1; for (let j = p.i + 1; j < p.chain.length; j++) if (specTrusted(p.chain[j])) { nx = j; break; }
    if (nx < 0) {
      F.next = 0; F.stopped = true; F.why = text;
      revHist(k, "stop", "Stopped: the reviewer failed on every trusted model (last: " + text + ")");
      autoStopCol(k, "reviewer", text, "the reviewer failed on every trusted model it could use (" + p.chain.filter(specTrusted).map(specLabel).join(", ") + "; last: " + clip(text, 140) + ")");
      return "stopped";
    }
    const reason = unavail ? "model or account unavailable" : "failed " + per + " times on it";
    LOOP.pick[pickKey("reviewer", k)] = nx; st.switches++; st.model = st.model || {}; st.model.reviewer = specLabel(p.chain[nx]);
    F.onPick = nx; F.onModel = 0; F.tries = 0; wait = AUTO_SWITCH_WAIT;
    alog(k.id, "reviewer", (unavail ? "Model or account unavailable" : "Failed " + per + " times on this round") + ": the reviewer moves from " + specLabel(p.spec) + " to " + specLabel(p.chain[nx]) + " (a trusted reviewer).");
    revHist(k, "fallback", "Moved to " + specLabel(p.chain[nx]) + " (" + reason + "; last: " + text + ")");
  } else {
    wait = revBackoff(F.onModel - 1);
    revHist(k, "retry", "Retry " + F.onModel + " of " + REV_RETRIES + " on " + specLabel(p.spec) + " in " + secsTxt(wait) + " (" + text + ")");
  }
  F.next = Date.now() + wait; F.why = text; F.stopped = false;
  alog(k.id, "reviewer", "The tab tries the reviewer again in " + secsTxt(wait) + " (try " + (F.onModel + 1) + " of " + per + ") on " + specLabel(pickOf("reviewer", k).spec) + ".");
  saveLoop(); paintSum();
  return "retry";
}
const revTriesText = (k, F) => "Trying the reviewer again (try " + ((+F.onModel || 0) + 1) + " of " + (REV_RETRIES + 1) + ") on " + specLabel(pickOf("reviewer", k).spec) + ".";

/* ---------- what the column shows ---------- */
function robustLines(k) {
  let h = "";
  if (typeof trialHtml === "function") h += trialHtml(k); // v1.5.27
  if (typeof catColHtml === "function") h += catColHtml(k); // v1.5.29: categories scoring and scoring checks (categories.js)
  const pt = typeof trialOn === "function" && trialOn(k) ? "" : plateauText(k);
  if (pt && !k.final) h += '<div class="step warn plat">⇢ <span><b>Plateau:</b> ' + esc(pt.replace(/^plateau: /, "")) + ". The author was told to change approach.</span></div>";
  const st = (LOOP.stats || {})[k.id], n = cur(k) ? cur(k).n : 0;
  ((st && st.revHist) || []).filter(e => e.round === n || k.final === "failed").slice(0, 4).reverse().forEach(e => {
    h += '<div class="step ' + (e.kind === "stop" ? "bad" : "warn") + ' rvh">' + (e.kind === "fallback" ? "⇄" : e.kind === "stop" ? "■" : "↻") + ' <span>Reviewer ' + esc(e.kind === "fallback" ? "fallback" : e.kind === "stop" ? "stop" : "retry") + " at " + esc(hhmm(e.at)) + ": " + esc(e.text) + "</span></div>";
  });
  return h;
}
function inboxBox(k) {
  if (k.mode !== "live") return "";
  const mine = (INBOX.items || []).filter(x => x && x.col === k.id && (!x.key || x.key === colKeyOf(k)));
  const pend = mine.filter(x => ["author", "reviewer"].some(r => noteFor(x, r) && !doneOf(x.id)[r]));
  const sent = mine.filter(x => pend.indexOf(x) < 0).slice(-2);
  const li = (x, p) => "<li" + (p ? "" : ' class="sent"') + "><b>" + esc(x.from) + "</b> → " + esc(x.to === "both" ? "author and reviewer" : x.to) + ": " + esc(clip(x.text, 300)) + ' <span class="small">' + (p ? "waits for the next round" : "✓ delivered " + esc(hhmm(Math.max(doneOf(x.id).author || 0, doneOf(x.id).reviewer || 0)))) + "</span></li>";
  return '<details class="inbox"' + (pend.length ? " open" : "") + '><summary>Notes for next round' + (pend.length ? " (" + pend.length + " waiting)" : "") + "</summary>" +
    (pend.length || sent.length ? '<ul class="works">' + pend.map(x => li(x, true)).join("") + sent.map(x => li(x, false)).join("") + "</ul>" : '<div class="small">None waiting. A note here goes at the top of the author\'s next message from the tab.</div>') +
    '<div class="addn"><input data-note="inbox" maxlength="' + INBOX_TEXT + '" placeholder="A note for the next round" aria-label="A note for this column\'s next round"><button data-inboxadd>Add</button></div></details>';
}
function inboxWire(body, k) {
  const b = body.querySelector("[data-inboxadd]"), inp = body.querySelector('[data-note="inbox"]'); if (!b || !inp) return;
  const add = async () => { const v = inp.value.trim(); if (!v) return; inp.value = ""; try { await inboxAdd(colById(k.id) || k, v, "Chris", "author"); } catch (e) { note(String((e && e.message) || e)); } paint(colById(k.id) || k); };
  b.onclick = add; inp.onkeydown = e => { if (e.key === "Enter") add(); };
}
// The clock: the inbox is read now and then, so the column's box shows a note the hidden copy stored.
let inboxTickAt = 0;
async function inboxTick() {
  if (!VIEW || Date.now() - inboxTickAt < 5000) return;
  inboxTickAt = Date.now();
  const before = JSON.stringify(INBOX.items || []);
  await inboxLoad(true);
  if (JSON.stringify(INBOX.items || []) !== before) S.cols.forEach(paint);
}
