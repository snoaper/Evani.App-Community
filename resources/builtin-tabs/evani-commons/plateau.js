"use strict";
/* Evani.commons v1.5.27: plateau-escape loop strategies, switched per column; today's loop ("standard") stays the default for every column.
   Chris, 2026-11-08: many columns stop with "plateau: no gain in 4 rounds" at 3.0-3.5 of a 4.5 goal. He chose to test all five researched
   parts (.vibedeck/research/2026-11-08-breaking-author-loop-plateaus-asset-studio.md; ideas only, no code ported):
     best3    sample more, keep the best: 3 distinct variants per round from the best version, the reviewer picks (arXiv 2607.28576, 2604.05839)
     avg2     reviewer noise control: every picture scored in 2 separate passes, averaged; earlier scores withheld (arXiv 2604.11581)
     blocker  structured critique: ONE biggest blocker first, reference feature vs render feature and the number that shows it fixed (arXiv 2504.01931)
     metrics  numeric checks every round: the tab measures each capture against the reference (metrics.js), close-up crops (arXiv 2606.01057)
     planner  a new plan after 2 rounds without a 0.25 gain, built from the best version; a worse round is never built on (ReLook 2510.11498)
   Presets: combined (all five), lean (all but best3, the costly part), best3 (best3 + avg2), blocker (blocker + metrics).
   A trial (the loop_trial action) runs a column for at most TRIAL_MAX rounds of one strategy through its own author and reviewer, then stops it
   ("trial finished"), one trial column at a time so queued sends and other columns keep their places. Trial rounds are never auto-sent
   (autosend.js trustedBest) and their authors are told not to fold; Chris decides what is kept. noise_check re-scores one finished round
   with the column's own reviewer (submit_rescore), changing nothing in the column. */
const STRATS = {
  standard: { label: "Standard (today's loop)", parts: {} },
  combined: { label: "Combined: best-of-3, averaged review, one blocker, measured, new plan", parts: { best3: 1, avg2: 1, blocker: 1, metrics: 1, planner: 1 } },
  lean: { label: "Lean: averaged review, one blocker, measured, new plan (no best-of-3)", parts: { avg2: 1, blocker: 1, metrics: 1, planner: 1 } },
  best3: { label: "Best-of-3 with averaged review", parts: { best3: 1, avg2: 1 } },
  blocker: { label: "One blocker with measured numbers", parts: { blocker: 1, metrics: 1 } }
};
const TRIAL_MAX = 5, TRIAL_GAIN = 0.25, TRIAL_PLAN_AT = 2, VARIANT_LABELS = ["A", "B", "C"], NOISE_MAX = 5, PREP_WAIT = 25000;
const stratOf = k => (k && k.t !== "Mechanic" /* v1.5.95: a mechanic always runs the standard loop (its variants compare pictures) */ && k.loop && STRATS[k.loop.s] ? k.loop.s : "standard");
const stratLabel = s => (STRATS[s] || STRATS.standard).label;
// v1.5.29: the "categories" trial arm runs today's standard loop, scored in categories (categories.js), so the two changes stay apart.
const ARM_CATS = "Categories arm: today's loop, scored in five categories with a closer check";
const loopLabel = L => (L && L.arm === "categories" ? ARM_CATS : stratLabel(L && L.s));
const partOn = (k, p) => !!STRATS[stratOf(k)].parts[p];
const trialOn = k => stratOf(k) !== "standard"; // a strategy other than today's loop is switched on
const trialActive = k => !!(k && k.loop && +k.loop.max > 0 && !k.loop.done); // a capped trial (any strategy, also extra standard rounds) is running
const passesFor = k => (partOn(k, "avg2") ? 2 : 1);
const scoredAfter = (k, n) => (k.rounds || []).filter(r => r && r.score != null && !r.self && r.n > n);
const trialRounds = k => (k.loop ? scoredAfter(k, +k.loop.from || 0) : []);
// The best version so far: the highest independent score (averaged where it was), the latest on a tie.
function bestVersion(k) {
  if (typeof catBest === "function" && (k.rounds || []).some(r => r && r.cat && r.cat.became)) { const C = catBest(k, Infinity), cr = C && k.rounds[C.n - 1]; if (cr) return { n: C.n, score: cr.score, win: "", commit: cr.commit || "", capture: cr.capture || "", metrics: cr.metrics ? cr.metrics.main || null : null }; } // v1.5.29: the closer check decides (categories.js)
  let b = null;
  (k.rounds || []).forEach(r => { if (r && r.score != null && !r.self && (!b || r.score >= b.score)) b = r; });
  if (!b) return null;
  const v = b.win && Array.isArray(b.variants) ? b.variants.find(x => x.label === b.win) : null;
  return { n: b.n, score: b.score, win: b.win || "", commit: (v && v.commit) || b.commit || "", capture: (v && v.capture) || b.capture || "", metrics: b.metrics ? b.metrics[b.win || "main"] || null : null };
}
// Rounds since the best score last rose by TRIAL_GAIN or more (the trial's plateau; the start of the trial counts as a rise).
function trialFlat(k) {
  if (!k.loop) return 0;
  const from = +k.loop.from || 0;
  let best = Math.max(-1, ...(k.rounds || []).filter(r => r && r.score != null && !r.self && r.n <= from).map(r => r.score)), flat = 0;
  scoredAfter(k, from).forEach(r => { if (best < 0 || r.score >= best + TRIAL_GAIN) { best = r.score; flat = 0; } else { flat++; if (r.score > best) best = r.score; } });
  return flat;
}
const fmt2 = v => (Math.round(v * 100) / 100).toFixed(2).replace(/0$/, "");

