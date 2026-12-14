"use strict";
/* Evani.commons v1.5.29: categories scoring, a per-column "Scoring: classic / categories" switch (classic stays the default for every column).
   Chris, 2026-11-08: two Jagged rock renders (separate sharp spires, boulders and a debris apron vs one fused lump with smeared, banded
   texture) and two Caves renders (a smooth natural tunnel vs stretched texture with zig-zag stepped walls) each got the same half-star
   grade. He chose multiple categories. Research: .vibedeck/research/2026-11-08-scoring-design-for-a-vision-model-judge-asset-stud.md
   (ideas only, no code ported): sub-scores with written anchors (VIEScore, arXiv 2312.14867; G-Eval 2303.16634; scale choice, Li et al.
   2601.03444; TrustJudge 2509.21117), a blind review (anchoring, 2608.25869), a pairwise check in both orders with a tie option
   (GenArena, 2602.06013) and measured numbers as a veto only (judge variance, 2604.11581).

   In categories mode a round's review is 1 + 2 passes by the column's OWN reviewer (never an outside scorer):
     pass 1  five categories, each a whole number 0-20 against written anchors, a short note per category first; no earlier scores shown.
             Total = weighted sum out of 100 (silhouette 25%, structure 25%, material 20%, colour 15%, lighting 15%);
             stars = total / 20 to the nearest half star (what the column, the goal and the send rule read).
     pass 2  "which is closer to the reference, A or B, or tie": A = the best version so far, B = this round (unlabelled)
     pass 3  the same, the other way round.
   The round becomes the best version only if it wins both orders, or both passes say tie (or one says tie and the other picks it) and its
   total is CAT_TIE_GAIN (3) or more points higher. Orders that disagree are a tie and the old best stays. The tab's own measurements
   (metrics.js) veto a new best whose edge overlap or silhouette overlap with the reference fell a lot against the best's.
   The first categories round of a column with no earlier best becomes the best without passes 2-3.
   Stop rule: no new best in CAT_STOP (4) categories rounds (instead of the plateau rule), except during a capped trial.
   The author gets every category's score and note, the weakest as "focus this round" (the biggest blocker), and each category's trend
   against the best version. A capped trial arm "categories" (loop_trial) runs today's standard loop with this scoring, so the scoring
   change isn't mixed with the plateau loop changes. scoring_check has the column's reviewer score two given pictures this way (4 requests,
   answered with submit_rescore); it changes nothing in the column.
   Send rule (autosend.js): a categories round counts for Evani.commons only if it became the best version; its score there is its stars.

   v1.5.36 (Chris, 2026-11-09: "for Evani commons move to a radar chart away from star rating covering the different catagories"; the plateau
   trials, docs/PLATEAU_AB.md 6, gave 18 rounds the same 3.0 although each fixed its named blocker): categories is the NORMAL review for every
   column. A column scores in classic half stars only when the owner picks "classic" on it (k.scoring "classic"), or when its loop runs best-of-3
   or averaged passes (they have their own passes). The total out of 100 is the overall number: the goal is met when total >= goal x 20
   (the old 4.0 stars = 80/100; the stored goal stays in stars, docs/ASSET_STUDIO_GUIDE.md 2.3c), and the best version is picked by the closer
   check plus a per-category floor: a round never becomes the best if any category is CAT_FLOOR (4) or more points under the best version's.
   r.score stays the half-star value (total / 20, nearest half) only because the package and the server read 0-5 in half stars.
   A reviewer still posting the old { score } (0-5) on a categories round is accepted: that round is recorded as a classic (legacy) round.
   Classic and older rounds show as legacy: their stars x 20 out of 100, for display only. The radar chart is radar.js (standalone). */
