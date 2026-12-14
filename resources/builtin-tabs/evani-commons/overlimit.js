"use strict";
/* Evani.commons (v1.5.75): a round over the server's triangle limit is never packed or sent. Loaded after onesend.js, before
   as4.js (boot); the same scope. docs/EVANI_COMMONS.md "Over the limit", docs/ASSET_STUDIO_GUIDE.md 2.4.

   What went wrong (2026-11-13, Townhouses r5): the server refused buildings-townhouses@photoreal round 5 for 249,356 triangles against the
   100,000 an object may have; a refusal is final for that package and costs one of the day's three checks. The author had set itself a
   260,000 ceiling. Canyons (367,652) and Shorelines (344,282) were refused the same way earlier. Nothing on this side stopped such a round:
   the packer checked the count only when it was given --stats (the tab never gave it), and no send route looked at a count.
   The 5 Whys: the limit was in the author's brief (limitLines) but nothing measured; the count lived in a file (round<N>-stats.json) only
   the packer could read, and only if told; every send decision is one function (srFor), but none of them had the count.
   Now:
   1. The tab reads the round's mesh stats (the file beside its picture, <picture>-stats.json: {triangles}) and keeps the count (OL.tri).
   2. The limit is the website card's own (triangle_budget, triangle_budget_kind on the item: commons.js keeps it as CM.pub[item].tri); the
      built-in table (preflight.js, the packer's twin) only when the card has none. Never the kind guessed from the category by hand.
   3. Over it: srFor (the one send rule: auto-send, the catch-up, the backlog, the packages waiting for Share, the re-score and re-pack
      routes, the hint) answers "no" with the plain words, the one send button and the Share button are off (and their clicks refuse),
      a queued send is turned into a skip, and the column shows the notice "N triangles; the limit for <kind> is M" in full.
   4. The same words are the author's next-round task (the review's feedback, the resume text and the brief start with them), and the
      reviewer's request makes it a blocker: the round cannot reach the goal (categories.js catGoalMet asks olOver).
   5. The pack brief passes --stats (and the card's budget and kind) and, when the round saved no stats, the packer measures them first.
   Never: a cut-down of the asset to pass, a send of an over-limit round, an override by the owner's click (the server would refuse it for good). */

const OL = { tri: {}, busy: {} }; // key -> { n: count | null, at, path }
const OL_FRESH = 60000, OL_MISSING_FRESH = 20000;
const olNum = v => (typeof v === "number" && isFinite(v) && v > 0 ? Math.floor(v) : null);
const olGroup = n => Number(n).toLocaleString("en-GB");
const olTables = () => (typeof window !== "undefined" && window.COMMONS_BUDGETS) || { live: true, flat: 100000, kinds: { object: 100000, landscape: 500000, "sky-water": 250000 }, labels: { object: "an object", landscape: "a landscape", "sky-water": "a sky, atmosphere or water surface" } };
const olKindOk = kd => typeof kd === "string" && Object.prototype.hasOwnProperty.call(olTables().kinds, kd);

