"use strict";
/* Evani.commons (v1.5.12; v1.5.16 retries): asset ratings and reviews shared across projects. Loaded after autosend.js; the same scope.
   Evani.App keeps every board's scored rounds and review feed in one global store and offers it to the tab:
     evani.commons.assets({ t?, c?, n?, style? }) -> { assets: [{ t, c, n, style, best, count, reviews, from: { project, col, round, model, account, at } }],
                                                       rounds?: [{ project, col, round, score, note, model, account, pic?, reviews: [{ score, note, model, account, at }] }] }
                                                       (rounds only when n is given)
     evani.commons.assetPicture({ pic }) -> { dataUrl }
   Each is guarded (typeof), so an older Evani.App keeps the board-only behaviour. Whatever the store returns is data: shown as text, never run. */

let GRATE = new Map(), GRATE_AT = 0, PROJECT_ID = "";
const gKey = (t, c, n, style) => String(t) + "|" + String(c) + "|" + slug(n) + "|" + canonStyle(style);
const globalOn = () => !!(EV() && EV().commons && typeof EV().commons.assets === "function");
const lcs = s => String(s == null ? "" : s).trim().toLowerCase();
// A round made in another project (its code lives there). No project named: this one.
const otherProject = p => !!p && lcs(p) !== lcs(PROJECT_NAME) && (!PROJECT_ID || String(p) !== PROJECT_ID);

/* ---------- the ratings: the item dropdown's stars take the best across every board ---------- */
/* v1.5.16: the ratings read was often refused by Evani.App's call limit (-32005: it went out in one burst with the feed's reads and the
   send checks), and a refusal left the dropdown "not rated" until a later try a minute or two on. Now it is retried at once (cmCall),
   a refusal is tried again after 10 s rather than 60, and the feed's reads wait for it. The store's keys are t|c|slug(n)|canonStyle. */
let GRATE_OK = false;
async function loadGlobalRatings(force) {
  if (!globalOn() || (!force && Date.now() - GRATE_AT < (GRATE_OK ? 60000 : 10000))) return false;
  GRATE_AT = Date.now();
  try {
    const r = await cmCall(() => EV().commons.assets({})), m = new Map();
    (r && Array.isArray(r.assets) ? r.assets : []).forEach(a => { if (a && a.t && a.c && a.n) m.set(gKey(a.t, a.c, a.n, a.style || "photoreal"), { best: num(a.best), count: num(a.count), reviews: num(a.reviews), from: a.from && typeof a.from === "object" ? a.from : null }); });
    GRATE = m; GRATE_OK = true;
    if (VIEW) S.cols.forEach(k => { const d = colEl(k); if (d) rateLabels(d, k); });
    return true;
  } catch (e) { GRATE_OK = false; return false; }
}
function globalBest(t, c, n, style) { const a = GRATE.get(gKey(t, c, n, style)); return a && a.best != null ? a.best : null; }

/* ---------- one asset's rounds across projects (for the reviews feed and the catch-up) ---------- */
const GROUNDS = new Map(); // gKey -> { at, rounds }
async function globalRounds(t, c, n, style, maxAgeMs) {
  if (!globalOn()) return null;
  const key = gKey(t, c, n, style), was = GROUNDS.get(key);
  if (was && Date.now() - was.at < (maxAgeMs == null ? 60000 : maxAgeMs)) return was.rounds;
  try {
    const r = await cmCall(() => EV().commons.assets({ t, c, n, style: canonStyle(style) }));
    const rounds = (r && Array.isArray(r.rounds) ? r.rounds : []).filter(x => x && typeof x.score === "number").slice(0, 200).map(x => ({
      project: String(x.project || "").slice(0, 80), col: typeof x.col === "number" ? x.col : null, round: typeof x.round === "number" ? x.round : null, score: x.score,
      at: num(x.reviewedAt) || num(x.at), // v1.5.16: the review time (the packer finds the round's commit by it)
      note: clip(String(x.note || ""), 600), model: String(x.model || "").slice(0, 60), account: String(x.account || "").slice(0, 60), pic: typeof x.pic === "string" ? x.pic.slice(0, 200) : "",
      reviews: Array.isArray(x.reviews) ? x.reviews.slice(0, 20).map(v => ({ score: num(v && v.score), model: String((v && v.model) || "").slice(0, 60), account: String((v && v.account) || "").slice(0, 60), at: v && v.at })) : [] }));
    GROUNDS.set(key, { at: Date.now(), rounds });
    return rounds;
  } catch (e) { GROUNDS.set(key, { at: Date.now(), rounds: (was && was.rounds) || [] }); return (was && was.rounds) || []; }
}
const GPICS = new Map(); // pic -> dataUrl | "" (loading or none)
function globalPic(pic) {
  if (!pic || !(EV() && EV().commons && typeof EV().commons.assetPicture === "function")) return null;
  if (GPICS.has(pic)) return GPICS.get(pic) || null;
  if (Date.now() - (GPICFAIL.get(pic) || 0) < 60000) return null;
  GPICS.set(pic, "");
  gpicTry(pic, 0);
  return null;
}
const GPICFAIL = new Map();
// v1.5.18: a refused or failed read is tried again 4 times (about 0.5, 1, 2 and 4 s; retryAfterMs when longer), each ending in a redraw; the picture is never left blank for good.
function gpicTry(pic, n) {
  EV().commons.assetPicture({ pic }).then(r => { const u = r && r.dataUrl; if (typeof u === "string" && /^data:image\/(jpeg|png|webp);base64,/.test(u) && u.length < 4000000) { GPICS.set(pic, u); paintRev(); } else throw new Error("no picture"); }).catch(e => {
    const BO = [500, 1000, 2000, 4000]; if (n >= BO.length) { GPICS.delete(pic); GPICFAIL.set(pic, Date.now()); return; } // after the last try the next draw (a minute on) asks afresh
    const ra = e && e.data && +e.data.retryAfterMs;
    setTimeout(() => gpicTry(pic, n + 1), Math.max(BO[n], ra > 0 ? Math.min(ra, 30000) : 0));
  });
}

