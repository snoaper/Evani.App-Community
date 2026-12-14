"use strict";
/* Build tree / Improve tree (v1.5.62; Chris 2026-11-12: "right click and pretty much say build tree, or if the tree is already built, say
   improve tree ... it tries to improve everywhere in the tree, all the way up to the top. And it would book jobs in to go in the order that
   they need to go ... the first thing to do would be for a model to review the tree"; and "first we should identify where the top of the
   tree is weak, and then go and target those areas to raise the stakes and keep doing it that way ... there's a general amount of rounds
   that we should do"). Loaded after tree.js, whereused.js and workshop.js; it only adds to them, as whereused.js does:
   - the tree's right-click menu gets one more entry after its own (Work on this, Edit reference prompt…, See where used stay as they are):
     "Build tree" while any block of the tree on screen has no finished round, "Improve tree" once every block has one. It always works on
     the whole tree on screen, in its style, and starts at once (the plan is shown, nobody approves it). Its one setting is the goal for the
     top block (the tab's goal or higher; the blocks below use it unless their column has its own goal) and the rounds per block (3 or 6).
   - the run (storage key "treerun": a reload or a restart carries on and never starts anything twice), in passes (TREE_RUN_PASSES):
     1. planning: a planner helper on the top column's own author model reads the tree in its brief and answers with the tree_plan action:
        the blocks to work on, one reason each. The answer is data: every id is checked against the real tree before anything is queued. A
        pick that is already at its goal is "raised": its target is half a star above its best (its column must have no goal of its own).
        No planner (no helpers in this copy, it couldn't start, or no answer within TR_PLAN_WAIT): the fixed plan, every block below its
        goal, leaves first, marked "planned without a model".
     2. the queue: the picks, every block under them that is not at the goal and every block above them that is not, leaves first. A block
        starts only when every block it is built from is at the goal (and done in this pass), one start at a time, inside the tab's At
        once limit, through the tab's own Add column (newCol) and Go (begin). A column that is already working is never started again or
        stopped: the run waits for it. A refused or busy start waits and is tried again (as2.js retries a busy start itself; this file
        frees a start Evani.App kept busy for long, as the unattended run does).
     3. each block gets the run's rounds in a pass at most (stopRule, below): one that misses its target stops like a plateau stop (its best
        round kept) and holds back the blocks above it in that pass; other branches carry on.
     4. when the pass is over and the top block is still below its goal, the planner looks again (the next pass), until the goal is met or
        the passes are used.
   - a mix (blocks.json "planned", a named mix of its parts; rules R4 and R11) is built as an assembly of its finished parts (v1.5.71;
     Chris 2026-11-13, Turf: "I would right click and hit Work on this, and that would build it, right? ... I don't understand why this
     is blocked"). It is a job like any other, keyed on its kind and never on a name: it has its own Mix column (blocks.js), it is "built"
     once it has a scored round of its own, it starts (the tab's Add column and Go) once every part is at the goal, and its author only lays
     the parts together. Before 1.5.71 a mix had no column: 1.5.63 marked its job "blocked: can't be built", 1.5.64 to 1.5.67 marked it
     "done" with nothing built and ended the run "at its goal". A run stored by those versions is shown as it really stands
     (trJobShown): not built yet, and Build tree or Work on this builds it now. A blocked mix's cause record is failcause.js's, like any block's.
   - in the tree every block of the run shows its run state (queued, running, done, blocked, below goal) in place of its kind label, and the
     run panel above the tree lists the plan with its reasons, each block's state and Cancel the rest (work in progress finishes normally).
   Nothing here changes scoring, the goal default, Max rounds, the trusted models, the send rules or blocks.json. */
const TR_KEY = "treerun", TR_PLAN_KEY = "treeplan";
const TREE_RUN_PASSES = 3; // planning passes per run (plan, work, look again): easy to change
const TREE_RUN_CAPS = [3, 6]; // rounds per block in a pass that the owner can pick (the first is the default)
const TR_PLAN_WAIT = 10 * 60 * 1000; // the planner's answer: after this the fixed plan is used
const TR_RETRY = 15000; // a start Go turned away (its own reasons) is tried again after this
const TR_STUCK_WAIT = 2 * 60 * 1000; // a start Evani.App kept answering busy (as2.js "stuck") is tried again after this
const TR_TICK_MS = 2000;
let TR = null, TR_LOADED = false, TR_BUSY = false, TR_DIRTY = false, TR_FOLD = false;
const TRM = { goal: null, cap: TREE_RUN_CAPS[0] }; // the menu's two choices (remembered while the tab is open)
const trNow = () => Date.now();
const trActive = () => !!(TR && (TR.state === "planning" || TR.state === "running"));
const TR_TERMINAL = ["done", "missed", "blocked", "cancelled"];
const trLive = j => !!j && !TR_TERMINAL.includes(j.st);
const trTotal = g => Math.round(g * 20) + "/100";
const trHalf = v => Math.round(v * 2) / 2;

/* ---------- the tree on screen ---------- */
// A node id: a building block's id (BLK.nodes), or "x:" + the item key for an item that is not in the block graph (a tree of one).
function trIdOf(it) { if (!it) return null; if (it.bid && BLK && BLK.nodes[it.bid]) return it.bid; return it.t ? "x:" + it.t + "|" + it.c + "|" + it.n : null; }
function trItem(id) {
  if (!id) return null;
  if (id.startsWith("x:")) { const [t, c, ...r] = id.slice(2).split("|"); return { t, c, n: r.join("|"), name: r.join("|"), planned: false }; }
  const n = BLK && BLK.nodes[id]; return n ? { t: n.t, c: n.c, n: n.n, name: n.name, planned: n.kind === "planned" } : null; // planned: a mix (its own Mix column since v1.5.71)
}
const trName = id => { const it = trItem(id); return it ? it.name : id; };
const trKidsOf = id => id && !id.startsWith("x:") ? blkKids(id).map(x => x.block).filter(b => !(typeof isNewBlock === "function" && isNewBlock(b))) : []; // a new block (blocks.js isNewBlock) has no column yet: never in a run
// { root, ids (top first), kids, parents }; throws on a cycle (the generator refuses them; the run checks again before it queues).
function trTree(rootKey) {
  const it = xtFind(rootKey), root = trIdOf(it); if (!root) return null;
  const ids = [], kids = {}, parents = {}, seen = new Set();
  const go = id => { if (seen.has(id)) return; seen.add(id); ids.push(id); kids[id] = trKidsOf(id); kids[id].forEach(c => { parents[c] = parents[c] || []; if (!parents[c].includes(id)) parents[c].push(id); go(c); }); };
  go(root);
  const T = { root, ids, kids, parents }; trOrder(T, new Set(ids)); // the cycle check
  return T;
}
// Leaves first: every block after all the blocks it is built from (a post-order walk); a cycle is an error, never a loop.
function trOrder(T, want) {
  const out = [], state = {};
  const go = id => {
    if (state[id] === 2) return; if (state[id] === 1) throw new Error("the tree has a cycle at " + trName(id));
    state[id] = 1; (T.kids[id] || []).forEach(go); state[id] = 2; if (want.has(id)) out.push(id);
  };
  go(T.root); return out;
}
function trCols(id, style) { const it = trItem(id); if (!it || !it.t) return []; const st = canonStyle(style); return S.cols.filter(x => x.t === it.t && x.c === it.c && x.n === it.n && canonStyle(x.style) === st); }
function trScore(id, style) { let b = null; trCols(id, style).forEach(x => { const t = typeof trustedBest === "function" ? (typeof trLocalBest === "function" ? trLocalBest(x) : trustedBest(x)).best : null /* local progress (trustsend.js) */; if (t && t.score != null && (b == null || t.score > b)) b = +t.score; }); return b; }
// "Built": the block has at least one finished (scored) round in this style; a mix too (v1.5.71: its own assembly round).
function trFinished(id, style) { return trCols(id, style).some(x => (x.rounds || []).some(r => r && r.score != null)); }
const trParts = id => { const p = trKidsOf(id).map(trName); return p.length > 1 ? p.slice(0, -1).join(", ") + " and " + p[p.length - 1] : p[0] || "its parts"; };
const trBuilt = (T, style) => !!T && T.ids.every(id => trFinished(id, style));
function trLabelFor(rootKey, style) { let T = null; try { T = trTree(rootKey); } catch (e) { T = null; } return T && trBuilt(T, style) ? "Improve tree" : "Build tree"; }
// The goal a block works to in the run: its column's own goal, else the run's.
function trGoalOf(id) { const c = trCols(id, TR.style).find(x => ownGoal(x) != null); return c ? ownGoal(c) : TR.goal; }
function trReady(id, memo) {
  memo = memo || {}; if (id in memo) return memo[id]; memo[id] = false;
  const it = trItem(id); let r;
  if (!it) r = false; else if (it.planned && !trFinished(id, TR.style)) r = trKidsOf(id).every(c => trReady(c, memo)); // blocks.js's rule: a mix not put together yet is ready for its parents once its parts are (a Build tree queues its assembly anyway)
  else { const s = trScore(id, TR.style); r = s != null && s >= trGoalOf(id) - 1e-9; }
  memo[id] = r; return r;
}
// What the block's job aims at: a raised target for a pick already at its goal, else its goal.
const trTarget = id => { const j = TR.jobs[id]; return j && j.target ? j.target : trGoalOf(id); };
const trMet = id => { const s = trScore(id, TR.style); return s != null && s >= trTarget(id) - 1e-9; };
/* v1.5.112 (Evani.Dev, column 85 "Sun and moon discs · Voxel", run x8pcwp3, 2026-11-22): the column reached its goal (round 1: 3.5 of 3.5),
   but the run counts only rounds local progress takes (trScore: trLocalBest), so it read "its column stopped (goal reached); best none of
   3.5" and filed that as a failed author round. The words now give the column's own best and why the run doesn't count it, and a column
   that ended at its goal with a best that meets the run's target ends its job done, never missed (so no failed fix request). Scoring,
   the trusted rule and how a column ends are unchanged. */