// What the website's item card says about the budget (commons.js keeps it with the item's listing): undefined when it says nothing usable.
function cmTriOf(it) {
  if (!it || typeof it !== "object") return undefined;
  const b = olNum(it.triangle_budget), kd = olKindOk(it.triangle_budget_kind) ? it.triangle_budget_kind : "", tier = typeof it.triangle_budget_tier === "string" ? it.triangle_budget_tier : "";
  if ((b == null && !kd) || (tier && tier !== "high")) return undefined; // a limit at another tier isn't the one the server renders at
  return { budget: b, kind: kd, tier: tier || "high" };
}
// The limit for a column's item: { kind, label, limit, from: "card" | "table" }.
function olBudget(k) {
  const T = olTables(), P = k && typeof CM === "object" && CM && CM.pub ? CM.pub[itemKeyOf(k)] : null, card = P && P.tri ? P.tri : null;
  const rc = typeof refClass === "function" ? refClass(k) : null;
  const tab = typeof commonsTriangleBudget === "function" ? commonsTriangleBudget(rc, k.c, assetKey(k)) : { kind: "object", limit: T.kinds.object };
  const kind = card && card.kind ? card.kind : tab.kind;
  const limit = card && olNum(card.budget) ? card.budget : kind === tab.kind ? tab.limit : T.live ? T.kinds[kind] : T.flat;
  return { kind, label: T.labels[kind] || T.labels.object, limit, from: card && (card.kind || card.budget) ? "card" : "table" };
}
const olKeyOf = (k, r) => itemKeyOf(k) + "/r" + r.n + "/" + String(r.capture || "");
// Where a round's mesh stats are: the file beside its picture (the one the packer is given as --stats).
function olStatsPath(r) {
  const cap = String((r && r.capture) || ""), rel = (typeof projectRel === "function" && projectRel(cap)) || cap;
  return rel ? rel.replace(/\.(png|jpe?g)$/i, "") + "-stats.json" : "";
}
const olRoundOf = (k, n) => (k && k.rounds || []).find(x => x && x.n === n) || null;
// Read a round's stats (the files ability) into OL.tri; resolves the record. force: ignore the cache.
async function olRead(k, r, force) {
  if (!k || k.t !== "Procedure" || !r || !r.capture) return null;
  const key = olKeyOf(k, r), was = OL.tri[key], now = Date.now();
  if (!force && was && now - was.at < (was.n == null ? OL_MISSING_FRESH : OL_FRESH)) return was;
  if (OL.busy[key]) return OL.busy[key];
  const E = typeof EV === "function" ? EV() : null, path = olStatsPath(r);
  if (!path || !(E && E.files && typeof E.files.read === "function")) return was || null;
  OL.busy[key] = (async () => {
    let n = null;
    try { const f = await E.files.read(path, "text"), j = JSON.parse(String((f && f.text) || "")); n = olNum(j && j.triangles); } catch (e) { n = null; }
    const rec = { n, at: Date.now(), path };
    OL.tri[key] = rec; delete OL.busy[key];
    if ((was ? was.n : undefined) !== n && typeof paint === "function") { const kk = colById(k.id); if (kk) paint(kk); }
    return rec;
  })();
  return OL.busy[key];
}
// The rounds that matter for a column: the best (the one that would be sent) and the last scored one (the author's next task).
function olRounds(k) {
  const out = [], best = typeof cmBest === "function" ? cmBest(k) : null, sc = (k.rounds || []).filter(x => x && x.score != null), last = sc[sc.length - 1];
  [best, last, (k.rounds || [])[(k.rounds || []).length - 1]].forEach(r => { if (r && !out.includes(r)) out.push(r); });
  return out;
}
async function olReadCol(k, force) { for (const r of olRounds(k)) await olRead(k, r, force); }
async function olScan() { for (const k of S.cols || []) { if (k.t === "Procedure") { try { await olReadCol(k); } catch (e) { /* the next scan tries again */ } } } }

// The finding for a round, synchronously from what was read: { n, limit, kind, label, from, text } when the count is over its limit, else null.
function olOver(k, r) {
  if (!k || !r || k.t !== "Procedure") return null;
  const rec = OL.tri[olKeyOf(k, r)]; if (!rec || rec.n == null) return null;
  const B = olBudget(k);
  return rec.n > B.limit ? { n: rec.n, limit: B.limit, kind: B.kind, label: B.label, from: B.from, text: olGroup(rec.n) + " triangles; the limit for " + B.label + " is " + olGroup(B.limit) } : null;
}
// The known count and limit for a round, over or not: { n, limit, label } or null.
function olKnown(k, r) { const rec = k && r ? OL.tri[olKeyOf(k, r)] : null; if (!rec || rec.n == null) return null; const B = olBudget(k); return { n: rec.n, limit: B.limit, label: B.label, kind: B.kind, over: rec.n > B.limit }; }
const olWhy = o => o.text + ". The server refuses a round over its limit for good (and it uses up one of the day's three checks), so it is not packed or sent; the next round brings the mesh within " + olGroup(o.limit) + " triangles.";

/* ---------- 1. every send decision: the one rule says no ---------- */
const srFor0 = srFor;
srFor = function (k, r, pub) {
  const d = srFor0(k, r, pub), o = olOver(k, r);
  return o ? Object.assign({}, d, { send: false, by: "", beats: false, goalMet: false, reason: olWhy(o), overLimit: o }) : d;
};
const srGoalMet0 = srGoalMet;
srGoalMet = function (k, r) { return olOver(k, r) ? false : srGoalMet0(k, r); };
// A send queued by a route that doesn't ask srFor (the re-score's cmGate) is turned into a skip, with the reason.
const queueSendOL = queueSend;
queueSend = function (k, r, d, via) {
  queueSendOL(k, r, d, via);
  const o = olOver(k, r), e = o && CM.sent[d.key];
  if (e) Object.assign(e, { state: "skip", why: "not sent: " + olWhy(o), endAt: Date.now() });
};
// The scan reads the counts first, so the decisions below it see them.
const autoScanOnceOL = autoScanOnce;
autoScanOnce = async function (gen) { try { await olScan(); } catch (e) { /* the scan goes on */ } return autoScanOnceOL.apply(this, arguments); };

