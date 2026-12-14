"use strict";
/* Evani.commons: sort and filter for the Workers columns (v1.5.38). VIEW ONLY: it reorders (CSS "order", as3.js colSort) and hides
   (class cvhide) the columns that are already drawn. S.cols, column numbers, Removed columns, the scheduler, dispatch and run state are
   never read for writing here. The choice lives in its own storage key "colview" ({ v: 1, sort, show }), apart from the board, so a
   column's data never carries it. Shares one scope with as1.js-as4.js (loaded after as3.js). */
const CV_KEY = "colview";
// Status groups, in the order a "Status" sort puts them (working far left). Not started goes last: it has not run yet.
const CV_STATUS = [
  ["working", "Working"],
  ["waiting", "Queued / waiting"],
  ["stopped", "Stopped"],
  ["byyou", "Stopped by you"],
  ["max", "Max rounds"],
  ["done", "Reached goal"],
  ["idle", "Not started"]
];
const CV_RANK = { working: 0, waiting: 1, stopped: 2, byyou: 2, max: 3, done: 4, idle: 5 }; // stopped and stopped-by-you sort together
const CV_SORTS = [
  ["normal", "Normal order"],
  ["status", "Status (working first)"],
  ["rounds", "Rounds (most first)"],
  ["latest-hi", "Latest round score, highest first"],
  ["latest-lo", "Latest round score, lowest first"],
  ["asset-hi", "Asset rating, highest first"],
  ["asset-lo", "Asset rating, lowest first"]
];
let CV = { sort: "normal", show: null }; // show: null = every status; else an array of ticked status keys

// The status group a column's badge is in (the same pill paint() draws, see as3.js PILL and as2.js loopPill).
function cvStatus(k) {
  const lp = loopCol(k) ? loopPill(k) : null;
  const p = lp || ((typeof blkWaiting === "function" ? blkWaiting(k) : k.blockWait && k.st === "idle") ? ["needs blocks", "wait"] : null) || PILL[k.st] || PILL.idle;
  if (p[1] === "run" || p[0] === "reviewing" || p[0] === "feedback") return "working";
  if (p[1] === "wait") return "waiting";
  if (k.st === "done" || k.final === "ok") return "done";
  if (k.st === "max" || k.final === "max") return "max";
  if (k.st === "stopped" || k.final === "stopped") return !k.stopKind && (k.stopBy === "owner" || (typeof FIN_WHY === "string" && k.stopWhy === FIN_WHY)) ? "byyou" : "stopped"; // v1.5.122: "Stopped by you" only for his own Stop or his Stop all after this round
  if (k.st === "failed" || k.st === "budget" || k.final === "failed" || k.final === "budget") return "stopped";
  return "idle";
}
const cvRounds = k => (k.rounds || []).length; // the number in the column's "Round N" line
/* THE ONE PLACE the "Rating" sort reads its number (switch it here). Two ratings are offered, each both ways:
   cvLatestScore: the number the column header shows for its latest scored round: its total out of 100 (categories), else the classic
                  stars x 20 (legacy); null while the header says "no score yet".
   cvAssetRating: the asset's best trusted stars (the "Item · 70/100" beside its name in the drop-down), null when "not rated". */
function cvLatestScore(k) {
  if (k.lastScore == null || !isFinite(k.lastScore)) return null;
  const r = typeof catLastScored === "function" ? catLastScored(k) : null;
  return r && r.cat && r.cat.total != null && isFinite(r.cat.total) ? +r.cat.total : k.lastScore * 20;
}
function cvAssetRating(k) {
  const s = bestScore(k.t, k.c, k.n, k.style);
  return s != null && isFinite(s) ? +s : null;
}
// A comparator (a, b are columns) for the chosen sort, or null for Normal order. Ties return 0: colSort then keeps the normal order.
function colViewCmp() {
  const s = CV.sort;
  if (s === "status") return (a, b) => CV_RANK[cvStatus(a)] - CV_RANK[cvStatus(b)];
  if (s === "rounds") return (a, b) => cvRounds(b) - cvRounds(a);
  const m = /^(latest|asset)-(hi|lo)$/.exec(s); if (!m) return null;
  const get = m[1] === "latest" ? cvLatestScore : cvAssetRating, dir = m[2] === "hi" ? -1 : 1, val = new Map();
  return (a, b) => {
    if (!val.has(a)) val.set(a, get(a)); if (!val.has(b)) val.set(b, get(b));
    const x = val.get(a), y = val.get(b);
    if (x == null || y == null) return x == null && y == null ? 0 : x == null ? 1 : -1; // no score sorts last, both ways
    return (x - y) * dir;
  };
}
// Is the column shown? (called by colSort for every drawn column)
const colViewShows = k => !CV.show || CV.show.includes(cvStatus(k));