const CATS = [
  { id: "silhouette", name: "Silhouette and shape", w: 0.25, a: [
    "no resemblance: the wrong kind of form",
    "the right kind of thing, but outline and proportions clearly wrong (blobby, wrong mass, wrong height to width)",
    "recognisable outline and proportions with notable errors: a main form missing or soft where the reference is sharp",
    "outline and proportions close; small differences in secondary forms only",
    "outline, proportions and secondary forms as in the reference from this view"] },
  { id: "structure", name: "Structure and separation", w: 0.25, a: [
    "one undifferentiated mass: no parts at all",
    "parts only hinted by texture or colour; the geometry is fused into one lump or slab; no debris",
    "some separate parts, but several fused or melted together; breakup at one scale only; debris sparse or uniform",
    "most parts distinct with clear gaps and contacts; pieces and debris at two or more scales; a few fused joins or repeats",
    "every part reads as its own piece with natural contacts; large, medium and small breakup and debris as in the reference"] },
  { id: "material", name: "Material and texture", w: 0.20, a: [
    "no texture, or the wrong material entirely",
    "texture obviously stretched, smeared, banded or tiled; reads as CG",
    "the right material, but stretching or repetition in places, one uniform scale, little response to the form",
    "a convincing material with small artifacts (mild repetition, one stretched patch)",
    "the texture follows the form at the right scale, with no stretching, banding or tiling; the reference's material"] },
  { id: "colour", name: "Colour", w: 0.15, a: [
    "the wrong palette",
    "palette roughly right, but hue or saturation clearly off, flat, or with wrong accents",
    "hue close, but the value range or the variation is off",
    "close, with minor off notes",
    "palette, variation and accents as in the reference"] },
  { id: "lighting", name: "Lighting and scale", w: 0.15, a: [
    "broken light (black, blown out, no shading); scale can't be read",
    "flat or inconsistent light; scale cues wrong",
    "plausible light, but contrast or shadow quality differ; scale roughly right",
    "light close, shadows grounded, scale reads right",
    "light direction, contrast, contact shadows and real-world scale as in the reference"] }
];
const CAT_IDS = CATS.map(c => c.id), CAT_MAX = 20, CAT_TIE_GAIN = 3, CAT_STOP = 4, CAT_PASSES = 3, CAT_CHECK_TIMES = 4, CAT_FLOOR = 4;
// The veto: a drop this big (absolute, against the best version's own numbers) in edge overlap or silhouette overlap keeps the old best.
const CAT_VETO = { edges: 0.08, silhouette: 0.1 };
const catById = id => CATS.find(c => c.id === id);
// The column's scoring now (v1.5.36): categories unless the owner picked classic on it, or its loop has its own passes (best-of-3, averaged).
const catOn = k => !!k && k.t !== "Mechanic" /* v1.5.95: a mechanic is reviewed on code (mechanics.js) */ && k.scoring !== "classic" && !(typeof partOn === "function" && ["best3", "avg2"].some(p => partOn(k, p)));
// v1.5.36: the goal reads the total out of 100 (goal stars x 20: 4.0 = 80/100); a classic (legacy) round still reads its stars.
const catGoalMet = (k, r) => (typeof olOver === "function" && olOver(k, r) ? false : r && r.cat && r.cat.total != null ? r.cat.total >= goal(k) * 20 - 1e-9 : !!r && r.score >= goal(k)); // v1.5.75: a round over the server's triangle limit never reaches the goal (overlimit.js)
const goal100 = g => Math.round(g * 20);
const catPassesOf = r => (r && r.cat && r.cat.vs ? CAT_PASSES : 1);
const catR1 = v => Math.round(v * 10) / 10;
// Whole-number arithmetic (score x weight in percent / 20), so a total ending in .25 or .75 rounds the same way every time.
function catTotal(sc) { let t = 0; CATS.forEach(c => { t += (+sc[c.id] || 0) * Math.round(c.w * 100); }); return catR1(t / CAT_MAX); }
const catStars = t => Math.round(t / 20 * 2) / 2;
// The weakest category (lowest score; equal scores: the heavier weight first): the author's "focus this round".
function catFocus(sc) { return CATS.slice().sort((x, y) => (+sc[x.id] || 0) - (+sc[y.id] || 0) || y.w - x.w)[0].id; }
/* The two orders' answers, each "new", "best" or "tie" (already mapped from A/B): win, loss, tie or disagree. */
function catVerdict(picks) {
  const [a, b] = picks;
  if (a === b) return a === "new" ? "win" : a === "best" ? "loss" : "tie";
  if ((a === "tie" && b === "new") || (a === "new" && b === "tie")) return "tie";
  if (a === "tie" || b === "tie") return "loss"; // one tie, the other the old best: the old best stays
  return "disagree";
}
/* The best version so far, before round n: the latest categories round that became best; else the classic best (highest independent score,
   the latest on a tie). Its total is its categories total, or for a classic round its stars x 20 (documented: docs/ASSET_STUDIO_GUIDE.md 2.3c). */
function catBest(k, n) {
  const rs = (k.rounds || []).filter(r => r && r.score != null && !r.self && r.n < n);
  let b = null;
  rs.forEach(r => { if (r.cat && r.cat.became) b = r; });
  if (!b) rs.forEach(r => { if (!r.cat && (!b || r.score >= b.score)) b = r; });
  if (!b) return null;
  return { n: b.n, capture: b.capture || "", score: b.score, total: b.cat && b.cat.total != null ? b.cat.total : null, scores: b.cat && b.cat.scores ? b.cat.scores : null, classic: !b.cat };
}
// Categories rounds in a row (after the owner's last Go on a stop, k.plateauFrom) that did not become the best version.
function catFlat(k) {
  const from = +k.plateauFrom || 0; let flat = 0;
  (k.rounds || []).forEach(r => { if (!r || r.score == null || !r.cat || r.n <= from) return; flat = r.cat.became ? 0 : flat + 1; });
  return flat;
}
const catPath = p => (typeof projectRel === "function" && projectRel(p) ? absPath(projectRel(p)) : p);

/* ---------- submit_round (as4.js): a round posted in categories mode records what it will be compared with ---------- */
function catPost(k, r) {
  if (!catOn(k)) { delete r.cat; return; }
  const B = catBest(k, r.n);
  r.cat = { mode: "categories", vs: B && B.capture && B.capture !== r.capture ? B : null, at: Date.now() };
  r.passes = []; if (r.metrics && !r.strat) { delete r.metrics; delete r.metricsErr; }
}