/* ---------- 2. the owner's clicks ---------- */
// The click is never made to wait (a start needs the click's own moment, and an await here lost it): the count the scan already read decides; a fresh read
// runs beside it and repaints. A round that turns out over after the click was taken is refused by the packer itself.
const olRefresh = (k, r) => { olRead(k, r, true).then(() => { const kk = colById(k.id); if (kk) paint(kk); }, () => {}); };
const cmPackClickOL = cmPackClick;
cmPackClick = function (k) {
  const r = k && k.t === "Procedure" ? cmBest(k) : null;
  if (r) { if (olOver(k, r)) { paint(colById(k.id) || k); return Promise.resolve(); } olRefresh(k, r); }
  return cmPackClickOL.apply(this, arguments);
};
const cmShareClickOL = cmShareClick;
cmShareClick = function (k) {
  const P = k && CM.pkgs && CM.pkgs[k.id], r = k && k.t === "Procedure" && P ? olRoundOf(k, P.round) : null;
  if (r) { if (olOver(k, r)) { paint(colById(k.id) || k); return Promise.resolve(); } olRefresh(k, r); }
  return cmShareClickOL.apply(this, arguments);
};

/* ---------- 3. what the column shows ---------- */
function olNotices(k) {
  const out = [];
  olRounds(k).forEach(r => { const o = olOver(k, r); if (o && !out.some(x => x.r.n === r.n)) out.push({ r, o }); });
  return out.sort((a, b) => a.r.n - b.r.n);
}
const olHtml = k => olNotices(k).map(({ r, o }) => '<div class="step warn olnotice" data-ol-notice="' + r.n + '"><b>Round ' + r.n + ' is over the server\'s limit:</b> <span class="oltext">' + esc(o.text) + '</span>. <span class="small">The server would refuse it for good, so it is not packed or sent' + (o.from === "card" ? " (the limit is the one on the item\'s card on Evani.app)" : "") + "; the next round has to bring the mesh within " + olGroup(o.limit) + " triangles.</span></div>").join("");
const commonsBoxOL = commonsBox;
commonsBox = function (k) {
  let h = commonsBoxOL(k);
  if (!k || k.t !== "Procedure" || !h) return h;
  const n = olNotices(k); if (!n.length) return h;
  // the one send button and Share are off, whatever branch drew them
  h = h.replace(/<button([^>]*\bdata-cm-(?:pack|share)\b[^>]*)>/g, (m, a) => (/\bdisabled\b/.test(a) ? m : "<button" + a + " disabled>"));
  const at = h.indexOf('data-commons="' + k.id + '"'), end = at >= 0 ? h.indexOf(">", at) : -1;
  return end > 0 ? h.slice(0, end + 1) + olHtml(k) + h.slice(end + 1) : olHtml(k) + h;
};

/* ---------- 4. the author's next-round task and the reviewer's blocker ---------- */
const OL_TASK = o => "BLOCKER (the tab measured it): round's mesh is over the server's limit: " + o.text + ". The server refuses it for good, so this round can't be sent and can't count as reaching the goal. FIRST TASK for the next round: bring the whole mesh at the High tier within " + olGroup(o.limit) + " triangles (fewer far cells, LODs, instancing, simpler geometry where the eye can't tell); never cut the finished mesh down by hand just to pass, and measure it again (server-views.mjs shoot writes stats.json: keep it as round<N>-stats.json beside the round picture).";
const feedbackTextOL = feedbackText;
feedbackText = function (k, L, r) {
  const t = feedbackTextOL(k, L, r), o = olOver(k, r);
  if (!o) return t;
  const lines = t.split("\n"), i = lines.findIndex(x => /^What is wrong/.test(x));
  const block = [OL_TASK(o), ""];
  return i >= 0 ? lines.slice(0, i).concat(block, lines.slice(i)).join("\n") : block.concat(lines).join("\n");
};
const standLinesOL = standLines;
standLines = function (k) {
  const out = standLinesOL(k), sc = (k.rounds || []).filter(x => x && x.score != null), last = sc[sc.length - 1], o = last ? olOver(k, last) : null;
  return o ? [OL_TASK(o)].concat(out) : out;
};
const sendFeedbackOL = sendFeedback;
sendFeedback = async function (k, now) {
  try { const sc = (k.rounds || []).filter(x => x && x.score != null), last = sc[sc.length - 1]; if (last) await olRead(k, last, true); } catch (e) { /* the feedback goes without it */ }
  return sendFeedbackOL.apply(this, arguments);
};
const wakeAuthorOL = wakeAuthor;
wakeAuthor = async function (k, L) {
  try { const sc = (k.rounds || []).filter(x => x && x.score != null), last = sc[sc.length - 1]; if (last) await olRead(k, last, true); } catch (e) { /* the wake goes without it */ }
  return wakeAuthorOL.apply(this, arguments);
};
const pumpReviewerOL = pumpReviewer;
pumpReviewer = async function (k) { try { await olReadCol(k); } catch (e) { /* the request goes without it */ } return pumpReviewerOL.apply(this, arguments); };
const reviewRequestOL = reviewRequest;
reviewRequest = function (q) {
  const t = reviewRequestOL(q), k = colById(q.col), r = k && k.rounds[q.round - 1], kn = k && r ? olKnown(k, r) : null;
  if (!kn) return t;
  const line = kn.over
    ? "OVER THE SERVER'S TRIANGLE LIMIT (the tab measured it from the round's stats file): " + olGroup(kn.n) + " triangles; the limit for " + kn.label + " is " + olGroup(kn.limit) + ". This is a BLOCKER: put \"Blocker: over the server's triangle budget (" + olGroup(kn.n) + " of " + olGroup(kn.limit) + ")\" first in wrong and \"bring the mesh within " + olGroup(kn.limit) + " triangles\" first in fixes, and CAP the round: score so that its total stays below the goal (the tab will not let an over-limit round reach the goal or be sent, whatever the look scores)."
    : "Mesh size (measured by the tab): " + olGroup(kn.n) + " triangles, within the limit for " + kn.label + " (" + olGroup(kn.limit) + ").";
  return t + "\n" + line;
};

