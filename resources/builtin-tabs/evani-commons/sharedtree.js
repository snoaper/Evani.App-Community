"use strict";
/* The shared Tree (v1.5.76; the owner, 2026-11-14: "The Tree is common across all projects even if not uploaded, and then its the workshop
   that is project specific"; on two projects and one block: "only one project can work on a block at a time so once it is in the workshops
   plan then it should"). Evani.App's half: evani.commons.treeState({ style }) (docs/EVANI_COMMONS.md "The shared Tree"; Evani.App's
   docs/evani-commons.md 5.11): read only, no click, one block per asset and look that any project's board has (or had) a column for, with
   the project that holds it, its column, state, rounds, best trusted score and whether it is at that project's goal.
   What this file changes (loaded last; it only wraps, as treerun.js and failcause.js do):
   - The Tree, the Catalogue list and the Selected asset panel (tree.js xtInfo, blocks.js blockInfo / blockReady / blockReason, the cards'
     column number, the Tree header's count and goal) read a block from the shared answer when ANOTHER project holds it (own false), so a
     block finished in another project shows as done here with its score. This project's own blocks keep reading S.cols (the same data,
     only fresher); the Workshop keeps S.cols for everything.
   - A block another project's Workshop holds (own false, inWorkshop true) is shown read-only: its card has no column of this project (no
     jump, no View, no Browse versions), Work on this, Build tree and Improve tree never add a column for it or start it, and they say which
     project holds it ("Evani.Dev is working on this"). A tree run that needs it counts it by its shared state: done there is done here;
     working there, the job waits ("waiting for Evani.Dev"); held there but not being worked on, the job is blocked with that project named
     (failcause.js's cause, so it is never silent). A block no Workshop holds any more (inWorkshop false) is free: its last result shows,
     and this project may work on it.
   - Mixes (blocks.js, v1.5.71): a mix with no scored round of its own is ready once its parts are, and a part may be done in another
     project; a mix another project put together counts by its own shared result.
   - The Selected asset panel's Details list gets one "Project" row (the holding project); nothing else in the layout changes.
   - Without the call (an older Evani.App), or when it fails, nothing here changes anything: the tab works from S.cols exactly as before,
     with no message on screen; a failure is logged once (console) until a call works again.
   - When it is read: when the tab opens and is shown again, when the Tree opens or changes style, on the host's "changed" event, a few
     seconds after this project's board is saved, and every ST_EVERY while the tab is on screen; never two calls at once for a look, never
     closer than ST_GAP. Reading it never starts, stops, wakes, queues or archives anything, here or in another project: what it says about
     other projects is data for display only. */
const ST_GAP = 4000, ST_EVERY = 60000, ST_SAVE_WAIT = 3000;
const ST = { by: {}, busy: {}, at: {}, err: false, timer: 0 };
const stOn = () => { const E = typeof EV === "function" ? EV() : window.evani; return !!(E && E.commons && typeof E.commons.treeState === "function"); };
const stKey = (t, c, n, style) => t + "|" + c + "|" + n + "|" + canonStyle(style);
const stRounds = b => Array.isArray(b.rounds) ? b.rounds.length : +b.rounds || 0;
const stData = style => (stOn() && ST.by[canonStyle(style)]) || null;
// The shared block of an item in a look, or null (no answer yet, no call, or no project has a column for it).
function stOf(t, c, n, style) { const D = stData(style); return D && t ? D.blocks.get(stKey(t, c, n, style)) || null : null; }
const stOfIt = (it, style) => it && it.t ? stOf(it.t, it.c, it.n, style) : null;
const stOfBid = (id, style) => { const n = BLK && BLK.nodes[id]; return n && n.t ? stOf(n.t, n.c, n.n, style) : null; };
// Another project's block (its state counts here) / held by another project's Workshop (read-only here).
const stOther = b => !!b && b.own === false;
const stHeld = b => stOther(b) && b.inWorkshop !== false;
const stScore = b => b && b.score != null && isFinite(+b.score) ? +b.score : null;
function stDone(b) { const s = stScore(b); if (s == null) return false; return b.goal == null ? s >= hdrGoal() - 1e-9 : !!b.atGoal; }
const stName = b => String((b && b.project) || "another project");
const stLocalCols = (t, c, n, style) => { const st = canonStyle(style); return S && S.cols ? S.cols.filter(x => x.t === t && x.c === c && x.n === n && canonStyle(x.style) === st) : []; };
function stStateWord(b) { return b.working ? "working" : b.st === "idle" && !stRounds(b) ? "column added, not started" : (PILL[b.st] || PILL.stopped)[0]; }
// The plain sentence: who holds it and what that means here.
function stHoldText(b) {
  const P = stName(b), col = b.col != null ? " (its column #" + b.col + ")" : "";
  return b.working ? P + " is working on this" + col + ": it can only be worked on there." : P + " holds this in its Workshop" + (b.col != null ? " (column #" + b.col + ", " + stStateWord(b) + ")" : "") + ": only " + P + " can work on it.";
}
function stServer(it, style) {
  const D = stData(style); if (!D || !it || !it.t || !D.server.length) return null;
  let k = ""; try { k = assetKey(it); } catch (e) { return null; }
  return D.server.find(s => s && s.asset === k && canonStyle(s.style || "photoreal") === canonStyle(style)) || null;
}
// A shared block's state in the shape xtInfo / blockInfo return. col stays null: the column belongs to another project (no jump, no View).
function stInfo(b) {
  const score = stScore(b), x = { score, col: null, ext: b };
  if (stDone(b)) return Object.assign(x, { st: "done", text: "done", cls: "done" });
  if (b.working) return Object.assign(x, { st: "running", text: "running", cls: "run" });
  if (b.inWorkshop === false) return Object.assign(x, { st: "none", text: "column removed", cls: "" });
  if (b.st === "idle") return Object.assign(x, { st: "idle", text: "column added, not started", cls: "" });
  return Object.assign(x, { st: "stopped", text: (PILL[b.st] || PILL.stopped)[0], cls: "max" });
}