/* ---------- the review request (as2.js reviewRequest): pass 1 the categories, passes 2-3 the closer check ---------- */
function catAnchorLines() {
  const out = [];
  CATS.forEach(c => { out.push("- " + c.id + " (" + c.name + ", " + Math.round(c.w * 100) + "% of the total):"); c.a.forEach((t, i) => out.push("    " + i * 5 + " = " + t)); });
  return out;
}
function catReviewLines(k, r) {
  const p = typeof nextPassN === "function" ? nextPassN(k, r.n) : (r.passes || []).length + 1, P = catPassesOf(r), R = refFor(k);
  if (p <= 1) {
    const out = ["SCORING: CATEGORIES (pass 1 of " + P + "). Every round is scored in five categories (no half stars). Earlier scores are withheld: score what you see now, not the history."];
    out.push("For each category, first write a short reason (what the reference shows, what the capture shows), then a whole number 0-20. Use the written anchors; numbers between them are fine (for example 12 = between 10 and 15):");
    out.push.apply(out, catAnchorLines());
    out.push("Judge each category on its own: a good colour doesn't lift a fused shape. The tab works out the weighted total out of 100 itself (the goal is a total, e.g. 80/100); the weakest category becomes the author's blocker, so name it plainly.");
    if (typeof subjectOf === "function" && subjectOf(k)) out.push("Score every category on the SUBJECT only (" + subjectOf(k).subject + "). The context (" + subjectOf(k).context + ") is background: it doesn't lower any category and never becomes a 'wrong' line or a fix."); // v1.5.34
    if (typeof partOn === "function" && partOn(k, "blocker")) out.push("The first line of wrong must be \"Blocker: <what> | Reference: <feature> | Render: <feature> | Fixed when: <measure and number>\".");
    if (r.metrics && r.metrics.main && typeof partOn === "function" && partOn(k, "metrics")) out.push("Measured by the tab: " + pmText(r.metrics.main) + ".");
    if (typeof styReviewLines === "function") out.push.apply(out, styReviewLines(k)); // v1.5.117: the style's official picture and the style-fidelity slot (stylefid.js); not part of the total
    out.push("Post with submit_review { column: " + k.id + ", round: " + r.n + ", pass: 1, categories: [" + CAT_IDS.map(id => "{ id: \"" + id + "\", reason, score }").join(", ") + "], " + (typeof styRequired === "function" && styRequired(k) ? "style_fidelity: { score: 0-20, reason, drift }, " : "") + "wrong: [...] (most important first), fixes: [...], summary: one line, reviewer_model, reviewer_account } (no score: the tab computes it), then end your turn." + (P > 1 ? " The tab then asks you two short closer checks." : ""));
    return out;
  }
  const vs = r.cat.vs, newFirst = p === 3, A = newFirst ? r.capture : vs.capture, B = newFirst ? vs.capture : r.capture;
  return ["CLOSER CHECK (pass " + p + " of " + P + "): which of two pictures is closer to the reference overall?",
    "Reference: " + (R ? catPath(R.path) : "none recorded") + ".",
    "A: " + catPath(A) + ".", "B: " + catPath(B) + ".",
    "Open all three now and judge the SUBJECT only (shape, separate parts, texture, colour, light" + (typeof subjectOf === "function" && subjectOf(k) ? " of " + subjectOf(k).subject + "; " + subjectOf(k).context + " is context only and doesn't decide it" : "") + "). Don't use any score you gave before; the order of A and B means nothing. Answer tie only if you truly can't separate them.",
    "Post with submit_review { column: " + k.id + ", round: " + r.n + ", pass: " + p + ", closer: \"A\" or \"B\" or \"tie\", why: one line, reviewer_model, reviewer_account }, then end your turn."];
}

/* ---------- parsing a categories answer ---------- */
function catParse(a) {
  const raw = a.categories, sc = {}, notes = {};
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.keys(raw).map(id => Object.assign({ id }, typeof raw[id] === "object" ? raw[id] : { score: raw[id] })) : [];
  list.forEach(x => {
    const id = String((x && x.id) || "").trim().toLowerCase(), s = Number(x && x.score);
    if (CAT_IDS.includes(id) && isFinite(s) && s >= 0 && s <= CAT_MAX) { sc[id] = Math.round(s); notes[id] = String((x && (x.reason || x.note)) || "").trim().slice(0, 240); } // v1.5.36: "reason" (the guide's word) or "note"
  });
  const miss = CAT_IDS.filter(id => sc[id] == null);
  if (miss.length) throw new Error("categories needs a whole number 0-20 and a note for each of " + CAT_IDS.join(", ") + " (missing or out of range: " + miss.join(", ") + ").");
  return { scores: sc, notes };
}
function catCloser(a) {
  const c = String(a.closer == null ? "" : a.closer).trim().toLowerCase();
  if (c === "a" || c === "b" || c === "tie") return c;
  throw new Error("closer must be \"A\", \"B\" or \"tie\".");
}
const catMetricDrop = (m, b) => {
  if (!m || !b) return "";
  const out = [];
  if (m.edges && b.edges && b.edges.overlap - m.edges.overlap >= CAT_VETO.edges) out.push("edge overlap fell from " + b.edges.overlap.toFixed(2) + " to " + m.edges.overlap.toFixed(2));
  if (m.silhouette != null && b.silhouette != null && b.silhouette - m.silhouette >= CAT_VETO.silhouette) out.push("silhouette overlap fell from " + b.silhouette.toFixed(2) + " to " + m.silhouette.toFixed(2));
  return out.join("; ");
};
// v1.5.36: the per-category floor: every category that is CAT_FLOOR (4) or more points under the best version's ("" when none, or the best has no categories).
function catFloorDrop(sc, vs) {
  if (!vs || !vs.scores) return "";
  return CATS.filter(c => vs.scores[c.id] != null && vs.scores[c.id] - sc[c.id] >= CAT_FLOOR).map(c => c.name.toLowerCase() + " fell from " + vs.scores[c.id] + " to " + sc[c.id]).join("; ");
}
// Each category's change against the best version (null where the best has no categories).
function catTrend(sc, vs) { const t = {}; CAT_IDS.forEach(id => { t[id] = vs && vs.scores && vs.scores[id] != null ? sc[id] - vs.scores[id] : null; }); return t; }