function trColBest(id, style) { let b = null; trCols(id, style).forEach(x => (x.rounds || []).forEach(r => { if (r && r.score != null && !r.self && (b == null || +r.score > b)) b = +r.score; })); return b; }
function trNotCounted(id, style) {
  const k = trCols(id, style).find(x => (x.rounds || []).some(r => r && r.score != null && !r.self));
  const w = k && typeof trustedBest === "function" ? String((typeof trLocalBest === "function" ? trLocalBest(k) : trustedBest(k)).why || "") : "";
  return w.replace(/^not sent: /, "") || "its review isn't counted yet";
}
function trBestWords(id, style, g) {
  const s = trScore(id, style); if (s != null) return "best " + s.toFixed(1) + " of " + g.toFixed(1);
  const c = trColBest(id, style);
  return c == null ? "best none of " + g.toFixed(1) : "best " + c.toFixed(1) + " of " + g.toFixed(1) + " on its column, not counted by the run (" + String(trNotCounted(id, style)).slice(0, 120) + ")";
}

/* ---------- the run record ---------- */
async function trLoad() {
  try { const v = await window.evani.storage.get(TR_KEY); TR = v && v.v === 1 && v.id ? v : null; } catch (e) { return false; }
  TR_LOADED = true; return true;
}
let trSaveChain = Promise.resolve();
function trSave() {
  TR_DIRTY = true;
  trSaveChain = trSaveChain.then(async () => { if (!TR_DIRTY) return; TR_DIRTY = false; try { await window.evani.storage.set(TR_KEY, TR ? JSON.parse(JSON.stringify(TR)) : null); } catch (e) { TR_DIRTY = true; } });
  return trSaveChain;
}
function trLog(text) { if (!TR) return; (TR.log = TR.log || []).push({ at: trNow(), text: clip(text, 300) }); if (TR.log.length > 60) TR.log.splice(0, TR.log.length - 60); }

/* ---------- starting a run (the owner's click on the menu entry) ---------- */
function trGoalChoices() { const h = hdrGoal(); return GOAL_STEPS.filter(g => g >= h - 1e-9); } // the tab's goal or higher: never less than the building-block gate asks
function trStart(rootKey, style, goalStars, cap) {
  if (trActive()) return { ok: false, why: "A tree run is already working on " + TR.rootName + " · " + styleName(TR.style) + ": cancel it first." };
  let T; try { T = trTree(rootKey); } catch (e) { return { ok: false, why: (e && e.message) || String(e) }; }
  if (!T) return { ok: false, why: "Pick an item first: there is no tree on screen." };
  const g = trGoalChoices().includes(+goalStars) ? +goalStars : hdrGoal(), c = TREE_RUN_CAPS.includes(+cap) ? +cap : TREE_RUN_CAPS[0];
  const st = canonStyle(style), mode = trBuilt(T, st) ? "improve" : "build";
  TR = { v: 1, id: runToken(), rootKey, root: T.root, rootName: trName(T.root), style: st, goal: g, cap: c, mode, at: trNow(), by: "Chris", pass: 1, state: "planning", plan: null, planner: { waitFrom: trNow() }, jobs: {}, order: [], log: [], ended: null };
  trLog((mode === "build" ? "Build tree" : "Improve tree") + " started on " + TR.rootName + " · " + styleName(st) + ": goal " + trTotal(g) + ", at most " + c + " rounds per block in a pass, " + TREE_RUN_PASSES + " passes.");
  // Inside the click, as Go all does: a spent "Stop all after this round" switch ends, and the run (the owner's permission) is opened.
  if (typeof agentsOn === "function" && agentsOn()) {
    if (typeof finishOn === "function" && finishOn() && typeof finishEndForGo === "function") finishEndForGo("Chris (" + (mode === "build" ? "Build tree" : "Improve tree") + ")");
    if (typeof openRun === "function") openRun();
  }
  TR_FOLD = false; trSave(); trPaint(); trRepaintTree(); setTimeout(trTick, 50);
  return { ok: true, id: TR.id, mode };
}
function trCancel(by) {
  if (!trActive()) return false;
  Object.keys(TR.jobs).forEach(id => { const j = TR.jobs[id]; if (j.st === "queued" || j.st === "waiting") { j.st = "cancelled"; j.why = "cancelled before it started"; } });
  TR.state = "cancelled"; TR.ended = { at: trNow(), why: "Cancelled by " + (by || "Chris") + ": nothing more is started; work in progress finishes normally." };
  trLog(TR.ended.why); trSave(); trPaint(); trRepaintTree();
  return true;
}

