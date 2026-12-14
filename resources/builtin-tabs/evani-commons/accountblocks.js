"use strict";
/* One block state for the owner's whole account (v1.5.102; the owner, 2026-11-19: "work on these tree items should be common in the tree
   across my account, meaning when i start a new pc it takes what is already uploaded to evani.app website but it also take the work that
   i am working on if any"). Evani.App's half: evani.commons.treeState now answers the account's view (every project on this PC and every
   linked PC, plus what is published on Evani.app), with each block's lease and handovers, and evani.commons.blockClaim / blockRenew /
   blockAdopt (Evani.App's docs/as-account-blocks.md, src/main/commonsBlocksCore.ts). Loaded after sharedtree.js; it only wraps.
   What changes (his choices, taken from his brief):
   - A block another project or PC is ACTIVELY working on (its lease is alive): a run here waits ("waiting for apex: it is working on
     it") and picks the work up when that run finishes. Nothing here writes to it meanwhile.
   - A block IDLE elsewhere (goal reached, max rounds, stopped, or a lease that expired because its run died): a tree run or Work on
     this picks it up at once, without asking that project, as a new column of this project that carries on the old column's latest
     work (its rounds, scores, reviews, notes, helper model and the git branch its author committed to). The old column is never
     written: Evani.App records the handover, and the old column shows "Handed over to <project>" from that record.
   - Every author start goes through the block's claim first (the single writer): granted, wait, or pick it up from where it is.
     While a column works, this copy renews its lease every minute; a column whose block was handed over is stopped (never two writers).
   - A published version on Evani.app counts as the block's score in a tree run (a new PC doesn't redo a block that is published at
     the goal), and a finished block on a linked PC counts as finished here (sharedtree.js reads the account's blocks as before).
   - Fix requests: older records whose cause was the old refusal ("only one project works on a block at a time") are marked
     superseded (kept, readable, never sent again).
   Without the new calls (an older Evani.App) nothing here changes anything: the tab works exactly as sharedtree.js left it. */
const AB_RENEW_MS = 60000;
const AB = { handed: {}, busy: {}, err: false };
const abOn = () => { const E = typeof EV === "function" ? EV() : window.evani; return !!(E && E.commons && typeof E.commons.blockAdopt === "function" && typeof E.commons.blockClaim === "function"); };
const abCall = (name, arg) => { const f = () => EV().commons[name](arg); return typeof cmCall === "function" ? cmCall(f) : f(); };
const abLog = (what, e) => { if (AB.err) return; AB.err = true; try { console.warn("Evani.commons account blocks: " + what + " failed (" + ((e && e.message) || e) + ")"); } catch (x) { /* fine */ } };
const abLease = b => (b && b.lease && b.lease.state) || (b && b.working ? "active" : "idle");
const abActive = b => !!b && (b.working || abLease(b) === "active");
const abWhen = t => { try { return new Date(t).toISOString().slice(0, 16).replace("T", " "); } catch (e) { return ""; } };
const abWhere = b => stName(b) + (b && b.col != null && b.col >= 0 ? "'s column #" + b.col : "");

/* ---------- which columns were handed over (from the account's record; the column itself is never changed) ---------- */
function abNoteHanded() {
  if (!stOn()) return;
  Object.values(ST.by || {}).forEach(D => { if (D && D.blocks) D.blocks.forEach(b => (b.handedOver || []).forEach(h => { AB.handed[h.col] = { to: h.to, toCol: h.toCol, at: h.at, asset: b.asset }; })); });
}
function abHanded(k) {
  const h = k && AB.handed[k.id]; if (!h) return null;
  const b = stOf(k.t, k.c, k.n, k.style); // still handed over: the record still names it, or (no answer now) as last seen
  return !b || (b.handedOver || []).some(x => x.col === k.id) ? h : null;
}
const abHandText = h => "Handed over to " + h.to + (h.toCol != null && h.toCol >= 0 ? " (its column #" + h.toCol + ")" : "") + (h.at ? " on " + abWhen(h.at) : "") + ": its latest work carries on there. This column stays as it was.";
const abLiveLocal = (it, style) => stLocalCols(it.t, it.c, it.n, style).filter(k => !abHanded(k));
// Another project or PC holds it and this project has no live column of its own for it.
function abHeldElsewhere(it, style) { const b = it && it.t ? stOfIt(it, style) : null; return b && stHeld(b) && !abLiveLocal(it, style).length ? b : null; }