/* ---------- submit_review (as4.js): a pass is recorded; the last pass decides ---------- */
function catReview(k, r, a) {
  if (typeof mechReviewIn === "function" && mechReviewIn(k, r, a)) return null; // v1.5.95: a mechanic's code review (findings and checks, mechanics.js); its score takes the classic path
  if (!r || !r.cat) return null;
  // v1.5.36: a reviewer still on the old form ({ score } 0-5, no categories) before any pass: the round is recorded as a classic (legacy) round
  if (!(r.passes || []).length && a.categories == null && a.closer == null && a.score != null && isFinite(Number(a.score))) { delete r.cat; delete r.passes; r.legacy = "old score form"; return null; }
  const P = catPassesOf(r), p = (r.passes || []).length + 1;
  if (a.pass != null && +a.pass !== p) throw new Error("Column " + k.id + " round " + r.n + " expects review pass " + p + " of " + P + (p === 1 ? " (the categories)" : " (a closer check)") + ".");
  if (!Array.isArray(r.passes)) r.passes = [];
  const who = { at: Date.now(), model: String(a.reviewer_model || "").slice(0, 60), account: String(a.reviewer_account || "").slice(0, 60) };
  if (p === 1) {
    const c = catParse(a), wrong = strList(a.wrong, "wrong", 1, 8, 300), sty = typeof styParse === "function" ? styParse(k, a) : null; // v1.5.117: style fidelity 0-20, required once the request carried a style picture; never added to the total
    if (typeof partOn === "function" && partOn(k, "blocker") && !/^\s*blocker\s*[:\-–]/i.test(wrong[0] || "")) throw new Error("This column runs " + stratLabel(stratOf(k)) + ": the first line of wrong must start \"Blocker:\".");
    r.passes.push(Object.assign({ kind: "cats", scores: c.scores, notes: c.notes, total: catTotal(c.scores), wrong, fixes: Array.isArray(a.fixes) ? strList(a.fixes, "fixes", 0, 12, 200) : [], summary: String(a.summary || "").slice(0, 600) }, sty ? { style: sty } : {}, who));
  } else {
    const c = catCloser(a), newFirst = p === 3, pick = c === "tie" ? "tie" : (c === "a") === newFirst ? "new" : "best";
    r.passes.push(Object.assign({ kind: "pair", order: p - 1, closer: c.toUpperCase() === "TIE" ? "tie" : c.toUpperCase(), pick, why: String(a.why || a.summary || "").slice(0, 300) }, who));
  }
  if (r.passes.length < P) return { done: false, pass: p, of: P };
  const C = r.passes.find(x => x.kind === "cats") || r.passes[0], total = catTotal(C.scores), stars = catStars(total), vs = r.cat.vs;
  const picks = r.passes.filter(x => x.kind === "pair").map(x => x.pick);
  let pairwise = "first", became = true, veto = "", floor = "";
  if (vs) {
    pairwise = catVerdict(picks);
    const bt = vs.total != null ? vs.total : vs.score != null ? vs.score * 20 : null;
    became = pairwise === "win" || (pairwise === "tie" && bt != null && total >= bt + CAT_TIE_GAIN);
    if (became) { floor = catFloorDrop(C.scores, vs); if (floor) became = false; } // v1.5.36: the per-category floor
    if (became) { veto = catMetricDrop(r.metrics && r.metrics.main, r.metrics && r.metrics.best); if (veto) became = false; }
  }
  Object.assign(r.cat, { scores: C.scores, notes: C.notes, total, stars, pairwise, picks, became, veto: veto || null, floor: floor || null, focus: catFocus(C.scores), trend: catTrend(C.scores, vs) }, C.style ? { style: C.style } : {});
  const f = catById(r.cat.focus);
  const summary = "Categories " + fmtTot(total) + "/100 (" + CAT_IDS.map(id => id + " " + C.scores[id]).join(", ") + "); focus: " + f.name.toLowerCase() + ". " + catPairText(r) + " " + (C.summary || "");
  const sd = C.style && typeof styDriftFix === "function" ? styDriftFix(k, C.style) : ""; // v1.5.117: a style drift is the first fix, and a wrong line when the reviewer did not write one
  const wrongOut = sd && !C.wrong.some(x => /style drift/i.test(x)) ? C.wrong.concat(["Style drift (" + styleName(k.style) + "): " + (C.style.reason || "below " + STY_DRIFT_UNDER + "/20 against the style's official picture")]).slice(0, 8) : C.wrong;
  return { done: true, score: stars, wrong: wrongOut, fixes: sd ? [sd].concat(C.fixes).slice(0, 12) : C.fixes, summary: summary.slice(0, 600) };
}
const fmtTot = t => (Math.round(t * 10) / 10).toString();
function catPairText(r) {
  const c = r.cat, vs = c.vs;
  if (!vs) return "First categories round: it is the best version.";
  const was = "round " + vs.n + (vs.total != null ? " (" + fmtTot(vs.total) + "/100)" : " (" + EvaniScore100.stars(vs.score) + ", classic)");
  const how = c.pairwise === "win" ? "closer than the best version (" + was + ") in both orders" : c.pairwise === "loss" ? "the best version (" + was + ") was judged closer" : c.pairwise === "disagree" ? "the two orders disagreed (a tie)" : "a tie with the best version (" + was + ")";
  return "Closer check: " + how + (c.floor ? "; held by the category floor (a drop of " + CAT_FLOOR + " or more in any category): " + c.floor : "") + (c.veto ? "; vetoed by the tab's measurements: " + c.veto : "") + ". " + (c.became ? "It is now the best version." : "The best version stays round " + vs.n + ".");
}

