"use strict";
/* Evani.commons, part 4 of 4 (shares one scope with as1.js-as4.js). */
/* v1.5.41: why Go starts nothing on this column, in plain words on the column: the last Go the tab turned away (begin's goRefused), or a
   Go / Run again button held back because the column's author is still on its last turn (paint disables it; the hover text alone was missed). */
function goWhyBox(k) {
  if (!k || k.st === "running" || k.st === "queued") return "";
  const Lg = loopCol(k) ? lcIf(k) : null, held = !!Lg && (starts.has(k.id) || startPending(Lg) || workerBusy(Lg));
  const why = held ? "this column's author is still on its last turn (or starting). Go comes back by itself once it is free." : k.goWhy && k.goWhy.why;
  return why ? '<div class="gowhy" role="status">■ ' + esc(goWhyWords(why)) + "</div>" : "";
}
// 1.5.119: a reason that already says how it ended ("Not started: ...", "Not started yet: ...", "Waiting: ...", "Stopped: ...",
// accountblocks.js and takeover.js write them so) is shown as it is; any other gets "Not started: " once. The owner saw
// "Not started: Not started: Evani.Dev holds this block now ..." on column #82 (2026-11-22).
function goWhyWords(why) {
  const s = String(why || "").replace(/^(?:Not started:\s*)+(?=Not started)/i, "");
  return /^(?:Not started(?: yet)?|Waiting|Stopped):/i.test(s) ? s : "Not started: " + s;
}
function paint(k) {
  if (!VIEW) return;
  if (REST) { REST_DIRTY = true; return; } // not on screen: drawn when it is shown again
  const d = colEl(k); if (!d) return;
  colSortSoon(); // v1.5.34: a status change re-sorts the columns (as3.js colSort)
  const lp = loopCol(k) ? loopPill(k) : null, p = lp || ((typeof blkWaiting === "function" ? blkWaiting(k) : k.blockWait && k.st === "idle") ? ["needs blocks", "wait"] : null) || PILL[k.st] || PILL.idle, pe = d.querySelector("[data-p]"); // v1.5.26: waiting for its building blocks
  pe.textContent = !lp && k.st === "running" && k.phase === "getref" ? "making ref" : p[0]; pe.title = pe.textContent; pe.className = "pill " + p[1];
  const t = "#" + k.id + " " + k.n + " · " + styleName(k.style);
  const tn = d.querySelector(".title .n"); tn.textContent = t; tn.title = t;
  { const te = d.querySelector("[data-tier]"); if (te && typeof tierHtml === "function") { const th = tierHtml(k); if (te.innerHTML !== th) te.innerHTML = th; } d.classList.toggle("mine", k.t === "Mine"); } // v1.5.12: every column says its tier
  const lock = k.st === "running" || k.st === "queued";
  // v1.5.34: every launch choice but Goal is locked (greyed, with the reason on hover) while the column runs, is queued or waits for its reviewer; derived from k.st, so a reload keeps it
  d.querySelectorAll("[data-t],[data-c],[data-n],[data-s],[data-a],[data-loop],[data-scoring]").forEach(e => {
    if (e.disabled !== lock) e.disabled = lock;
    if (lock) { if (e._tip0 === undefined) e._tip0 = e.getAttribute("title") || ""; if (e.title !== LOCK_TIP) e.title = LOCK_TIP; }
    else if (e._tip0 !== undefined) { if (e._tip0) e.title = e._tip0; else e.removeAttribute("title"); delete e._tip0; }
  });
  { const an = d.querySelector("[data-anote]"), nt = authorResolve(k).note; if (an) { if (an.textContent !== nt) an.textContent = nt; an.title = nt; an.hidden = !nt; } } // v1.5.36: a pick Settings has switched off says so, in plain words
  rateLabels(d, k); // v1.5.5: the item dropdown's star ratings follow new scores and the column's style
  { const sn = d.querySelector("[data-n]"); if (sn && !lock && sn.title !== k.n) sn.title = k.n; } // a long item name that the box shortens shows in full as a tooltip
  { const sg = d.querySelector("[data-g]"); if (sg) syncGoalSel(sg, k); } // the goal choice is never locked: a change counts from the column's next review
  const gb = d.querySelector("[data-go]"), Lg = loopCol(k) ? lcIf(k) : null;
  const pend = !!Lg && (starts.has(k.id) || startPending(Lg)), live = !!Lg && workerBusy(Lg); // one author per column: no Go / Run again while it is working or a start is pending (an idle author is woken by Go)
  gb.disabled = pend || (!lock && live); gb.textContent = lock ? "Stop" : k.st === "idle" ? "Go" : "Run again";
  gb.className = lock ? "stop" : "pri";
  gb.title = pend ? "Starting the author… Evani.App may be waiting for your Allow. Go stays locked until it answers." : !lock && live ? "This column's author is still working on its last turn." : lock ? "Stop this column (a helper that is working stops; the column keeps its rounds)" : k.st === "idle" ? "Start this column" : "Carry on from the last finished round, with the same author and reviewer";
  { // v1.3.5: the column's author chat, one click from the header (Chris couldn't find the per-round View helper link)
    const hc = d.querySelector("[data-hchat]"), La = loopCol(k) ? lcIf(k) : null, aid = La && La.id;
    if (hc) {
      hc.hidden = !aid; hc.disabled = !threadsOpen();
      hc.title = threadsOpen() ? "Open this column's author chat in Threads" : "needs Evani.App update";
      hc.onclick = aid ? () => openHelperThread(aid) : null;
    }
  }
  const body = d.querySelector("[data-body]");
  if (k.st === "idle") {
    const R = refFor(k), tabRuns = S.settings.mode === "live" && agentsOn();
    const snapI = snapScroll(body, [".tl", ".saidt"]);
    morph(body, refBox(k) + (typeof blocksBox === "function" ? blocksBox(k) : "") + (typeof inboxBox === "function" ? inboxBox(k) : "") + commonsBox(k) + goWhyBox(k) + '<div class="empty">Press <b>Go</b> to start' + (tabRuns ? " the column: its author and its own reviewer run as two helpers under one Threads parent, and the tab sends each review back" : "") + '.<br><span class="small">Worker: ' + esc(workerLabel(agentName(k))) + " · reference image: " + (R ? "available" : "<b style='color:var(--warn)'>none yet, OpenAI makes one first</b>") + "</span></div>");
    restoreScroll(body, snapI, false);
    wireRefBox(body, k);
    commonsWire(body, k);
    if (typeof inboxWire === "function") inboxWire(body, k);
    if (typeof blocksWire === "function") blocksWire(body, k);
    return;
  }
  const kept = keepInputs(body), loop = loopCol(k);
  let h = refBox(k) + '<div class="sumbar"><span><b>Round ' + roundShownOf(k) + "</b> of " + capShownOf(k) + (typeof seriesBase === "function" && seriesBase(k) ? ' <span class="small" title="A new series started after round ' + seriesBase(k) + '; every earlier round is kept">(new series after round ' + seriesBase(k) + ")</span>" : "") + ' <span class="small">' + esc(workerLabel(agentName(k))) + "</span></span><span>" + (k.lastScore == null ? '<span class="small">no score yet</span>' : scoreHtml(catLastScored(k), k.lastScore)) + ' <span class="small">goal ' + goalTxt(k) + "</span></span></div>" + goWhyBox(k) + "<div class=\"tl\">";
  const nsLine = loop ? loopLines(k) : !(k.stepNote && k.mode === "live") ? "" : '<div class="step ' + (/^Added/.test(k.stepNote) ? "ok" : /^Adding/.test(k.stepNote) ? "act" : "warn") + '">' + (/^Added/.test(k.stepNote) ? "✓" : "!") + " <span>" + esc(k.stepNote) + "</span></div>";
  const steps = shownSteps(k);
  if (!steps.length) h += nsLine;
  steps.forEach((s, i) => {
    // v1.3.9: the reference picture is the tab's own step (not the worker's): no "the worker does this first" on it
    h += '<div class="step ' + s.cls + '">' + (s.cls === "ok" ? "✓" : s.cls === "warn" ? "!" : "▶") + " <span>" + s.txt + (s.cls === "act" && k.mode === "live" ? (loop ? (k.phase === "getref" ? " · Evani.commons makes it, then round 1 starts" : " · the worker does this first") : " · waiting for an agent") : "") + "</span>" + (s.cls === "act" ? '<span class="dots"></span>' : "") + "</div>";
    if (i === 0) h += nsLine;
    if (s.cls === "act" && k.phase === "getref" && i === steps.length - 1) h += '<div class="prompt"><b>Prompt:</b> ' + esc(refPrompt(k)) + "</div>";
  });
  if (typeof runNoteHtml === "function") h += runNoteHtml(k); // v1.5.101: the column's current run and the runs it superseded (runnote.js)
  k.rounds.forEach((r, i) => {
    const isCur = i === k.rounds.length - 1 && !k.final, ph = isCur ? k.phase : "", sc = r.score;
    const who = workerLabel(r.worker || agentName(k));
    const vh = viewHelperLink(k, r, isCur);
    h += '<div class="round' + (isCur ? " cur" : "") + '"><div class="rh"><b>Round ' + r.n + ' <span class="who">· ' + esc(who) + "</span></b>" + vh + "<span>" + (sc == null ? '<span class="small">' + esc(typeof healRoundLabel === "function" ? healRoundLabel(k, r, isCur) : "awaiting score") + '</span>' : scoreHtml(r, sc)) + "</span></div>" +
      '<div class="pics">' + refPic(k, true) + roundPic(k, r, ph) + (sc != null && !(r.cat && r.cat.total != null) ? '<div class="pscore">' + scoreHtml(r, sc) + "</div>" : "") + "</div>" + // v1.5.10: stars beside the pair when the card is wide
      '<div><div class="wk">Work in this round</div>' + (r.steps ? '<ul class="works">' + r.steps.map(x => "<li>" + esc(x) + "</li>").join("") + "</ul>" : isCur && (typeof healWorkLine === "function" ? healWorkLine(k) : waitText(k)) ? '<div class="small">' + esc(typeof healWorkLine === "function" ? healWorkLine(k) : waitText(k)) + "</div>" : '<div class="small">working<span class="dots"></span></div>') + "</div>" +
      (r.steps && (ph === "queue" || ph === "review" || sc != null) ? '<div class="hand">➞ Handed to reviewer' + (ph === "queue" ? " · waiting in queue" : ph === "review" ? " · being reviewed" : "") + "</div>" : "") +
      (sc != null ? '<div class="note"><b>Reviewer ' + scoreText(r, sc) + ":</b> " + esc(String(r.summary).split(/(?<=[.!?])\s/)[0]) + "</div>" : ph === "queue" && typeof healReviewLine === "function" && healReviewLine(k) ? '<div class="note warn">' + esc(healReviewLine(k)) + "</div>" : ph === "queue" ? '<div class="note">' + (waitText(k) ? esc(waitText(k)) + " · for the reviewer" : "Waiting in the reviewer queue…") + "</div>" : ph === "review" ? (typeof healReviewLine === "function" && healReviewLine(k) ? '<div class="note warn">' + esc(healReviewLine(k)) + "</div>" : '<div class="note">Reviewer is looking at it<span class="dots"></span></div>') : "") + (typeof catRoundHtml === "function" ? catRoundHtml(k, r) : "") + "</div>"; // v1.5.29: categories (categories.js)
    const lastScored = loop && sc != null && !k.rounds.slice(i + 1).some(z => z.score != null);
    if (sc != null && (i < k.rounds.length - 1 || ph === "back" || lastScored)) {
      const rv = r.reviewer || {}, fin = !!(lastScored && k.final);
      h += '<div class="fb"><div class="fbh"><span>⤵ Review feedback → ' + (fin ? "final" : "Round " + (r.n + 1)) + "</span><span>" + scoreHtml(r, sc) + '</span><span class="by">Reviewed by <b>' + esc(rv.model || "?") + "</b> · " + esc(rv.account || "?") + "</span></div>" +
        '<div class="wk">What is wrong</div><ul class="works">' + (r.wrong || []).map(x => "<li>" + esc(x) + "</li>").join("") + "</ul>" +
        '<div class="wk">Fix list for round ' + (r.n + 1) + '</div><ol class="works">' + fixListFor(r).map(x => "<li>" + esc(x) + "</li>").join("") + "</ol>" +
        '<div class="addn"><input data-note="' + i + '" maxlength="300" placeholder="Add your own note" aria-label="Add your own note to the fix list"><button data-addnote="' + i + '">Add</button></div>' + fbSendLine(k, r, lastScored) + "</div>";
    }
  });
  h += "</div>";
  if (k.final === "ok") h += '<div class="final ok">✓ Goal reached: ' + esc(scoreText(catLastScored(k), k.lastScore)) + " in " + k.rounds.length + " round" + (k.rounds.length > 1 ? "s" : "") + "</div>";
  if (k.final === "max") h += '<div class="final max">■ Stopped at max rounds (' + k.rounds.length + "); best " + esc(bestText(k)) + "</div>";
  const best = () => esc(bestText(k)); // v1.5.36: the best version's total /100 (classic rounds: legacy x 20)
  if (k.final === "stopped" && k.stopKind === "plateau") h += '<div class="final max">■ Stopped: ' + esc(k.stopWhy) + ". Every round is kept; Go carries on with a fresh count.</div>"; // v1.5.20
  else if (k.final === "stopped" && k.stopWhy) h += '<div class="final max">■ ' + esc(k.stopWhy) + ": " + k.rounds.filter(r => r.score != null).length + " round" + (k.rounds.filter(r => r.score != null).length === 1 ? "" : "s") + " scored" + (k.rounds.some(r => r.score != null) ? "; best " + best() : "") + ". Go carries on once the switch is off.</div>";
  else if (k.final === "stopped") h += '<div class="final max">■ Stopped' + (k.stopBy === "owner" ? " by you" : "") + " after " /* v1.5.122: "by you" only for his own Stop */ + k.rounds.length + " round" + (k.rounds.length === 1 ? "" : "s") + (k.rounds.some(r => r.score != null) ? "; best " + best() : "") + "</div>";
  if (k.final === "budget") h += '<div class="final bad">■ Stopped: ' + esc(stopShort()) + '. Press Run again (or Go all).</div>';
  if (k.final === "failed") { const st = (LOOP.stats || {})[k.id]; h += '<div class="final bad">■ Stopped: ' + esc(st && st.stop ? st.stop.why : "it failed " + AUTO_TRIES + " times") + '. The other columns carried on. Run again tries it afresh.</div>'; }
  if (typeof blocksBox === "function") h += blocksBox(k); // v1.5.26: building blocks (blocks.js)
  if (typeof inboxBox === "function") h += inboxBox(k); // v1.5.20: notes for the next round (robust.js)
  h += commonsBox(k); // v1.5.0: Evani.commons (share, browse, adopt)
  const tlOld = body.querySelector(".tl"), snap = snapScroll(body, [".tl", ".saidt"]);
  morph(body, h); // patched in place: scroll, focus and open details stay
  putInputs(body, kept);
  wireRefBox(body, k);
  commonsWire(body, k);
  if (typeof inboxWire === "function") inboxWire(body, k);
  if (typeof blocksWire === "function") blocksWire(body, k);
  const L = loop ? lcIf(k) : null;
  const extend = () => { if (L && L.fbDue && !L.hold && L.fbDue - Date.now() < 15000) { L.fbDue = Date.now() + 15000; saveLoop(); } };
  body.querySelectorAll("[data-addnote]").forEach(b => {
    const i = +b.dataset.addnote, inp = body.querySelector('[data-note="' + i + '"]');
    const add = async () => {
      const v = inp.value.trim(); if (!v) return; inp.value = "";
      await syncState(); const kk = colById(k.id) || k, r = kk.rounds[i]; if (!r) return;
      (r.userNotes = r.userNotes || []).push(v.slice(0, 300));
      extend(); await save(); paint(kk);
    };
    b.onclick = add; inp.onkeydown = e => { if (e.key === "Enter") add(); };
    inp.oninput = extend;
  });
  if (L) {
    const on = (sel, fn) => body.querySelectorAll(sel).forEach(b => { b.onclick = fn; });
    on("[data-cont]", () => continueCol(k));
    on("[data-contrev]", () => continueRev(k));
    on("[data-remind]", () => { L.attn = ""; L.nudged = -1; nudgeWorker(k); });
    on("[data-refretry]", () => refRetryClick(colById(k.id) || k)); // v1.3.9
    on("[data-sendnow]", () => { L.hold = false; L.fbDue = Date.now(); sendFeedback(k); });
    on("[data-hold]", () => { L.hold = true; saveLoop(); paint(k); });
    body.querySelectorAll("[data-busyretry]").forEach(b => { b.onclick = () => busyRetry(k, b.getAttribute("data-busyretry") === "rev"); });
    body.querySelectorAll("[data-viewhelper]").forEach(b => { b.onclick = () => openHelperThread(b.getAttribute("data-viewhelper")); });
    const said = body.querySelector("[data-said]"); if (said && said.textContent !== L.text) said.textContent = L.text; // agent text: plain text only
  }
  restoreScroll(body, snap, true);
  const tl = body.querySelector(".tl"); if (tl && !tlOld) tl.scrollTop = tl.scrollHeight; // a timeline drawn for the first time starts at its latest line
}
/* v1.3.5: once the asset has a stored reference (and the column isn't making one), the old "No reference image" warning and its create step are
   left out: column 10 still said it after its picture was saved. The record keeps them; only the drawing skips them. */