/* ---------- reading the shared state ---------- */
function stLogOnce(e) {
  if (ST.err) return; ST.err = true;
  try { console.warn("Evani.commons shared tree: evani.commons.treeState failed (" + ((e && e.message) || e) + "); showing this project's own board until it works again."); } catch (x) { /* fine */ }
}
async function stFetch(style) {
  const st = canonStyle(style || "photoreal");
  if (!stOn() || ST.busy[st]) return false;
  ST.busy[st] = true; ST.at[st] = Date.now();
  try {
    const call = () => EV().commons.treeState({ style: st });
    const r = typeof cmCall === "function" ? await cmCall(call) : await call();
    if (!r || !Array.isArray(r.blocks)) throw new Error("no blocks in the answer");
    const blocks = new Map();
    r.blocks.forEach(b => { if (b && b.t && b.c && b.n != null && canonStyle(b.style || st) === st) { const k = stKey(b.t, b.c, b.n, st), o = blocks.get(k); if (!o || (o.own && !b.own)) blocks.set(k, b); } });
    const D = { at: Date.now(), blocks, goal: r.goal != null && isFinite(+r.goal) ? +r.goal : null, goalProject: r.goalProject || "", server: Array.isArray(r.server) ? r.server : [], libraryAt: r.libraryAt || null };
    const sig = JSON.stringify([r.goal, r.blocks, D.server.length]), was = ST.by[st];
    D.sig = sig; ST.by[st] = D; ST.err = false;
    if (!was || was.sig !== sig) stRepaint();
    return true;
  } catch (e) {
    stLogOnce(e);
    if (ST.by[st]) { delete ST.by[st]; stRepaint(); } // as before the call existed: this project's board only
    return false;
  } finally { ST.busy[st] = false; }
}
// The looks in use: the Tree's, every column's and a tree run's.
function stStyles() {
  const s = new Set(["photoreal"]);
  if (typeof XT === "object" && XT && XT.style) s.add(canonStyle(XT.style));
  if (S && S.cols) S.cols.forEach(k => s.add(canonStyle(k.style)));
  if (typeof TR !== "undefined" && TR && TR.style) s.add(TR.style);
  return Array.from(s);
}
// Ask again (each look at most once per ST_GAP; a call already out is not repeated). force: even if the last answer is fresh.
function stRefresh(force) {
  if (!stOn() || typeof BOOTED === "undefined" || !BOOTED) return;
  const now = Date.now();
  stStyles().forEach(st => { const age = now - (ST.at[st] || 0); if (ST.busy[st] || age < ST_GAP) return; if (force || !ST.by[st] || age >= ST_EVERY) stFetch(st); });
}
function stSoon(ms) { clearTimeout(ST.timer); ST.timer = setTimeout(() => stRefresh(true), ms == null ? 300 : ms); }
// The drawing that shows shared state, redrawn once when an answer changes (the clock's own guards: not while a menu or a card has focus).
function stRepaint() {
  if (typeof VIEW !== "undefined" && !VIEW) return;
  try { if (typeof xtTick === "function") xtTick(); } catch (e) { /* the next tick */ }
  try { if (typeof BT === "object" && BT.open && typeof paintBlockTree === "function") paintBlockTree(); } catch (e) { /* the next tick */ }
}