/* ---------- what the author is told (robustWrap, robust.js: every launch and message but nudges) ---------- */
function trialAuthorLines(k) {
  if (!trialOn(k) && !trialActive(k)) return [];
  const s = stratOf(k), B = bestVersion(k), n = cur(k) ? cur(k).n : 1, i = trialRounds(k).length + 1, max = +(k.loop && k.loop.max) || 0;
  const out = ["LOOP STRATEGY for this column: " + (k.loop && k.loop.arm ? loopLabel(k.loop) : stratLabel(s)) + (max ? " (a trial for Chris's plateau test: round " + Math.min(i, max) + " of " + max + ")" : "") + "."];
  if (B) out.push("- Best version so far: round " + B.n + (B.win ? " variant " + B.win : "") + ", score " + fmt2(B.score) + (B.commit ? ", commit " + B.commit : "") + (B.capture ? ", capture " + B.capture : "") + ". Build round " + n + " from THAT version (check out its commit or branch), never from a worse round.");
  if (partOn(k, "best3")) out.push(
    "- Make 3 distinct variants (A, B, C) from the best version, each a DIFFERENT way to fix the blocker (another method, not the same idea three times). Commit each (one commit per variant) and capture each exactly like the reference: " + absPath(".evani/shots/asset-studio/col" + k.id + "/round" + n + "-a.png") + ", -b.png, -c.png.",
    "- Post all three in ONE submit_round: variants: [{ label: \"A\", capture_path, steps: [...], commit, close_path }, { label: \"B\", ... }, { label: \"C\", ... }]; capture_path and steps are variant A's. The reviewer scores each; the best becomes the next best version.");
  else if (trialOn(k)) out.push("- Post the round with commit: <its commit> in submit_round, so the tab can point the next round back at it if it scores best.");
  if (partOn(k, "blocker")) out.push("- Fix ONLY the blocker (the review's first line, \"Blocker: ...\", and the number that shows it fixed). Leave everything else as in the best version. If the blocker's number gets worse, roll back to the best version and try another way before you post.");
  if (partOn(k, "metrics")) out.push("- The tab measures every capture against the reference and puts the numbers in each review (colour histogram distance, luminance mean/SD, fine detail, edge density and overlap, horizon height, silhouette overlap for objects). Also capture a close-up crop of the blocker's area (round" + n + "-close.png, or -a-close.png per variant) and give it as close_path.");
  const flat = trialFlat(k);
  if (partOn(k, "planner") && flat >= TRIAL_PLAN_AT) out.push(
    "- NEW PLAN: the best score hasn't risen by " + TRIAL_GAIN + " for " + flat + " rounds. Before any code, write 3 different approaches to the blocker (for example change the noise basis, get the silhouette first, move the camera stand point, rebuild the weakest module), one reason each. " + (partOn(k, "best3") ? "Make variant A, B and C one approach each." : "Build the most promising one, from the best version.") + " Make the round's first steps line \"Plan: 1) ... 2) ... 3) ...; built: ...\".");
  if (B && B.metrics && partOn(k, "metrics")) out.push("- Measured, best version vs reference: " + pmText(B.metrics) + ".");
  out.push("- During this trial don't fold into the library (this overrides the fold rule in your brief) and never pack or send anything to Evani.commons: Chris decides after the test.", "");
  return out;
}
/* ---------- what the reviewer is told ---------- */
function trialReviewerLines(k) {
  if (!trialOn(k) && !trialActive(k)) return [];
  const out = ["LOOP STRATEGY for this column: " + stratLabel(stratOf(k)) + (trialActive(k) ? " (a trial for Chris's plateau test)" : "") + ". The review request says what to post."];
  if (partOn(k, "blocker")) out.push("- The first line of wrong is always the single biggest blocker: \"Blocker: <what> | Reference: <that feature in the reference> | Render: <that feature in the capture> | Fixed when: <a measure and the number that shows it fixed>\". Rank the other lines by size.");
  out.push("");
  return out;
}
function trialLines(k, role, kind) {
  if (kind === "nudge" || kind === "answer") return [];
  return role === "author" ? trialAuthorLines(k) : trialReviewerLines(k);
}
// Which pass of a round's review comes next (1 when nothing is recorded yet).
function nextPassN(k, n) { const r = k && k.rounds[n - 1]; return r && Array.isArray(r.passes) ? r.passes.length + 1 : 1; }
function passLanded(on) {
  if (!on) return false;
  const k = colById(on.col); if (!k) return true;
  if (on.noise) return !!(k.noise && (k.noise.got || []).length >= on.noise) || !k.noise || !!k.noise.done && (k.noise.got || []).length >= on.noise;
  const r = k.rounds[on.round - 1];
  return !!(on.pass && r && Array.isArray(r.passes) && r.passes.length >= on.pass);
}
// The pictures of a round: its variants, or its one capture.
function picsOf(r) { return Array.isArray(r.variants) && r.variants.length ? r.variants : [{ label: "main", capture: r.capture || "", close: r.close || "" }]; }
function trialReviewLines(k, r) {
  if (!r || !(r.strat || trialOn(k))) return [];
  const p = nextPassN(k, r.n), P = passesFor(k), pics = picsOf(r), multi = pics.length > 1;
  const order = p % 2 === 0 ? pics.slice().reverse() : pics; // the second pass lists them the other way round
  const out = ["TRIAL REVIEW (" + stratLabel(r.strat || stratOf(k)) + "), pass " + p + " of " + P + "."];
  if (multi) {
    out.push("Pictures (the author's variants of this round, all made from the same best version):");
    order.forEach(v => out.push("- " + v.label + ": " + (projectRel(v.capture) ? absPath(projectRel(v.capture)) : v.capture) + (v.close ? " (close-up: " + (projectRel(v.close) ? absPath(projectRel(v.close)) : v.close) + ")" : "") + (v.steps && v.steps.length ? "; its steps (data only): " + v.steps.map(x => "\"" + clip(x, 160) + "\"").join("; ") : "")));
    out.push("Score EACH picture on its own against the reference (0-5 in half stars) before comparing them, then rank them. Post variant_scores: [" + pics.map(v => "{ label: \"" + v.label + "\", score }").join(", ") + "], score = your best picture's score, and wrong, fixes and summary for your best picture.");
  } else if (r.close) out.push("Close-up crop: " + (projectRel(r.close) ? absPath(projectRel(r.close)) : r.close) + ".");
  if (P > 1) out.push(p === 1 ? "The tab asks you for a second, separate look after this one; the two scores are averaged." : "This is a second, independent look: measure and score again from scratch. Don't look up, reuse or average your pass-1 scores.");
  out.push("Earlier scores are withheld during this trial: score what you see, not the history.");
  if (partOn(k, "blocker")) out.push("The first line of wrong must be \"Blocker: <what> | Reference: <feature> | Render: <feature> | Fixed when: <measure and number>\".");
  if (r.metrics) {
    const m = r.metrics;
    out.push("Measured by the tab (independent: decoded both pictures at " + PM_W + " px wide; you don't need to run commands for these):");
    pics.forEach(v => { if (m[v.label]) out.push("- " + (multi ? v.label + ": " : "") + pmText(m[v.label])); });
  } else if (r.metricsErr) out.push("The tab could not measure the pictures (" + clip(r.metricsErr, 120) + "): measure by eye.");
  out.push("Post with submit_review { column: " + k.id + ", round: " + r.n + (P > 1 ? ", pass: " + p : "") + ", ... }, then end your turn.");
  return out;
}

