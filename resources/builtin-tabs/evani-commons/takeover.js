"use strict";
/* Run again takes the block over (v1.5.109; from Evani.Dev 800a05ba, reviewed and changed in Evani.App; Chris, 2026-11-21: "My laptop is down so anything held by holy hell is going to
   need to be over written, also just because it is on another laptop does not mean run again should not work").
   What he saw: columns #69 (Soil, dark loam), #73 (Sun and moon discs) and #77 (Distance fog) stopped with "Not started: Holy Hell on
   LAPTOP on LAPTOP holds this block now (its column #33, idle). Work on this picks it up from its latest work." The
   laptop is dead, so nothing there will ever let go; Run again refused for good.
   Why: Evani.App's account-wide block record (Evani.App docs/as-account-blocks.md) answers a column's start (evani.commons.blockClaim,
   accountblocks.js startLocked) with "adopt" when another project or PC holds the block and is idle there, and accountblocks.js turned
   that into a refusal: only Work on this in the Tree (a NEW column) could pick the block up. restart_column (restartcol.js rcHeld) refused
   the same way.
   What this file changes (loaded last; it only wraps, as accountblocks.js does):
   - Run again / Go (and an agent's restart_column) on a column of this project whose block another project or PC holds, idle or with a
     run that stopped answering: the tab picks the block up INTO THIS COLUMN first (evani.commons.blockAdopt with this column's number,
     the proper hand-over: Evani.App records it, the old column is never written), keeps every round of this column, adds the other
     column's latest work to its brief (accountblocks.js's "CARRIED ON FROM" lines: rounds, scores, fix list, branch), and then starts
     as usual. The column says plainly what it took over: "Taken over from Holy Hell on LAPTOP's column #33 ...".
   - A column of this project that was handed over to another project or PC is taken back the same way by its own Run again.
   - Kept: one writer per block. A block another project or PC is ACTIVELY working on (its lease is alive) is still waited for; that run
     ends or its lease runs out (20 min without a sign of life, so a dead PC frees it by itself). The send guards (one round is never sent
     twice) are untouched: nothing here reads or writes a send.
   - A holder PC that is gone: once it has been silent for a full lease (20 min), Evani.App hands its block over even when its last
     snapshot carried no copy of the work (src/main/commonsBlocksCore.ts adopt: what is known of it, its score and round count). Before
     that the pick-up answers "pending": the column is not started and says plainly when Run again can take it over.
   - "<project> on <PC> on <PC>": the PC is named once (Evani.App now leaves pc out when the project's name says it; tkWho/tkDedupe
     cover an older answer).
   - Evani.App review (1.5.109): the take-over line never covers a column's "Handed over to" line or a running column's own note.
   Without evani.commons.blockAdopt (an older Evani.App) nothing here changes anything. */