/* ---------- the states: the Tree, the Catalogue list, the Selected asset panel, the gate's view of other projects' blocks ---------- */
if (typeof blockInfo === "function") {
  const stBI0 = blockInfo;
  blockInfo = function (id, style) {
    const b = stOfBid(id, style), n = BLK && BLK.nodes[id];
    if (!stOther(b)) { const I = stBI0.apply(this, arguments); return I.st === "none" && n && stServer(n, style) ? Object.assign({}, I, { text: "on Evani.app" }) : I; } // published, no project works on it
    // a mix another project has a column for but hasn't put together (no score, not working): the mix wording, from the shared parts
    if (n && n.kind === "planned" && stScore(b) == null && !b.working) { const I = stBI0.apply(this, arguments); return Object.assign({}, I, { col: null, ext: b }); }
    return stInfo(b);
  };
}
if (typeof blockReady === "function") {
  const stBR0 = blockReady;
  blockReady = function (id, style, memo) {
    if (stBR0.apply(this, arguments)) return true;
    const b = stOfBid(id, style), n = BLK && BLK.nodes[id];
    if (!stOther(b)) return false;
    if (n && n.kind === "planned" && stScore(b) == null) return false; // its parts were asked above (blocks.js's mix rule, through this function)
    return stDone(b);
  };
}
if (typeof blockReason === "function") {
  const stBRs0 = blockReason;
  blockReason = function (id, style) {
    const b = stOfBid(id, style);
    if (!stOther(b)) return stBRs0.apply(this, arguments);
    const s = stScore(b), g = b.goal != null ? +b.goal : blkGoal();
    return (s == null ? "no trusted score yet" : "best trusted score " + s.toFixed(1) + " of " + g.toFixed(1)) + " · " + (stHeld(b) ? (b.working ? stName(b) + " is working on it" : "held by " + stName(b) + ", " + stStateWord(b)) + (b.col != null ? " (its column #" + b.col + ")" : "") : "its column in " + stName(b) + " was removed");
  };
}
// Never a competing column: the blocks another project holds are left out of "the missing blocks" (blocks.js blocksQueue, Start the missing blocks).
if (typeof missingUnder === "function") {
  const stMU0 = missingUnder;
  missingUnder = function (id, style) { const out = stMU0.apply(this, arguments); return out.filter(x => !stHeld(stOfBid(x, style))); };
}
if (typeof xtInfo === "function") {
  const stXI0 = xtInfo;
  xtInfo = function (it, style) {
    if (it && it.bid && BLK && BLK.nodes[it.bid]) return stXI0.apply(this, arguments); // blockInfo above
    const b = stOfIt(it, style);
    if (stOther(b)) return stInfo(b);
    const I = stXI0.apply(this, arguments);
    if (I.st === "none" && stServer(it, style)) return Object.assign({}, I, { text: "on Evani.app" }); // published, no project works on it
    return I;
  };
}
// The card's column number for another project's block (the card's own number is this project's column; there is none here).
function stColTag(h, b) {
  if (!stHeld(b) || b.col == null || h.indexOf("data-btcol=") >= 0) return h;
  return h.replace('</span></div><div class="btn3">', '</span><span class="small" data-st-col title="' + esc("column #" + b.col + " of " + stName(b)) + '">#' + esc(String(b.col)) + '</span></div><div class="btn3">');
}
if (typeof xtCard === "function") {
  const stXC0 = xtCard;
  xtCard = function (it, style) { const h = stXC0.apply(this, arguments); try { const b = stOfIt(it, style); return b ? stColTag(h, b) : h; } catch (e) { return h; } };
}
if (typeof btCard === "function") {
  const stBC0 = btCard;
  btCard = function (id, style) { const h = stBC0.apply(this, arguments); try { const b = stOfBid(id, style); return b ? stColTag(h, b) : h; } catch (e) { return h; } };
}
// The Tree header: "N of M blocks at the goal (X)" with the shared goal (the goal of the project that holds most of these blocks).
if (typeof xtPaintTree === "function") {
  const stPT0 = xtPaintTree;
  xtPaintTree = function () {
    const r = stPT0.apply(this, arguments);
    try {
      const D = stData(XT.style), o = $("#xtOverlay"), rl = o && o.querySelector("[data-xt-rootline]"), it = o && xtFind(XT.root);
      if (D && rl && it && it.bid) {
        const all = blkUnder(it.bid), done = Array.from(all).filter(b => blockReady(b, XT.style)).length, g = D.goal != null ? D.goal : blkGoal();
        if (all.size) { const t = done + " of " + all.size + " blocks at the goal (" + g.toFixed(1) + ")"; if (rl.textContent !== t) rl.textContent = t; rl.title = D.goal != null && D.goalProject ? "The goal of " + D.goalProject + ", which holds the most of these blocks" : ""; }
      }
    } catch (e) { /* the tab's own line stays */ }
    return r;
  };
}