// The author's brief: the limit is the card's, and the stats file is required.
const limitLinesOL = limitLines;
limitLines = function (k) {
  const L = limitLinesOL(k);
  if (!L.length || !k || k.t !== "Procedure") return L;
  const B = olBudget(k);
  return L.map(x => x.replace(/^(- Triangles: the asset's whole generated mesh at the High tier stays within )[\d,]+( \(the server's limit for )[^;)]*/, (m, a, b) => a + olGroup(B.limit) + b + B.label)
    .replace("keep that file next to the round picture and the packer checks it.", "keep that file next to the round picture as round<N>-stats.json: it is REQUIRED (the packer refuses a round with no triangle count, and the tab blocks a round over the limit and hands it back to you as your next task)."));
};

/* ---------- 5. the packer: stats are always given ---------- */
const packBriefOL = packBrief;
packBrief = function (k, r, views) {
  let s = packBriefOL(k, r, views);
  if (!k || k.t !== "Procedure") return s;
  const V = views || {}, B = olBudget(k), P = CM.pub && CM.pub[itemKeyOf(k)], card = P && P.tri && (P.tri.budget || P.tri.kind) ? P.tri : null;
  const statsPath = V.stats ? (V.dir ? V.dir + "/" : "") + V.base + "-stats.json" : ".evani/tmp/commons-stats/col" + k.id + "-r" + r.n + "-stats.json";
  const flags = " --stats \"" + statsPath + "\"" + (card ? (olNum(card.budget) ? " --triangle-budget " + card.budget : "") + (card.kind ? " --budget-kind " + card.kind : "") : "");
  // the export command: --stats always (the packer refuses a round with no count), and the card's budget and kind when the tab read them
  s = s.replace(/(\n2\. Run: cargo xtask commons export [^\n]*?)( --stats "[^"]*")?( --categories [^\n]*?)? --out evani\/commons\/out/, (m, a, st, cat) => a + flags + (cat || "") + " --out evani/commons/out");
  const measure = V.stats ? "" : [
    "1c. THE ROUND SAVED NO MESH STATS (" + statsPath.replace(/-stats\.json$/, "") + "-stats.json is not there), and the export refuses a round with no triangle count: measure them yourself first, natively (v1.5.110: no render app). In a checkout of the round's commit (git worktree add <worktrees folder>/pack-col" + k.id + "-r" + r.n + " <commit>; remove it when done): cargo xtask commons stats --asset " + assetKey(k) + " --root <that checkout> --out " + statsPath + " (through " + (typeof runLowCmd === "function" ? runLowCmd() : "run-low.mjs") + " with CARGO_BUILD_JOBS=1; a first build takes minutes). A checkout without crates/evani-procedural-lib/examples/commons_stats.rs is an engine from before 2026-11-21: count in a checkout of the round with the main branch merged in. If the count you measure is over " + olGroup(B.limit) + " (" + B.label + "), the export refuses it: post that refusal word for word and stop; never cut the asset down.",
  ];
  if (measure.length) s = s.replace(/\n2\. Run: cargo xtask commons export /, "\n" + measure.join("\n") + "\n2. Run: cargo xtask commons export ");
  // the preflight sentence: no longer "warns, which is fine"
  s = s.replace(/when the round saved its mesh stats, the triangle budget \(this round has none: the export warns, which is fine\)/, "the triangle budget (always: the export refuses a round with no count or one over the limit for " + B.label + ", " + olGroup(B.limit) + ")");
  s = s.replace(/with --stats, the triangle budget/, "the triangle budget (the limit for " + B.label + " is " + olGroup(B.limit) + ")");
  return s;
};