/* ---------- planning ---------- */
const trPlanReq = () => "as-treeplan-" + TR.id + "-p" + TR.pass;
function trTreeLines(T) {
  return T.ids.map(id => {
    const it = trItem(id), cols = trCols(id, TR.style), k = cols[0], s = trScore(id, TR.style), n = cols.reduce((a, x) => a + (x.rounds || []).filter(r => r && r.score != null).length, 0);
    const kids = T.kids[id].map(trName).join(", "), j = TR.jobs[id];
    const last = k ? (k.rounds || []).slice().reverse().find(r => r && r.score != null) : null;
    const st = (it.planned ? "a mix: built by laying its finished blocks together, starts once they are at the goal; " : "") + (!k ? "no column yet" : trColWorking(k) ? "working now (column #" + k.id + ")" : (PILL[k.st] || PILL.idle)[0] + " (column #" + k.id + ")" + trSeriesLine(k));
    return "- " + id + " | " + it.name + " | " + (kids ? "built from: " + kids : "a leaf") + " | best trusted score: " + (s == null ? "none" : s.toFixed(1) + " of 5") + " | goal " + trTotal(trGoalOf(id)) + " | finished rounds: " + n + " | " + st +
      (j && j.pass < TR.pass && (j.st === "missed" || j.st === "done") ? " | last pass: " + (j.st === "done" ? "reached its target" : "missed its target") : "") +
      (last ? " | last review: " + clip([last.summary].concat(last.wrong || []).filter(Boolean).join("; "), 280) : "");
  }).join("\n");
}
// v1.5.114: the planner sees which columns finished their series and whether working on them starts a new one (trStartJob), so it can plan around one that can't.
function trSeriesLine(k) {
  if (!trSeriesEnded(k)) return "";
  const r = cur(k), n = r ? r.n : 0, cap = trCapOf(k), no = trSeriesWhyNot(k); // v1.5.122: round numbers against the run's own cap (as1.js roundCapOf)
  const head = (k.final === "ok" || k.st === "done") && n < cap ? ", its series ended at its goal (round " + n + " of " + cap + ")" : ", its series is finished (round " + n + " of " + cap + ")";
  return head + (no ? " and it can't take more rounds here: " + no : ": working on it carries it on, or starts a new series in the same column (every round kept)");
}
function trBrief(T) {
  return "You are the planner of a tree run in the Evani.commons tab (tab id asset-studio, Evani.commons). " + (TR.mode === "build" ? "Build tree" : "Improve tree") + " on \"" + TR.rootName + "\" in " + styleName(TR.style) + ", planning pass " + TR.pass + " of " + TREE_RUN_PASSES + ".\n" +
    "The goal: " + TR.rootName + " (the top block) reaches " + trTotal(TR.goal) + "; every block below works to the same goal unless its column has its own. Each block gets at most " + TR.cap + " author rounds in this pass.\n\n" +
    "The tree, top first (id | name | what it is built from | best trusted score | goal | finished rounds | status | last review):\n" + trTreeLines(T) + "\n\n" +
    "Your job: find where the top block is weak (its last review, and the blocks it is built from that hold it back), then pick the blocks, or the top block itself, whose improvement would raise it most for a sensible number of rounds. " +
    "Every block below its goal is worked on anyway, leaves first, with the blocks above it up to the top; pick those that matter most first. A block that is already at its goal is only worked on if you pick it: it then aims half a star above its best (raising the stakes), so pick one only when it clearly holds the top back. " +
    (TR.mode === "build" ? "Blocks without a finished round are built anyway. " : "") + "\n\n" +
    "Answer exactly once, with custom_tab_call on tab \"asset-studio\", action \"tree_plan\": { \"run\": \"" + TR.id + "\", \"pass\": " + TR.pass + ", \"picks\": [ { \"block\": \"<an id from the list>\", \"why\": \"<one short line>\" } ], \"summary\": \"<one line: where the top is weak>\" }. Only ids from the list. If the answer is refused, read why and send it again corrected.\n" +
    "Do nothing else: don't start, wake or message helpers, don't press Go, don't edit files and don't change any column. The tab queues the work itself.";
}
// The planner counts as one of the tab's helpers at work (the At once limit) while it plans.
const trPlannerBusy = () => !!(TR && TR.state === "planning" && TR.planner && (TR.planner.starting || (TR.planner.id && typeof busySt === "function" && busySt(TR.planner.state))));
if (typeof workingNow === "function") { const trWN0 = workingNow; workingNow = function () { return trWN0.apply(this, arguments) + (trPlannerBusy() ? 1 : 0); }; }
function trPlannerSpec() {
  const top = trCols(TR.root, TR.style)[0], it = trItem(TR.root) || {};
  let m = null; try { m = authorSpec(top || { id: 0, agent: "default", t: it.t, c: it.c, n: it.n, style: TR.style, rounds: [] }); } catch (e) { m = null; }
  return m || { worker: S.settings.defAgent };
}
function trSpecLabel(s) { try { return typeof specLabel === "function" ? specLabel(s) : (s.model || s.worker || "default"); } catch (e) { return s.model || s.worker || "default"; } }
async function trPlannerStart(T) {
  if (typeof allHeld === "function" && allHeld()) return; // v1.5.125: Hold all
  const P = TR.planner || (TR.planner = {});
  if (!slotFree()) { P.note = "Waiting for a free place: " + PAR() + " helpers are already working (At once)"; return; }
  const run = TR.id, pass = TR.pass;
  P.starting = trNow(); P.note = "Starting the planner…"; trSave();
  const spec = Object.assign({ title: clip("Evani.commons · Tree run: " + TR.rootName + " · " + styleName(TR.style) + " · planner", 120), brief: trBrief(T), topic: "Evani.commons · Tree runs", role: "worker", requestId: trPlanReq() },
    KEY_OK ? { key: "as-treeplan-" + TR.id } : {}, hostHas("parent") ? { parent: { key: "as-treerun", title: "Evani.commons · Tree runs" } } : {}, trPlannerSpec());
  try {
    let r = null;
    for (let i = 0; i < 3 && !r; i++) {
      try { r = await agentStart(spec); }
      catch (e) { if (spec.key && typeof keyErr === "function" && keyErr(e)) { delete spec.key; continue; } if (spec.parent && typeof optErr === "function" && optErr(e, "parent")) { delete spec.parent; continue; } throw e; }
    }
    if (!r) throw new Error("the planner could not be started");
    if (!TR || TR.id !== run || TR.pass !== pass) return;
    P.starting = 0; P.id = r.agentId; P.state = r.state || "starting"; P.endAt = 0; P.at = trNow(); P.model = trSpecLabel(spec); P.note = "The planner is reading the tree (" + P.model + ")";
    trLog("Planner started for pass " + pass + " (" + P.model + ").");
  } catch (e) {
    if (!TR || TR.id !== run) return;
    P.starting = 0;
    if (e && e.code === RPC_BUSY) { const d = (e && e.data) || {}; P.next = trNow() + (+d.retryAfterMs > 0 ? Math.min(+d.retryAfterMs, 120000) : BUSY_EVERY); P.note = "Evani.App is busy: the planner goes again in a moment"; } // busy: it waits and tries again, never fails
    else trFixedPlan("the planner couldn't start (" + clip((e && e.message) || e, 160) + ")");
  }
  trSave(); trPaint();
}
// The planner's answer is data: only blocks of this tree, deduplicated, each with a short reason.
function trCheckPicks(T, picks) {
  if (!Array.isArray(picks)) throw new Error("picks must be a list of { block, why }");
  const valid = new Set(T.ids), out = [], seen = new Set(), bad = [];
  picks.slice(0, 40).forEach(p => {
    const id = String((p && p.block) || "").trim(); if (!id || seen.has(id)) return;
    if (!valid.has(id)) { bad.push(id); return; }
    seen.add(id); out.push({ block: id, why: clip(String((p && p.why) || "").replace(/\s+/g, " ").trim(), 200) });
  });
  if (bad.length) throw new Error("Not in this tree: " + bad.slice(0, 8).join(", ") + ". The blocks are: " + T.ids.join(", ") + ".");
  trOrder(T, new Set(out.map(p => p.block))); // a cycle is refused before anything is queued
  return out;
}
// The plan used when no model plans: every block below its goal (leaves first, trApplyPlan orders them).
function trFixedPicks(T) {
  return T.ids.filter(id => !trReady(id) || !trFinished(id, TR.style)).map(id => { const s = trScore(id, TR.style); return { block: id, why: s == null ? "no finished round yet" : "best " + s.toFixed(1) + " of " + trGoalOf(id).toFixed(1) }; });
}
function trFixedPlan(why) { const T = trTree(TR.rootKey); if (!T) { trEnd("The run stopped: its top item is no longer in the catalogue."); return; } trApplyPlan(trFixedPicks(T), "fixed", "Planned without a model: " + why + ". Every block below its goal, leaves first.", ""); }
function trApplyPlan(picks, by, note, summary) {
  const T = trTree(TR.rootKey); if (!T) { trEnd("The run stopped: its top item is no longer in the catalogue."); return; }
  const set = new Set(), why = {}, raise = {};
  const raiseOf = id => { const s = trScore(id, TR.style); return s != null && s < 5 ? Math.min(5, trHalf(Math.max(trGoalOf(id), s) + 0.5)) : 0; }; // half a star above its best
  picks.forEach(p => {
    const it = trItem(p.block); if (!it) return; why[p.block] = p.why; set.add(p.block);
    if (trReady(p.block) && trFinished(p.block, TR.style)) raise[p.block] = raiseOf(p.block); // a pick already at its goal: raised ("raise the stakes")
  });
  T.ids.forEach(id => { if (!trReady(id)) set.add(id); }); // every block below its goal is worked on
  T.ids.forEach(id => { if (!trFinished(id, TR.style)) set.add(id); }); // and every block without a finished round: Build tree builds them, and a mix not put together yet (v1.5.71) is put together in either mode
  // The blocks above, all the way to the top: those below their goal, and above a raised block the ones at their goal are raised too (they take the better block in).
  const up = id => (T.parents[id] || []).forEach(p => {
    const lift = !!raise[id];
    if (!trReady(p) || !trFinished(p, TR.style)) set.add(p); else if (lift && raise[p] == null) { raise[p] = raiseOf(p); set.add(p); }
    up(p);
  });
  Array.from(set).forEach(up);
  Object.keys(raise).forEach(id => { if (!raise[id]) set.delete(id); }); // at 5 already: nothing to raise
  const order = trOrder(T, set);
  TR.plan = { pass: TR.pass, by, model: by === "model" && TR.planner ? TR.planner.model || "" : "", note, summary: clip(summary || "", 300), picks: picks.map(p => ({ block: p.block, name: trName(p.block), why: p.why, raise: raise[p.block] || 0 })), at: trNow() };
  if (!order.length) { trEnd(TR.rootName + " and every block under it are at the goal (" + trTotal(TR.goal) + "): nothing to do. Pick a higher goal in the menu to improve the tree further."); return; }
  order.forEach(id => {
    const j = TR.jobs[id] || (TR.jobs[id] = {});
    Object.assign(j, { st: "queued", why: "", pick: why[id] || trAddedWhy(T, id, set), pass: TR.pass, target: raise[id] || 0, at: trNow(), next: 0, col: j.col || 0, by: "" });
    delete j.endAt; delete j.existingEnded;
  });
  TR.order = order.concat((TR.order || []).filter(id => !order.includes(id) && TR.jobs[id]));
  TR.passFrom = { pass: TR.pass, rounds: trTreeRounds(T) }; // v1.5.114: a pass that adds no rounds ends the run (trAfterPass)
  TR.state = "running";
  trLog("Pass " + TR.pass + " planned " + (by === "model" ? "by the model" : "without a model") + ": " + order.map(id => trName(id) + (raise[id] ? " (raised to " + trTotal(raise[id]) + ")" : "")).join(", ") + ".");
  trSave(); trPaint(); trRepaintTree();
}
function trAddedWhy(T, id, set) {
  if (!trFinished(id, TR.style)) return trItem(id).planned ? "not put together yet: a mix of " + trParts(id) + ", built once they are at the goal" : "not built yet";
  const above = (T.parents[id] || []).find(p => set.has(p));
  return !trReady(id) ? "below its goal" + (above ? ", needed by " + trName(above) : "") : "above a raised block";
}
async function trPlanTick() {
  const T = trTree(TR.rootKey); if (!T) { trEnd("The run stopped: its top item is no longer in the catalogue."); return; }
  const P = TR.planner || (TR.planner = {});
  // the planner's answer (stored by the hidden copy's tree_plan action)
  let a = null; try { a = await window.evani.storage.get(TR_PLAN_KEY); } catch (e) { a = null; }
  if (!TR || TR.state !== "planning") return;
  if (a && a.run === TR.id && +a.pass === TR.pass) {
    let picks; try { picks = trCheckPicks(T, a.picks); } catch (e) { trFixedPlan("the model's plan was refused (" + clip((e && e.message) || e, 160) + ")"); return; }
    trApplyPlan(picks, "model", "", a.summary || ""); return;
  }
  if (!(typeof agentsOn === "function" && agentsOn())) { trFixedPlan("helpers can't be started in this copy of the tab"); return; }
  if (P.starting && trNow() - P.starting > 3 * 60 * 1000) P.starting = 0; // a start that never answered: tried again (same requestId, so never a second planner)
  if (!P.id && !P.starting) { if (!P.next || trNow() >= P.next) await trPlannerStart(T); return; }
  if (trNow() - (P.waitFrom || P.at || trNow()) > TR_PLAN_WAIT) { trFixedPlan("the planner gave no plan within " + secsTxt(TR_PLAN_WAIT)); return; }
  if (P.id) {
    try { const s = await EV().agents.status(P.id); P.state = String((s && s.state) || P.state); } catch (e) { /* asked again next time */ }
    if (P.state && !busySt(P.state)) { P.endAt = P.endAt || trNow(); if (trNow() - P.endAt > 30000) { trFixedPlan("the planner ended without a plan"); return; } } // a moment for its last call to land
  }
}
/* The hidden copy: the planner's tree_plan. It never queues or starts anything itself: the visible copy reads the stored answer. */
async function trPlanAction(a) {
  a = a || {};
  let run = null; try { run = await window.evani.storage.get(TR_KEY); } catch (e) { throw new Error("The tab couldn't read its tree run just now: send the same plan again in a minute."); }
  if (!run || run.v !== 1 || run.id !== String(a.run || "")) throw new Error("No tree run " + JSON.stringify(String(a.run || "")) + " is planning now. Only the planner the tab started answers this.");
  if (run.state !== "planning") throw new Error("Tree run " + run.id + " isn't planning now (it is " + run.state + "): nothing to do.");
  const pass = a.pass == null ? run.pass : +a.pass;
  if (pass !== run.pass) throw new Error("This run is on planning pass " + run.pass + ", not " + pass + ".");
  const keep = TR; TR = run;
  try {
    const T = trTree(run.rootKey); if (!T) throw new Error("The tree's top item is no longer in the catalogue.");
    const picks = trCheckPicks(T, a.picks);
    await window.evani.storage.set(TR_PLAN_KEY, { run: run.id, pass, picks, summary: clip(String(a.summary || ""), 300), at: trNow() });
    return { ok: true, run: run.id, pass, accepted: picks.length, picks: picks.map(p => trName(p.block)), next: "The tab queues these with every block below its goal (and the blocks above them up to the top), leaves first, and starts them itself. Nothing more to do." };
  } finally { TR = keep; }
}