/* ---------- what the author is told (feedbackText, as2.js) ---------- */
function catFeedbackLines(k, r) {
  if (!r || !r.cat || r.cat.total == null) return "";
  const c = r.cat, f = catById(c.focus), out = ["SCORES BY CATEGORY (blind review; total " + fmtTot(c.total) + " of 100; goal " + goal100(goal(k)) + "/100):"];
  CATS.forEach(x => { const t = c.trend && c.trend[x.id]; out.push("- " + x.name + ": " + c.scores[x.id] + "/20" + (t == null ? "" : " (" + (t > 0 ? "+" : "") + t + " vs the best version)") + (c.notes && c.notes[x.id] ? ": " + c.notes[x.id] : "")); });
  if (typeof styFeedbackLines === "function") out.push.apply(out, styFeedbackLines(k, r)); // v1.5.117
  out.push("BLOCKER THIS ROUND: " + f.name + " (" + c.scores[f.id] + "/20, the weakest category)" + (c.notes && c.notes[f.id] ? ": " + c.notes[f.id] : "") + ". Fix this first; a round that drops any category by " + CAT_FLOOR + " or more against the best version never becomes the best.");
  const keep = c.trend ? CATS.filter(x => c.trend[x.id] != null && c.trend[x.id] >= 0 && x.id !== f.id).map(x => x.name.toLowerCase()) : [];
  if (keep.length) out.push("Don't break what holds: " + keep.join(", ") + " are at or above the best version.");
  out.push(catPairText(r));
  return out.join("\n");
}

/* ---------- the stop rule (as1.js stopRule) ---------- */
function catStops(k) {
  if (!catOn(k) || (typeof trialActive === "function" && trialActive(k))) return false;
  const flat = catFlat(k); if (flat < CAT_STOP) return false;
  const B = catBest(k, Infinity);
  k.st = "stopped"; k.final = "stopped"; k.phase = ""; k.stopKind = "plateau";
  k.stopWhy = "categories: no new best in " + flat + " rounds (best: round " + (B ? B.n + (B.total != null ? ", " + fmtTot(B.total) + "/100" : "") : "?") + ", kept)";
  k.stepNote = k.stopWhy;
  return true;
}

/* ---------- the tab measures the round and the best version before the closer check (pumpReviewer, as2.js) ---------- */
const CAT_PREP = {};
async function catPrep(k, q) {
  const r = k && k.rounds[q.round - 1];
  if (!r || !r.cat || !r.cat.vs || (r.metrics && r.metrics.best) || r.metricsErr || typeof pmMeasure !== "function") return true;
  const key = k.id + ":" + r.n;
  if (!CAT_PREP[key]) CAT_PREP[key] = (async () => {
    const R = refFor(k), obj = typeof refClass === "function" && refClass(k) === "object", reg = typeof subjectRegion === "function" ? subjectRegion(k) : null; // v1.5.34: the subject's judge region
    if (!R) throw new Error("no reference");
    return { main: r.metrics && r.metrics.main ? r.metrics.main : await pmMeasure(R.path, r.capture, obj, reg), best: await pmMeasure(R.path, r.cat.vs.capture, obj, reg) };
  })();
  const res = await Promise.race([CAT_PREP[key].then(m => ({ m }), e => ({ e })), new Promise(ok => setTimeout(() => ok({ e: new Error("measuring took over 25 s") }), 25000))]);
  delete CAT_PREP[key];
  const rr = (colById(k.id) || k).rounds[q.round - 1]; if (!rr) return true;
  if (res.m) rr.metrics = Object.assign({}, rr.metrics || {}, res.m); else rr.metricsErr = clip((res.e && res.e.message) || "unknown", 160);
  await save();
  return true;
}

/* ---------- the switch ---------- */
const CAT_CLASH = ["best3", "avg2"];
function scoringSet(k, v, by) {
  if (k && k.t === "Mechanic") return false; // v1.5.95: a mechanic has one scoring, the code review
  if (typeof colLocked === "function" && colLocked(k)) { k.stepNote = LOCK_REFUSED; return false; } // v1.5.34: a running or queued column keeps its scoring; stop it to change it
  if (v === "categories") {
    const bad = CAT_CLASH.filter(p => typeof partOn === "function" && partOn(k, p));
    if (bad.length) { k.stepNote = "Categories scoring needs a loop without best-of-3 or averaged passes (it has its own passes): pick standard or blocker first."; return false; }
    delete k.scoring; k.scoringAt = Date.now(); k.scoringBy = by || "Chris"; // v1.5.36: categories is the default, so the column carries no switch
  } else { k.scoring = "classic"; k.scoringAt = Date.now(); k.scoringBy = by || "Chris"; }
  return true;
}
function scoringOptions(k) { if (k && k.t === "Mechanic") return '<option value="code" selected>Scoring: code review (findings and checks)</option>'; /* v1.5.95 */ const v = catOn(k) ? "categories" : "classic"; return [["categories", "Scoring: categories (radar)"], ["classic", "Scoring: classic stars (legacy)"]].map(x => '<option value="' + x[0] + '"' + (x[0] === v ? " selected" : "") + ">" + x[1] + "</option>").join(""); }