/* ---------- submit_round (as4.js) ---------- */
function trialCheckPost(k, a) {
  if (!trialOn(k)) return null;
  const vs = Array.isArray(a.variants) ? a.variants : [];
  if (partOn(k, "best3") && vs.length < 2) throw new Error("Column " + k.id + " runs " + stratLabel(stratOf(k)) + ": post 2 or 3 variants in one submit_round (variants: [{ label: \"A\", capture_path, steps, commit }, ...]).");
  const seen = new Set();
  return vs.slice(0, 3).map((v, i) => {
    const label = String((v && v.label) || VARIANT_LABELS[i]).trim().toUpperCase().slice(0, 1);
    if (!VARIANT_LABELS.includes(label) || seen.has(label)) throw new Error("variant labels must be A, B and C, each once");
    seen.add(label);
    const cap = String((v && v.capture_path) || "").slice(0, 300); if (!cap) throw new Error("variant " + label + " needs its capture_path");
    return { label, capture: cap, steps: Array.isArray(v.steps) ? v.steps.slice(0, 8).map(x => String(x).trim().slice(0, 200)).filter(Boolean) : [], commit: String((v && v.commit) || "").slice(0, 40), close: String((v && v.close_path) || "").slice(0, 300) };
  });
}
function trialPost(k, r, a, vs) {
  if (!trialOn(k) && !trialActive(k)) return;
  r.strat = stratOf(k);
  if (vs && vs.length) { r.variants = vs; if (!r.capture) r.capture = vs[0].capture; }
  if (a.commit) r.commit = String(a.commit).slice(0, 40);
  if (a.close_path) r.close = String(a.close_path).slice(0, 300);
  r.passes = []; delete r.metrics; delete r.metricsErr;
  r.cost = { authorMin: r.openedAt ? Math.round((Date.now() - r.openedAt) / 6000) / 10 : null, variants: vs && vs.length ? vs.length : 1 };
}

