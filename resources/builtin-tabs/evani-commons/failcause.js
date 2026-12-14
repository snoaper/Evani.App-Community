"use strict";
/* Why a block failed or is blocked (v1.5.70; Chris 2026-11-13, about Turf's short "BLOCKED … can't be built …" line: "this is useless, we
   need to know why it failed and tbh it should not fail if it fails it should automatically ask the Orchestrator to fix it").
   Root cause (5 Whys, card of 13 Nov): a block's failure was kept as one sentence meant for the screen (a tree-run job's `why`, a column's
   clipped stop note: auto.js keeps 160 characters of the error), shown on one line cut with "…", and nothing tied it to a step, the real
   error or the blocks holding it back; so it could not be shown in full, told apart from a block simply waiting, or sent on once.
   This file keeps a structured cause with every failed or blocked block, from outside the code that fails (it wraps, as treerun.js and
   workshop.js do, and changes nothing those files decide):
     { v, step, kind, reason, error, unmet: [{ block, name, state }], missing: [{ what, name }], at, tries, log: [lines], for }
   - step: plan | queue | add column | start author | reference picture | author round | review | rounds used | budget (the real steps).
   - kind: "failed" (it ran and failed), "blocked" (it can't move until someone fixes something), "held" (blocked only by blocks that have
     their own cause: those are the ones asked about, so a parent never raises a second request for its child's failure).
   - Waiting is not blocked: a block queued behind blocks that are queued or running has no cause; the run panel says what it waits for.
   Where a cause is filled:
     - a column stopped as failed or over budget (stopColumn, after auto.js autoStopCol, robust.js revFail, sup.js supGiveUp, stops.js):
       k.failCause, saved with the board, with the full error of the last failure (autoFail and autoTurnEnded keep it in full here) and
       the column's last log lines;
     - a column whose author or reviewer needs a look (L.attn, R.block "attn": a failed start, a turn that failed, two reviewers, …):
       worked out when shown;
     - a tree-run job that goes blocked or below goal (trRefresh, trStartJob): TR.jobs[id].cause (a cause the run already set is kept and
       completed), and a run that stops on an error (trEnd "The run stopped: …"): TR.failCause, shown on the top block.
   What is shown: a short line in the run panel (fcBannerLine), the whole cause in the Tree's Selected asset panel (fcSelHtml). Asking the
   orchestrator is fixreq.js. Nothing here starts, stops, pauses or wakes a helper, or changes a column's or job's state. */