/* ---------- scoring_check: the column's own reviewer scores two given pictures (categories, then both closer orders) ---------- */
const catIsCheck = k => !!(k && k.noise && k.noise.kind === "check");
async function scoringCheckAction(a) {
  const pics = Array.isArray(a.pictures) ? a.pictures.map(p => String(p || "").trim().slice(0, 300)).filter(Boolean) : [];
  if (pics.length !== 2) throw new Error("pictures: give exactly two project picture paths.");
  const k = await withState(() => {
    const kk = resolveCol(a);
    if (kk.st === "running" || kk.st === "queued") throw new Error("Column " + kk.id + " is running; a scoring check runs on a stopped column.");
    if (!refFor(kk)) throw new Error("Column " + kk.id + " has no reference picture.");
    if (kk.noise && !kk.noise.done) throw new Error("Column " + kk.id + " has a " + (catIsCheck(kk) ? "scoring" : "noise") + " check waiting.");
    kk.noise = { kind: "check", round: 0, times: CAT_CHECK_TIMES, got: [], pics: pics.map((p, i) => ({ label: String(i + 1), path: p })), note: String(a.note || "").slice(0, 200), at: Date.now(), by: String(a.by || "orchestrator").slice(0, 40) };
    return kk;
  }, true);
  await trialGoNote(k.id, "noise");
  const run = await resumeRunAction();
  return { ok: true, column: k.id, pictures: pics, requests: CAT_CHECK_TIMES, run: run.run, next: "The visible tab sends the column's own reviewer 4 requests (picture 1 and 2 in categories, then the closer check in both orders); read 'trial' (check) for the numbers." };
}
function catCheckRequest(k) {
  const N = k.noise, i = (N.got || []).length + 1, R = refFor(k), p1 = N.pics[0], p2 = N.pics[1];
  const head = "SCORING CHECK " + i + " of " + N.times + " (column " + k.id + ", " + k.n + " · " + styleName(k.style) + "): Chris's test of categories scoring. It changes nothing in the column. Judge only what you see now; don't reuse earlier scores.";
  const ref = "Reference: " + (R ? catPath(R.path) : "none recorded") + ".";
  if (i <= 2) {
    const P = i === 1 ? p1 : p2;
    return [head, ref, "Picture: " + catPath(P.path) + ".", "Score it against the reference in five categories. For each, first a short note, then a whole number 0-20 by these anchors:"].concat(catAnchorLines(),
      ["Post with submit_rescore { column: " + k.id + ", categories: [" + CAT_IDS.map(id => "{ id: \"" + id + "\", reason, score }").join(", ") + "], summary: one line, reviewer_model, reviewer_account }, then end your turn."]).join("\n");
  }
  const A = i === 3 ? p1 : p2, B = i === 3 ? p2 : p1;
  return [head, ref, "Which picture is closer to the reference overall? A: " + catPath(A.path) + ". B: " + catPath(B.path) + ".", "Judge the whole picture (shape, separate parts, texture, colour, light); the order means nothing. Answer tie only if you truly can't separate them.",
    "Post with submit_rescore { column: " + k.id + ", closer: \"A\" or \"B\" or \"tie\", why: one line, reviewer_model, reviewer_account }, then end your turn."].join("\n");
}
function catCheckAnswer(a) {
  const k = resolveCol(a), N = k.noise;
  if (!catIsCheck(k) || N.done) throw new Error("Column " + k.id + " has no scoring check waiting.");
  const i = (N.got || []).length + 1, who = { at: Date.now(), model: String(a.reviewer_model || "").slice(0, 60), account: String(a.reviewer_account || "").slice(0, 60) };
  let rec;
  if (i <= 2) { const c = catParse(a); rec = Object.assign({ kind: "cats", picture: N.pics[i - 1].label, /* not "pic": the board's save drops string fields named pic (boardSnap, as1.js) */ scores: c.scores, notes: c.notes, total: catTotal(c.scores), summary: String(a.summary || "").slice(0, 400) }, who); }
  else { const c = catCloser(a), A = i === 3 ? N.pics[0] : N.pics[1], B = i === 3 ? N.pics[1] : N.pics[0]; rec = Object.assign({ kind: "pair", order: i - 2, closer: c === "tie" ? "tie" : c.toUpperCase(), pick: c === "tie" ? "tie" : c === "a" ? A.label : B.label, why: String(a.why || a.summary || "").slice(0, 300) }, who); }
  N.got = (N.got || []).concat([rec]);
  if (N.got.length >= N.times) { N.done = true; N.endAt = Date.now(); }
  return { ok: true, column: k.id, check: true, got: N.got.length, of: N.times, next: N.done ? "Scoring check finished. End your turn." : "Recorded. End your turn; the tab sends the next one." };
}
function catCheckSummary(k) {
  if (!catIsCheck(k)) return null;
  const N = k.noise, cs = (N.got || []).filter(x => x.kind === "cats"), ps = (N.got || []).filter(x => x.kind === "pair");
  const pics = N.pics.map(p => { const c = cs.find(x => x.picture === p.label); return { label: p.label, path: p.path, total: c ? c.total : null, stars: c ? catStars(c.total) : null, scores: c ? c.scores : null, notes: c ? c.notes : null }; });
  let diff = null, most = null;
  if (pics[0].scores && pics[1].scores) { diff = {}; CAT_IDS.forEach(id => { diff[id] = pics[0].scores[id] - pics[1].scores[id]; }); most = CAT_IDS.slice().sort((x, y) => Math.abs(diff[y]) * catById(y).w - Math.abs(diff[x]) * catById(x).w)[0]; }
  const picks = ps.map(x => x.pick), closer = picks.length === 2 ? (picks[0] === picks[1] ? picks[0] : picks.includes("tie") ? (picks.find(x => x !== "tie")) + "/tie" : "disagree") : null;
  return { kind: "check", done: !!N.done, got: (N.got || []).length, of: N.times, note: N.note || null, pictures: pics, difference: diff, total_difference: pics[0].total != null && pics[1].total != null ? catR1(pics[0].total - pics[1].total) : null, separated_most_by: most, closer_picks: picks, closer, models: [...new Set((N.got || []).map(x => x.model).filter(Boolean))] };
}