/* ---------- submit_review (as4.js): a pass is recorded; the last pass averages and picks the winner ---------- */
function trialReview(k, r, a) {
  if (!r.strat && !trialOn(k)) return null;
  const P = passesFor(k), pics = picsOf(r), multi = pics.length > 1, p = (r.passes || []).length + 1;
  if (a.pass != null && +a.pass !== p) throw new Error("Column " + k.id + " round " + r.n + " expects review pass " + p + " of " + P + ".");
  let scores = {};
  if (multi) {
    const vs = Array.isArray(a.variant_scores) ? a.variant_scores : [];
    vs.forEach(x => { const l = String((x && x.label) || "").trim().toUpperCase().slice(0, 1), s = Number(x && x.score); if (pics.some(v => v.label === l) && s >= 0 && s <= 5) scores[l] = Math.round(s * 2) / 2; });
    const miss = pics.filter(v => scores[v.label] == null).map(v => v.label);
    if (miss.length) throw new Error("variant_scores needs a 0-5 score for every picture (missing: " + miss.join(", ") + ").");
  } else scores = { main: Math.round(Number(a.score) * 2) / 2 };
  const wrong = Array.isArray(a.wrong) ? a.wrong.map(String) : [];
  if (partOn(k, "blocker") && !/^\s*blocker\s*[:\-–]/i.test(wrong[0] || "")) throw new Error("This column runs " + stratLabel(stratOf(k)) + ": the first line of wrong must start \"Blocker:\" (what | Reference: ... | Render: ... | Fixed when: <measure and number>).");
  const top = Object.keys(scores).sort((x, y) => scores[y] - scores[x])[0];
  if (!Array.isArray(r.passes)) r.passes = [];
  r.passes.push({ at: Date.now(), model: String(a.reviewer_model || "").slice(0, 60), account: String(a.reviewer_account || "").slice(0, 60), scores, top, wrong: wrong.slice(0, 8).map(x => x.slice(0, 300)), fixes: Array.isArray(a.fixes) ? a.fixes.slice(0, 12).map(x => String(x).slice(0, 200)) : [], summary: String(a.summary || "").slice(0, 600) });
  if (r.passes.length < P) return { done: false, pass: p, of: P };
  const avg = {}; Object.keys(scores).forEach(l => { const v = r.passes.map(x => x.scores[l]).filter(x => x != null); avg[l] = Math.round(v.reduce((s, x) => s + x, 0) / v.length * 20) / 20; });
  const win = Object.keys(avg).sort((x, y) => avg[y] - avg[x] || (x < y ? -1 : 1))[0];
  const from = r.passes.slice().reverse().find(x => x.top === win) || r.passes[r.passes.length - 1];
  r.avg = avg; r.win = multi ? win : "";
  if (multi) { const v = pics.find(x => x.label === win); if (v) { r.capture = v.capture; if (v.commit) r.commit = v.commit; } }
  if (r.cost) { r.cost.reviewMin = r.postedAt ? Math.round((Date.now() - r.postedAt) / 6000) / 10 : null; r.cost.reviewPasses = r.passes.length; r.cost.pictureScores = r.passes.length * pics.length; }
  return { done: true, score: avg[win], wrong: from.wrong.length ? from.wrong : wrong, fixes: from.fixes, summary: (multi ? "Variant " + win + " won (" + Object.keys(avg).map(l => l + " " + fmt2(avg[l])).join(", ") + "). " : P > 1 ? "Averaged over " + P + " passes (" + r.passes.map(x => x.scores.main).join(", ") + "). " : "") + (from.summary || "") };
}
// After acceptReview: a goal or max stop ends the trial too.
function trialAfter(k) { if (k.loop && +k.loop.max > 0 && !k.loop.done && k.final) { k.loop.done = true; k.loop.endAt = Date.now(); k.loop.endWhy = k.stopWhy || k.final; } }
// stopRule's trial step (as1.js): the trial's last round stops the column, every round kept.
function trialStops(k) {
  if (!trialActive(k)) return false;
  const tr = trialRounds(k); if (tr.length < +k.loop.max) return false;
  const B = bestVersion(k);
  k.loop.done = true; k.loop.endAt = Date.now();
  k.st = "stopped"; k.final = "stopped"; k.phase = ""; k.stopKind = "trial";
  k.stopWhy = "trial finished: " + tr.length + " rounds of " + loopLabel(k.loop) + (B ? " (best " + fmt2(B.score) + " in round " + B.n + (B.win ? " variant " + B.win : "") + ", kept)" : "");
  k.loop.endWhy = k.stopWhy; k.stepNote = k.stopWhy;
  return true;
}

/* ---------- the visible copy measures a round's pictures before its review request goes ---------- */
const PREP = {};
async function trialPrep(k, q) {
  const r = k && k.rounds[q.round - 1];
  if (!r || !(r.strat || trialOn(k)) || !partOn(k, "metrics") || r.metrics || r.metricsErr) return true;
  const key = k.id + ":" + r.n;
  if (!PREP[key]) PREP[key] = (async () => {
    const R = refFor(k), obj = typeof refClass === "function" && refClass(k) === "object", m = {};
    if (!R) throw new Error("no reference");
    const reg = typeof subjectRegion === "function" ? subjectRegion(k) : null; // v1.5.34: the subject's judge region (refclass.js)
    for (const v of picsOf(r)) if (v.capture) m[v.label] = await pmMeasure(R.path, v.capture, obj, reg);
    return m;
  })();
  const res = await Promise.race([PREP[key].then(m => ({ m }), e => ({ e })), new Promise(ok => setTimeout(() => ok({ e: new Error("measuring took over " + PREP_WAIT / 1000 + " s") }), PREP_WAIT))]);
  delete PREP[key];
  const rr = (colById(k.id) || k).rounds[q.round - 1]; if (!rr) return true;
  if (res.m) rr.metrics = res.m; else rr.metricsErr = clip((res.e && res.e.message) || "unknown", 160);
  await save();
  return true;
}