/* ---------- read-only: Work on this, Build tree and Improve tree never compete with another project ---------- */
// The block another project's Workshop holds, when this project has no column of its own for it (its own column it may always open).
function stBlocks(it, style) { const b = stOfIt(it, style); return stHeld(b) && !stLocalCols(it.t, it.c, it.n, style).length ? b : null; }
if (typeof xtWork === "function") {
  const stW0 = xtWork;
  xtWork = function (it, style) {
    const b = it && it.t ? stBlocks(it, style) : null;
    if (b) { if (typeof note === "function") note(it.name + ": " + stHoldText(b)); return null; }
    return stW0.apply(this, arguments);
  };
}
if (typeof trStart === "function") {
  const stTS0 = trStart;
  trStart = function (rootKey, style) {
    const it = xtFind(rootKey), b = it && it.t ? stBlocks(it, style) : null;
    if (b) return { ok: false, why: it.name + ": " + stHoldText(b) + " Build tree and Improve tree run there." };
    return stTS0.apply(this, arguments);
  };
}
// The blocks of a tree another project holds and has not finished: [{ id, name, b }]
function stHeldIn(rootKey, style) { let T = null; try { T = trTree(rootKey); } catch (e) { return []; } if (!T) return []; return T.ids.map(id => { const it = trItem(id); const b = it && it.t ? stBlocks(it, style) : null; return b && !stDone(b) ? { id, name: it.name, b } : null; }).filter(Boolean); } // done there counts here: not listed
if (typeof xtMenuOpen === "function") {
  const stMO0 = xtMenuOpen;
  xtMenuOpen = function (key) {
    const r = stMO0.apply(this, arguments);
    try {
      const m = document.getElementById("xtMenu"), it = xtFind(key), style = XT.style; if (!m || !it) return r;
      const b = it.t ? stBlocks(it, style) : null;
      if (b) {
        const w = m.querySelector("[data-xt-work]"), nt = m.querySelector(".xtmn");
        if (w) { w.disabled = true; w.title = stHoldText(b); }
        if (nt) nt.textContent = stHoldText(b) + " Its state shows here.";
      }
      const tb = m.querySelector("[data-xt-treerun]");
      if (tb && !tb.hasAttribute("data-tr-show") && !tb.disabled) {
        const rootIt = xtFind(XT.root), rb = rootIt && rootIt.t ? stBlocks(rootIt, style) : null, tn = m.querySelector(".trmn");
        if (rb) { tb.disabled = true; m.querySelectorAll("[data-tr-goal],[data-tr-cap]").forEach(s => { s.disabled = true; }); if (tn) tn.textContent = rootIt.name + ": " + stHoldText(rb) + " Build tree and Improve tree run there."; }
        else { const h = stHeldIn(XT.root, style); if (h.length && tn) tn.textContent += " Blocks another project holds are not started here: the run waits for them (" + h.slice(0, 4).map(x => x.name + ", " + stName(x.b)).join("; ") + (h.length > 4 ? "; " + (h.length - 4) + " more" : "") + ")."; }
      }
      const mr = m.getBoundingClientRect(); if (mr.bottom > innerHeight - 4) m.style.top = Math.max(4, innerHeight - mr.height - 4) + "px";
    } catch (e) { /* the menu as it was */ }
    return r;
  };
}
// The Selected asset panel: the Project row (Details), the other project's column number, and a read-only Work on this.
function stSelSig() {
  const it = typeof XT === "object" && XT.root ? xtFind(XT.root) : null; if (!it || !stOn() || !stData(XT.style)) return "";
  const b = stOfIt(it, XT.style); return JSON.stringify([XT.root, XT.style, WS.xtab, b ? [b.project, b.own, b.inWorkshop, b.col, b.st, b.working] : null, !!stServer(it, XT.style), stLocalCols(it.t, it.c, it.n, XT.style).length]);
}
function stProjectText(it, style) {
  const b = stOfIt(it, style);
  if (b) return stName(b) + (b.inWorkshop === false ? " (its column was removed)" : "");
  if (it.t && stLocalCols(it.t, it.c, it.n, style).length) return (typeof PROJECT_NAME === "string" && PROJECT_NAME) || "This project";
  return stServer(it, style) ? "None (published on Evani.app)" : "None yet";
}
function stSelPatch(a) {
  const it = xtFind(XT.root); if (!it || !stData(XT.style)) return;
  const b = stOfIt(it, XT.style), dl = a.querySelector("dl");
  if (stHeld(b) && b.col != null && !a.querySelector("[data-st-colno]")) {
    const p = a.querySelector(".xsid .pill"); if (p) p.insertAdjacentHTML("afterend", ' <span class="small" data-st-colno>column ' + esc(String(b.col)) + "</span>");
    if (dl && !Array.from(dl.querySelectorAll("dt")).some(d => d.textContent === "Column")) dl.insertAdjacentHTML("beforeend", "<dt>Column</dt><dd>" + esc(String(b.col)) + " · " + esc(stInfo(b).text) + "</dd>");
  }
  if (dl && !dl.querySelector("[data-st-project]")) dl.insertAdjacentHTML("beforeend", '<dt data-st-project>Project</dt><dd data-st-project-v>' + esc(stProjectText(it, XT.style)) + "</dd>");
  const blk = it.t ? stBlocks(it, XT.style) : null, w = a.querySelector('[data-ws-xa="work"]');
  if (blk && w && !w.disabled) {
    w.disabled = true; w.title = stHoldText(blk);
    const acts = a.querySelector(".xsacts"); if (acts && !acts.querySelector("[data-st-why]")) { const d = document.createElement("div"); d.className = "why"; d.setAttribute("data-st-why", ""); d.textContent = stHoldText(blk); acts.appendChild(d); }
  }
}
if (typeof wsSelPaint === "function") {
  const stSP0 = wsSelPaint;
  wsSelPaint = function () {
    const a0 = document.querySelector("#xtOverlay #xtSel"), before = a0 ? a0._h : null;
    const r = stSP0.apply(this, arguments);
    try {
      const a = document.querySelector("#xtOverlay #xtSel"); if (!a) return r;
      const sig = stSelSig();
      if (a === a0 && a._h === before && a._stSig === sig) return r; // nothing redrawn, nothing new
      if (a === a0 && a._h === before && a._stSig) { a._h = null; stSP0.apply(this, arguments); } // the shared part changed alone: draw the panel afresh first
      if (sig) stSelPatch(a);
      a._stSig = sig;
    } catch (e) { /* the panel as the tab drew it */ }
    return r;
  };
}