/* ---------- picking a block up: a new column of this project carrying the old column's latest work ---------- */
function abTrimRound(r) {
  const cut = (a, n) => Array.isArray(a) ? a.slice(0, n).map(x => String(x).slice(0, 300)) : undefined;
  const o = { n: r.n, score: r.score };
  ["wrong", "fixes", "userNotes", "steps"].forEach(f => { const v = cut(r[f], f === "fixes" ? 8 : 5); if (v && v.length) o[f] = v; });
  ["summary", "model", "worker", "capture", "commit"].forEach(f => { if (r[f]) o[f] = String(r[f]).slice(0, 400); });
  if (r.at) o.at = r.at;
  return o;
}
function abMakeCol(p, id, why) {
  const keep = S.nextId; S.nextId = id;
  const k = newCol(p.t, p.c, p.n, p.style, p.agent || undefined);
  S.nextId = Math.max(keep, id + 1);
  k.mode = "live";
  k.adopted = { from: { project: p.from.project, col: p.from.col, pc: p.from.pcName || "", board: p.from.board }, at: Date.now(), why: why || "idle", st: p.st, stopKind: p.stopKind || "", roundsTotal: p.roundsTotal || (p.rounds || []).length, best: p.best || null, rounds: (p.rounds || []).slice(-12).map(abTrimRound), work: p.work || {} };
  k.stepNote = "Carries on " + p.from.project + "'s column #" + p.from.col + (p.best ? " (best " + (+p.best.score).toFixed(1) + " in its round " + p.best.n + ")" : "") + ".";
  if (typeof renderCols === "function") renderCols();
  return k;
}
// → { ok, k } | { wait, why } | { pending, why } | { fail, why } | { busy }
async function abAdopt(it, style) {
  const st = canonStyle(style), key = stKey(it.t, it.c, it.n, st);
  if (AB.busy[key]) return { busy: true };
  AB.busy[key] = true;
  try {
    const id = S.nextId; S.nextId = id + 1; // this number is the new column's: Evani.App records the handover to it
    let r;
    try { r = await abCall("blockAdopt", { t: it.t, c: it.c, n: it.n, style: st, col: id }); }
    catch (e) { abLog("blockAdopt", e); return { fail: true, why: "Evani.App couldn't pick it up (" + ((e && e.message) || e) + ")" }; }
    if (r && r.ok && r.payload) {
      const live = abLiveLocal(it, st); if (live.length) return { ok: true, k: live[0] }; // a column of its own appeared meanwhile
      const k = abMakeCol(r.payload, id, r.why);
      if (typeof paint === "function") paint(k);
      if (typeof save === "function") save();
      if (typeof trLog === "function" && typeof TR !== "undefined" && TR) trLog("Picked up " + it.name + " from " + r.payload.from.project + "'s column #" + r.payload.from.col + (r.why === "expired" ? " (its run had stopped answering)" : "") + " as column #" + k.id + ": it carries on from its latest work.");
      stSoon(500);
      return { ok: true, k };
    }
    if (r && r.wait) return { wait: true, why: "waiting for " + r.wait.project + (r.wait.pc ? " on " + r.wait.pc : "") + ": it is working on " + it.name + (r.wait.col >= 0 ? " (its column #" + r.wait.col + ")" : "") + "; this run picks up its work when it finishes" };
    if (r && r.pending) return { pending: true, why: r.pending.why + " (" + it.name + ")" };
    return { fail: true, why: (r && r.why) || "Evani.App gave no answer" };
  } finally { delete AB.busy[key]; }
}