/* ---------- noise check: the column's own reviewer re-scores one finished round ---------- */
function noiseDue(k) { const N = k.noise; return !!(N && !N.done && (N.got || []).length < N.times && !(k.st === "running" || k.st === "queued")); }
function noiseRequest(k) {
  if (k.noise && k.noise.kind === "check" && typeof catCheckRequest === "function") return catCheckRequest(k); // v1.5.29: a scoring check (categories.js)
  const N = k.noise, r = k.rounds[N.round - 1], R = refFor(k), i = (N.got || []).length + 1;
  return ["NOISE CHECK " + i + " of " + N.times + " (column " + k.id + ", " + k.n + " · " + styleName(k.style) + "): Chris's plateau test measures how much a score varies when the same picture is scored again.",
    "Score round " + N.round + "'s capture against the reference again, from scratch, as if you had never seen it: don't look up, reuse or average your earlier score or numbers for this round; open both pictures and judge them now.",
    "Reference: " + (R ? (projectRel(R.path) ? absPath(projectRel(R.path)) : R.path) : "none recorded") + ".",
    "Capture: " + (r && r.capture ? (projectRel(r.capture) ? absPath(projectRel(r.capture)) : r.capture) : "(none)") + ".",
    "Post with submit_rescore { column: " + k.id + ", round: " + N.round + ", score (0-5 in half stars), summary: one line, reviewer_model, reviewer_account }, then end your turn. This changes nothing in the column: never call submit_review for it."].join("\n");
}
// pumpReviewer's extra step (as2.js) for a column with nothing to review: a noise-check request, through the column's own reviewer.
async function pumpNoise(k, R, key) {
  if (!noiseDue(k)) return false;
  if (!slotFree(undefined, k)) { if (!R.slot) { R.slot = true; R.note = slotNote(); await saveLoop(); paintRev(); paint(k); } return false; } // v1.5.32: marked waiting, so the clock hands it the next free place
  R.slot = false;
  inflight.add(key);
  try {
    const text = noiseRequest(k), i = (k.noise.got || []).length + 1;
    if (!(R.id && liveSt(R.state))) {
      let list = null; try { list = await listAgents(); } catch (e) { list = null; }
      const ex = list && oldestFirst(list.filter(a => isReviewerOf(a, k) && holds(a)))[0];
      if (ex) Object.assign(R, { id: ex.agentId, key: itemKey(k), state: ex.state || "done", handled: ex.turns || 0, sentAt: ex.turns || 0, starting: null });
    }
    if (R.id && liveSt(R.state)) { const woke = await agentSend(R.id, text); if (typeof healWoken === "function") healWoken(R, woke); R.state = "working"; }
    else {
      const guide = await guideLines("reviewer");
      const r = await startOnce("reviewer", k, Object.assign({ title: reviewerTitle(k), brief: reviewerBrief(k, guide) + "\n\n" + text, topic: colTopic(k), role: "reviewer" }, reviewerSpec(k)), R.contFrom);
      R.id = r.agentId; R.key = itemKey(k); R.state = r.state || "starting"; R.handled = 0; R.starting = null; R.startAt = Date.now(); R.seenStartAt = 0;
      R.spec = typeof amSpecKey === "function" ? amSpecKey(reviewerSpec(k)) : ""; // v1.5.88: the helper type it started on (trustsend.js)
    }
    const chk = k.noise.kind === "check"; // v1.5.29: a scoring check (categories.js) goes the same way
    R.on = { col: k.id, round: k.noise.round, noise: i }; R.sentAt = R.handled; R.nudged = null; R.note = (chk ? "Scoring check " : "Noise check ") + i + " of " + k.noise.times + (chk ? "" : " (round " + k.noise.round + ")");
    alog(k.id, "reviewer", chk ? "Scoring check " + i + " of " + k.noise.times + " went to the column's reviewer." : "Noise check " + i + " of " + k.noise.times + ": round " + k.noise.round + " went to the column's reviewer to be scored again.");
  } catch (e) { R.note = "Noise check not sent: " + clip((e && e.message) || e, 120); }
  finally { inflight.delete(key); }
  await saveLoop(); paintRev(); paint(k);
  return true;
}
function rescoreAction(a) {
  const k = resolveCol(a), N = k.noise;
  if (!N || N.done) throw new Error("Column " + k.id + " has no noise check waiting.");
  if (+a.round !== N.round) throw new Error("The noise check of column " + k.id + " is for round " + N.round + ".");
  const s = Number(a.score); if (!(s >= 0 && s <= 5)) throw new Error("score must be 0 to 5");
  N.got = (N.got || []).concat([{ score: Math.round(s * 2) / 2, at: Date.now(), model: String(a.reviewer_model || "").slice(0, 60), account: String(a.reviewer_account || "").slice(0, 60), summary: String(a.summary || "").slice(0, 400) }]);
  if (N.got.length >= N.times) { N.done = true; N.endAt = Date.now(); }
  return { ok: true, column: k.id, round: N.round, got: N.got.length, of: N.times, next: N.done ? "Noise check finished. End your turn." : "Recorded. End your turn; the tab sends the next one." };
}
const spreadOf = xs => (xs.length ? Math.max(...xs) - Math.min(...xs) : 0);
function noiseSummary(k) {
  const N = k.noise; if (!N || N.kind === "check") return null; // v1.5.29: a scoring check has its own summary (catCheckSummary)
  const r = k.rounds[N.round - 1], xs = (N.got || []).map(x => x.score), orig = r && r.score != null ? r.score : null, all = orig != null ? [orig].concat(xs) : xs;
  const mean = all.length ? all.reduce((s, x) => s + x, 0) / all.length : null, sd = all.length ? Math.sqrt(all.reduce((s, x) => s + (x - mean) * (x - mean), 0) / all.length) : null;
  return { round: N.round, original: orig, rescores: xs, times: N.times, done: !!N.done, spread: spreadOf(all), mean: mean == null ? null : Math.round(mean * 100) / 100, sd: sd == null ? null : Math.round(sd * 100) / 100, noisy: spreadOf(all) > 0.5, models: [...new Set((N.got || []).map(x => x.model).filter(Boolean))] };
}