function cvSave() { try { const E = window.evani; if (E && E.storage) E.storage.set(CV_KEY, { v: 1, sort: CV.sort, show: CV.show }).catch(() => {}); } catch (e) { /* the choice stays for this page */ } }
function cvApply(save) { if (save) cvSave(); cvPaint(); if (typeof colSort === "function") colSort(); }
function cvPaint() {
  const bar = document.getElementById("cvBar"); if (!bar) return;
  const ss = bar.querySelector("#cvSort"); if (ss && ss.value !== CV.sort) ss.value = CV.sort;
  const n = CV.show ? CV.show.length : 0, sum = bar.querySelector("#cvFiltSum");
  if (sum) {
    const t = !CV.show ? "Status: all" : n === 1 ? "Status: " + (CV_STATUS.find(x => x[0] === CV.show[0]) || ["", CV.show[0]])[1] : "Status: " + n + " ticked";
    if (sum.textContent !== t) sum.textContent = t;
    sum.parentElement.classList.toggle("on", !!CV.show);
  }
  bar.querySelectorAll("input[data-cvs]").forEach(i => { const on = !CV.show || CV.show.includes(i.dataset.cvs); if (i.checked !== on) i.checked = on; });
  const clr = bar.querySelector("#cvClear"); if (clr) clr.disabled = !CV.show;
}
function colViewBoot() {
  const bar = document.getElementById("cvBar"); if (!bar || bar._cv) return; bar._cv = true;
  bar.innerHTML = '<label class="cvl">Sort <select id="cvSort" aria-label="Sort the worker columns" title="Changes only the order the columns are shown in. Column numbers and the saved order do not change.">' +
    CV_SORTS.map(x => '<option value="' + x[0] + '">' + x[1] + "</option>").join("") + "</select></label>" +
    '<details class="cvfilt" id="cvFilt"><summary id="cvFiltSum" title="Show only the columns whose status is ticked">Status: all</summary><div class="cvpanel" role="group" aria-label="Show columns with these statuses">' +
    CV_STATUS.map(x => '<label class="cvchk"><input type="checkbox" data-cvs="' + x[0] + '" checked> ' + x[1] + ' <span class="small" data-cvn="' + x[0] + '"></span></label>').join("") +
    '<div class="cvact"><button type="button" id="cvClear" disabled>Show all</button></div></div></details>';
  bar.querySelector("#cvSort").onchange = e => { CV.sort = e.target.value; cvApply(true); };
  bar.querySelectorAll("input[data-cvs]").forEach(i => i.onchange = () => {
    const ticked = Array.from(bar.querySelectorAll("input[data-cvs]")).filter(x => x.checked).map(x => x.dataset.cvs);
    CV.show = ticked.length === CV_STATUS.length ? null : ticked; // every box ticked is the same as no filter
    cvApply(true);
  });
  bar.querySelector("#cvClear").onclick = () => { CV.show = null; cvApply(true); };
  document.addEventListener("click", e => { const d = document.getElementById("cvFilt"); if (d && d.open && !d.contains(e.target)) d.open = false; });
  document.addEventListener("keydown", e => { const d = document.getElementById("cvFilt"); if (e.key === "Escape" && d && d.open) { d.open = false; d.querySelector("summary").focus(); } });
  const emp = document.getElementById("cvEmpty"); if (emp) emp.querySelector("button").onclick = () => { CV.show = null; cvApply(true); };
  cvPaint();
  try {
    const E = window.evani;
    if (E && E.storage) E.storage.get(CV_KEY).then(v => {
      if (!v || v.v !== 1) return;
      if (CV_SORTS.some(x => x[0] === v.sort)) CV.sort = v.sort;
      CV.show = Array.isArray(v.show) ? v.show.filter(x => CV_STATUS.some(s => s[0] === x)) : null;
      cvApply(false);
    }).catch(() => {});
  } catch (e) { /* no storage: the default view */ }
}
// Counts beside each status, and the "nothing matches" message. Called by colSort after it has hidden or shown the columns.
function colViewAfter(cols, shown) {
  const n = {}; cols.forEach(k => { const s = cvStatus(k); n[s] = (n[s] || 0) + 1; });
  document.querySelectorAll("#cvBar [data-cvn]").forEach(e => { const t = n[e.dataset.cvn] ? "(" + n[e.dataset.cvn] + ")" : "(0)"; if (e.textContent !== t) e.textContent = t; });
  const emp = document.getElementById("cvEmpty"); if (emp) { const want = cols.length > 0 && shown === 0; if (emp.hidden === want) emp.hidden = !want; }
}
colViewBoot();