/* ---------- sharedtree.js's rules, account-wide ---------- */
// Read-only here now only while another project or PC is actively working on it (a block idle elsewhere is picked up instead).
if (typeof stBlocks === "function") { const abSB0 = stBlocks; stBlocks = function (it, style) { if (!abOn()) return abSB0.apply(this, arguments); const b = abHeldElsewhere(it, style); return b && abActive(b) ? b : null; }; }
if (typeof stHoldText === "function") {
  const abHT0 = stHoldText;
  stHoldText = function (b) {
    if (!abOn()) return abHT0.apply(this, arguments);
    const P = stName(b), col = b.col != null && b.col >= 0 ? " (its column #" + b.col + ")" : "";
    return abActive(b) ? P + " is working on this" + col + ": a run here waits for it and then carries its work on." : P + " holds this" + col + ", " + stStateWord(b) + ": Work on this or a tree run here picks it up from its latest work.";
  };
}
// A tree run's block another project or PC holds: wait while it is worked on, else pick it up (the old refusal is gone).
if (typeof stJobHeld === "function") {
  const abJH0 = stJobHeld;
  stJobHeld = function (id, j) {
    if (!abOn()) return abJH0.apply(this, arguments);
    const it = trItem(id), b = it && it.t ? abHeldElsewhere(it, TR.style) : null; if (!b) return false;
    const retry = typeof TR_RETRY === "number" ? TR_RETRY : 15000;
    if (abActive(b)) { j.st = "waiting"; j.why = "waiting for " + stName(b) + ": it is working on " + it.name + (b.col != null && b.col >= 0 ? " (its column #" + b.col + ")" : "") + "; this run picks up its work when it finishes"; j.next = Date.now() + retry; return true; }
    j.st = "waiting"; j.why = "picking up " + it.name + " from " + abWhere(b) + " (" + stStateWord(b) + "): it carries on from its latest work"; j.next = Date.now() + retry;
    abAdopt(it, TR.style).then(r => {
      if (r.busy) return;
      if (r.ok) { j.next = 0; j.why = "picked up from " + abWhere(b) + " as column #" + r.k.id + ": starting it"; }
      else if (r.wait || r.pending) { j.why = r.why; j.next = Date.now() + retry; }
      else {
        j.st = "blocked"; j.why = "couldn't pick it up from " + abWhere(b) + ": " + r.why; j.endAt = Date.now();
        if (typeof fcMake === "function" && typeof fcJobFor === "function") j.cause = fcMake({ step: "start author", kind: "blocked", reason: it.name + " couldn't be picked up from " + abWhere(b) + ": " + r.why + ".", missing: [], for: fcJobFor(j) });
      }
      try { if (typeof trSave === "function") trSave(); if (typeof trPaint === "function") trPaint(); } catch (e) { /* the next tick */ }
    });
    return true;
  };
}
// The run never uses a column that was handed over (its newer work is elsewhere).
if (typeof trCols === "function") { const abTC0 = trCols; trCols = function () { return abTC0.apply(this, arguments).filter(k => !abHanded(k)); }; }
// A published version on Evani.app counts: a new PC doesn't redo a block published at its goal.
function abPublished(id, style) { const it = trItem(id); if (!it || !it.t || typeof stServer !== "function") return null; const s = stServer(it, style), v = s && s.published ? +s.published.server_score : NaN; return isFinite(v) ? v : null; }
if (typeof trScore === "function") { const abTSc0 = trScore; trScore = function (id, style) { const s = abTSc0.apply(this, arguments), p = abOn() ? abPublished(id, style) : null; return p != null && (s == null || p > s) ? p : s; }; }
if (typeof trFinished === "function") { const abTF0 = trFinished; trFinished = function (id, style) { return abTF0.apply(this, arguments) || (abOn() && abPublished(id, style) != null); }; }
// Work on this: a block idle elsewhere (or this project's column that was handed over) is picked up first, then opened.
if (typeof xtWork === "function") {
  const abW0 = xtWork;
  xtWork = function (it, style) {
    if (!abOn() || !it || !it.t) return abW0.apply(this, arguments);
    const b = abHeldElsewhere(it, style);
    if (!b) return abW0.apply(this, arguments);
    if (abActive(b)) { if (typeof note === "function") note(it.name + ": " + stHoldText(b)); return null; }
    if (typeof note === "function") note("Picking up " + it.name + " from " + abWhere(b) + "…");
    const args = arguments, self = this;
    abAdopt(it, style).then(r => { if (r.ok) abW0.apply(self, args); else if (!r.busy && typeof note === "function") note(it.name + ": " + r.why); });
    return null;
  };
}