/* ---------- "Reviews sent back": other projects' reviews of each column's asset ---------- */
let GFEED = [], GFEED_AT = 0;
async function loadGlobalFeed(force) {
  if (!globalOn() || !VIEW || (!force && Date.now() - GFEED_AT < 60000)) return;
  GFEED_AT = Date.now();
  const seen = new Set(), out = [];
  for (const k of S.cols) {
    if (k.t === "Mine") continue; // v1.5.13: My items stay on this computer
    const key = gKey(k.t, k.c, k.n, k.style); if (seen.has(key)) continue; seen.add(key);
    const rs = await globalRounds(k.t, k.c, k.n, k.style);
    (rs || []).filter(r => otherProject(r.project)).forEach(r => out.push({ k, r }));
  }
  GFEED = out.slice(0, 60);
  paintRev();
}
function globalFeedHtml() {
  return GFEED.map(({ k, r }) => {
    const ours = globalPic(r.pic), ref = rvRefSrc(k);
    return '<div class="item gfeed"><div class="pics rvpics" data-round="' + (r.round | 0) + '" data-score="' + r.score + '">' + rvSlot("Reference", ref[0], ref[1]) + rvSlot("Theirs · round " + (r.round == null ? "?" : r.round), ours, r.pic ? "loading" : "none sent") +
      '<div class="rvscore">' + (typeof scoreHtml === "function" ? scoreHtml(null, r.score) : stars(r.score)) + '</div></div><div><span class="tag">from ' + esc(r.project || "another project") + "</span><b>" + esc(k.n) + "</b> · " + esc(styleName(k.style)) + (r.round == null ? "" : " · round " + r.round) + " · " + (typeof scoreText === "function" ? esc(scoreText(null, r.score)) : stars(r.score)) + '</div><div class="by">Reviewed by <b>' + esc(r.model || "?") + "</b>" + (r.account ? " · " + esc(r.account) : "") + "</div><div>" + esc(r.note) + "</div></div>";
  }).join("");
}

/* ---------- the catch-up's rounds from the global store (this project's own only: a packer can only pack code that is here) ---------- */
async function globalCatchupCols(notes) {
  if (!globalOn()) return [];
  let list = [];
  try { const r = await EV().commons.assets({}); list = r && Array.isArray(r.assets) ? r.assets : []; } catch (e) { notes.push("the global store couldn't be read (" + clip((e && e.message) || e, 120) + ")"); return []; }
  const cols = new Map(), others = [];
  for (const a of list) {
    if (!a || a.t !== "Procedure" || !a.c || !a.n) continue;
    const rs = await globalRounds(a.t, a.c, a.n, a.style || "photoreal", 0);
    (rs || []).forEach(r => {
      if (r.col == null || r.round == null) return;
      if (otherProject(r.project)) { others.push(a.n + " round " + r.round + " (" + r.project + ")"); return; }
      const id = r.col, style = canonStyle(a.style || "photoreal");
      if (!cols.has(id + "|" + a.n + "|" + style)) cols.set(id + "|" + a.n + "|" + style, { id, t: a.t, c: a.c, n: a.n, style, agent: "default", wt: "", rounds: [] });
      const C = cols.get(id + "|" + a.n + "|" + style);
      if (C.rounds.some(x => x.n === r.round)) return;
      const rv = (r.reviews || []).filter(v => v.score === r.score && v.model === r.model).map(v => Date.parse(v.at) || +v.at || 0).filter(Boolean).sort((x, y) => y - x)[0] || r.at || null;
      C.rounds.push({ n: r.round, score: r.score, reviewer: { model: r.model, account: r.account }, summary: r.note, reviewedAt: rv, fromFeed: !rv });
    });
  }
  if (others.length) notes.push("rounds made in other projects are sent from there: " + others.slice(0, 12).join(", ") + (others.length > 12 ? ", ..." : ""));
  return [...cols.values()];
}

function globalBoot() {
  (async () => {
    try { const env = await window.evani.env(); PROJECT_ID = String((env && env.project && env.project.id) || ""); } catch (e) { PROJECT_ID = ""; }
    await loadGlobalRatings(true); await loadGlobalFeed(true);
  })().catch(() => {});
  const E = window.evani, both = async () => { await loadGlobalRatings(false); await loadGlobalFeed(false); }; // one after the other: never one burst
  if (E && E.on) E.on("changed", () => { both().catch(() => {}); });
  setInterval(() => { if (!REST || !GRATE_OK) both().catch(() => {}); }, GRATE_OK ? 120000 : 30000);
}