function shownSteps(k) {
  if (k.phase === "getref" || !refFor(k)) return k.steps;
  return k.steps.filter(s => !(s.cls === "warn" && /^No reference image for this asset/.test(String(s.txt || ""))) && !(s.cls === "act" && /^Create reference image/.test(String(s.txt || ""))));
}
function wireRefBox(body, k) { const b = body.querySelector("[data-newref]"); if (b) b.onclick = () => newRefClick(colById(k.id) || k); if (k.t === "Mine" && typeof mineWireNewRef === "function") mineWireNewRef(body, k); }
/* "View helper" on a round card: opens that round's AUTHOR thread in Evani.App's Threads view (never the column's parent or its
   reviewer). It needs a host call to open a thread; until Evani.App has one (evani.threads.open, method evani/threads/open) the link
   shows disabled with the reason. Hidden when the round has no known author. */
const threadsOpen = () => { const E = EV(); return !!(E && E.threads && typeof E.threads.open === "function") && (agOpts() === null || hostHas("threads.open")); };
function roundAuthor(k, r, isCur) {
  if (r.author) return r.author;
  const L = isCur && loopCol(k) ? lcIf(k) : null;
  return L && L.id ? L.id : null;
}
function viewHelperLink(k, r, isCur) {
  const id = roundAuthor(k, r, isCur); if (!id) return "";
  return threadsOpen()
    ? '<button class="lk" data-viewhelper="' + esc(id) + '" title="Open this round\'s author thread in Threads">View helper</button>'
    : '<button class="lk" data-viewhelper="' + esc(id) + '" disabled title="needs Evani.App update">View helper</button>';
}
async function openHelperThread(id) {
  if (!id || !threadsOpen()) return;
  try { await EV().threads.open(id); } catch (e) { note("Couldn't open the helper's thread: " + clip((e && e.message) || e, 200)); }
}
function paintRev() {
  if (!VIEW) return;
  if (REST) { REST_DIRTY = true; return; }
  const q = [];
  S.queue.forEach((x, i) => {
    const k = colById(x.col); if (!k) return;
    const now = false;
    const R = revIf(k), loopNow = loopCol(k) && R && R.on && R.on.col === x.col && R.on.round === x.round;
    const first = !loopCol(k) && i === 0 && k.mode === "live";
    q.push('<div class="item' + (now || loopNow || first ? " now" : "") + '"><span class="tag">Column ' + k.id + "</span><b>" + esc(k.n) + "</b> · " + esc(styleName(k.style)) + " · round " + x.round + '<div class="small">' + (loopNow ? "being reviewed now" : loopCol(k) && R && R.slot ? "queued: waiting for a free helper slot" : loopCol(k) ? "queued for the column's reviewer" : first ? "next for the reviewer agent" : "waiting") + "</div></div>");
  });
  paintRevLoop(); paintBanner();
  $("#qCount").textContent = S.queue.length;
  const qEl = $("#queue"), fEl = $("#feed"), snQ = snapScroll(qEl, null), snF = snapScroll(fEl, null);
  morph(qEl, q.join("") || '<div class="small">Nothing waiting.</div>');
  const gHtml = typeof globalFeedHtml === "function" ? globalFeedHtml() : ""; // v1.5.12: other projects' reviews of these assets (global.js)
  $("#fCount").textContent = S.feed.length + (typeof GFEED !== "undefined" ? GFEED.length : 0);
  // v1.5.10: each review shows the reference and ours (that round's picture) side by side, same size, with the stored score's stars beside them
  const fPair = f => { const kk = S.cols.find(c => c.id === f.col), rr = kk && (kk.rounds || []).find(x => x.n === f.round); return rvPair(kk, rr, f.round, f.score); };
  morph(fEl, S.feed.map(f => '<div class="item">' + fPair(f) + '<div><span class="tag">Column ' + f.col + "</span><b>" + esc(f.asset) + "</b> · " + esc(styleName(f.style)) + " · round " + f.round + " · " + scoreHtml(feedRound(f), f.score) + '</div><div class="by">Reviewed by <b>' + esc(f.model) + "</b> · " + esc(f.account) + "</div><div>" + esc(f.note) + "</div></div>").join("") + gHtml || '<div class="small">No reviews yet.</div>');
  restoreScroll(qEl, snQ, false); restoreScroll(fEl, snF, false);
}
// The reviewer lane, live: one line per column's reviewer (each a child of its column's parent in Threads).
function paintRevLoop() {
  const el = $("#revLoop"); if (!el) return;
  const on = agentsOn() && S.settings.mode === "live";
  $("#revAskRow").hidden = on;
  if (!on) { el.hidden = true; return; }
  el.hidden = false;
  const cols = S.cols.filter(k => loopCol(k) && revIf(k) && (revIf(k).id || revIf(k).note || revIf(k).block || revIf(k).text));
  let h = cols.length ? "" : '<div class="step ok">✓ <span>Each column gets its own reviewer when its first round comes in</span></div>';
  cols.forEach(k => {
    const R = revIf(k), busyNow = busySt(R.state);
    h += '<div class="step ' + (R.block ? "warn" : busyNow ? "act" : "ok") + '">' + (R.block ? "!" : busyNow ? "▶" : "✓") + ' <span><span class="tag">Column ' + k.id + "</span> " +
      (R.id ? (String(R.state).toLowerCase() === "failed" && !R.on && R.saved !== false ? "Reviewer idle · its last turn ended with an error after its review was saved" : "Reviewer " + esc(R.state || "?") + (R.on ? " · round " + R.on.round : "")) : "No reviewer yet") + (R.note ? '<br><span class="small">' + esc(R.note) + "</span>" : "") + "</span></div>";
    if (R.block === "click") h += '<div class="small">Waiting for Go at the top (one Go continues every column).</div>'; // v1.3.3: no Go per reviewer
    else if (R.block === "pause") h += '<div class="small">Paused with the run (see the top): it carries on by itself.</div>';
    else if (R.block === "budget") h += '<div class="step bad">■ <span><b>Stopped: ' + esc(stopShort()) + '.</b> ' + esc(R.why || "") + '</span></div><div class="row"><button data-revgo="' + k.id + '">Go</button><span class="small">Opens a fresh run</span></div>';
    else if (R.block === "attn") h += '<div class="step warn">! <span>' + esc(R.attn) + '</span></div>' + (autoOn() ? "" : '<div class="row"><button data-revgo="' + k.id + '">Ask again</button></div>');
    if (autoWaiting(k, "reviewer")) { const F = LOOP.retry[pickKey("reviewer", k)]; h += '<div class="small">↻ Failed (' + F.tries + " of " + AUTO_TRIES + " tries): tries again in " + secsTxt(Math.max(0, F.next - Date.now())) + ".</div>"; }
    else if (R.busy) h += '<div class="small">' + (R.stuck ? "Stuck: Evani.App answered busy " + BUSY_TRIES + " times. Press Retry in column " + k.id + "." : "Evani.App says it is busy: try " + Math.min(BUSY_TRIES, (+R.busyN || 0) + 1) + " of " + BUSY_TRIES + " shortly, or as soon as a helper finishes.") + "</div>";
    if (R.text) h += '<details class="said"><summary>Column ' + k.id + ' reviewer\'s last reply (as plain text)</summary><div class="saidt" data-revsaid="' + k.id + '"></div></details>';
  });
  const snR = snapScroll(el, [".saidt"]);
  morph(el, h);
  el.querySelectorAll("[data-revgo]").forEach(b => { b.onclick = () => continueRev(colById(+b.getAttribute("data-revgo"))); });
  el.querySelectorAll("[data-revsaid]").forEach(t => { const R = revIf(colById(+t.getAttribute("data-revsaid"))); const txt = R ? R.text : ""; if (t.textContent !== txt) t.textContent = txt; });
  restoreScroll(el, snR, false); // agent text: plain text only
}
function paintBudget() {
  const el = $("#budget"); if (!el || !VIEW) return;
  const g = ABIL && ABIL.agents;
  if (!agentsOn() || !g || S.settings.mode !== "live") { el.hidden = true; return; }
  el.hidden = false;
  const A = agentUse(), b = A.budget || {}, u = A.used || {}, allowed = A.allowed; // v1.3.3: the open run's own counts first (agentUse, stops.js)
  let txt, frac = 0;
  if (cardOpen()) txt = "Evani.App is asking you to allow helpers… (its card waits for your answer)";
  else if (!allowed) txt = "Helpers: not allowed yet. The first Go asks you (" + (b.agents || "?") + " helpers, " + (b.turns || "?") + " turns, " + (b.minutes || "?") + " min, " + (creditInUse() ? "money cap " + usd(moneyCap()) : "no money limit") + ").";
  else {
    const left = A.left && A.left.minutes != null ? A.left.minutes : A.until ? Math.max(0, Math.round((A.until - Date.now()) / 60000)) : null;
    txt = (A.run ? "Run: helpers " : "Helpers ") + (u.agents || 0) + "/" + b.agents + " · turns " + (u.turns || 0) + "/" + b.turns + " · " + (creditInUse() ? "credit " + usd(u.usd) + "/" + usd(moneyCap()) : "no money limit (subscription" + equivText(u) + ")") + (left != null ? " · " + left + " min left" : "") + (g.working != null ? " · " + g.working + " working" : "");
    frac = Math.max((u.agents || 0) / (b.agents || 1), (u.turns || 0) / (b.turns || 1), creditInUse() ? (u.usd || 0) / moneyCap() : 0, left != null && b.minutes ? 1 - left / b.minutes : 0);
  }
  el.querySelector("[data-btxt]").textContent = txt;
  const bar = el.querySelector("[data-bar]"); bar.style.width = Math.round(Math.min(1, frac) * 100) + "%"; bar.className = frac >= 0.9 ? "bad" : frac >= 0.7 ? "warn" : "";
  el.title = txt;
}
function paintHeader() {
  if (!VIEW) return;
  const live = true, b = $("#modeBadge");
  b.className = "badge live";
  b.textContent = (agentsOn() ? "live: Go starts each column's author; its own reviewer scores every round and the tab sends reviews back" : "live: Go adds a Next step, agents report through the tab");
  $("#hold").value = S.settings.hold; $("#holdLab").hidden = !(live && agentsOn());
  paintBudget(); paintSum();
  $("#goal").value = S.settings.goal; $("#goalTxt").textContent = goal100(hdrGoal()) + "/100"; $("#goalStars").innerHTML = ""; // v1.5.36: the goal shows as a total out of 100 (stored in stars: 4.0 = 80)
  $("#maxR").value = maxR();
  paintCap(); paintAtOnce();
}
/* v1.5.1: the "At once" box. Its range is 1 to the host's maximum (abilities().agents, else 12). The note says what is true right now:
   the graphics-card lock is unchanged; when Evani.App's limit for this run is below the choice, the next Go asks for the higher value. */