const FC_ERR_MAX = 4000, FC_REASON_MAX = 1200, FC_LOG_N = 8, FC_LOG_LINE = 260;
const FC_STEP_WORDS = { "pack and send": "packing its round and sharing the package", plan: "the planner reading the tree", queue: "waiting for the blocks it is built from", "add column": "making its column", "start author": "starting its author", "reference picture": "making its reference picture", "author round": "the author making and posting a round", review: "the reviewer scoring a round", "rounds used": "the rounds a pass allows", budget: "the helper budget" };
const FC_RAW = {}; // "<column id>:<role>" → { text, at }: the full words of the last failure (memory; copied onto the column when it stops)
const fcNow = () => Date.now();
const fcCut = (s, n) => { const t = String(s == null ? "" : s); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
// The cause's words for de-duplication: case, numbers (times, scores, counts, helper ids) and spacing don't make a new cause.
const fcNorm = s => String(s || "").toLowerCase().replace(/\bag[a-z0-9]{3,}\b/g, "#").replace(/\d+(\.\d+)?/g, "#").replace(/[“”"'`]/g, "").replace(/\s+/g, " ").trim().slice(0, 300);
function fcMake(o) {
  const c = {
    v: 1, step: String(o.step || "queue"), kind: o.kind === "failed" || o.kind === "held" ? o.kind : "blocked",
    reason: fcCut(String(o.reason || "no reason was recorded").replace(/\s+/g, " ").trim(), FC_REASON_MAX),
    error: fcCut(String(o.error || "").trim(), FC_ERR_MAX),
    unmet: (o.unmet || []).slice(0, 12).map(u => ({ block: String(u.block || ""), name: String(u.name || u.block || ""), state: fcCut(u.state || "", 200) })),
    missing: (o.missing || []).slice(0, 8).map(m => ({ what: String(m.what || ""), name: String(m.name || "") })),
    at: +o.at || fcNow(), tries: +o.tries || 0, log: (o.log || []).slice(-FC_LOG_N).map(l => fcCut(l, FC_LOG_LINE)), for: String(o.for || "")
  };
  return c;
}
// The column's last log lines (auto.js alog, newest first there), oldest first here.
function fcColLog(k) {
  const l = (typeof LOOP === "object" && LOOP && LOOP.alog) || [];
  return l.filter(x => x && x.col === k.id).slice(0, FC_LOG_N).reverse().map(x => (typeof hhmm === "function" ? hhmm(x.at) + " " : "") + (x.role ? x.role + ": " : "") + x.text);
}
// The tree run's own log lines about a block (else its last lines), oldest first.
function fcRunLog(name) {
  const l = (typeof TR !== "undefined" && TR && TR.log) || [], fmt = x => (typeof hhmm === "function" ? hhmm(x.at) + " " : "") + "tree run: " + x.text;
  const mine = l.filter(x => x && String(x.text).indexOf(name) >= 0);
  return (mine.length ? mine : l).slice(-4).map(fmt);
}
const fcRoleStep = (role, why) => /start|never showed up|never appeared/i.test(String(why || "")) && role === "author" ? "start author" : role === "reviewer" ? "review" : "author round";

/* ---------- columns ---------- */
if (typeof autoFail === "function") {
  const fcFail0 = autoFail;
  autoFail = function (k, role, why) { try { if (k) FC_RAW[k.id + ":" + role] = { text: String(why == null ? "" : why).slice(0, FC_ERR_MAX), at: fcNow() }; } catch (e) { /* never in the way */ } return fcFail0.apply(this, arguments); };
}
function fcColCause(k, why) {
  const s = typeof stat === "function" ? stat(k.id) : {}, stop = s.stop || {}, role = stop.role || "author";
  const L = typeof lcIf === "function" ? lcIf(k) : null, raw = FC_RAW[k.id + ":" + role];
  const F = (typeof LOOP === "object" && LOOP && LOOP.retry && typeof pickKey === "function" ? LOOP.retry[pickKey(role, k)] : null) || {};
  if (why === "budget") {
    return fcMake({ step: "budget", kind: "blocked", reason: "The helper budget for this tab ran out, so the column stopped: " + ((L && L.why) || stop.why || "Evani.App said the budget is used up") + ". It needs the budget raised (Evani.App's card) before it can carry on.", error: (L && L.why) || "", at: stop.at, log: fcColLog(k), for: "budget" });
  }
  const step = fcRoleStep(role, stop.why || (raw && raw.text));
  // the failure's own words in full; a helper's last message (its turn's text, which as2.js cuts to 160 characters) is added whole
  const X = role === "reviewer" ? (typeof revIf === "function" ? revIf(k) : null) : L, own = X && X.text ? String(X.text) : "";
  let err = (raw && raw.text) || stop.why || "";
  if (own && !err.includes(own)) err = (err ? err + "\n\n" : "") + "The " + role + "'s last words: " + own;
  // the plain reason without the error's own words (they are in error, whole: the stop note repeats them cut short after "last:")
  const head = String(stop.why || "it failed " + (typeof AUTO_TRIES === "number" ? AUTO_TRIES : 3) + " times").replace(/\s*[(;]\s*last: [\s\S]*$/, "").trim();
  return fcMake({ step, kind: "failed", reason: "The " + role + " failed and the tab stopped the column: " + head + ".", error: err, at: stop.at, tries: F.tries || (typeof AUTO_TRIES === "number" ? AUTO_TRIES : 0), log: fcColLog(k), for: "failed" });
}
if (typeof stopColumn === "function") {
  const fcStop0 = stopColumn;
  stopColumn = async function (k, why) {
    const r = await fcStop0.apply(this, arguments);
    try {
      if (why === "failed" || why === "budget") { const kk = (typeof colById === "function" && k && colById(k.id)) || k; kk.failCause = fcColCause(kk, why); if (typeof save === "function") save(); }
    } catch (e) { /* the stop itself is done; the cause is worked out when shown */ }
    return r;
  };
}
// The column's live cause, or null: stopped as failed or over budget, or a helper that needs a look. A running column has none.
function fcColumnCause(k) {
  if (!k) return null;
  if (k.st === "failed" || k.st === "budget") return k.failCause && k.failCause.for === k.st ? k.failCause : fcColCause(k, k.st);
  if (k.st === "running" || k.st === "queued") return null;
  const L = typeof lcIf === "function" ? lcIf(k) : null, R = typeof revIf === "function" ? revIf(k) : null;
  if (L && L.attn) return fcMake({ step: /didn't work|never appeared|could not check|another live author/i.test(L.attn) ? "start author" : "author round", kind: /didn't work|failed/i.test(L.attn) ? "failed" : "blocked", reason: L.attn, error: L.text || "", log: fcColLog(k), for: "attn" });
  if (R && R.block === "attn" && R.attn) return fcMake({ step: "review", kind: "blocked", reason: R.attn, error: R.text || "", log: fcColLog(k), for: "attn" });
  return null;
}

/* ---------- tree-run jobs ---------- */
const fcJobFor = j => (j ? j.st + "|" + (j.why || "") : "");
const fcScoreTxt = (id, style) => { const s = typeof trScore === "function" ? trScore(id, style) : null; return s == null ? "no trusted score yet" : "best " + s.toFixed(1); };
// A block under id that holds it back in this pass, with its state in words.
function fcUnmetOf(T, id) {
  const out = [], memo = {};
  (T.kids[id] || []).forEach(c => {
    let s; try { s = trKidState(T, c, memo); } catch (e) { s = { by: trName(c), why: "unknown" }; }
    if (s === "ok") return;
    const j = TR.jobs[c], g = typeof trGoalOf === "function" ? trGoalOf(c) : null;
    const words = s === "wait" ? (j ? (TR_LABEL[j.st] || j.st) : "being worked on") : String(s.why).replace(/^it (is )?/, "");
    out.push({ block: c, name: trName(c), state: words + " · " + fcScoreTxt(c, TR.style) + (g != null ? " (goal " + g.toFixed(1) + ")" : ""), wait: s === "wait" });
  });
  return out;
}
function fcJobCause(T, id, j) { const c = fcJobCause0(T, id, j); if (j && +j.endAt > 0) c.at = +j.endAt; return c; } // when it happened: the job's end
function fcJobCause0(T, id, j) {
  const it = trItem(id), why = String(j.why || ""), name = it ? it.name : id, f = fcJobFor(j);
  // a cause the run set itself (commons-mix-build's shared shape) is kept and completed, never replaced
  if (j.cause && (j.cause.reason || j.cause.text) && (!j.cause.for || j.cause.for === f)) {
    const mine = j.cause.v === 1 ? {} : { kind: j.st === "missed" ? "failed" : "blocked" };
    return fcMake(Object.assign({}, j.cause, mine, { reason: j.cause.reason || j.cause.text, error: j.cause.error || why, for: f, step: fcStepOf(j.cause), unmet: j.cause.unmet || fcDepUnmet(j.cause), log: j.cause.log || (k0 => k0 ? fcColLog(k0) : [])(j.col && typeof colById === "function" ? colById(j.col) : null) }));
  }
  if (!it || /no longer in the catalogue/.test(why)) return fcMake({ step: "queue", kind: "blocked", reason: "\"" + name + "\" is no longer in the building-block catalogue, so the run can't work on it.", missing: [{ what: "catalogue entry", name }], log: fcRunLog(name), for: f });
  if (/isn't in the tab's catalogue/.test(why)) return fcMake({ step: "add column", kind: "blocked", reason: "\"" + name + "\" has no entry in the tab's asset catalogue, so no column (author, reference prompt or picture) can be made for it.", missing: [{ what: "catalogue entry", name }], log: fcRunLog(name), for: f });
  const k = j.col && typeof colById === "function" ? colById(j.col) : null;
  if (j.st === "blocked" || /held back by|done once/.test(why)) {
    const un = T ? fcUnmetOf(T, id).filter(u => !u.wait) : [];
    return fcMake({ step: "queue", kind: "blocked", reason: (it.planned ? "This mix" : "It") + " can't start until " + (un.length ? un.map(u => u.name).join(" and ") : "the blocks it is built from") + (un.length === 1 ? " is" : " are") + " at the goal, and " + (un.length === 1 ? "that block" : "those blocks") + " won't get there in this run" + (un.length ? "" : ": " + why) + ".", error: why, unmet: un.map(u => ({ block: u.block, name: u.name, state: u.state })), log: fcRunLog(name), for: f });
  }
  if (k) {
    const cc = fcColumnCause(k);
    if (cc) return fcMake(Object.assign({}, cc, { reason: "Its column #" + k.id + " stopped before reaching " + (typeof trTarget === "function" ? trTotal(trTarget(id)) : "its target") + ": " + cc.reason, for: f }));
    if (k.stopKind === "tree" || /used its .* rounds|rounds? without reaching/.test(why)) return fcMake({ step: "rounds used", kind: "failed", reason: "It used all " + TR.cap + " rounds of this pass without reaching its target: " + why + ".", error: k.stopWhy || "", log: fcColLog(k), tries: TR.cap, for: f });
  }
  if (/finished its series|can't be carried on/.test(why)) return fcMake({ step: "start author", kind: "blocked", reason: why, missing: /no reference picture/.test(why) ? [{ what: "reference picture", name }] : [], log: k ? fcColLog(k) : fcRunLog(name), for: f });
  if (/column was removed|column is gone/.test(why)) return fcMake({ step: "queue", kind: "blocked", reason: "Its column was removed while the run was working on it: " + why + ".", missing: [{ what: "column", name }], log: fcRunLog(name), for: f });
  return fcMake({ step: k ? "author round" : "queue", kind: j.st === "missed" ? "failed" : "blocked", reason: why || "it stopped without a reason being recorded", log: k ? fcColLog(k) : fcRunLog(name), for: f });
}
// A cause another file set in the shared shape (commons-mix-build's { kind: "dependency" | "not-in-catalogue" | "column-stopped", ... }) is read too.
function fcStepOf(c) { if (FC_STEP_WORDS[c.step]) return c.step; return c.kind === "dependency" ? "queue" : c.kind === "not-in-catalogue" ? "add column" : c.kind === "column-stopped" ? "author round" : "queue"; }
function fcDepUnmet(c) { return c && c.kind === "dependency" && c.block ? [{ block: c.block, name: c.name || c.block, state: (c.need || "at goal") + (c.score != null ? " (best " + (+c.score).toFixed(1) + (c.goal != null ? " of " + (+c.goal).toFixed(1) : "") + ")" : "") }] : []; }
const FC_BAD = ["blocked", "missed"];
function fcStamp(T) {
  if (!TR || !TR.jobs) return false;
  let changed = false;
  Object.keys(TR.jobs).forEach(id => {
    const j = TR.jobs[id]; if (!j) return;
    if (typeof trJobAt === "function" && !FC_BAD.includes((trJobAt(id) || j).st)) return; // a stored job shown otherwise (a mix an older tab marked blocked, trJobShown) gets no cause
    if (!FC_BAD.includes(j.st)) return; // a done, queued, running or cancelled job keeps its last cause for the record, never shown
    const f = fcJobFor(j);
    if (j.cause && j.cause.v === 1 && j.cause.for === f) return;
    try { j.cause = fcJobCause(T, id, j); changed = true; } catch (e) { j.cause = fcMake({ step: "queue", reason: j.why || "unknown", for: f }); changed = true; }
  });
  return changed;
}
if (typeof trRefresh === "function") { const fcRef0 = trRefresh; trRefresh = function (T) { const r = fcRef0.apply(this, arguments); try { if (fcStamp(T) && !r && typeof trSave === "function") trSave(); } catch (e) { /* shown later */ } return r; }; } // a changed run is saved by trTick itself
if (typeof trStartJob === "function") { const fcSJ0 = trStartJob; trStartJob = function (T) { const r = fcSJ0.apply(this, arguments); try { fcStamp(T); } catch (e) { /* shown later */ } return r; }; }
if (typeof trEnd === "function") {
  const fcEnd0 = trEnd;
  trEnd = function (why) {
    if (TR && /^The run stopped: /.test(String(why || ""))) TR.failCause = fcMake({ step: "plan", kind: "failed", reason: String(why), error: String(why).replace(/^The run stopped: /, ""), log: (TR.log || []).slice(-FC_LOG_N).map(l => (typeof hhmm === "function" ? hhmm(l.at) + " " : "") + l.text), for: "run" });
    return fcEnd0.apply(this, arguments);
  };
}

/* ---------- one block's cause, for the screen and for fixreq.js ---------- */
// node: a block id (BLK.nodes) or "x:t|c|n" (an item outside the block graph). Returns { node, name, style, col, run, cause, job } or null.
function fcNodeId(k) { const b = typeof blockIdOf === "function" ? blockIdOf(k) : null; return b || "x:" + k.t + "|" + k.c + "|" + k.n; }
function fcNodeName(node) { if (typeof trName === "function") { try { return trName(node); } catch (e) { /* below */ } } return node.startsWith("x:") ? node.split("|").slice(2).join("|") : node; }
function fcNodeCause(node, style) {
  if (!node) return null;
  const st = typeof canonStyle === "function" ? canonStyle(style) : style;
  if (typeof TR !== "undefined" && TR && TR.style === st) {
    if (TR.failCause && TR.root === node && TR.state === "done") return { node, name: fcNodeName(node), style: st, col: 0, run: TR.id, cause: TR.failCause, job: null };
    const raw = TR.jobs && TR.jobs[node];
    if (raw) {
      const j = typeof trJobAt === "function" ? trJobAt(node) : raw;
      if (j && FC_BAD.includes(j.st)) {
        let c = raw.cause && raw.cause.v === 1 && raw.cause.for === fcJobFor(j) ? raw.cause : null;
        if (!c) { let T = null; try { T = trTree(TR.rootKey); } catch (e) { T = null; } c = fcJobCause(T, node, j); }
        if (c.kind !== "held" && c.unmet && c.unmet.length && c.unmet.every(u => fcHasOwnCause(u.block, st))) c = Object.assign({}, c, { kind: "held" });
        return { node, name: fcNodeName(node), style: st, col: j.col || 0, run: TR.id, cause: c, job: j.st };
      }
    }
  }
  const cols = fcColsOf(node, st);
  for (const k of cols) { const c = fcColumnCause(k); if (c) return { node, name: fcNodeName(node), style: st, col: k.id, run: "", cause: c, job: null }; }
  return null;
}
function fcColsOf(node, st) {
  if (typeof S !== "object" || !S || !S.cols) return [];
  let t, c, n;
  if (node.startsWith("x:")) { const p = node.slice(2).split("|"); t = p[0]; c = p[1]; n = p.slice(2).join("|"); }
  else { const b = BLK && BLK.nodes[node]; if (!b || !b.t) return []; t = b.t; c = b.c; n = b.n; }
  return S.cols.filter(x => x.t === t && x.c === c && x.n === n && canonStyle(x.style) === st);
}
// A block that has its own failure or block (so a parent waiting on it is "held", not asked about twice).
function fcHasOwnCause(node, st, depth) {
  if ((depth || 0) > 6) return false;
  if (typeof TR !== "undefined" && TR && TR.style === st && TR.jobs && TR.jobs[node]) { const j = typeof trJobAt === "function" ? trJobAt(node) : TR.jobs[node]; if (j && FC_BAD.includes(j.st)) return true; }
  if (fcColsOf(node, st).some(k => !!fcColumnCause(k))) return true;
  const b = BLK && BLK.nodes[node];
  if (b && (!b.t || b.kind === "planned")) return blkKids(node).filter(x => !blockReady(x.block, st)).some(x => fcHasOwnCause(x.block, st, (depth || 0) + 1)); // a mix: through its parts
  return false;
}
// Every block that has a cause now (the tree run's jobs, then every column), one entry per block and style.
/* v1.5.124 (column 84, Clouds · Voxel, 2026-11-23: "Auto-send failed: its packer ... posted no package ... export refused it ... Press Retry",
   and Retry only repeated the refusal; the owner: "this should not happen"): a send whose package was refused (the export, the locked
   reference, a server check) and that the same package can't pass by trying again (autogo.js srFinalFail) is a fix, not a Retry. It becomes
   one fix request per item, round and cause (fixreq.js: sent once through the orchestrator notice), so the orchestrator routes it: a repair
   of the round on the asset or tab side, or the engine's export. After the fix, its Retry packs the round again (once per fix: 1.5.123
   keeps every refusal with its package and never re-packs one blindly). */
function fcSendCauses() {
  if (typeof CM !== "object" || !CM || !CM.sent || typeof srFinalFail !== "function") return [];
  return Object.keys(CM.sent).map(key => {
    const e = CM.sent[key]; if (!srFinalFail(e)) return null;
    const sn = e.snap || {}, why = String(e.why || "").replace(/\s*Press Retry\.?/gi, "").trim();
    return { node: "send:" + e.item + ":r" + e.round, name: (sn.n || e.item) + " (round " + e.round + " package)", style: sn.style || "", col: e.col || 0, run: "", job: null,
      cause: fcMake({ step: "pack and send", kind: "failed", reason: "Its round " + e.round + " package can't be shared as it is: " + why + ". Packing the same round again can't pass until it is fixed: on the asset or tab side, a repair of the round; on the engine side, the export. Then Retry packs it again.", error: e.why, at: e.endAt || e.at, for: key }) };
  }).filter(Boolean);
}
function fcAllCauses() {
  const out = [], seen = new Set(), add = x => { if (!x) return; const key = x.node + "|" + x.style; if (seen.has(key)) return; seen.add(key); out.push(x); };
  if (typeof TR !== "undefined" && TR && TR.jobs) { (TR.order || Object.keys(TR.jobs)).forEach(id => add(fcNodeCause(id, TR.style))); if (TR.failCause && TR.state === "done") add(fcNodeCause(TR.root, TR.style)); }
  if (typeof S === "object" && S && S.cols) S.cols.forEach(k => { if (fcColumnCause(k)) add(fcNodeCause(fcNodeId(k), k.style)); });
  fcSendCauses().forEach(add); // v1.5.124
  return out;
}

/* ---------- drawing ---------- */
const fcStepTxt = s => FC_STEP_WORDS[s] ? s : s || "unknown step";
const fcHead = c => c.kind === "failed" ? "Failed at " + fcStepTxt(c.step) : c.kind === "held" ? "Held back" : "Blocked at " + fcStepTxt(c.step);
// What a block is waiting for, in words (a queued block whose blocks are queued or running: waiting, not blocked).
function fcWaitLine(id) {
  if (typeof TR === "undefined" || !TR || !TR.jobs) return "";
  const j = TR.jobs[id]; if (!j || !(j.st === "queued" || j.st === "waiting")) return "";
  let T = null; try { T = trTree(TR.rootKey); } catch (e) { return ""; } if (!T) return "";
  const w = fcUnmetOf(T, id).filter(u => u.wait); if (!w.length) return "";
  return "waiting for " + w.map(u => u.name + ", " + (TR_LABEL[(TR.jobs[u.block] || {}).st] || "being worked on")).join("; ");
}
function fcBannerLine(id) {
  const x = fcNodeCause(id, TR && TR.style); if (!x) { const w = fcWaitLine(id); return w ? '<span class="fcline fcwait small" data-fc-wait="' + esc(id) + '">' + esc(w) + "</span>" : ""; }
  const c = x.cause, short = fcHead(c) + ": " + (c.kind === "held" ? "waiting on " + c.unmet.map(u => u.name).join(" and ") + ", which " + (c.unmet.length === 1 ? "has" : "have") + " a fix of " + (c.unmet.length === 1 ? "its" : "their") + " own" : c.reason);
  const fx = typeof frShort === "function" ? frShort(x) : "";
  return '<span class="fcline small fc-' + esc(c.kind) + '" data-fc-line="' + esc(id) + '" title="' + esc(short + (fx ? " · " + fx : "") + " (the whole cause is in the Selected asset panel)") + '">' + esc(fcCut(short, 220)) + (fx ? ' <b class="fcfix" data-fc-fix>' + esc(fx) + "</b>" : "") + "</span>";
}
if (typeof trPanelHtml === "function") {
  const fcPanel0 = trPanelHtml;
  trPanelHtml = function () {
    let h = fcPanel0.apply(this, arguments);
    try {
      (TR.order || []).forEach(id => {
        const line = fcBannerLine(id); if (!line) return;
        const at = h.indexOf('data-tr-job="' + esc(id) + '"'); if (at < 0) return;
        const end = h.indexOf("</li>", at); if (end < 0) return;
        h = h.slice(0, end) + line + h.slice(end);
      });
    } catch (e) { /* the panel without the cause lines */ }
    return h;
  };
}
// The block's card in the tree: the whole cause in its tip, and a flag on its run state once a fix was asked for.
if (typeof xtCard === "function") {
  const fcCard0 = xtCard;
  xtCard = function (it, style, o) {
    const h = fcCard0.apply(this, arguments);
    if (o && o.list) return h;
    try {
      const node = it && (typeof trIdOf === "function" ? trIdOf(it) : it.bid); const x = node ? fcNodeCause(node, style) : null; if (!x) return h;
      const fx = typeof frShort === "function" ? frShort(x) : "";
      return h.replace('<div class="btcard ', '<div class="btcard fcc fc-' + x.cause.kind + " ").replace(/ title="([^"]*)"/, (m, t) => ' title="' + t + esc(" · " + fcHead(x.cause) + ": " + fcCut(x.cause.reason, 300) + (fx ? " · " + fx : "")) + '"') + "";
    } catch (e) { return h; }
  };
}
function fcSelHtml(x) {
  const c = x.cause, fx = typeof frLong === "function" ? frLong(x) : null;
  const when = c.at ? (typeof hhmm === "function" ? hhmm(c.at) : new Date(c.at).toISOString()) : "";
  let h = '<section class="fcsel fc-' + esc(c.kind) + '" data-fc-sel aria-label="Why it ' + (c.kind === "failed" ? "failed" : "is blocked") + '">' +
    '<div class="fch"><b>' + (c.kind === "failed" ? "Why it failed" : c.kind === "held" ? "Why it is held back" : "Why it is blocked") + "</b></div>" +
    "<dl><dt>Step</dt><dd data-fc-step>" + esc(fcStepTxt(c.step)) + (FC_STEP_WORDS[c.step] ? ' <span class="small">(' + esc(FC_STEP_WORDS[c.step]) + ")</span>" : "") + "</dd>" +
    "<dt>Reason</dt><dd data-fc-reason>" + esc(c.reason) + "</dd>" +
    (c.unmet && c.unmet.length ? "<dt>Needs</dt><dd><ul class=\"fclist\">" + c.unmet.map(u => "<li><b>" + esc(u.name) + "</b>: " + esc(u.state) + "</li>").join("") + "</ul></dd>" : "") +
    (c.missing && c.missing.length ? "<dt>Missing</dt><dd>" + c.missing.map(m => esc(m.what + ": " + m.name)).join("; ") + "</dd>" : "") +
    (x.col ? "<dt>Column</dt><dd>#" + x.col + "</dd>" : "") + (c.tries ? "<dt>Tries</dt><dd>" + c.tries + "</dd>" : "") + (when ? "<dt>When</dt><dd>" + esc(when) + "</dd>" : "") + "</dl>" +
    (c.error && c.error !== c.reason ? '<div class="small fclab">' + (c.kind === "failed" ? "The underlying error, in full" : "What the tab recorded, in full") + '</div><pre class="fcerr" data-fc-err>' + esc(c.error) + "</pre>" : "") +
    (c.log && c.log.length ? '<div class="small fclab">From the log</div><pre class="fclog" data-fc-log>' + esc(c.log.join("\n")) + "</pre>" : "") +
    (fx ? '<div class="fcfixl fc-' + esc(fx.state) + '" data-fc-fixstate="' + esc(fx.state) + '" role="status">' + esc(fx.text) + "</div>" : "") + "</section>";
  return h;
}
if (typeof wsSelPaint === "function") {
  const fcSel0 = wsSelPaint;
  wsSelPaint = function () {
    const r = fcSel0.apply(this, arguments);
    try {
      const o = $("#xtOverlay"), a = o && o.querySelector("#xtSel"); if (!a) return r;
      const it = xtFind(XT.root), node = it ? (typeof trIdOf === "function" ? trIdOf(it) : it.bid) : null, x = node ? fcNodeCause(node, XT.style) : null;
      const html = x ? fcSelHtml(x) : "", old = a.querySelector("[data-fc-sel]");
      if (!html) { if (old) old.remove(); return r; }
      if (old && old._h === html) return r;
      const tmp = document.createElement("div"); tmp.innerHTML = html; const sec = tmp.firstChild; sec._h = html;
      if (old) old.replaceWith(sec); else { const acts = a.querySelector(".xsacts"), tabs = a.querySelector(".xstabs"); a.insertBefore(sec, tabs ? tabs.nextSibling : acts || null); }
    } catch (e) { /* the panel without the cause */ }
    return r;
  };
}