/* ---------- the queue ---------- */
function trEnd(why) { if (!TR) return; TR.state = "done"; TR.ended = { at: trNow(), why }; trLog(why); trSave(); trPaint(); trRepaintTree(); }
const trScoredN = k => (k.rounds || []).filter(r => r && r.score != null).length;
// v1.5.114: every scored round of the tree's columns in the run's style (a pass that adds none ends the run).
const trTreeRounds = T => T.ids.reduce((a, id) => a + trCols(id, TR.style).reduce((b, k) => b + trScoredN(k), 0), 0);
const trColWorking = k => !!k && (k.st === "running" || k.st === "queued" || (typeof starts !== "undefined" && starts.has(k.id)) || (typeof colBusy === "function" && loopCol(k) && colBusy(k)));
// What holds a block back: "ok", "wait", or { by, why } when a block it is built from will not reach the goal in this pass.
function trHold(T, id, memo) {
  memo = memo || {}; if (id in memo) return memo[id]; memo[id] = "wait";
  let out = "ok";
  for (const c of T.kids[id]) {
    const s = trKidState(T, c, memo);
    if (s !== "ok" && s !== "wait") { out = s; break; }
    if (s === "wait") out = "wait";
  }
  memo[id] = out; return out;
}
function trKidState(T, c, memo) {
  const j = TR.jobs[c];
  if (j && j.pass === TR.pass && (j.st === "queued" || j.st === "waiting" || j.st === "running")) return "wait"; // a raised block too: its parent waits for it
  if (trReady(c)) return "ok";
  if (trItem(c).planned && !trFinished(c, TR.style)) { const h = trHold(T, c, memo); return h === "ok" ? "ok" : h; } // a mix not put together yet stands for its parts (blocks.js's rule)
  // What holds it: the block, its plain name, why, and its state in plain words (failcause.js fcUnmetOf words its cause from by and why).
  const s = trScore(c, TR.style), state = (s == null && trColBest(c, TR.style) == null ? "no finished round" : trBestWords(c, TR.style, trGoalOf(c))) + ", "; // v1.5.112: a scored column the run doesn't count says so
  const held = (why, st) => ({ block: c, by: trName(c), why, state: state + st });
  if (j && j.st === "missed") return held(j.why || "it didn't reach its goal", "below its goal in this run");
  if (j && j.st === "blocked") return held("it is blocked itself", "blocked itself");
  if (j && j.st === "cancelled") return held("it was cancelled", "cancelled in this run");
  return held("it is below its goal and not in this run", "below its goal, not in this run");
}
function trMissWhy(id, k) {
  const s = trScore(id, TR.style), g = trTarget(id);
  return (k && k.stopKind === "tree" ? "used its " + TR.cap + " rounds" : k && k.stopWhy ? k.stopWhy : k ? "its column stopped (" + (PILL[k.st] || PILL.idle)[0] + ")" : "its column is gone") + "; " + trBestWords(id, TR.style, g) + (s != null ? " kept" : ""); // v1.5.112: never "best none" beside a scored column
}
// A raised pick's column goes back to following the header once its job is over (the run only lent it the higher target).
function trGiveGoalBack(j) {
  const k = j && colById(j.col), t = k && k.treeRun; if (!t || t.id !== TR.id || !t.goalSet) return;
  if (k.goal === t.goalSet && !trColWorking(k)) { delete k.goal; delete t.goalSet; if (typeof paint === "function") paint(k); if (typeof save === "function") save(); }
}
function trRefresh(T) {
  let changed = false;
  const set = (j, st, why) => { if (j.st !== st || j.why !== why) { j.st = st; j.why = why; changed = true; if (TR_TERMINAL.includes(st)) { j.endAt = trNow(); trGiveGoalBack(j); } } };
  TR.order.forEach(id => {
    const j = TR.jobs[id]; if (!j || !trLive(j)) return;
    const it = trItem(id);
    if (!it) { set(j, "blocked", "it is no longer in the catalogue"); return; }
    // v1.5.71: a mix is a job like any other (its own Mix column, blocks.js): no branch of its own here
    if (!validAsset(it.t, it.c, it.n)) { set(j, "blocked", "it isn't in the tab's catalogue, so it can't have a column"); return; }
    if (j.st === "running") {
      const k = colById(j.col);
      if (!k) { set(j, "missed", "its column was removed"); return; }
      if (trColWorking(k)) { trUnstick(k); const L = typeof lcIf === "function" ? lcIf(k) : null; set(j, "running", [j.by === "existing" ? "already working before the run: the run waits for it" : "", L && L.busy ? "Evani.App is busy: it tries again by itself" : ""].filter(Boolean).join(" · ")); return; }
      if (trMet(id)) { set(j, "done", "reached " + trTotal(trTarget(id)) + " (best " + trScore(id, TR.style).toFixed(1) + ")"); return; }
      { const cb = trColBest(id, TR.style); if ((k.final === "ok" || k.st === "done") && cb != null && cb >= trTarget(id) - 1e-9) { set(j, "done", "its column #" + k.id + " reached its goal: " + trBestWords(id, TR.style, trTarget(id))); return; } } // v1.5.112: a goal reached is never a miss
      if (j.by === "existing" && !j.existingEnded) { j.existingEnded = true; set(j, "queued", "its own run ended below the target: the run carries it on"); return; } // it was working before the run: now the run's turn
      set(j, "missed", trMissWhy(id, k)); return;
    }
    // queued or waiting
    const w = trCols(id, TR.style).find(trColWorking);
    if (w) { j.col = w.id; j.by = w.treeRun && w.treeRun.id === TR.id ? "run" : "existing"; set(j, "running", j.by === "existing" ? "already working before the run: the run waits for it" : ""); return; } // never started twice
    if (trMet(id)) { set(j, "done", "at its target already (best " + trScore(id, TR.style).toFixed(1) + ")"); return; }
    const h = trHold(T, id);
    if (h !== "ok" && h !== "wait") { set(j, "blocked", "held back by " + h.by + ": " + h.why); return; } // its cause record (step, reason, every block it needs) is failcause.js's (fcStamp)
    if (h === "wait" && j.st === "waiting" && !(j.next > trNow())) set(j, "queued", "");
    // What a queued block waits for (a mix: the part it is laid from that is still being raised) is said once, by failcause.js fcWaitLine.
  });
  return changed;
}
// A start Evani.App answered busy ten times (as2.js marks it stuck; the unattended run frees it itself): the queue waits, then tries again.
function trUnstick(k) {
  const L = typeof lcIf === "function" ? lcIf(k) : null; if (!L || !L.stuck || (typeof autoOn === "function" && autoOn())) return;
  if (!L.trStuckAt) { L.trStuckAt = trNow(); return; }
  if (trNow() - L.trStuckAt < TR_STUCK_WAIT) return;
  L.trStuckAt = 0; busyOk(L); L.busy = false;
  if (typeof alog === "function") alog(k.id, "author", "Tree run: Evani.App was busy for a long time: trying the start again.");
  try { busyRetry(k, false); } catch (e) { /* the next tick */ }
}
// The next block whose blocks are all at the goal: one start at a time (nothing else starting), inside the At once limit (trStartJob).
// v1.5.78: a block of this run whose author start (or wake) Evani.App answered busy is still starting: the tab tries it again by itself
// (as2.js onCallError), and the queue waits for it rather than handing the next block the place it was given (Evani.App is busy for that one too).
function trStartBusy() {
  return TR.order.some(id => { const j = TR.jobs[id]; if (!j || j.st !== "running" || !j.col) return false; const k = colById(j.col), L = k && typeof lcIf === "function" ? lcIf(k) : null; return !!(L && L.busy && L.pending && !L.id); });
}
function trNext(T) {
  if (typeof starts !== "undefined" && starts.size) return null;
  if (trStartBusy()) return null;
  return TR.order.find(id => { const j = TR.jobs[id]; return j && (j.st === "queued" || j.st === "waiting") && !(j.next > trNow()) && trHold(T, id) === "ok"; }) || null; // a mix too (v1.5.71): its assembly starts once its parts are at the goal
}
/* v1.5.114: a column whose series is over. Since 1.5.105 Go / Run again on it starts a new series in the same column (setupcheck.js
   scNewSeries: every round kept, round numbers carry on, max rounds counts the new series, as1.js seriesBase), so the tree run (the
   owner's own Build tree / Improve tree click) does the same rather than refusing it. Each new series still gets at most the run's
   rounds per block in a pass (trCapStops) and Max rounds (stopRule); the start goes through Go's own path (begin: the block claim, the
   building-block gate, At once). */