function paintAtOnce() {
  if (!VIEW) return;
  const inp = $("#atOnce"), note = $("#atNote"); if (!inp) return;
  const lab = $("#atOnceLab"); if (lab) lab.hidden = !agentsOn(); if (note) note.hidden = !agentsOn();
  const max = hostMax(), want = atOnceWant(), host = hostPar();
  inp.max = String(max); if (document.activeElement !== inp) inp.value = String(want);
  let t = "Pictures still take turns on the graphics card";
  if (agentsOn() && host && want > host) t = (PAR_NOTE ? PAR_NOTE : "Evani.App allows " + host + " at once for this run. The next Go asks it for " + want + (want > declaredPar() ? "; if it can't, raising the limit needs your Allow." : ".")) + " · " + t;
  if (note) { note.textContent = t; note.title = t; }
}
function setAtOnce(v) {
  const n = Math.max(1, Math.min(hostMax(), Math.round(+v) || AT_ONCE_DEFAULT));
  if (S.settings.atOnce === n) { paintAtOnce(); return; }
  S.settings.atOnce = n; PAR_SEEN = PAR();
  paintAtOnce(); S.cols.forEach(paint); paintRev();
  if (agentsOn()) reconcile(false); // a higher limit starts the waiting columns in this tick (reviews first, oldest first); a lower one stops no one
}
function paintAll() { paintHeader(); renderCols(); paintRev(); }
function note(t) { if (!VIEW) return; const n = $("#notice"); n.hidden = !t; n.textContent = t || ""; }