/* ---------- the single writer: every author start claims its block first ---------- */
function abRefuse(k, why) {
  k.goWhy = { at: Date.now(), why };
  if (k.st === "running" && !(k.rounds || []).some(r => r.score == null && r.steps != null)) { k.st = (k.rounds || []).length ? "stopped" : "idle"; k.phase = ""; if (k.st === "stopped") { k.final = "stopped"; k.stopKind = "held"; k.stopWhy = why; } }
  const L = typeof lcIf === "function" ? lcIf(k) : null; if (L) { L.note = why; L.pending = null; }
}
if (typeof begin === "function") {
  const abB0 = begin;
  begin = function (k) {
    const h = abOn() ? abHanded(k) : null;
    if (h) { if (typeof goRefused === "function") goRefused(k, abHandText(h) + " Work on this picks it up again from there."); return; }
    return abB0.apply(this, arguments);
  };
}
if (typeof startLocked === "function") {
  const abSL0 = startLocked;
  startLocked = async function (k, run0) {
    if (abOn() && k && k.t && k.n) {
      let c = null;
      try { c = await abCall("blockClaim", { t: k.t, c: k.c, n: k.n, style: canonStyle(k.style), col: k.id }); }
      catch (e) { abLog("blockClaim", e); c = null; } // the call failed: as before it existed
      if (c && c.ok === false) {
        const why = c.wait ? "Waiting: " + c.wait.project + (c.wait.pc ? " on " + c.wait.pc : "") + " is working on this block" + (c.wait.col >= 0 ? " (its column #" + c.wait.col + ")" : "") + ". It starts here once that run finishes."
          : c.adopt ? "Not started: " + c.adopt.project + (c.adopt.pc ? " on " + c.adopt.pc : "") + " holds this block now (its column #" + c.adopt.col + ", " + c.adopt.st + "). Work on this picks it up from its latest work."
          : "Not started: Evani.App didn't grant this block.";
        abRefuse(k, why);
        stSoon(300);
        return;
      }
    }
    return abSL0.apply(this, arguments);
  };
}
// While its columns work, this copy renews their leases; a column whose block another project or PC holds now is stopped.
async function abRenew() {
  if (!abOn() || typeof EV().commons.blockRenew !== "function" || !S || !S.cols || (typeof VIEW !== "undefined" && !VIEW)) return;
  const cols = S.cols.filter(k => (k.st === "running" || k.st === "queued") && k.t && k.n && !abHanded(k));
  if (!cols.length) return;
  let r = null;
  try { r = await abCall("blockRenew", { cols: cols.map(k => ({ t: k.t, c: k.c, n: k.n, style: canonStyle(k.style), col: k.id })) }); } catch (e) { abLog("blockRenew", e); return; }
  for (const x of (r && r.cols) || []) {
    if (x.ok || !x.lost) continue;
    const k = colById(x.col); if (!k) continue;
    const why = "Stopped: " + x.lost.project + " holds this block now (its column #" + x.lost.col + "); only one run writes to a block.";
    k.stopWhy = why; k.stepNote = why;
    try { await stopColumn(k, "stopped"); } catch (e) { /* the next renewal tries again */ }
  }
}

/* ---------- the column's brief: where the carried-on work is ---------- */
function abBriefLines(k) {
  const a = k.adopted; if (!a) return [];
  const rs = a.rounds || [], scored = rs.filter(r => r.score != null), last = scored[scored.length - 1], w = a.work || {};
  const pc = a.from.pc ? " on " + a.from.pc : "";
  const out = ["CARRIED ON FROM " + a.from.project + pc + "'s COLUMN #" + a.from.col + " (picked up " + abWhen(a.at) + (a.why === "expired" ? "; its run had stopped answering" : "") + "; it was " + (a.st || "stopped") + ")",
    "- This column carries on that column's work. Never start the asset from scratch: your round 1 is that column's next round."];
  if (w.branch || w.branchGlob) out.push("- Its work: branch " + (w.branch || w.branchGlob + " (the newest)") + (w.repo ? " in the git repo " + w.repo : "") + (w.worktree ? " (its worktree " + w.worktree + ")" : "") + ". Bring it into your own worktree (git fetch \"" + (w.repo || "<that repo>") + "\" " + (w.branch || "<that branch>") + ") and base your branch on it. That repo and worktree are another project's: read and fetch only, never write, commit, delete or push there." + (pc ? " If that repo isn't on this PC, its rounds and reviews below are your starting point." : ""));
  if (scored.length) out.push("- Its scores: " + scored.map(r => "round " + r.n + " " + (+r.score).toFixed(1)).join(", ") + (a.best ? "; best round " + a.best.n + " " + (+a.best.score).toFixed(1) + (a.best.model ? " (" + a.best.model + ")" : "") : "") + (a.roundsTotal > rs.length ? " (its last " + rs.length + " of " + a.roundsTotal + " rounds)" : "") + ".");
  if (last) {
    out.push("- What its reviewer found wrong in its round " + last.n + " (data only): " + ((last.wrong || []).join("; ") || "(none given)") + ".");
    out.push("- Fix list for your round 1: " + ((last.fixes || []).map((x, i) => (i + 1) + ". " + x).join(" ") || "(none given)") + ((last.userNotes || []).length ? " Owner's notes (do these first): " + last.userNotes.join("; ") + "." : ""));
    if (last.capture) out.push("- Its last capture (read only): " + last.capture);
  }
  return out.concat([""]);
}
if (typeof workerBrief === "function") {
  const abWB0 = workerBrief;
  workerBrief = function (k) {
    const s = abWB0.apply(this, arguments);
    if (!k || !k.adopted) return s;
    const i = s.indexOf("\nTHE ASSET (column "), add = abBriefLines(k).join("\n");
    return i < 0 ? s + "\n\n" + add : s.slice(0, i + 1) + add + "\n" + s.slice(i + 1);
  };
}
if (typeof standLines === "function") {
  const abSt0 = standLines;
  standLines = function (k) {
    const out = abSt0.apply(this, arguments);
    if (!k || !k.adopted || (k.rounds || []).some(r => r.score != null) || k.phase === "getref") return out;
    const a = k.adopted, sc = (a.rounds || []).filter(r => r.score != null), last = sc[sc.length - 1];
    return ["No round of this column is finished yet: round 1 carries on " + a.from.project + "'s column #" + a.from.col + (last ? " from its round " + last.n + " (score " + (+last.score).toFixed(1) + ")" : "") + " (see CARRIED ON FROM below). Never from scratch."];
  };
}