/* ---------- what the column shows (v1.5.36: a radar chart per round, radar.js; click it for a larger view) ---------- */
const RADAR = () => (typeof window !== "undefined" && window.EvaniRadar) || null;
// The radar's data for a scored categories round: the round (dashed) against the best version it was compared with (solid), or alone when it
// became the best version (solid). The same shape goes into the Evani.commons package (commons.json score.categories).
function catRadarData(r) {
  const c = r && r.cat; if (!c || c.total == null || !c.scores) return null;
  const vs = c.vs, best = !c.became && vs && vs.scores ? { scores: vs.scores, label: "Best: round " + vs.n } : null;
  return { scores: c.scores, reasons: c.notes || {}, total: c.total, label: "Round " + r.n, best };
}
function catRadarBtn(k, r, where, size) {
  const R = RADAR(), d = catRadarData(r); if (!R || !d) return "";
  return '<button type="button" class="radarbtn" data-radar="' + k.id + ":" + r.n + '" aria-label="Round ' + r.n + " category chart, total " + esc(fmtTot(d.total)) + ' of 100. Open a larger view" title="Open a larger view">' + R.radarSVG(d, { id: "rd-c" + k.id + "-r" + r.n + "-" + where, size }) + "</button>";
}
// A round's overall number: its total out of 100, or a classic (legacy) half-star score shown x 20 and marked legacy.
function scoreHtml(r, sc) {
  if (r && r.cat && r.cat.total != null) return '<span class="sc100"><b>' + esc(fmtTot(r.cat.total)) + '</b><span class="small">/100</span></span>';
  if (sc == null || !isFinite(sc)) return "";
  // 1.5.161: every score reads N/100 (the owner, 2026-11-26: "score out of 100 should be standard,"); a code review's and
  // an older round's score, kept out of 5, are shown ×20 (score100.js). Display only.
  const n = EvaniScore100.num(EvaniScore100.fromStars(sc));
  if (r && r.code) return '<span class="sc100 code" title="Code review"><b>' + n + '</b><span class="small">/100</span> <span class="lgtag">code review</span></span>'; // v1.5.95: a mechanic's round
  return '<span class="sc100 legacy" title="Scored before category scoring"><b>' + n + '</b><span class="small">/100</span> <span class="lgtag">older score</span></span>';
}
// A Reviews-sent-back item's round, when the column still holds that round with the same score (else the item shows as legacy stars x 20).
function feedRound(f) { const k = typeof colById === "function" ? colById(f.col) : null, r = k && k.rounds ? k.rounds[f.round - 1] : null; return r && r.score === f.score ? r : null; }
const catLastScored = k => (k.rounds || []).filter(r => r && r.score != null).pop() || null;
// A round's overall number as plain text (finals, steps): "84/100", or "60/100 (older score)" for a classic round (1.5.161: no stars).
function scoreText(r, sc) { if (r && r.cat && r.cat.total != null) return fmtTot(r.cat.total) + "/100"; if (sc == null && r) sc = r.score; if (r && r.code && sc != null && isFinite(sc)) return EvaniScore100.stars(sc) + " (code review)"; /* v1.5.95; 1.5.161: out of 100 */ return sc == null || !isFinite(sc) ? "" : EvaniScore100.stars(sc) + " (older score)"; }
// The column's best so far as text: the best version's total (categories), else the highest classic score x 20 (legacy).
function bestText(k) {
  const B = catBest(k, Infinity); if (B && B.total != null) return fmtTot(B.total) + "/100";
  const rs = (k.rounds || []).filter(r => r && r.score != null); if (!rs.length) return "";
  return scoreText(rs.reduce((a, b) => (b.score >= a.score ? b : a)));
}
// The score block beside a Reference | Ours pair: the round's radar (categories) or its legacy score.
function scoreBlock(k, r, sc, where) { const b = k && r ? catRadarBtn(k, r, where || "pair") : ""; return b ? '<div class="rvscore rvradar">' + b + scoreHtml(r, sc) + "</div>" : '<div class="rvscore">' + scoreHtml(r, sc) + "</div>"; }
function catRoundHtml(k, r) {
  if (r && r.code && typeof mechRoundHtml === "function") return mechRoundHtml(k, r); // v1.5.95: a mechanic's round shows its code review (findings by file and line, the checks)
  if (!r || !r.cat) return "";
  const c = r.cat, R = RADAR();
  if (c.total == null) { const p = (r.passes || []).length; return '<div class="note catwait small">Categories scoring: ' + (p ? "pass " + p + " of " + catPassesOf(r) + " in" : "waiting for the reviewer") + "</div>"; }
  let h = '<div class="cats" data-cat-round="' + r.n + '"><div class="wk">Categories · <b>' + esc(fmtTot(c.total)) + "</b>/100 · " + (c.became ? "<b>best version</b>" : "best stays round " + (c.vs ? c.vs.n : "?")) + (typeof styBadge === "function" && styBadge(r) ? " · " + styBadge(r) : "") + "</div>";
  h += '<div class="catgrid">' + catRadarBtn(k, r, "card") + (R ? R.radarBarsHTML(catRadarData(r), { delta: c.trend || null, focus: c.focus }) : "") + "</div>";
  h += '<div class="small">' + esc(catPairText(r)) + "</div></div>";
  return h;
}
/* The larger view: an overlay with the big chart, the numbers, the bar list and each category's reason. Esc, the Close button or a click
   outside closes it; focus goes back to the chart that opened it. */