/* ---------- agent reads and actions ---------- */
/* Column numbers are the ones the tab shows (#1, #2 ...). The number may come as 2 or "2" or "#2"; an agent that also names the asset
   ("asset": "Cube / cuboid") is matched by name when the number is unknown. A wrong number answers with the list of real columns. */
const norm = x => String(x == null ? "" : x).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
function colList() { return S.cols.map(k => "#" + k.id + " " + k.n + " · " + styleName(k.style) + " (" + k.mode + ", " + (PILL[k.st] || PILL.idle)[0] + ")").join("; ") || "none yet"; }
function resolveCol(a) {
  const raw = a && a.column, num = typeof raw === "number" ? raw : parseInt(String(raw == null ? "" : raw).replace(/^#/, ""), 10);
  let k = Number.isFinite(num) ? colById(num) : null;
  if (!k && a && a.asset) {
    const want = norm(a.asset), hits = S.cols.filter(c => norm(c.n) === want || norm(assetKey(c)) === want || norm(assetKey(c).split("/").pop()) === want);
    if (hits.length === 1) k = hits[0];
    else if (hits.length > 1) { const st = a.style ? hits.filter(c => c.style === canonStyle(a.style)) : hits; if (st.length === 1) k = st[0]; }
  }
  if (!k) throw new Error("No column " + raw + ". The columns are: " + colList() + ". Use the number shown in the tab (or read 'columns').");
  return k;
}
/* A read answers only with fields its manifest declares: nothing null or undefined (a missing value is left out). */
function plain(v) {
  if (Array.isArray(v)) return v.filter(x => x != null).map(plain);
  if (v && typeof v === "object") { const o = {}; Object.keys(v).forEach(f => { if (v[f] != null) o[f] = plain(v[f]); }); return o; }
  return v;
}
function strList(v, name, min, max, len) {
  if (!Array.isArray(v) || v.length < min) throw new Error(name + " needs at least " + min + " item(s)");
  return v.slice(0, max).map(x => String(x).trim().slice(0, len)).filter(Boolean);
}
function assetInfo(k) { return { type: k.t, category: k.c, category_name: catName(k), subcategory: subOf(k), asset: k.n, asset_key: assetKey(k), style: k.style, style_name: styleName(k.style) }; }
function jobsRead() {
  return S.cols.filter(k => k.mode === "live" && k.st === "running" && (k.phase === "getref" || k.phase === "work")).map(k => {
    const R = refFor(k), prev = k.rounds[k.rounds.length - 2];
    const j = Object.assign({ column: k.id, job: k.phase === "getref" ? "reference" : "round", round: k.phase === "work" ? cur(k).n : 0, worker_model: workerLabel(agentName(k)), goal: goal(k), max_rounds: roundCapOf(k) }, assetInfo(k));
    if (typeof styJobFacts === "function") Object.assign(j, styJobFacts(k)); // v1.5.117: the style's official picture for this column (stylefid.js)
    if (k.phase === "getref") {
      j.reference_prompt = refPrompt(k); j.save_reference_to = refPath(k); j.generator = GENERATOR;
      if (typeof classFacts === "function") Object.assign(j, classFacts(k, true));
      j.how = "Fallback only (the tab makes and stores references itself; this job means it could not): make the picture with Evani.App's generate_image (the signed-in ChatGPT subscription, never a paid API key), then call set_reference with its path (generated-images/...), the generator and the prompt. The tab stores it and opens round 1. This is the column's own author's job (the tab starts it and wakes it in the column's thread). Any other agent: do not do it and do not start a helper or scorer for it; message the column's author instead.";
    } else {
      j.reference = R ? { path: R.path, generator: R.generator || "" } : null;
      j.previous_score = prev ? prev.score : null;
      j.previous_review = prev ? { wrong: prev.wrong || [], summary: prev.summary || "", reviewer: prev.reviewer || null } : null;
      j.fix_list = prev ? fixListFor(prev) : [];
      if (typeof classFacts === "function") Object.assign(j, classFacts(k, true));
      j.how = "Improve the asset toward its reference, capture a picture of this round, then call submit_round with the work steps, the capture path and a small JPEG data URL (about 256 px). This is the column's own author's job (the tab starts it and wakes it in the column's thread). Any other agent: do not do it and do not start a helper or scorer for it; message the column's author instead.";
    }
    return j;
  });
}
function queueRead() {
  return S.queue.map((x, i) => {
    const k = colById(x.col); if (!k) return null; const r = k.rounds[x.round - 1]; const R = refFor(k);
    return Object.assign({ position: i + 1, column: k.id, round: x.round, reference_path: R ? R.path : null, capture_path: r && r.capture || null, work_steps: r && r.steps || [], worker_model: r && r.worker || agentName(k),
      reviewer_persona: PERSONA, reviewer_model: S.settings.revAgent, reviewer_account: S.settings.revAcc, goal: goal(k), goal_total: Math.round(goal(k) * 20), scoring: typeof catOn === "function" && catOn(k) ? "categories" : "classic", max_rounds: roundCapOf(k), // v1.5.36: goal_total = the goal as a total out of 100
      previous_scores: k.rounds.slice(0, x.round - 1).map(z => z.score),
      ...(typeof styQueueFacts === "function" ? styQueueFacts(k) : {}), // v1.5.117: style_reference_path / _sha256, and whether style_fidelity is required (stylefid.js)
      ...(typeof refClass === "function" ? { ref_class: refClass(k), needs_new_reference: refFlag(k), review_criteria: reviewCriteria(k), views: viewLines(k), layout: refLayout(k).label || "one view", measured: r && r.measured || [], checks: refClass(k) === "behaviour" ? specChecks(k, r).map(checkLine) : [] } : {}),
      how: "Compare the capture with the reference as a " + PERSONA.toLowerCase() + ". " + (typeof catOn === "function" && catOn(k) ? "Call submit_review with five categories (silhouette, structure, material, colour, lighting), each a short reason first and then a whole number 0-20 by the anchors in the review request (the tab works out the total out of 100), then the closer checks it asks for; with the categories also" : "Call submit_review with a 0-5 score in half stars,") + " what is wrong, the fix list for the next round, a one-line summary, and your model and account. Only the column's own reviewer answers this (the tab wakes it in the column's thread). Any other agent: do not score it and do not start a scorer; message the column's reviewer instead." }, assetInfo(k));
  }).filter(Boolean);
}
function columnsRead() {
  return S.cols.map(k => Object.assign({ column: k.id, mode: k.mode, status: k.st === "running" && k.phase === "getref" ? "making reference" : (PILL[k.st] || PILL.idle)[0], round: k.rounds.length, last_score: k.lastScore,
    best_score: k.rounds.some(r => r.score != null) ? Math.max.apply(null, k.rounds.filter(r => r.score != null).map(r => r.score)) : null,
    scores: k.rounds.map(r => r.score), worker_model: agentName(k), reference: refFor(k) ? refFor(k).path : null }, typeof classFacts === "function" ? Object.assign(classFacts(k, false), k.refHold || (k.st === "stopped" && holdBlocks(k)) ? { paused_for_reference: true } : {}, k.final === "stopped" && k.stopWhy ? { stop_reason: k.stopWhy } : {}, typeof plateauText === "function" && plateauText(k) ? { plateau: plateauText(k) } : {}) : {}, typeof catOn === "function" && (catOn(k) || k.rounds.some(r => r && r.cat)) ? { scoring: catOn(k) ? "categories" : "classic", last_categories: (k.rounds.slice().reverse().map(catRoundRead).find(x => x && x.total != null)) || null } : {}, typeof blocksFacts === "function" ? blocksFacts(k) : {}, assetInfo(k)));
}
async function withState(fn, write) {
  JOURNAL_ADD = [];
  const s = await load(); if (s) { mergeLoaded(s); } // v1.5.2: a board that can't be read is an error, never a fresh one
  if (typeof loadFinish === "function") await loadFinish(); // v1.5.6: Stop all after this round, in its own key
  if (typeof styPrime === "function") { try { await styPrime(); } catch (e) { /* a style picture that can't be asked about is said in the request */ } } // v1.5.117: the style pictures of the columns at work, before the answer is built
  await adoptRefs(); // the newest references; a picture still waiting to be stored (made before v1.3.1) is stored now, add-only, even with the tab closed
  const out = fn();
  if (write) {
    const ok = await save();
    // v1.5.2: a refused save is never "Posted" (2026-11-06: four posts answered ok while Evani.App refused every save)
    if (!ok) throw new Error("Evani.commons could not save this, so nothing was recorded (" + clip((SAVE_ERR && SAVE_ERR.message) || "the save was refused", 160) + "). Post the same thing again in a minute; don't redo the work.");
    await writeJournal(); // v1.5.3: after the board (the post is already stored); it guards the post against a stale save from another copy
    if (VIEW) paintAll();
  }
  return out;
}
// v1.5.2: a post whose save was refused is noted in its own small key, so the supervisor reminds its author to post again instead of taking over.
async function notePostFail(a, e) {
  try {
    const pf = (await window.evani.storage.get("postfail")) || {}, col = parseInt(String(a && a.column != null ? a.column : "").replace(/^#/, ""), 10);
    if (!Number.isFinite(col)) return;
    pf[col] = { round: +a.round || 0, at: Date.now(), why: clip((e && e.message) || String(e), 200) };
    await window.evani.storage.set("postfail", pf);
  } catch (x) { /* best effort */ }
}
function mergeLoaded(s) {
  const settings = VIEW ? S.settings : s.settings;
  const before = VIEW ? Object.fromEntries(S.cols.map(k => [k.id, k])) : {};
  S = s; S.settings = Object.assign(S.settings, settings);
  // keep each column's object (the tab's buttons hold it): copy the stored fields into it
  S.cols = S.cols.map(c => { const o = before[c.id]; if (!o || o === c) return c; Object.keys(o).forEach(f => { if (f !== "timer" && !(f in c)) delete o[f]; }); return Object.assign(o, c); });
}
// v1.5.148: under the new flow this page's board is the OLD one, kept read only (the switch-over never writes or removes
// it). The supervisor read still answers from it, for agents, but says so plainly: the live columns are in the state read.
async function oldBoardMark() {
  let flow = null;
  try { flow = window.CF_FLOW ? await Promise.race([window.CF_FLOW, new Promise(r => setTimeout(() => r(null), 3000))]) : "old"; } catch (e) { flow = null; }
  if (flow === "old") return null;
  return flow === "new"
    ? { flow: "new", line: "OLD BOARD, read only: Evani.commons runs the new flow (commons.flow \"new\"). These columns are the retired board's, kept as they were and never started again; the live columns, their rounds and Hold all are in the state read (evani.commons.state)." }
    : { flow: "unknown", line: "Evani.App has not said yet which flow runs here, so these may be the retired OLD board's columns (read only); the state read (evani.commons.state) has the live ones." };
}
function registerAgentApi() {
  const E = window.evani;
  if (!E || typeof E.handleRead !== "function") return;
  E.handleRead("jobs", async () => withState(() => plain(jobsRead()), false));
  E.handleRead("review_queue", async () => withState(() => plain(queueRead()), false));
  E.handleRead("columns", async () => withState(() => plain(columnsRead()), false));
  E.handleRead("supervisor", async () => { let lp = null; try { lp = await E.storage.get("loop"); } catch (e) { lp = null; } if (typeof holdLoad === "function") await holdLoad(true); const ob = await oldBoardMark(); return withState(() => plain(Object.assign(supRead(lp), typeof holdRead === "function" ? { hold_all: holdRead() } : {}, ob ? { old_board: ob } : {})), false); }); // v1.4.0 (sup.js): stalls, takeovers and stops, for the orchestrator
  /* set_reference (v1.3.1): the fallback when the tab could not make the picture. It is stored like the tab's own (the store, per asset and
     look, with its hash) and never replaces an existing reference: only the owner's Make new reference does that. */
  E.handleAction("set_reference", async a => {
    const k = await withState(() => resolveCol(a), false);
    if (k.st === "running" && k.phase !== "getref") throw new Error("Column " + k.id + " is already past its reference step.");
    if (a.picture != null && !okPic(a.picture)) throw new Error("picture must be a data:image/jpeg|png|webp;base64 URL under 160 000 characters");
    const have = storedRef(k), taken = h => new Error("Column " + k.id + " (" + k.n + " · " + styleName(k.style) + ") already has its reference: " + h.path + ". An action never replaces it; the owner can press Make new reference in the tab (the old one is kept as a backup).");
    if (have) throw taken(have);
    if (!refsOn()) { const old = refFor(k); if (old && !old.bundled) throw taken(old); } // no store on this bridge: the old place (state) keeps it, still never replaced
    const path = String(a.path).slice(0, 300), gen = String(a.generator || GENERATOR).slice(0, 80), now = Date.now(), prompt = a.prompt ? String(a.prompt).slice(0, 600) : refPrompt(k);
    let res = null;
    if (refsOn()) {
      let f = {}; try { f = await picFacts(path); } catch (e) { f = {}; }
      res = await storeRef(assetInfo(k), Object.assign({ path, source_path: path, source_model: gen, generator: gen, prompt, at: now, created_at: new Date(now).toISOString(), stored_by: "agent", column: k.id }, f));
      if (!res.stored) throw taken(res.kept || { path: "?" });
    }
    return withState(() => {
      const kk = resolveCol(a), ref = res ? res.stored : { path, generator: gen, prompt, at: now };
      if (a.picture || !res) S.refs[assetKey(kk) + "|" + kk.style] = { path, img: a.picture || null, generator: gen, prompt, at: now }; // the small picture, for a tab that can't read files
      acceptReference(kk, ref);
      return { ok: true, column: kk.id, next: kk.phase === "work" ? "round 1 is open: read jobs and do it" : "saved as the reference for " + kk.n + " · " + styleName(kk.style) };
    }, true);
  });
  // The stored references, for agents and (later) the library's "reference vs actual" view.
  E.handleRead("references", async a => withState(() => {
    const look = a && a.look ? canonStyle(a.look) : null, out = [];
    Object.keys(REFS).sort().forEach(lk => {
      if (look && lk !== look) return;
      const st = REFS[lk];
      Object.keys(st.items).sort().forEach(ak => { const e = st.items[ak]; out.push(plain({ key: ak + "|" + lk, look: lk, asset_key: ak, type: e.type, category: e.category, subcategory: e.subcategory, asset: e.asset, path: e.path, source_path: e.source_path, sha256: e.sha256, bytes: e.bytes, width: e.width, height: e.height, mime: e.mime, source_model: e.source_model || e.generator, prompt: e.prompt, created_at: e.created_at, stored_by: e.stored_by, column: e.column, backups: (st.backups[ak] || []).length, ...(typeof refEntryFlag === "function" && RCLS ? refEntryFlag(ak, lk, e) : {}) })); });
    });
    return out;
  }, false));
  // new_reference (refclass.js): replaces only a flagged reference ("needs new reference") of a column that isn't running; the old one goes to backups.
  // stop_after_round (v1.5.6): the owner's "Stop all after this round" switch, on or off (its own key; the page picks it up within seconds).
  E.handleAction("stop_after_round", async a => { const v = await setFinish(a.on !== false, a.by || "Chris"); return { ok: true, on: !!v.on, at: v.at ? new Date(v.at).toISOString() : null, next: v.on ? "Every column stops once its current round is reviewed; columns that haven't started don't start." : "Switched off: Go or Go all carries on every column." }; });
  E.handleAction("new_reference", async a => {
    const k = await withState(() => resolveCol(a), false);
    const out = await newReferenceAction(a, k);
    await withState(() => { const kk = resolveCol(a); kk.refNote = "New reference saved: " + (out.path || "") + ". The old one is kept as a backup."; return null; }, true);
    return out;
  });
  E.handleAction("submit_round", async a => (typeof amPreRound === "function" ? amPreRound() : Promise.resolve()).then(() => withState(() => (typeof rvPosted === "function" ? rvPosted(submitRound(a)) : submitRound(a)), true)).catch(async e => { if (/could not save|could not be read/i.test(String(e && e.message))) await notePostFail(a, e); throw e; }));
  function submitRound(a) {
    const k = resolveCol(a), outside = !(k.st === "running" && k.phase === "work"); // v1.5.72: not the tab's own author (authorsend.js amRecord)
    if (typeof amAppAuthor === "function") amAppAuthor(a.evani_author); // v1.5.105: Evani.App's record of the poster, refused before anything changes when it can't be read
    /* A helper the tab did not start (the owner's own) may report to a column that is stopped, idle or over budget: the round is shown and
       goes to the reviewer. This never starts a tab worker; only the owner's Go does. */
    if (!(k.st === "running" && k.phase === "work")) {
      const st = columnsRead().find(x => x.column === k.id).status;
      if (!(k.st === "idle" || k.st === "stopped" || k.st === "budget" || k.st === "failed")) throw new Error("Column " + k.id + " is not waiting for a round (status: " + st + ").");
      if (!refFor(k)) throw new Error("Column " + k.id + " has no reference picture yet. Call set_reference first.");
      { const miss = typeof blkMissOf === "function" ? blkMissOf(k) : []; if (miss.length) throw new Error("Column " + k.id + " waits for its building blocks: " + miss.map(x => x.name + " (" + x.reason + ")").join("; ") + ". Its next round can be posted once they are at the goal."); } // v1.5.119: every round is gated (blocks.js)
      const last = cur(k);
      if (!(last && last.steps == null && last.score == null)) openRound(k); // the next round, or an unfinished one is reused
      k.final = null; k.st = "running"; k.phase = "work";
      if (!k.steps.length) k.steps = [{ txt: "Reference image found: <b>" + esc(refFor(k).path) + "</b>", cls: "ok" }];
      k.stepNote = "A helper outside the tab posted this round";
    }
    const r = cur(k); if (a.round != null && a.round !== r.n) throw new Error("Column " + k.id + " expects round " + r.n + ".");
    if (a.picture != null && !okPic(a.picture)) throw new Error("picture must be a data:image/jpeg|png|webp;base64 URL under 160 000 characters");
    const vs = typeof trialCheckPost === "function" ? trialCheckPost(k, a) : null; // v1.5.27: a trial strategy's variants (plateau.js), checked before anything changes
    acceptRound(k, { steps: strList(a.steps, "steps", 1, 12, 200), pic: a.picture || null, capture: String(a.capture_path || "").slice(0, 300), worker: String(a.worker_model || agentName(k)).slice(0, 60), outside, ...(a.evani_author !== undefined ? { appAuthor: a.evani_author } : {}) }); // v1.5.105: Evani.App's own record of the helper posting it (authorsend.js amRecord)
    if (typeof trialPost === "function") trialPost(k, r, a, vs);
    if (typeof catPost === "function") catPost(k, r); // v1.5.29: categories scoring (categories.js): what the closer check compares it with
    if (Array.isArray(a.measured)) r.measured = a.measured.slice(0, 16).filter(m => m && m.id != null && isFinite(Number(m.value))).map(m => ({ id: String(m.id).slice(0, 40), value: Number(m.value), ...(m.note ? { note: String(m.note).slice(0, 120) } : {}) })); // behaviour assets: the spec's measured values
    if (k.refHold || (typeof holdBlocks === "function" && holdBlocks(k))) { // paused for its new reference: the round is kept and goes to the reviewer when the column resumes
      S.queue = S.queue.filter(q => !(q.col === k.id && q.round === r.n)); k.st = "stopped"; k.final = "stopped"; k.phase = "";
      JOURNAL_ADD.push({ t: "post", col: k.id, round: r.n });
      return { ok: true, column: k.id, round: r.n, kept: true, next: "Kept. The column is paused until its new reference is saved; then this round goes to the reviewer. End your turn now." };
    }
    JOURNAL_ADD.push({ t: "post", col: k.id, round: r.n });
    const askRev = !S.settings.tabLoop && Date.now() - (S.settings.lastRevAsk || 0) > 2 * 3600 * 1000; // the tab runs its own reviewer when it can
    if (askRev) askReviewer(false);
    return { ok: true, column: k.id, round: r.n, queue_position: S.queue.length, next: S.settings.tabLoop ? "Posted. End your turn now; the tab sends you the review." : "Wait for the reviewer; read jobs later for round " + (r.n + 1) + " or a stop." };
  }
  E.handleAction("submit_review", async a => (typeof trPreReview === "function" ? trPreReview() : Promise.resolve()).then(() => withState(() => { // v1.5.88: the stored reviewer record first (trustsend.js), as submit_round reads the author's
    const k = resolveCol(a), r = cur(k);
    if (!(k.st === "queued" && k.phase === "queue" && r.n === a.round) && typeof lateReviewOk === "function" && lateReviewOk(k, r, a)) lateReopen(k, r); // v1.5.124 (as2.js)
    if (!(k.st === "queued" && k.phase === "queue" && r.n === a.round)) throw new Error("Column " + k.id + " round " + a.round + " is not in the review queue.");
    if (typeof rvTake === "function") rvTake(a, k, r); // v1.5.103: Evani.App's own record of who posts this review and its model (reviewseen.js)
    const Cr =typeof catReview === "function" ? catReview(k, r, a) : null; // v1.5.29: categories scoring (categories.js): pass 1 the categories, 2-3 the closer check
    const score = Number(a.score); if (!Cr && !(score >= 0 && score <= 5)) throw new Error("score must be 0 to 5");
    const T = Cr || (typeof trialReview === "function" ? trialReview(k, r, a) : null); // v1.5.27: a trial round's passes and variants (plateau.js)
    if (T && !T.done) return { ok: true, column: k.id, round: r.n, pass: T.pass, of: T.of, outcome: "pass " + T.pass + " of " + T.of + " recorded; end your turn, the tab sends the next pass" };
    JOURNAL_ADD.push({ t: "review", col: k.id, round: r.n });
    acceptReview(k, T ? { score: T.score, wrong: T.wrong.length ? T.wrong : strList(a.wrong, "wrong", 1, 8, 300), fixes: T.fixes, summary: T.summary.slice(0, 600), model: String(a.reviewer_model).slice(0, 60), account: String(a.reviewer_account).slice(0, 60), exact: true }
      : { score, wrong: strList(a.wrong, "wrong", 1, 8, 300), fixes: Array.isArray(a.fixes) ? strList(a.fixes, "fixes", 0, 12, 200) : [], summary: String(a.summary || "").slice(0, 600), model: String(a.reviewer_model).slice(0, 60), account: String(a.reviewer_account).slice(0, 60) });
    return Object.assign({ ok: true, column: k.id, round: r.n, score: r.score, outcome: k.final === "ok" ? "goal reached, column stopped" : k.final === "max" ? "max rounds reached, column stopped" : "round " + (r.n + 1) + " opened for the worker" }, typeof rvAnswer === "function" ? rvAnswer(k, r) : {}); // v1.5.103: what was taken, for Evani.App's record (reviewseen.js)
  }, true)));
  E.handleAction("resume_run", async () => { if (typeof holdLoad === "function") await holdLoad(true); if (typeof allHeld === "function" && allHeld()) return { ok: false, held: true, why: holdLine() + " Nothing was opened or started; lift it with hold_all { on: false } first." }; return resumeRunAction(); }); // v1.5.125: Hold all
  E.handleAction("hold_all", async a => holdAction(a || {})); // v1.5.125: Hold all (hold.js)
  // v1.5.27 (plateau.js): loop strategies per column, capped trials, noise checks
  E.handleAction("loop_trial", async a => { if (typeof holdLoad === "function") await holdLoad(true); return loopTrialAction(a); }); // v1.5.125: rcAgentStartRefusal refuses a start under Hold all
  E.handleAction("noise_check", async a => noiseCheckAction(a));
  E.handleAction("submit_rescore", async a => withState(() => (typeof catIsCheck === "function" && catIsCheck(resolveCol(a)) ? catCheckAnswer(a) : rescoreAction(a)), true)); // v1.5.29: a scoring check's answer (categories.js)
  E.handleAction("scoring_check", async a => scoringCheckAction(a)); // v1.5.29
  E.handleRead("trial", async () => withState(() => trialRead(), false));
  E.handleAction("column_note", async a => columnNoteAction(a)); // v1.5.20: notes for a column's next round (robust.js) // v1.3.3: an agent (the orchestrator) gets a run going again after Evani.App ended it
  E.handleAction("add_column", async a => { if (!VIEW && !CATALOG_LIVE) { await refreshAbilities(); await loadLiveCatalog(); } return withState(() => {
    const t = a.type, c = findCat(t, a.category);
    if (!c) throw new Error("Unknown category for " + t + ": " + a.category);
    if (!validAsset(t, c, a.asset)) throw new Error("No asset named '" + a.asset + "' in " + t + " / " + c + " (names are as in the catalog).");
    const style = canonStyle(a.style || "photoreal"); if (!STYLE_NAME[style]) throw new Error("Unknown style " + a.style);
    const k = newCol(t, c, a.asset, style, (a.worker_model && asWorker(a.worker_model)) || "default"); k.mode = "live";
    return { ok: true, column: k.id, note: "Added. The owner presses Go (or Go all) to start it." };
  }, true); });
}

/* ---------- start ---------- */
let TAB_NAME = "Evani.commons"; // the tab's own name from evani.ready (v1.5.9)
async function boot() {
  if (window.CF_FLOW && (await window.CF_FLOW) === "new") return; // v1.5.128: the new flow runs in Evani.App and view/ draws it; this page's own flow does not start beside it
  let env = {};
  try { const r = await window.evani.ready; TAB_NAME = (r && r.tab && r.tab.name) || TAB_NAME; env = await window.evani.env(); } catch (e) { env = {}; }
  // v1.5.9: the title, the header and the gear's tooltip carry the tab's own name ("Evani.commons" for the custom tab, "Evani.commons" for the built-in one)
  document.title = TAB_NAME; { const h = document.querySelector("header h1, h1"); if (h) h.textContent = TAB_NAME; const g = document.getElementById("setBtn"); if (g) g.title = "Where " + TAB_NAME + " works: worktree folder, project folder, main branch"; }
  VIEW = env.mode !== "action";
  PROJECT_NAME = (env.project && (env.project.folderName || env.project.name)) || "";
  if (!VIEW) return;
  if (env.theme === "light") document.documentElement.classList.add("light");
  window.evani.on && window.evani.on("theme", e => document.documentElement.classList.toggle("light", e && e.theme === "light"));
  { // the tab rests when it is not on screen (v1.3.1): no drawing, the clock slows to every 5 s (its helper work goes on), no animation
    const setRest = () => { const r = document.hidden || SHOWN === false; if (r === REST) return; REST = r; document.documentElement.classList.toggle("rest", r); if (!r && REST_DIRTY) { REST_DIRTY = false; renderCols(); paintHeader(); paintRev(); } if (!r && BOOTED) refreshModels().catch(() => {}); };
    SHOWN = env.visible !== false; document.addEventListener("visibilitychange", setRest);
    window.evani.on && window.evani.on("visibility", e => { SHOWN = !(e && e.visible === false); setRest(); });
    setRest();
  }
  let s = null;
  for (let t = 0; ; t++) { // v1.5.2: a stored board that can't be read now is read again; it is never replaced by a fresh one
    try { s = await load(); break; } catch (e) { if (t >= 5) { note("Evani.commons could not read its saved board (" + clip((e && e.message) || e, 120) + "). Nothing is saved over it; it tries again."); break; } await pauseMs(1000); }
  }
  if (s) {
    S = s;
    S.queue = S.queue.filter(q => { const k = colById(q.col); return k && k.mode === "live"; });
  } else if (BOARD_OK) { SEEDS.slice(0, 3).forEach(x => newCol(x[0], x[1], x[2], "photoreal")); save(); }
  try { const ks = await window.evani.storage.keys(); KEYS_N = Array.isArray(ks) ? ks.length : 0; } catch (e) { KEYS_N = 0; }
  loadPics();
  // Can this tab run its own helpers (abilities.agents)? Live is the default once it can.
  await refreshAbilities();
  S.settings.tabLoop = agentsOn();
  await Promise.all([loadLiveCatalog(), loadAccounts()]);
  await loadLoop();
  if (FOREIGN) { S.settings.tabLoop = false; note("The helpers tracked by this tab belong to the project \"" + FOREIGN + "\". In this project the tab does not start, wake, stop or read them."); }
  if (agentsOn()) await catchUp();
  if (agentsOn() && !FOREIGN && typeof supRecover === "function") { const rc = supRecover().concat(typeof supRecoverStuck === "function" ? supRecoverStuck() : []); if (rc.length || (LOOP.recovered || []).length) { await save(); await saveLoop(); } } // v1.5.2: the lost posts' takeovers undone
  checkUpdateStop();
  if (agentsOn()) { autoGapCheck(env); saveLoop(); } // v1.3.3: a long silence (the tab was closed) is said; a background copy is noted
  await adoptRefs(); // v1.3.1: every reference lives in the tab's own store; a column still "making ref" with one goes on to round 1
  copyRefs().catch(() => {}); // the durable copies, when the host offers files.copy
  refsReady();
  save();
  const saveSettings = () => syncState().then(save); // settings only: take the newest stored columns first
  fillSel($("#defAgent"), authorOptions(), S.settings.defAgent); // v1.5.36: the same models as a column's drop-down
  const wa = workerAccountOptions(); if (!wa.some(x => x[0] === (S.settings.wAcc || ""))) S.settings.wAcc = "";
  fillSel($("#wAcc"), wa, S.settings.wAcc || "");
  $("#wAcc").onchange = e => { S.settings.wAcc = e.target.value; saveSettings(); paintCap(); };
  const ra = revAccountOptions(); if (!ra.some(x => x[0] === S.settings.revAcc) && ra.length) S.settings.revAcc = cfgDefaultRev(ra) || ra[0][0]; // v1.5.0: no fixed reviewer account
  fillSel($("#revAcc"), ra, S.settings.revAcc);
  const syncRev = () => { const L = reviewerOptions(S.settings.revAcc); S.settings.revAgent = asRevAgent(S.settings.revAgent); if (!L.some(x => x[0] === S.settings.revAgent)) S.settings.revAgent = L.length ? L[0][0] : ""; fillSel($("#revAgent"), L, S.settings.revAgent); };
  syncRev(); REV_SYNC = syncRev;
  $("#revAcc").onchange = e => { S.settings.revAcc = e.target.value; syncRev(); saveSettings(); paintCap(); };
  $("#revAgent").onchange = e => { S.settings.revAgent = e.target.value; saveSettings(); paintCap(); };
  $("#cap").oninput = e => { S.settings.cap = Math.max(1, Math.min(500, +e.target.value || MONEY_CAP_DEFAULT)); saveSettings(); };
  $("#revAsk").onclick = () => askReviewer(true);
  $("#defAgent").onchange = e => { S.settings.defAgent = e.target.value; document.querySelectorAll('[data-a] option[value="default"]').forEach(o => { o.textContent = "Default (" + MODELS.labelOf(authorList(), authorResolve({ agent: "default" }).value, WORKER_LABEL) + ")"; }); S.cols.forEach(paint); saveSettings(); paintCap(); };
  $("#goal").oninput = e => { S.settings.goal = +e.target.value; paintHeader(); S.cols.forEach(paint); saveSettings(); };
  $("#maxR").oninput = e => { S.settings.maxR = Math.max(1, Math.min(12, +e.target.value || 6)); S.cols.forEach(paint); saveSettings(); };
  $("#atOnce").oninput = e => { if (e.target.value === "") return; setAtOnce(e.target.value); saveSettings(); };
  $("#atOnce").onchange = e => { setAtOnce(e.target.value); e.target.value = String(atOnceWant()); saveSettings(); };
  $("#hold").oninput = e => { S.settings.hold = Math.max(0, Math.min(600, Math.round(+e.target.value) || 0)); saveSettings(); };
  $("#addBtn").onclick = () => { const x = SEEDS[(S.nextId - 1) % SEEDS.length]; newCol(x[0], x[1], x[2], "photoreal"); renderCols(); save(); const w = $("#cols"); w.scrollLeft = w.scrollWidth; };
  /* Go all (and the banner's Go): the one Go of the unattended run (v1.3.3). Inside the click: open the run first, then every column carries on:
     a waiting reviewer, an author held by an ended run, an idle or stopped column (from its last finished round). */
  $("#startAll").onclick = () => {
    if (finishOn() && agentsOn()) finishEndForGo("Chris (Go all)"); // v1.5.41: a spent Stop-after-this-round switch ends here; else each column shows why
    const run = agentsOn() ? openRun() : null;
    if (agentsOn()) { continueRev(); Promise.resolve(run).then(() => autoResumeAll()).catch(() => {}); }
    S.cols.forEach(k => { if (k.st !== "running" && k.st !== "queued") { if (typeof capRunAdd === "function") capRunAdd(k); begin(k); paint(k); } }); paintRev(); save(); // v1.5.122: each column started by this click gets its cap now (finished rounds + Max rounds), one waiting for a place included
  };
  window.evani.on && window.evani.on("changed", async () => { await syncState(); loadPics(); await loadRefStore(); copyRefs().catch(() => {}); if (refsReady()) await save(); S.cols.forEach(paint); paintRev(); await autoCheckResume(); if (typeof trialCheckGo === "function") await trialCheckGo(); reconcile(false); });
  window.evani.on && window.evani.on("agent", ev => { onAgentEvent(ev); });
  // the clock: feedback countdowns (the owner's note window) and the budget meter
  let tick = 0, restN = 0, offN = 0;
  setInterval(() => {
    if (!agentsOn()) { if (++offN % 5 === 0) refreshAbilities(); return; } // v1.3.4: the loop comes back by itself after a failed abilities answer
    if (REST && (++restN % 5)) return; // resting: the helper work still goes on, every 5 s, with no drawing
    let due = false;
    S.cols.forEach(k => { const L = lcIf(k); if (!L || !L.fbDue || L.hold) return; const el = colEl(k), c = el && el.querySelector("[data-count]"); if (c) c.textContent = secsLeft(L); if (Date.now() >= L.fbDue) due = true; });
    if (due) reconcile(false);
    if (!REST) S.cols.forEach(k => { const el = colEl(k); if (el) el.querySelectorAll("[data-busycount]").forEach(c => { const X = c.getAttribute("data-busycount") === "rev" ? revIf(k) : lcIf(k); if (X) c.textContent = busySecs(X); }); });
    retryBusy();
    autoTick(); // v1.3.3: due retries, a paused run, a long busy wait, and work waiting for a free place
    supTick(); // v1.4.0: a helper with no activity for 10 min is stopped and replaced on its thread (sup.js)
    if (typeof inboxTick === "function") inboxTick(); // v1.5.20: notes stored by an agent's column_note show on their column
    refRescue(false); // v1.3.9: a picture step cut off by a reload is picked up (every REF_LOOK_EVERY ms)
    if (typeof classHolds === "function") classHolds(false);
    colSort(); // v1.5.34: safety net: a status that changed without a redraw still moves its column (writes only when the order changed)
    if (typeof blocksTick === "function") blocksTick(false); // v1.5.26: a column waiting for its building blocks starts once they are done
    if (typeof finishTick === "function") finishTick(false); // v1.5.6: columns that haven't started stop while the switch is on // reference classes: a held column with a flagged reference pauses; a new one resumes it
    if (tick % 15 === 7) refreshSlots();
    if (++tick % 30 === 0) refreshAbilities();
    if (tick % 5 === 0) resolvePending();
  }, 1000);
  $("#foot").textContent = (CATALOG_LIVE ? "Live catalog, read from the project" : "Catalog snapshot " + (D.built || "")) + ": " + PROC.reduce((a, c) => a + c.items.length, 0) + " procedural assets, " + MAT.reduce((a, c) => a + c.subs.reduce((b, s) => b + s.items.length, 0), 0) + " materials, " + D.looks.length + " looks, " + Object.keys(D.refs).length + " reference pictures. Agents: custom_tab_read / custom_tab_call on tab “" + TAB + "”.";
  try {
    const cap = await window.evani.capabilities();
    if (cap && Array.isArray(cap.tools) && !cap.tools.includes("next_steps_update")) note("Live Go can't add Next steps until you allow this tab's tools (the Allow button on the tab). Agents can still read jobs and report rounds.");
  } catch (e) { /* older bridge: ignore */ }
  wireSettings();
  if (typeof finishBoot === "function") finishBoot(); // v1.5.6: Stop all after this round
  if (typeof holdBoot === "function") holdBoot(); // v1.5.125: Hold all
  if (typeof hostBoot === "function") hostBoot(); // v1.5.7: Evani.commons host extras (storage limits, bring-in link)
  if (typeof mineBoot === "function") mineBoot(); // v1.5.12: My items (unofficial)
  commonsBoot().then(() => S.cols.forEach(paint)).catch(() => {}); // v1.5.0: Evani.commons (the published versions, submissions)
  paintAll();
  BOOTED = true; // v1.3.4: from here a loop that comes back on is redrawn and run (refreshAbilities)
  if (agentsOn()) { reconcile(true); refRescue(true); } // v1.3.9: a column left on "making ref" by the last page is looked after at once
}
registerAgentApi();
commonsRegister();
boot();