/* ---------- v1.5.32: trial work goes first (Chris, 2026-11-08: "Yes, let the tests go first") ----------
   While a column runs a trial started by loop_trial (a capped k.loop, column running or queued) or a noise or scoring check (noise_check,
   scoring_check: k.noise not done), its work takes the next free helper place before any other column's: its review or check is first in
   reviewOrder, and other columns' starts, wakes and reviews leave a place for each piece of trial work that can go now (trialHeld in as2.js).
   Packers keep their own reserved place (autosend.js, unchanged); nothing running is stopped or interrupted; "At once" is unchanged. When the
   trial or check ends or is cancelled (k.loop.done, the column stopped, k.noise done or gone), the column is ordinary again: normal order
   returns by itself. */
const trialPrio = k => !!(k && loopCol(k) && ((trialActive(k) && (k.st === "running" || k.st === "queued")) || noiseDue(k)));
// What a trial column would do the moment it has a place: "review", "author", "noise", or "" (working, held, or waiting on something else).
// Only work the loop hands a place to on its next pass counts, so a hold never outlives the work it holds for.
function trialWant(k) {
  if (!trialPrio(k)) return "";
  if (k.st === "queued") return nextReviewItem(k) && revCanGo(k) ? "review" : "";
  if (k.st !== "running") return noiseDue(k) && revCanGo(k) ? "noise" : "";
  const L = lcIf(k);
  if (!L || L.block || L.busy || starts.has(k.id) || startPending(L) || workerBusy(L) || (typeof autoWaiting === "function" && autoWaiting(k, "author"))) return "";
  if (L.slot) return "author"; // a start or wake waiting for a place (reconcile starts it)
  return workerLive(L) && !L.hold && +L.fbDue && Date.now() >= +L.fbDue && feedbackDue(k, L) ? "author" : ""; // its review, due to go back to it
}
function trialWants() { const w = { review: 0, author: 0, noise: 0 }; S.cols.forEach(k => { const x = trialWant(k); if (x) w[x]++; }); return w; }