/* ---------- the tree run: done elsewhere counts, held elsewhere waits (or is blocked, with the project named) ---------- */
if (typeof trScore === "function") {
  const stTSc0 = trScore;
  trScore = function (id, style) { const s = stTSc0.apply(this, arguments), it = trItem(id), b = it && it.t ? stOf(it.t, it.c, it.n, style) : null, o = stOther(b) ? stScore(b) : null; return o != null && (s == null || o > s) ? o : s; };
}
if (typeof trFinished === "function") {
  const stTF0 = trFinished;
  trFinished = function (id, style) { if (stTF0.apply(this, arguments)) return true; const it = trItem(id), b = it && it.t ? stOf(it.t, it.c, it.n, style) : null; return stOther(b) && stScore(b) != null; };
}
// The block's job when another project holds it: waiting while that project works on it, blocked (named) when it doesn't.
function stJobHeld(id, j) {
  const it = trItem(id), b = it && it.t ? stBlocks(it, TR.style) : null; if (!b) return false;
  const P = stName(b);
  if (b.working) { j.st = "waiting"; j.why = "waiting for " + P + ": it is working on " + it.name + (b.col != null ? " (its column #" + b.col + ")" : "") + "; done there counts here"; j.next = Date.now() + (typeof TR_RETRY === "number" ? TR_RETRY : 15000); return true; }
  const why = "held by " + P + (b.col != null ? " (its column #" + b.col + ", " + stStateWord(b) + ")" : "") + ": only " + P + " can carry it on; this project doesn't start a second column";
  j.st = "blocked"; j.why = why; j.endAt = Date.now();
  if (typeof fcMake === "function" && typeof fcJobFor === "function") j.cause = fcMake({ step: "start author", kind: "blocked", reason: it.name + " is in " + P + "'s Workshop" + (b.col != null ? " (column #" + b.col + ", " + stStateWord(b) + ")" : "") + " and only one project works on a block at a time, so this run can't start it. " + P + " has to carry it on (or remove its column) before it can move.", missing: [{ what: "work in", name: P }], for: fcJobFor(j) });
  return true;
}
if (typeof trStartJob === "function") {
  const stSJ0 = trStartJob;
  trStartJob = function (T, id) {
    try { const j = TR.jobs[id]; if (j && stJobHeld(id, j)) { if (typeof fcStamp === "function") fcStamp(T); return; } } catch (e) { /* the run's own path */ }
    return stSJ0.apply(this, arguments);
  };
}
if (typeof trRefresh === "function") {
  const stRf0 = trRefresh;
  trRefresh = function (T) {
    let changed = false;
    try { // a waiting job whose holder stopped working on it is blocked (named); one still working there keeps waiting
      (TR.order || []).forEach(id => { const j = TR.jobs[id]; if (!j || j.st !== "waiting" || !/^waiting for /.test(j.why || "")) return; if (typeof trMet === "function" && trMet(id)) return; const it = trItem(id), b = it && it.t ? stBlocks(it, TR.style) : null; if (b && !b.working) { stJobHeld(id, j); changed = true; } });
    } catch (e) { /* the run's own path */ }
    return stRf0.apply(this, arguments) || changed;
  };
}
// The planner reads who holds each block.
if (typeof trTreeLines === "function") {
  const stTL0 = trTreeLines;
  trTreeLines = function (T) {
    const s = stTL0.apply(this, arguments);
    try { return s.split("\n").map(l => { const m = /^- (\S+) \|/.exec(l), it = m && trItem(m[1]), b = it && it.t ? stBlocks(it, TR.style) : null; return b ? l + " | held by the project " + stName(b) + " (" + (b.working ? "working there" : stStateWord(b)) + "): not started here, done there counts" : l; }).join("\n"); } catch (e) { return s; }
  };
}
// A mix's author brief: a part finished in another project is named as such (its round lives in that project).
if (typeof mixBriefLines === "function") {
  const stMB0 = mixBriefLines;
  mixBriefLines = function (k) {
    const L = stMB0.apply(this, arguments);
    try { const id = mixIdOf(k); if (!id) return L; return L.map(l => { const m = /^- (.+) \(([^()]+)\), .*: no scored round in this style yet$/.exec(l), b = m && stOfBid(m[2], k.style); return b && stOther(b) && stScore(b) != null ? l.replace(/no scored round in this style yet$/, "finished in the project " + stName(b) + " (its column #" + b.col + ", best " + stScore(b).toFixed(1) + " of 5): use it as this checkout has it, never re-author it here") : l; }); } catch (e) { return L; }
  };
}

/* ---------- when to read ---------- */
if (typeof save === "function") { const stSave0 = save; save = function () { const r = stSave0.apply(this, arguments); if (stOn()) stSoon(ST_SAVE_WAIT); return r; }; } // this project's own columns changed
if (typeof openTreeExplorer === "function") { const stOT0 = openTreeExplorer; openTreeExplorer = function () { const r = stOT0.apply(this, arguments); stSoon(0); return r; }; }
if (typeof xtPaint === "function") { const stXP0 = xtPaint; xtPaint = function () { const r = stXP0.apply(this, arguments); try { if (stOn() && typeof XT === "object" && XT.open && !ST.by[canonStyle(XT.style)]) stSoon(0); } catch (e) { /* fine */ } return r; }; } // a new style picked
(function stRegister() {
  const E = typeof window !== "undefined" && window.evani;
  if (E && typeof E.on === "function") { E.on("changed", () => stSoon(1000)); E.on("visibility", e => { if (!(e && e.visible === false)) stSoon(300); }); }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) stSoon(300); });
  setInterval(() => { if (typeof REST !== "undefined" && REST) return; stRefresh(false); }, 5000); // the first answer once the tab is up, then every ST_EVERY
})();