let RADAR_OPENER = "";
function radarOpen(colId, n) {
  const k = colById(colId), r = k && k.rounds[n - 1], d = r && catRadarData(r), R = RADAR(); if (!d || !R) return false;
  radarClose(true);
  const c = r.cat, o = document.createElement("div"), lg = d.best ? '<div class="rdlegend"><span><svg width="28" height="8" aria-hidden="true"><line x1="1" y1="4" x2="27" y2="4" style="stroke:var(--radar-best,#b893ff);stroke-width:2.4"/></svg> ' + esc(d.best.label) + '</span><span><svg width="28" height="8" aria-hidden="true"><line x1="1" y1="4" x2="27" y2="4" style="stroke:var(--radar-cur,#339cff);stroke-width:2.4;stroke-dasharray:6 4"/></svg> This round (' + n + ")</span></div>" : "";
  const why = CATS.map(x => '<div class="rdwhy" data-axis="' + x.id + '"><b>' + esc(x.name) + " · " + c.scores[x.id] + "/20</b>" + (c.focus === x.id ? ' <span class="pill">blocker</span>' : "") + "<div>" + esc((c.notes && c.notes[x.id]) || "(no reason given)") + "</div></div>").join("");
  o.id = "radarOverlay"; o.className = "rdov";
  o.innerHTML = '<div class="rdbox" role="dialog" aria-modal="true" aria-labelledby="rdTitle"><div class="rdhead"><b id="rdTitle">' + esc(k.n + " · " + (typeof styleName === "function" ? styleName(k.style) : k.style) + " · round " + n) + '</b><span class="rdtot"><b>' + esc(fmtTot(c.total)) + "</b>/100 · goal " + goal100(goal(k)) + "/100" + (c.became ? " · best version" : "") + (typeof styBadge === "function" && styBadge(r) ? " · " + styBadge(r) : "") + '</span><button type="button" class="x" data-radar-close aria-label="Close the larger view">✕ Close</button></div>' +
    '<div class="rdbody"><div class="rdchart">' + R.radarSVG(d, { big: true, id: "rd-big" }) + lg + '</div><div class="rdside">' + R.radarBarsHTML(d, { big: true, delta: c.trend || null, focus: c.focus }) + '<div class="rdreasons">' + why + '</div><div class="small">' + esc(catPairText(r)) + "</div></div></div></div>";
  document.body.appendChild(o);
  RADAR_OPENER = colId + ":" + n;
  const cl = o.querySelector("[data-radar-close]"); if (cl) cl.focus();
  return true;
}
function radarClose(quiet) {
  const o = document.getElementById("radarOverlay"); if (!o) return;
  o.remove();
  if (!quiet && RADAR_OPENER) { const b = document.querySelector('[data-radar="' + RADAR_OPENER + '"]'); if (b) b.focus(); }
  RADAR_OPENER = "";
}
if (typeof document !== "undefined") {
  document.addEventListener("click", e => {
    const t = e.target; if (!t || typeof t.closest !== "function") return;
    const b = t.closest("[data-radar]");
    if (b) { e.preventDefault(); e.stopPropagation(); const p = String(b.getAttribute("data-radar")).split(":").map(Number); radarOpen(p[0], p[1]); return; }
    if (document.getElementById("radarOverlay") && (t.closest("[data-radar-close]") || t.id === "radarOverlay")) { e.preventDefault(); radarClose(); }
  }, true);
  document.addEventListener("keydown", e => {
    const o = document.getElementById("radarOverlay"); if (!o) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); radarClose(); }
    else if (e.key === "Tab") { e.preventDefault(); const cl = o.querySelector("[data-radar-close]"); if (cl) cl.focus(); } // the only control in the view keeps the focus
  }, true);
}
function catColHtml(k) {
  let h = "";
  if (catOn(k)) { const B = catBest(k, Infinity), fl = catFlat(k); h += '<div class="step act catst">▦ <span><b>Scoring: categories</b>' + (k.loop && k.loop.score === "categories" && !k.loop.done ? " (trial arm)" : "") + (B ? " · best round " + B.n + (B.total != null ? " (" + esc(fmtTot(B.total)) + "/100)" : "") : "") + (fl ? " · " + fl + " round" + (fl > 1 ? "s" : "") + " without a new best (stops at " + CAT_STOP + ")" : "") + "</span></div>"; }
  const s = catCheckSummary(k);
  if (s) h += '<div class="step ' + (s.done ? "ok" : "act") + ' catchk">▦ <span><b>Scoring check</b> ' + s.got + " of " + s.of + (s.pictures.every(p => p.total != null) ? ": picture 1 " + fmtTot(s.pictures[0].total) + ", picture 2 " + fmtTot(s.pictures[1].total) + (s.separated_most_by ? " (most on " + esc(catById(s.separated_most_by).name.toLowerCase()) + ")" : "") : "") + (s.closer ? " · closer: " + esc(s.closer) : "") + "</span></div>";
  return h;
}
/* ---------- the reads ---------- */
function catRoundRead(r) {
  if (!r || !r.cat) return null;
  const c = r.cat;
  return { total: c.total == null ? null : c.total, stars: c.stars == null ? null : c.stars, scores: c.scores || null, notes: c.notes || null, focus: c.focus || null, trend: c.trend || null, vs_round: c.vs ? c.vs.n : null, pairwise: c.pairwise || null, picks: c.picks || null, became_best: c.became == null ? null : !!c.became, veto: c.veto || null, floor: c.floor || null, style_fidelity: typeof styRead === "function" ? styRead(r) : null };
}