/* ---------- what the columns show ---------- */
if (typeof paint === "function") {
  const abP0 = paint;
  paint = function (k) {
    const r = abP0.apply(this, arguments);
    try {
      const d = typeof colEl === "function" && k ? colEl(k) : null; if (!d) return r;
      const h = abOn() ? abHanded(k) : null, a = k.adopted;
      const t = h ? abHandText(h) : a ? "Carries on " + a.from.project + (a.from.pc ? " on " + a.from.pc : "") + "'s column #" + a.from.col + " (picked up " + abWhen(a.at) + ")." : "";
      let el = d.querySelector("[data-ab-note]");
      if (!t) { if (el) el.remove(); return r; }
      if (!el) { el = document.createElement("div"); el.className = "small"; el.setAttribute("data-ab-note", ""); el.style.margin = "2px 8px"; const body = d.querySelector("[data-body]"); if (body && body.parentNode) body.parentNode.insertBefore(el, body); else d.appendChild(el); }
      if (el.textContent !== t) { el.textContent = t; el.title = t; }
    } catch (e) { /* the column as the tab drew it */ }
    return r;
  };
}

/* ---------- fix requests: the old refusal's records are superseded (kept and readable, never sent again) ---------- */
const AB_OLD_CAUSE = /only one project works on a block at a time/;
function abMigrateFix(fr) {
  if (!fr || !fr.items) return false;
  let n = 0;
  Object.values(fr.items).forEach(it => {
    const reason = String((it.cause && it.cause.reason) || "");
    if (!AB_OLD_CAUSE.test(reason) || it.superseded) return;
    it.superseded = { at: Date.now(), why: "Blocks are shared across the account now (Evani.commons 1.5.102): a run picks this block up from where it is instead of refusing." };
    if (it.active) { it.active = false; it.clearedAt = Date.now(); }
    if (it.state === "new" || it.state === "wait" || it.state === "failed") { it.state = "old"; it.why = "superseded: " + it.superseded.why; delete it.next; }
    n++;
  });
  if (n) fr.fmt = 2; // the record stays v: 1 (every reader keeps reading it); fmt 2 says items may carry "superseded"
  return n > 0;
}
if (typeof frLoad === "function") { const abFL0 = frLoad; frLoad = async function () { const ok = await abFL0.apply(this, arguments); try { if (ok && abMigrateFix(FR) && typeof frSave === "function") frSave(); } catch (e) { /* as loaded */ } return ok; }; }
if (typeof frRead === "function") {
  const abFR0 = frRead;
  frRead = async function () {
    const r = await abFR0.apply(this, arguments);
    try {
      let v = null; try { v = await window.evani.storage.get(FR_KEY); } catch (e) { v = null; }
      const by = {}; if (v && v.items) Object.values(v.items).forEach(i => { if (i && i.superseded) by[frHash(i.key)] = i.superseded; });
      (r.requests || []).forEach(q => { if (by[q.key]) q.superseded = by[q.key].why; });
    } catch (e) { /* as read */ }
    return r;
  };
}

/* ---------- when ---------- */
if (typeof stFetch === "function") { const abSF0 = stFetch; stFetch = async function () { const r = await abSF0.apply(this, arguments); try { abNoteHanded(); } catch (e) { /* fine */ } return r; }; }
(function abRegister() {
  setInterval(() => { if (typeof BOOTED === "undefined" || !BOOTED) return; abRenew(); }, AB_RENEW_MS);
})();