const TK_KEEP = 20;
const TK = { busy: {}, log: [] };
const tkC = () => { const E = typeof EV === "function" ? EV() : window.evani; return E && E.commons ? E.commons : null; };
const tkOn = () => { const C = tkC(); return !!(C && typeof C.blockAdopt === "function" && (typeof C.blockCheck === "function" || typeof C.blockClaim === "function")); };
const tkCall = (name, arg) => { const f = () => tkC()[name](arg); return typeof cmCall === "function" ? cmCall(f) : f(); };
const tkReq = k => ({ t: k.t, c: k.c, n: k.n, style: canonStyle(k.style || "photoreal"), col: k.id });
const tkErr = e => String((e && e.message) || e || "no answer").slice(0, 200);
// "Holy Hell on LAPTOP" with pc "LAPTOP": the PC is named once.
function tkWho(project, pc) { const p = String(project || "another project"), q = String(pc || ""); return q && p !== q && !p.endsWith(" on " + q) ? p + " on " + q : p; }
const tkDedupe = s => typeof s === "string" ? s.replace(/ on ([^()]+?) on \1(?=$|[\s(.,:;'])/g, " on $1") : s;
const tkWhen = t => { try { return new Date(t).toISOString().slice(0, 16).replace("T", " "); } catch (e) { return ""; } };

/* ---------- the take-over: Evani.App's own check and pick-up, into this column ---------- */
// → { ok: true } (free, or this column's own), { ok: true, took } (taken over now), { ok: false, wait } (someone is working on it),
//   { ok: false, why } (not taken over: pending or refused; nothing started)
function tkTakeOver(k) {
  if (!tkOn() || !k || !k.t || !k.n) return Promise.resolve({ ok: true });
  if (TK.busy[k.id]) return TK.busy[k.id]; // one take-over per column at a time: a second start waits for the first's answer
  const p = tkTakeOver0(k).finally(() => { delete TK.busy[k.id]; });
  TK.busy[k.id] = p;
  return p;
}
async function tkTakeOver0(k) {
  const C = tkC(), req = tkReq(k);
  let c = null;
  // blockCheck is read only (1.5.103+); an Evani.App with only blockClaim: a claim that is granted is the start's own claim anyway
  try { c = await tkCall(typeof C.blockCheck === "function" ? "blockCheck" : "blockClaim", req); }
  catch (e) { return { ok: true }; } // the check failed: the start's own claim decides, as before this file
  if (!c || c.ok !== false) return { ok: true };
  if (c.wait) return { ok: false, wait: c.wait };
  if (!c.adopt) return { ok: true };
  let r = null;
  try { r = await tkCall("blockAdopt", req); }
  catch (e) { return { ok: false, why: "Run again couldn't take this block over from " + tkWho(c.adopt.project, c.adopt.pc) + ": Evani.App answered " + tkErr(e) + ". Nothing was started; press Run again in a minute." }; }
  if (r && r.ok && r.payload) return { ok: true, took: { payload: r.payload, why: r.why === "expired" ? "expired" : "idle", from: c.adopt } };
  if (r && r.ok === false && r.none && /already holds/.test(String(r.why || ""))) return { ok: true };
  if (r && r.wait) return { ok: false, wait: r.wait };
  const who = tkWho(c.adopt.project, c.adopt.pc);
  if (r && r.pending) return { ok: false, pending: true, why: "Not started yet: Run again asked " + (r.pending.pc || who) + " to hand this block over (" + who + " holds it, its column #" + c.adopt.col + "), and that PC hasn't answered. If it is switched off, Run again takes the block over once that PC has been silent for 20 minutes; nothing here was changed." };
  return { ok: false, why: "Not started: Run again couldn't take this block over from " + who + " (" + String((r && r.why) || "Evani.App gave no answer").slice(0, 200) + "). Nothing was changed." };
}
function tkTrimRound(r) {
  const cut = (a, n) => Array.isArray(a) ? a.slice(0, n).map(x => String(x).slice(0, 300)) : undefined;
  const o = { n: r.n, score: r.score };
  ["wrong", "fixes", "userNotes", "steps"].forEach(f => { const v = cut(r[f], f === "fixes" ? 8 : 5); if (v && v.length) o[f] = v; });
  ["summary", "model", "worker", "capture", "commit"].forEach(f => { if (r[f]) o[f] = String(r[f]).slice(0, 400); });
  if (r.at) o.at = r.at;
  return o;
}
// The other column's latest work goes on THIS column (its own rounds stay): accountblocks.js's k.adopted (the brief's CARRIED ON FROM
// lines and the column's note read it), plus k.takenOver, what the column shows and the log keeps.
function tkApply(k, took) {
  const p = took.payload, f = p.from || {}, at = Date.now();
  k.adopted = { from: { project: f.project || took.from.project, col: f.col != null ? f.col : took.from.col, pc: f.pcName || "", board: f.board || "" }, at, why: took.why, st: p.st || took.from.st || "", stopKind: p.stopKind || "", roundsTotal: p.roundsTotal || (p.rounds || []).length, best: p.best || null, rounds: (p.rounds || []).slice(-12).map(tkTrimRound), work: p.work || {}, into: k.id };
  const who = tkWho(k.adopted.from.project, k.adopted.from.pc);
  k.takenOver = { from: who, col: k.adopted.from.col, at, why: took.why, st: k.adopted.st, best: p.best && p.best.score != null ? +p.best.score : null, bestRound: p.best ? p.best.n : null };
  const text = tkText(k);
  k.stepNote = text;
  delete k.goWhy;
  if (k.final === "stopped" && k.stopKind === "held") { delete k.stopKind; k.stopWhy = ""; }
  if (typeof AB === "object" && AB && AB.handed) delete AB.handed[k.id]; // its own hand-over (if any) is undone: the block is this column's again
  TK.log.unshift({ at, col: k.id, item: k.n, style: canonStyle(k.style || "photoreal"), from: who, fromCol: k.adopted.from.col, why: took.why });
  TK.log.length = Math.min(TK.log.length, TK_KEEP);
  if (typeof note === "function") try { note("Column #" + k.id + " (" + k.n + "): " + text); } catch (e) { /* the column shows it */ }
  return text;
}
function tkText(k) {
  const t = k.takenOver; if (!t) return "";
  return "Taken over from " + t.from + "'s column #" + t.col + (t.st ? " (" + t.st + ")" : "") + " on " + tkWhen(t.at) + (t.why === "expired" ? "; that PC had stopped answering" : "") + ". Its latest work" + (t.best != null ? " (best " + t.best.toFixed(1) + (t.bestRound != null ? ", its round " + t.bestRound : "") + ")" : "") + " carries on in this column; every round of this column is kept.";
}
// Not started: the plain reason on the column (the same shape as accountblocks.js's refusal).
function tkRefuse(k, why) {
  k.goWhy = { at: Date.now(), why };
  if (k.st === "running" && !(k.rounds || []).some(r => r.score == null && r.steps != null)) { k.st = (k.rounds || []).length ? "stopped" : "idle"; k.phase = ""; if (k.st === "stopped") { k.final = "stopped"; k.stopKind = "held"; k.stopWhy = why; } }
  k.stepNote = why;
  const L = typeof lcIf === "function" ? lcIf(k) : null; if (L) { L.note = why; L.pending = null; }
}

/* ---------- where a start goes through ---------- */
// Every author start (Go, Run again, Go all, a tree run, a restart): the block is taken over first when another project or PC holds it idle.
if (typeof startLocked === "function") {
  const tkSL0 = startLocked;
  startLocked = async function (k) {
    let r = null;
    try { r = await tkTakeOver(k); } catch (e) { r = null; }
    if (r && r.took) { tkApply(k, r.took); if (typeof save === "function") save(); }
    else if (r && r.ok === false && !r.wait) { tkRefuse(k, r.why); if (typeof paint === "function") try { paint(k); } catch (e) { /* the next paint */ } if (typeof save === "function") save(); return; }
    const out = await tkSL0.apply(this, arguments);
    if (k) { if (k.goWhy && k.goWhy.why) k.goWhy.why = tkDedupe(k.goWhy.why); if (k.stopWhy) k.stopWhy = tkDedupe(k.stopWhy); if (k.stepNote) k.stepNote = tkDedupe(k.stepNote); }
    return out;
  };
}
// Run again on this project's column that was handed over elsewhere (accountblocks.js begin refuses it): take it back, then start.
if (typeof begin === "function") {
  const tkB0 = begin;
  begin = function (k) {
    const h = k && tkOn() && typeof abHanded === "function" && k.st !== "running" && k.st !== "queued" ? abHanded(k) : null;
    if (!h) return tkB0.apply(this, arguments);
    k.stepNote = "Taking this block back from " + tkDedupe(h.to) + (h.toCol != null && h.toCol >= 0 ? " (its column #" + h.toCol + ")" : "") + "…";
    tkTakeOver(k).then(r => {
      if (r.took) { tkApply(k, r.took); tkB0.call(null, k); }
      else if (r.ok) { if (typeof AB === "object" && AB && AB.handed) delete AB.handed[k.id]; tkB0.call(null, k); }
      else tkRefuse(k, r.wait ? "Waiting: " + tkWho(r.wait.project, r.wait.pc) + " is working on this block" + (r.wait.col >= 0 ? " (its column #" + r.wait.col + ")" : "") + ". Run again takes it over once that run finishes (or stops answering for 20 minutes)." : r.why);
      try { if (typeof paint === "function") paint(k); if (typeof save === "function") save(); } catch (e) { /* the next paint */ }
    }, () => { /* the column stays as it was */ });
  };
}
// An agent's restart_column (restartcol.js): a block idle elsewhere is taken over (saved on the board) instead of refused.
if (typeof rcHeld === "function") {
  const tkRH0 = rcHeld;
  rcHeld = async function (k) {
    if (!tkOn() || !k || !k.t || !k.n) return tkRH0.apply(this, arguments);
    let r = null;
    try { r = await tkTakeOver(k); } catch (e) { r = null; }
    if (r && r.took) {
      const id = k.id;
      if (typeof withState === "function") await withState(() => { const x = typeof colById === "function" ? colById(id) : null; if (x) tkApply(x, r.took); }, true);
      else tkApply(k, r.took);
      return "";
    }
    if (r && r.ok === false && !r.wait) return r.why;
    return tkDedupe(await tkRH0.apply(this, arguments));
  };
}
// The brief: a column that took a block over keeps its own rounds, so "your round 1 is that column's next round" becomes "carry on from
// the better of the two".
if (typeof abBriefLines === "function") {
  const tkBL0 = abBriefLines;
  abBriefLines = function (k) {
    const out = tkBL0.apply(this, arguments);
    if (!k || !k.takenOver || !out.length) return out;
    const own = (k.rounds || []).filter(r => r && r.score != null), best = own.length ? Math.max.apply(null, own.map(r => +r.score)) : null;
    out[0] = tkDedupe(out[0]).replace(/^CARRIED ON FROM /, "TAKEN OVER FROM ");
    if (out.length > 1) out[1] = "- Run again on this PC took the block over into this column" + (k.takenOver.why === "expired" ? " (that PC had stopped answering)" : "") + ". This column keeps its own " + own.length + " scored round" + (own.length === 1 ? "" : "s") + (best != null ? " (best " + best.toFixed(1) + ")" : "") + ". Carry on from the better of the two: this column's own best round or that column's work below. Never start from scratch.";
    return out;
  };
} else if (typeof workerBrief === "function") {
  // a tab without accountblocks.js: the same lines, short
  const tkWB0 = workerBrief;
  workerBrief = function (k) {
    const s = tkWB0.apply(this, arguments);
    if (!k || !k.takenOver || !k.adopted || typeof s !== "string") return s;
    const a = k.adopted, w = a.work || {}, sc = (a.rounds || []).filter(r => r.score != null), last = sc[sc.length - 1];
    const lines = ["TAKEN OVER FROM " + k.takenOver.from + "'s COLUMN #" + k.takenOver.col + " (" + tkWhen(k.takenOver.at) + ")",
      "- Carry on from the better of this column's own best round and that column's work. Never start from scratch."];
    if (w.branch) lines.push("- Its work: branch " + w.branch + (w.repo ? " in the git repo " + w.repo : "") + " (read and fetch only; if that repo isn't on this PC, the rounds below are your starting point).");
    if (sc.length) lines.push("- Its scores: " + sc.map(r => "round " + r.n + " " + (+r.score).toFixed(1)).join(", ") + ".");
    if (last && (last.fixes || []).length) lines.push("- Its last fix list: " + last.fixes.map((x, i) => (i + 1) + ". " + x).join(" "));
    return s + "\n\n" + lines.join("\n") + "\n";
  };
}
// The Workshop card's note row (the one line a card leads with): the take-over line for a day, unless a warning or a stop needs the row.
const TK_SHOW_MS = 24 * 3600 * 1000;
if (typeof wsNote === "function") {
  const tkWN0 = wsNote;
  wsNote = function (k) {
    const r = tkWN0.apply(this, arguments);
    // A warning, a stop or a final line keeps the row; a running column's own note stays first, with the take-over line after it
    // (Evani.App review, 1.5.109: the proposal replaced that note for a day).
    try {
      if (!k || !k.takenOver || Date.now() - k.takenOver.at > TK_SHOW_MS || (typeof abHanded === "function" && abHanded(k))) return r;
      if (!r) return { t: tkText(k), cls: "" };
      if (!r.cls && (k.st === "running" || k.st === "queued") && r.t && r.t.indexOf("Taken over from") < 0) return { t: r.t + " · " + tkText(k), cls: "" };
      return r;
    } catch (e) { return r; }
  };
}
// What the column shows: accountblocks.js's note ("Carries on ...") becomes the plain take-over line; without it, the line is added here.
if (typeof paint === "function") {
  const tkP0 = paint;
  paint = function (k) {
    const r = tkP0.apply(this, arguments);
    try {
      // A column handed over again since: accountblocks.js's "Handed over to" line stays (Evani.App review, 1.5.109).
      if (k && typeof abHanded === "function" && abHanded(k)) return r;
      const d = k && k.takenOver && typeof colEl === "function" ? colEl(k) : null; if (!d) return r;
      const t = tkText(k);
      let el = d.querySelector("[data-ab-note]") || d.querySelector("[data-tk-note]");
      if (!el) { el = document.createElement("div"); el.className = "small"; el.setAttribute("data-tk-note", ""); el.style.margin = "2px 8px"; const body = d.querySelector("[data-body]"); if (body && body.parentNode) body.parentNode.insertBefore(el, body); else d.appendChild(el); }
      el.setAttribute("data-tk-note", "");
      if (el.textContent !== t) { el.textContent = t; el.title = t; }
    } catch (e) { /* the column as the tab drew it */ }
    return r;
  };
}