const trSeriesBase = k => (typeof seriesBase === "function" ? seriesBase(k) : 0);
const trCapOf = k => (typeof roundCapOf === "function" ? roundCapOf(k) : trSeriesBase(k) + maxR()); // v1.5.122: the column's run cap (finished rounds + Max rounds at its start)
function trSeriesEnded(k) {
  if (!k || !(k.rounds || []).length) return false;
  if (k.final === "ok" || k.final === "max" || k.st === "done" || k.st === "max") return true;
  const r = cur(k); return !!(r && r.score != null && r.n >= trCapOf(k)); // its last round used its run's Max rounds (v1.5.122: the run's cap)
}
// Why a new series can't start here ("" when it can): what canResume needs once the series is opened.
function trSeriesWhyNot(k) {
  if (k.mode !== "live" || S.settings.mode !== "live") return "it isn't a live column here";
  if (!(typeof agentsOn === "function" && agentsOn())) return "helpers can't be started in this copy of the tab";
  if (!refFor(k)) return "it has no reference picture here";
  return "";
}
function trNewSeries(k, tgt) {
  const was = k.final || k.st, from = k.rounds.length + 1, last = cur(k), at = trNow();
  if (typeof scNewSeries === "function") scNewSeries(k, "tree run");
  else { k.seriesFrom = k.rounds.length; k.series = (Array.isArray(k.series) ? k.series : []).concat([{ from, after: was, at, by: "tree run" }]).slice(-20); k.st = "stopped"; k.final = "stopped"; k.stopKind = "restart"; }
  const e = Array.isArray(k.series) ? k.series[k.series.length - 1] : null; if (e && e.from === from) e.run = TR.id;
  k.plateauFrom = last && last.n ? last.n : 0; // a plateau or categories count starts with the new series, as the owner's Go after a plateau does
  k.stopWhy = "a new series for the tree run (to reach " + trTotal(tgt) + ")";
  k.stepNote = "New series (from round " + from + ") started by the tree run on " + TR.rootName + ". Every earlier round is kept.";
  if (typeof alog === "function") alog(k.id, "author", "New series of column " + k.id + " from round " + from + " (it had " + (was === "max" ? "reached max rounds" : was === "ok" || was === "done" ? "reached its goal" : "used its max rounds") + "), started by the tree run on " + TR.rootName + " to reach " + trTotal(tgt) + ". Every earlier round is kept.");
  return from;
}
function trStartJob(T, id) {
  const j = TR.jobs[id], it = trItem(id), tgt = trTarget(id);
  let k = trCols(id, TR.style)[0] || null, added = false;
  if (k && trColWorking(k)) { j.col = k.id; j.by = "existing"; j.st = "running"; j.why = "already working before the run: the run waits for it"; return; }
  if (!(typeof agentsOn === "function" && agentsOn())) { j.st = "waiting"; j.why = "waiting for helpers: this copy of the tab can't start them"; j.next = trNow() + TR_RETRY; return; }
  if (!authorSlotFree(k ? k.id : undefined, k || undefined)) { j.st = "waiting"; j.why = "waiting for a free place: " + PAR() + " helpers at once (At once)"; return; }
  if (j.target && k && ownGoal(k) != null && ownGoal(k) < j.target) { j.st = "done"; j.endAt = trNow(); j.why = "at its own goal (" + trTotal(ownGoal(k)) + ", set on its column): the run doesn't raise a goal you set"; return; }
  let fresh = 0; // v1.5.114: the round a new series starts from, when this start opened one
  if (k && k.rounds && k.rounds.length && !canResume(k)) {
    // A goal reached below a raised target, with rounds left in its series: carried on in the same series.
    const last = cur(k), reopen = (k.final === "ok" || k.st === "done") && ownGoal(k) == null && tgt > goal(k) + 1e-9 && last && last.n < trCapOf(k);
    if (reopen) {
      const was = { st: k.st, final: k.final, stopKind: k.stopKind, stopWhy: k.stopWhy };
      k.st = "stopped"; k.final = "stopped"; k.stopKind = "tree"; k.stopWhy = "carried on by the tree run to reach " + trTotal(tgt); // Go resumes it from its last finished round
      if (!canResume(k)) { Object.keys(was).forEach(f => { if (was[f] === undefined) delete k[f]; else k[f] = was[f]; }); j.st = "missed"; j.endAt = trNow(); j.why = "its column #" + k.id + " can't be carried on from its last round here (" + (trSeriesWhyNot(k) || "no reference picture or helpers") + "): left as it is, best " + (trScore(id, TR.style) || 0).toFixed(1) + " kept."; return; }
    } else if (trSeriesEnded(k)) {
      // v1.5.114 (Evani.Dev, run x8pcwp3 "Flat terrain · Voxel", 2026-11-22): a column whose series is over (max rounds, or its goal) gets a
      // new series in the same column, as Run again does since 1.5.105 (setupcheck.js): every round kept, numbers carry on, max rounds
      // counts the new series. Before, the run refused it ("has finished its series… Run again starts a new series"), filed a fix request
      // and planned the same picks again, so a pass added no rounds.
      const no = trSeriesWhyNot(k);
      if (no) { j.st = "missed"; j.endAt = trNow(); j.why = "its column #" + k.id + " can't be carried on from its last round here (" + no + "): left as it is, best " + (trScore(id, TR.style) || 0).toFixed(1) + " kept."; return; }
      fresh = trNewSeries(k, tgt);
    }
  }
  if (k && k.rounds && k.rounds.length && !canResume(k)) { j.st = "missed"; j.endAt = trNow(); j.why = "column #" + k.id + " can't be carried on from its last round, and Go would start a new series: left as it is."; return; } // never a fresh series over its rounds
  if (!k) { k = newCol(it.t, it.c, it.n, TR.style); k.mode = "live"; added = true; if (typeof renderCols === "function") renderCols(); } // the tab's own Add column
  if (!(k.treeRun && k.treeRun.id === TR.id && k.treeRun.pass === TR.pass)) k.treeRun = { id: TR.id, pass: TR.pass, from: trScoredN(k), cap: TR.cap };
  if (ownGoal(k) == null && Math.abs(tgt - hdrGoal()) > 1e-9) { k.goal = tgt; if (j.target) k.treeRun.goalSet = tgt; } // the run's goal (or a raised target), never over a goal the owner set
  delete k.goWhy;
  begin(k); // Go's own path: the building-block gate, Stop all after this round, At once, the run, the reference picture
  if (typeof paint === "function") paint(k);
  if (typeof save === "function") save();
  j.col = k.id; j.by = "run"; j.at = trNow();
  if (trColWorking(k)) { j.st = "running"; j.why = ""; trLog((added ? "Added column #" + k.id + " for " + it.name + " and started it" : "Started " + it.name + " (column #" + k.id + ")") + (fresh ? " on a new series from round " + fresh + " (every earlier round kept)" : "") + (j.target ? ", raised to " + trTotal(j.target) : "") + "."); }
  else { j.st = "waiting"; j.why = "waiting: " + (k.goWhy ? k.goWhy.why : k.blockWait ? "the tab's building-block gate holds it" : k.refNote || k.stepNote || "Go didn't start it") + " (tried again by itself)"; j.next = trNow() + TR_RETRY; }
}
// A block's rounds in a pass: after TR.cap scored rounds without its target it stops (best kept), as a plateau stop does. Only columns the
// run started carry k.treeRun. Runs in both copies (a review is stored by the hidden one), so it reads only the column.
function trCapStops(k) {
  const t = k && k.treeRun; if (!t || !t.cap || t.done) return false;
  const n = trScoredN(k) - (+t.from || 0); if (n < t.cap) return false;
  const b = typeof trustedBest === "function" ? (typeof trLocalBest === "function" ? trLocalBest(k) : trustedBest(k)).best : null /* local progress (trustsend.js) */;
  k.st = "stopped"; k.final = "stopped"; k.phase = ""; k.stopKind = "tree"; t.done = true;
  k.stopWhy = "tree run: " + n + " round" + (n === 1 ? "" : "s") + " without reaching " + trTotal(goal(k)) + (b ? " (best " + b.score.toFixed(1) + " in round " + b.n + ", kept)" : "");
  k.stepNote = k.stopWhy;
  return true;
}
// v1.5.71: a tree run that is planning or working keeps the owner's run (his Build tree click, trStart's openRun) open between its steps.
// Without this the run ended the moment its planner finished and before the first block's author started (nothing else working: a
// tree of one, or a mix alone), so that start was refused ("the run ended") and the tree run waited for a Go it never asked for.
if (typeof maybeEndRun === "function") { const trEndRun0 = maybeEndRun; maybeEndRun = function () { if (trActive()) return; return trEndRun0.apply(this, arguments); }; }
if (typeof stopRule === "function") { const trStop0 = stopRule; stopRule = function (k, r) { return trStop0.apply(this, arguments) || trCapStops(k, r); }; }
function trAfterPass(T) {
  if (TR.order.some(id => trLive(TR.jobs[id]))) return false;
  if (trReady(T.root)) { trEnd(TR.rootName + " is at its goal (" + trTotal(trGoalOf(T.root)) + "). The run is over."); return true; }
  // v1.5.114: a pass that added no scored round leaves the tree as it was, so planning again would plan the same: the run says so and ends.
  const P0 = TR.passFrom;
  if (P0 && P0.pass === TR.pass && trTreeRounds(T) <= +P0.rounds) {
    const why = TR.order.filter(id => { const j = TR.jobs[id]; return j && j.pass === TR.pass && (j.st === "missed" || j.st === "blocked"); }).slice(0, 3).map(id => trName(id) + ": " + clip(TR.jobs[id].why || TR.jobs[id].st, 140));
    trEnd("Pass " + TR.pass + " of " + TREE_RUN_PASSES + " added no rounds" + (why.length ? " (" + why.join("; ") + ")" : "") + ", so the run ends here rather than planning the same again: " + TR.rootName + " is below its goal (" + trBestWords(T.root, TR.style, trGoalOf(T.root)) + ").");
    return true;
  }
  if (TR.pass < TREE_RUN_PASSES) {
    TR.pass++; TR.state = "planning"; TR.planner = { waitFrom: trNow() };
    trLog("Pass " + (TR.pass - 1) + " is over and " + TR.rootName + " is still below its goal: planning again (pass " + TR.pass + " of " + TREE_RUN_PASSES + ").");
    trSave(); trPaint(); trRepaintTree(); return true;
  }
  const held = trHold(T, T.root), rootJob = TR.jobs[T.root];
  trEnd("The run is over after " + TREE_RUN_PASSES + " passes: " + TR.rootName + " is below its goal" + (held !== "ok" && held !== "wait" ? ", held back by " + held.by + " (" + held.why + ")" : rootJob && rootJob.why ? " (" + rootJob.why + ")" : "") + ".");
  return true;
}
async function trTick() {
  if (!VIEW || typeof BOOTED === "undefined" || !BOOTED || TR_BUSY) return;
  if (typeof allHeld === "function" && allHeld()) return; // v1.5.125: Hold all: no planner, no block start (the run waits, nothing is cancelled)
  TR_BUSY = true;
  try {
    if (!TR_LOADED) { if (!(await trLoad())) return; trPaint(); trRepaintTree(); }
    if (!TR || !(TR.state === "planning" || TR.state === "running" || TR.state === "cancelled")) return;
    let T; try { T = trTree(TR.rootKey); } catch (e) { trEnd("The run stopped: " + ((e && e.message) || e) + "."); return; }
    if (!T) { trEnd("The run stopped: its top item is no longer in the catalogue."); return; }
    if (TR.state === "planning") { await trPlanTick(); return; }
    const changed = trRefresh(T);
    if (TR.state === "cancelled") { if (changed) { trSave(); trPaint(); trRepaintTree(); } return; }
    if (trAfterPass(T)) return;
    const id = trNext(T);
    if (id) { trStartJob(T, id); trSave(); trPaint(); trRepaintTree(); return; }
    if (changed) { trSave(); trPaint(); trRepaintTree(); }
  } finally { TR_BUSY = false; }
}

