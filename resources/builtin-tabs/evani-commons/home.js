"use strict";
/* A block's home, and a tree run's own Go (v1.5.134; Evani.App's Bible REPO-43: the owner's rule of 2026-11-23, with his words: Evani.commons
   is one library above every project, any project may copy a block into its game, and any project may upgrade a block).
   What happened (2026-11-23 22:03 UTC): this tab, open in Evani.App's own project, started the code columns 5 to 8 (Explore, Submersible,
   Driving, Flight) on the owner's Go clicks there. Every start of this tab runs in THIS project (no start names another), so their
   helpers worked in Evani.App's folder although a mechanic's code lives in the Evani.Dev engine, and column 6's reviewer could not find
   the round's commit. At 22:43 a tree run kept in this board from before the page was opened ("RPG basics") started its planner on the
   run another Go had opened.
   What this file changes (loaded last; it only wraps, as takeover.js does):
   - A block's home is where its code lives: every catalogue block (Procedure items, mixes, mechanics) is in the engine checkout
     (loadindev.js ldEngineProbe: tools/xtask holds a Cargo.toml). In any other project its Go, Go all, Run again, the loop, the watchdog,
     the supervisor, the reference picture and Build/Improve tree start nothing for it, and the column says where it is worked on. My
     items stay in the project that made them. Taking or copying a block into a game needs no column and is untouched.
   - Until the probe answers, nothing of such a block starts (it is asked again on the next pass).
   - A tree run carries on only after a Go given in this page: one started here, or the run panel's Go for one kept from before. A Go
     for something else (a column, Go all) no longer moves it.
   Without the engine probe (an Evani.App with no files ability) nothing here changes anything. */
const HM_PAGE = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
const HM_ENGINE = "Evani.Dev";
const hmOwnItem = k => !!k && (typeof isMine === "function" ? isMine(k) : k.t === "Mine");
// "" when this block may be worked on in this project; else one plain line saying why not and where it is.
function hmElsewhere(k) {
  if (!k || hmOwnItem(k)) return "";
  if (typeof LD !== "object" || !LD || typeof ldEngineProbe !== "function") return "";
  if (LD.engine === undefined) ldEngineProbe();
  if (LD.engine === true) return "";
  const name = String(k.n || k.name || "This block");
  if (LD.engine === false) return name + " is an Evani.commons block: its code lives in the " + HM_ENGINE + " engine, so it is upgraded there. Open Evani.commons in the " + HM_ENGINE + " project to work on it. Nothing was started in this project.";
  return "Checking whether this project is the " + HM_ENGINE + " engine before " + name + " starts: it carries on by itself once that is known.";
}
function hmSay(k, why) {
  if (!k || !why) return;
  if (typeof goRefused === "function") goRefused(k, why);
  const L = typeof lcIf === "function" ? lcIf(k) : null; if (L) L.note = why;
  if (typeof paint === "function" && typeof VIEW !== "undefined" && VIEW) { try { paint(k); } catch (e) { /* drawn on the next pass */ } }
}
if (typeof begin === "function") { const hmBegin0 = begin; begin = function (k) { const why = hmElsewhere(k); if (why) { hmSay(k, why); return; } return hmBegin0.apply(this, arguments); }; }
if (typeof startWorker === "function") { const hmStart0 = startWorker; startWorker = async function (k) { const why = hmElsewhere(k); if (why) { hmSay(k, why); return; } return hmStart0.apply(this, arguments); }; }
if (typeof pumpReviewer === "function") { const hmRev0 = pumpReviewer; pumpReviewer = async function (k) { const why = hmElsewhere(k); if (why) { hmSay(k, why); return; } return hmRev0.apply(this, arguments); }; }
if (typeof makeRefThenStart === "function") { const hmRef0 = makeRefThenStart; makeRefThenStart = async function (k) { const why = hmElsewhere(k); if (why) { hmSay(k, why); return; } return hmRef0.apply(this, arguments); }; }

/* ---------- tree runs ---------- */
const hmTreeItem = rootKey => { try { return typeof xtFind === "function" ? xtFind(rootKey) : null; } catch (e) { return null; } };
const hmWaitsForGo = () => typeof trActive === "function" && trActive() && TR.goPage !== HM_PAGE;
const HM_TR_WAIT = "Waiting for your Go: this tree run was started before this page was opened, so nothing of it starts until you press Go here.";
if (typeof trStart === "function") {
  const hmTrStart0 = trStart;
  trStart = function (rootKey) {
    const why = hmElsewhere(hmTreeItem(rootKey));
    if (why) return { ok: false, why };
    const r = hmTrStart0.apply(this, arguments);
    if (r && r.ok && TR) { TR.goPage = HM_PAGE; if (typeof trSave === "function") trSave(); }
    return r;
  };
}
if (typeof trTick === "function") {
  const hmTick0 = trTick;
  trTick = async function () {
    // The run is read once (as trTick does), then a run kept from before this page waits for its own Go: no planner, no block.
    if (typeof TR_LOADED !== "undefined" && !TR_LOADED && !TR_BUSY && typeof VIEW !== "undefined" && VIEW && typeof BOOTED !== "undefined" && BOOTED && typeof trLoad === "function") {
      TR_BUSY = true;
      try { if (await trLoad()) { trPaint(); trRepaintTree(); } } finally { TR_BUSY = false; }
    }
    if (hmWaitsForGo()) { trPaint(); return; }
    if (TR && trActive()) { const why = hmElsewhere(typeof trItem === "function" ? trItem(TR.root) : null); if (why) { if (TR.planner) TR.planner.note = why; trPaint(); return; } }
    return hmTick0.apply(this, arguments);
  };
}
if (typeof trStateLine === "function") { const hmLine0 = trStateLine; trStateLine = function () { return hmWaitsForGo() ? HM_TR_WAIT : hmLine0.apply(this, arguments); }; }
if (typeof trPanelHtml === "function") {
  const hmPanel0 = trPanelHtml;
  trPanelHtml = function () {
    const h = hmPanel0.apply(this, arguments);
    return hmWaitsForGo() ? h.replace('<span class="sp"></span>', '<span class="sp"></span><button type="button" data-tr-go title="Carry this tree run on: its planner and blocks start again">Go</button>') : h;
  };
}
if (typeof trPanelClick === "function") {
  const hmClick0 = trPanelClick;
  trPanelClick = function (e) {
    if (e && e.target && e.target.closest && e.target.closest("[data-tr-go]")) {
      if (!TR || !trActive()) return;
      const why = hmElsewhere(typeof trItem === "function" ? trItem(TR.root) : null);
      if (why) { if (typeof note === "function") note(why); return; }
      if (typeof agentsOn === "function" && agentsOn() && typeof openRun === "function") openRun(); // the owner's permission, inside his click
      TR.goPage = HM_PAGE; trLog("Carried on by Chris (Go in the run panel)."); trSave(); trPaint(); setTimeout(trTick, 50);
      return;
    }
    return hmClick0.apply(this, arguments);
  };
}
(function hmProbe() { try { if (typeof ldEngineProbe === "function") ldEngineProbe(); } catch (e) { /* asked again before a start */ } })();