/* ---------- the actions ---------- */
// `at` (v1.5.103): the trial's own time (k.loop.at), so the visible copy starts only the trial this note was written for.
async function trialGoNote(col, what, at) { try { await window.evani.storage.set("trialGo", { col, what, at: +at || Date.now() }); } catch (e) { /* the visible copy's clock still picks it up from the board */ } }
// v1.5.103: a start note older than this is never acted on (a column removed and brought back meanwhile starts only by its owner).
const GO_NOTE_MS = 10 * 60 * 1000;
async function loopTrialAction(a) {
  const s0 = String(a.strategy || "").toLowerCase(), arm = s0 === "categories" ? "categories" : "", s = arm ? "standard" : s0; // v1.5.29: the categories arm (categories.js)
  if (!STRATS[s]) throw new Error("strategy must be one of: " + Object.keys(STRATS).concat(["categories"]).join(", "));
  const rounds = Math.max(1, Math.min(TRIAL_MAX, Math.round(+a.rounds || TRIAL_MAX)));
  const k = await withState(() => {
    const kk = resolveCol(a);
    if (kk.st === "running" || kk.st === "queued") throw new Error("Column " + kk.id + " is running; a trial starts on a stopped column.");
    if (kk.t !== "Procedure" && kk.t !== "Material") throw new Error("Trials are for library assets.");
    const other = S.cols.find(c => c.id !== kk.id && trialActive(c) && (c.st === "running" || c.st === "queued"));
    if (other) throw new Error("Column " + other.id + " is running its trial: one trial column at a time, so queued sends and other columns keep their places.");
    const scd = kk.rounds.filter(r => r && r.score != null), last = scd[scd.length - 1], c = cur(kk);
    if (!last) throw new Error("Column " + kk.id + " has no scored round to start from.");
    if (c && c.score == null && c.steps != null) throw new Error("Column " + kk.id + " round " + c.n + " is posted and waits for its review: let it be reviewed first (Go), then start the trial.");
    const next = c && c.score == null ? c.n : last.n + 1;
    { const cap = typeof nextCapOf === "function" ? nextCapOf(kk) : (typeof seriesBase === "function" ? seriesBase(kk) : 0) + maxR(); // v1.5.122: the cap its start would use (its run's, or finished rounds + Max rounds)
      if (next + rounds - 1 > cap) throw new Error("Column " + kk.id + "'s next round is " + next + "; " + rounds + " rounds would pass its last round for this run (round " + cap + ", Max rounds " + maxR() + " on top of the rounds it had finished). Ask for fewer rounds."); }
    if (kk.final === "ok") throw new Error("Column " + kk.id + " already reached its goal.");
    // v1.5.103: starting it now (start not false) is an agent's start of a stopped column: restart_column's rules and its cap apply
    // (restartcol.js: agents switched on, only a column that ended at max rounds or on a failure, at most 3 since the owner's own Run).
    // start: false only sets the trial; the owner's Go starts it.
    const goNow = a.start !== false, was = kk.final || kk.st;
    if (goNow) {
      const no = typeof rcAgentStartRefusal === "function" ? rcAgentStartRefusal(kk) : "Not started: this tab can't check whether an agent may start column " + kk.id + ". Nothing was changed; set the trial with start: false and the owner's Go starts it.";
      if (no) throw new Error(no + " (A trial with start: false is set without starting; the owner's Go starts it.)");
    }
    const at = Date.now();
    kk.loop = Object.assign({ s, max: rounds, from: last.n, at, by: String(a.by || "orchestrator").slice(0, 40) }, arm ? { arm, score: "categories" } : {});
    if (kk.final === "max" || kk.st === "max") { kk.st = "stopped"; kk.final = "stopped"; }
    if (goNow) kk.restarts = (Array.isArray(kk.restarts) ? kk.restarts : []).concat([{ at, by: "agent", after: was, via: "loop_trial", ...(a.by ? { who: String(a.by).slice(0, 40) } : {}) }]).slice(-20);
    kk.stepNote = "Trial set: " + rounds + " rounds of " + loopLabel(kk.loop) + (a.start === false ? " (starts with Go)" : "");
    return kk;
  }, true);
  let run = null;
  if (a.start !== false) { await trialGoNote(k.id, "trial", k.loop.at); run = await resumeRunAction(); }
  return { ok: true, column: k.id, asset: k.n, strategy: arm || s, label: loopLabel(k.loop), rounds, from_round: k.loop.from, run: run ? run.run : "not started (start: false): the owner's Go starts it",
    next: a.start === false ? "Set. Go on the column starts it." : "The visible tab starts the column's own author (resume from round " + k.loop.from + ") as soon as it sees this; read 'trial' for the scores." };
}
async function noiseCheckAction(a) {
  const times = Math.max(1, Math.min(NOISE_MAX, Math.round(+a.times || 3)));
  const k = await withState(() => {
    const kk = resolveCol(a);
    if (kk.st === "running" || kk.st === "queued") throw new Error("Column " + kk.id + " is running; a noise check runs on a stopped column.");
    const r = kk.rounds[(+a.round || 0) - 1];
    if (!r || r.score == null || !r.capture) throw new Error("Column " + kk.id + " round " + a.round + " is not a scored round with a capture.");
    kk.noise = { round: r.n, times, got: [], at: Date.now(), by: String(a.by || "orchestrator").slice(0, 40) };
    return kk;
  }, true);
  await trialGoNote(k.id, "noise");
  const run = await resumeRunAction();
  return { ok: true, column: k.id, round: k.noise.round, times, run: run.run, next: "The visible tab sends the column's own reviewer " + times + " separate requests (one per turn); read 'trial' for the scores." };
}
function loopSet(k, s, by) {
  if (typeof colLocked === "function" && colLocked(k)) { k.stepNote = LOCK_REFUSED; return false; } // v1.5.34: a running or queued column keeps its loop strategy; stop it to change it
  if (!STRATS[s]) return;
  // v1.5.36: categories is every column's scoring, so a loop with its own passes (best-of-3, averaged) is no longer refused: the column scores in
  // classic stars while that loop runs (catOn, categories.js) and goes back to categories after it
  if (typeof catOn === "function" && catOn(k) && (STRATS[s].parts.best3 || STRATS[s].parts.avg2)) k.stepNote = "Loop " + s + " has its own review passes: this column scores in classic stars (legacy) while it runs, then in categories again.";
  if (s === "standard" && !(k.loop && +k.loop.max > 0 && !k.loop.done)) delete k.loop;
  else k.loop = Object.assign({}, k.loop && !k.loop.done ? k.loop : {}, { s, at: Date.now(), by: by || "Chris" });
}
// The visible copy: an agent's loop_trial or noise_check left a note: start the column (its own author resumes), or wake its reviewer.
async function trialCheckGo() {
  if (!VIEW || !agentsOn()) return;
  let g = null; try { g = await window.evani.storage.get("trialGo"); } catch (e) { g = null; }
  if (!g || !(+g.at > (+LOOP.trialSeen || 0))) return;
  LOOP.trialSeen = +g.at; await saveLoop();
  const k = colById(+g.col); if (!k) return;
  // v1.5.103: only a fresh note, for this column's own trial as the agent's start recorded it (its time in k.loop and k.restarts).
  const fresh = Date.now() - +g.at <= GO_NOTE_MS, mine = k.loop && +k.loop.at === +g.at && (k.restarts || []).some(x => x && x.via === "loop_trial" && +x.at === +g.at);
  if (g.what === "trial" && (!fresh || !mine)) return;
  if (g.what === "trial" && k.loop && !k.loop.done && !(k.st === "running" || k.st === "queued")) {
    if (!canResume(k)) { k.stepNote = "Trial set, but the column can't resume here (needs a live column with a reference and a scored round below max rounds): press Go."; paint(k); return; }
    begin(k); alog(k.id, "author", "Trial started by an agent: " + k.loop.max + " rounds of " + loopLabel(k.loop) + ", from round " + k.loop.from + ".");
    paint(k); paintRev(); await save();
  } else if (g.what === "noise") await reconcile(false);
}