/* ---------- drawing: the menu entry, the run panel, the cards ---------- */
function trRepaintTree() { if (VIEW && typeof XT === "object" && XT.open && typeof xtTick === "function") xtTick(); }
const TR_LABEL = { queued: "queued", waiting: "queued", running: "running", done: "done", blocked: "blocked", missed: "below goal", cancelled: "cancelled", unbuilt: "not built" };
// v1.5.71: what a job shows. A run is never refreshed once it is over (trRefresh skips finished jobs), so a mix's job stored by a tab
// before 1.5.71 keeps that version's verdict: "blocked: can't be built ... a planned block" (1.5.63, on 13 Nov) or "done: nothing to
// build for itself" (1.5.64 to 1.5.67), although nothing was ever built. Those verdicts are worked out again each time they are shown: done
// only when the mix has its own round at the goal, else "not built", saying what builds it now. Nothing stored is changed.
const TR_OLD_MIX = /can't be built|nothing to build for itself|no column of its own/;
function trJobShown(id, j) {
  if (!j || !TR_TERMINAL.includes(j.st) || j.st === "cancelled" || !TR_OLD_MIX.test(String(j.why || ""))) return j;
  const it = trItem(id); if (!it || !it.planned) return j;
  let met = false, wait = []; try { met = trFinished(id, TR.style) && trScore(id, TR.style) >= trGoalOf(id) - 1e-9; wait = trKidsOf(id).filter(c => !trReady(c)).map(trName); } catch (e) { return j; }
  if (met) return Object.assign({}, j, { st: "done", why: "a mix of " + trParts(id) + ": put together, best " + trScore(id, TR.style).toFixed(1) });
  return Object.assign({}, j, { st: "unbuilt", why: "a mix of " + trParts(id) + ", not put together in this run (before tab 1.5.71 a mix could not be built): " +
    (wait.length ? "it can be once " + wait.join(" and ") + (wait.length === 1 ? " is" : " are") + " at the goal" : "its parts are done, so Build tree or Work on this puts it together now") });
}
const trJobAt = id => trJobShown(id, TR && TR.jobs ? TR.jobs[id] : null);
function trJobOfCard(it, style) {
  if (!TR || TR.hidden || !it || canonStyle(style) !== TR.style) return null;
  const id = trIdOf(it); return id && TR.jobs[id] ? trJobAt(id) : null;
}
if (typeof xtCard === "function") {
  const trCard0 = xtCard;
  xtCard = function (it, style, o) {
    const h = trCard0.apply(this, arguments);
    if (o && o.list) return h;
    const j = trJobOfCard(it, style); if (!j) return h;
    try {
      const lab = TR_LABEL[j.st] || j.st, tip = " · tree run: " + lab + (j.why ? ": " + j.why : "");
      return h.replace('<div class="btcard ', '<div class="btcard trc tr-' + j.st + " ")
        .replace(/ title="([^"]*)"/, (m, t) => ' title="' + t + esc(tip) + '"')
        .replace(/<span class="btkind"([^>]*)>([^<]*)<\/span>/, (m, a, k) => '<span class="btkind trtag tr-' + j.st + '" data-tr="' + esc(j.st) + '" data-kind="' + k + '">' + esc(lab) + "</span>");
    } catch (e) { return h; }
  };
}
function trMenuAdd(m) {
  const rootKey = typeof XT === "object" ? XT.root : null, it = rootKey ? xtFind(rootKey) : null, style = canonStyle(XT.style);
  const sep = document.createElement("div"); sep.className = "trsep"; sep.setAttribute("role", "separator"); m.appendChild(sep);
  const b = document.createElement("button"); b.type = "button"; b.setAttribute("role", "menuitem"); b.className = "trmbtn"; b.setAttribute("data-xt-treerun", "");
  const nt = document.createElement("div"); nt.className = "small trmn";
  m.appendChild(b); m.appendChild(nt);
  if (!it || !trIdOf(it)) { b.textContent = "Build tree"; b.disabled = true; nt.textContent = "Pick an item first: there is no tree on screen."; return; }
  if (trActive() && TR.rootKey === rootKey && TR.style === style) {
    b.textContent = "Show the tree run"; b.setAttribute("data-tr-show", "");
    nt.textContent = (TR.mode === "build" ? "Build tree" : "Improve tree") + " is working on this tree: " + trCounts() + ". Cancel the rest in the run panel above the tree.";
    b.onclick = () => { xtMenuClose(); TR_FOLD = false; TR.hidden = false; trPaint(); const p = document.querySelector("#xtOverlay [data-tr-panel]"); if (p && p.scrollIntoView) p.scrollIntoView({ block: "nearest" }); };
    return;
  }
  b.textContent = trLabelFor(rootKey, style);
  if (trActive()) { b.disabled = true; nt.textContent = "A tree run is already working on " + TR.rootName + " · " + styleName(TR.style) + ". Cancel it there first (one tree run at a time)."; return; }
  nt.textContent = "Works on the whole tree on screen (" + it.name + " · " + styleName(style) + "): a model finds where the top is weak, then each block's author is queued, leaves first. Starts at once.";
  const goals = trGoalChoices(); if (TRM.goal == null || !goals.includes(TRM.goal)) TRM.goal = hdrGoal();
  const row = document.createElement("div"); row.className = "trset small";
  row.innerHTML = '<label title="The goal for ' + esc(it.name) + '; the blocks below use it too unless their column has its own goal">Goal <select data-tr-goal aria-label="Goal for the top block">' + goals.map(g => '<option value="' + g + '"' + (g === TRM.goal ? " selected" : "") + ">" + trTotal(g) + "</option>").join("") + "</select></label>" +
    '<label title="A block that doesn&#39;t reach its goal in these rounds stops (its best round is kept) and holds back the blocks above it">Rounds per block <select data-tr-cap aria-label="Rounds per block">' + TREE_RUN_CAPS.map(c => '<option value="' + c + '"' + (c === TRM.cap ? " selected" : "") + ">" + c + "</option>").join("") + "</select></label>";
  row.querySelector("[data-tr-goal]").onchange = e => { TRM.goal = +e.target.value; };
  row.querySelector("[data-tr-cap]").onchange = e => { TRM.cap = +e.target.value; };
  m.appendChild(row);
  b.onclick = () => { xtMenuClose(); const r = trStart(rootKey, style, TRM.goal, TRM.cap); if (!r.ok) note(r.why); };
}
if (typeof xtMenuOpen === "function") {
  const trMenu0 = xtMenuOpen;
  xtMenuOpen = function (key, x, y) {
    const r = trMenu0.apply(this, arguments);
    const m = document.getElementById("xtMenu");
    if (m && !m.querySelector("[data-xt-treerun]")) {
      trMenuAdd(m);
      const mr = m.getBoundingClientRect(); // the menu grew: keep it inside the window
      m.style.left = Math.max(4, Math.min(x, innerWidth - mr.width - 4)) + "px";
      m.style.top = Math.max(4, Math.min(y, innerHeight - mr.height - 4)) + "px";
    }
    return r;
  };
}
function trCounts() {
  const n = {}; (TR.order || []).forEach(id => { const s = TR_LABEL[(trJobAt(id) || {}).st] || "?"; n[s] = (n[s] || 0) + 1; });
  return ["running", "queued", "done", "below goal", "not built", "blocked", "cancelled"].filter(s => n[s]).map(s => n[s] + " " + s).join(", ") || "planning";
}
function trStateLine() {
  if (TR.state === "planning") { const P = TR.planner || {}; return "Planning (pass " + TR.pass + " of " + TREE_RUN_PASSES + "): " + (P.note || "the planner is starting"); }
  if (TR.state === "running") return "Working (pass " + TR.pass + " of " + TREE_RUN_PASSES + "): " + trCounts();
  if (TR.state === "cancelled") return "Cancelled: " + trCounts() + (TR.order.some(id => (TR.jobs[id] || {}).st === "running") ? ". Work in progress finishes normally." : ".");
  // v1.5.71: a run that ended "<top> is at its goal" although its top has no finished round of its own (a mix, before 1.5.71) says what is true
  const why = (TR.ended && TR.ended.why) || "Finished.";
  let unbuilt = false; try { unbuilt = /is at its goal/.test(why) && !trFinished(TR.root, TR.style); } catch (e) { unbuilt = false; }
  return unbuilt ? "The run ended before " + TR.rootName + " was built (before tab 1.5.71 a mix could not be built). Build tree builds it now." : why;
}
function trPanelHtml() {
  const title = (TR.mode === "build" ? "Build tree" : "Improve tree") + " · " + TR.rootName + " · " + styleName(TR.style);
  const P = TR.plan, by = !P ? "" : P.by === "model" ? "Planned by a model" + (P.model ? " (" + P.model + ")" : "") + (P.summary ? ": " + P.summary : "") : P.note;
  const rows = (TR.order || []).map(id => {
    const j = trJobAt(id); if (!j) return "";
    const lab = TR_LABEL[j.st] || j.st;
    // a block: its name and state, then why it is in the plan and what it is doing, each on its own line and wrapped in full (v1.5.71)
    return '<li class="trj tr-' + esc(j.st) + '" data-tr-job="' + esc(id) + '"><span class="trjn"><b title="' + esc(trName(id)) + '">' + esc(trName(id)) + '</b><span class="trpill tr-' + esc(j.st) + '">' + esc(lab) + "</span>" + (j.col ? '<span class="small">#' + j.col + "</span>" : "") + (j.target ? '<span class="small">raised to ' + trTotal(j.target) + "</span>" : "") + "</span>" +
      (j.pick || j.why ? '<span class="trsub small">' + (j.pick ? '<span class="trwhy" title="' + esc("Why: " + j.pick) + '">Why: ' + esc(j.pick) + "</span>" : "") + (j.why ? '<span class="trnow" title="' + esc(j.why) + '">' + esc(j.why) + "</span>" : "") + "</span>" : "") + "</li>";
  }).join("");
  return '<div class="trh"><b class="trt">' + esc(title) + '</b><span class="small trg">goal ' + trTotal(TR.goal) + " · " + TR.cap + ' rounds per block</span><span class="sp"></span>' +
    (trActive() ? '<button type="button" data-tr-cancel title="Nothing more is started; blocks that are working finish normally">Cancel the rest</button>' : '<button type="button" class="x" data-tr-close aria-label="Close the run panel" title="Close the run panel">✕</button>') +
    '<button type="button" class="trfold" data-tr-fold aria-expanded="' + String(!TR_FOLD) + '" aria-label="' + (TR_FOLD ? "Show the plan" : "Hide the plan") + '" title="' + (TR_FOLD ? "Show the plan" : "Hide the plan") + '">' + (TR_FOLD ? "▸" : "▾") + "</button></div>" +
    '<div class="small trline" data-tr-state role="status" aria-live="polite" title="' + esc(trStateLine()) + '">' + esc(trStateLine()) + "</div>" +
    (TR_FOLD ? "" : (by ? '<div class="small trby" data-tr-by title="' + esc(by) + '">' + esc(by) + "</div>" : "") + (rows ? '<ol class="trjobs">' + rows + "</ol>" : ""));
}
function trPaint() {
  if (!VIEW) return;
  const o = document.getElementById("xtOverlay"), main = o && o.querySelector(".xtmain"); if (!main) return;
  let p = main.querySelector("[data-tr-panel]");
  const onTree = !!TR && TR.rootKey === XT.root && TR.style === canonStyle(XT.style);
  if (!TR || (TR.hidden && !trActive()) || (!onTree && !trActive())) { if (p) p.remove(); return; }
  if (!p) { p = document.createElement("div"); p.className = "xtrun"; p.setAttribute("data-tr-panel", ""); p.setAttribute("role", "region"); p.setAttribute("aria-label", "Tree run"); const bar = main.querySelector(".xtbar"); main.insertBefore(p, bar ? bar.nextSibling : main.firstChild); p.addEventListener("click", trPanelClick); }
  const html = onTree ? trPanelHtml() : '<div class="trh"><span class="small trelse">A tree run is working on <b>' + esc(TR.rootName) + "</b> · " + esc(styleName(TR.style)) + ": " + esc(trCounts()) + '.</span><span class="sp"></span><button type="button" data-tr-goto>Show it</button></div>';
  if (p.__html !== html) { p.innerHTML = html; p.__html = html; }
}
function trPanelClick(e) {
  if (e.target.closest("[data-tr-cancel]")) { trCancel("Chris"); return; }
  if (e.target.closest("[data-tr-fold]")) { TR_FOLD = !TR_FOLD; trPaint(); return; }
  if (e.target.closest("[data-tr-close]")) { TR.hidden = true; trSave(); trPaint(); trRepaintTree(); return; }
  if (e.target.closest("[data-tr-goto]")) { XT.style = TR.style; xtSetRoot(TR.rootKey); xtPaint(); }
}
// The window repaints its tree (a new root, the clock): the panel follows.
if (typeof xtPaintTree === "function") { const trTree0 = xtPaintTree; xtPaintTree = function () { const r = trTree0.apply(this, arguments); try { trPaint(); } catch (e) { /* next tick */ } return r; }; }

/* ---------- wiring ---------- */
(function trRegister() {
  const E = typeof window !== "undefined" && window.evani;
  if (E && typeof E.handleAction === "function") E.handleAction("tree_plan", a => trPlanAction(a));
  let n = 0;
  setInterval(() => { if (typeof REST !== "undefined" && REST && (++n % 3)) return; trTick(); }, TR_TICK_MS); // resting (tab not on screen): every third tick
  if (E && typeof E.on === "function") E.on("changed", () => { if (VIEW && TR && TR.state === "planning") setTimeout(trTick, 100); });
})();