/* ---------- the trial read ---------- */
function trialRead() {
  return S.cols.filter(k => k.loop || k.noise || k.scoring || (k.rounds || []).some(r => r && (r.strat || r.cat))).map(k => {
    const B = bestVersion(k);
    return plain({
      column: k.id, asset: k.n, style: k.style, status: (PILL[k.st] || PILL.idle)[0], strategy: stratOf(k), label: stratLabel(stratOf(k)),
      scoring: typeof catOn === "function" && catOn(k) ? "categories" : "classic", // v1.5.29 (categories.js)
      trial: k.loop ? { strategy: k.loop.arm || k.loop.s, rounds: +k.loop.max || null, from_round: +k.loop.from || 0, done: !!k.loop.done, ended: k.loop.endWhy || null, started_at: k.loop.at ? new Date(k.loop.at).toISOString() : null } : null,
      best: B ? { round: B.n, score: B.score, variant: B.win || null, commit: B.commit || null, capture: B.capture || null } : null,
      flat: trialFlat(k),
      rounds: (k.rounds || []).filter(r => r && (r.score != null || r.steps != null)).map(r => ({
        round: r.n, strategy: r.strat || "standard", score: r.score, reviewer_model: r.reviewer && r.reviewer.model, capture: r.capture || null, commit: r.commit || null,
        passes: Array.isArray(r.passes) ? r.passes.map(x => ({ scores: x.scores, top: x.top, model: x.model })) : null, averaged: r.avg || null, winner: r.win || null,
        variants: Array.isArray(r.variants) ? r.variants.map(v => ({ label: v.label, capture: v.capture, commit: v.commit || null })) : null,
        metrics: r.metrics || null, cost: r.cost || null, posted_at: r.postedAt ? new Date(r.postedAt).toISOString() : null, reviewed_at: r.reviewedAt ? new Date(r.reviewedAt).toISOString() : null,
        blocker: (r.wrong || []).find(x => /^\s*blocker\b/i.test(x)) || null,
        categories: typeof catRoundRead === "function" ? catRoundRead(r) : null
      })),
      noise: noiseSummary(k),
      check: typeof catCheckSummary === "function" ? catCheckSummary(k) : null
    });
  });
}

/* ---------- what the column shows ---------- */
function trialHtml(k) {
  let h = "";
  if (k.loop && (trialOn(k) || trialActive(k))) {
    const B = bestVersion(k), n = trialRounds(k).length;
    h += '<div class="step ' + (k.loop.done ? "ok" : "act") + ' trialst">⚗ <span><b>Loop: ' + esc(k.loop.arm ? loopLabel(k.loop) : stratLabel(stratOf(k))) + "</b>" + (+k.loop.max ? " · trial " + (k.loop.done ? "finished" : "round " + Math.min(n + 1, k.loop.max) + " of " + k.loop.max) : "") + (B ? " · best " + esc(fmt2(B.score)) + " (round " + B.n + (B.win ? " " + esc(B.win) : "") + ")" : "") + (trialFlat(k) >= TRIAL_PLAN_AT && partOn(k, "planner") && !k.loop.done ? " · new plan asked" : "") + "</span></div>";
  }
  const ns = noiseSummary(k);
  if (ns) h += '<div class="step ' + (ns.done ? (ns.noisy ? "warn" : "ok") : "act") + ' noisest">≈ <span><b>Noise check</b> round ' + ns.round + ": " + (ns.original != null ? "first " + ns.original.toFixed(1) + ", again " : "") + (ns.rescores.length ? ns.rescores.map(x => x.toFixed(1)).join(", ") : "waiting") + " (" + ns.rescores.length + " of " + ns.times + ")" + (ns.done ? " · spread " + ns.spread.toFixed(1) + (ns.noisy ? ": more than 0.5, part of a plateau is noise" : "") : "") + "</span></div>";
  return h;
}
// The Loop picker on the column (UI): every strategy, Standard first; the trial cap stays with the action.
function loopOptions(k) { const v = stratOf(k); return Object.keys(STRATS).filter(s => !(k && k.t === "Mechanic") || s === "standard").map(s => '<option value="' + s + '"' + (s === v ? " selected" : "") + ">" + esc(s === "standard" ? "Loop: standard" : "Loop: " + s) + "</option>").join(""); }
