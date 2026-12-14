"use strict";
/* Evani.commons v1.5.117: style references (the owner, 2026-11-22, relayed by Evani.Dev: "In order to stay true to Evani.app/styles we need to
   make sure that the reverence style image is referenced when making images so that we continue to stay true to the original style and do not
   drift."; Bible TOOL-38). Every Evani art style (WK01 to WK24, evani.app/styles) has one official picture. This file is what the tab does with it:

   - the picture for a column's style comes from Evani.App (evani.images.style(key): the Evani.Dev catalogue copy in an Evani.Dev checkout, else
     Evani.App's own shipped copy, copied into the project) and is checked there against its recorded SHA-256. A picture that is missing or does
     not match is said plainly, in the brief and in the request: never silently skipped.
   - the reference-picture call passes the column's style (evani.images.generate({ prompt, style })): Evani.App puts the style picture in as the
     first image input, with the rule line in front of the prompt, or makes no picture (as3.js, mine.js).
   - the author's job and brief carry the picture's path ("style_reference" in jobs, a STYLE REFERENCE line); every review request carries it too
     ("style_reference_path", "style_reference_sha256", a STYLE FIDELITY line), every round.
   - submit_review takes style_fidelity { score 0-20, reason, drift } (categories.js styParse), required once the request carried a style picture.
     DECISION: the style score does NOT count toward the weighted total out of 100 (the five categories stay 25/25/20/15/15), so totals, goals, the
     best-version rule, the floor, the trust record and every old round read exactly as before. It is shown beside the total ("Style 15/20"),
     below 12 or drift: true is drift, and the author gets a "Style drift" fix. Classic (0-5) and mechanic columns have no style score.
   Answers come from a small cache (Evani.App is asked at most once a minute per style) so the brief builders stay synchronous; styEnsure fills it
   before a brief or request is built, and the reads (withState) prime it. */
const STY_MAX = 20, STY_DRIFT_UNDER = 12, STY_TTL = 60000;
const STY_CACHE = {}; // style key -> { at, res }; res is what evani.images.style answered (or { applies: true, available: false, error })
const styStyleOf = k => String((k && k.style) || "");
const styAsks = k => !!k && k.t !== "Mechanic" && !!styStyleOf(k) && styStyleOf(k) !== "code";
async function styEnsure(k) {
  if (!styAsks(k)) return null;
  const key = styStyleOf(k), c = STY_CACHE[key];
  if (c && Date.now() - c.at < STY_TTL) return c.res;
  if (c && c.busy) return c.busy;
  const E = typeof EV === "function" ? EV() : window.evani, can = !!(E && E.images && typeof E.images.style === "function");
  // The wait is on record before the ask starts, so an answer that comes at once is never overwritten by it.
  let finish; const job = new Promise(r => { finish = r; });
  STY_CACHE[key] = Object.assign({}, c || { at: 0, res: null }, { busy: job });
  (async () => {
    let res;
    try {
      res = can ? await E.images.style(key) : { applies: true, available: false, error: "This Evani.App has no style reference ability (images.style), so the style picture can't be found." };
      if (!res || typeof res !== "object") res = { applies: true, available: false, error: "Evani.App gave no answer for the style reference." };
    } catch (e) {
      res = { applies: true, available: false, error: "Evani.App could not find the style reference: " + clip((e && e.message) || String(e), 200) };
    }
    STY_CACHE[key] = { at: Date.now(), res };
    finish(res);
  })();
  return job;
}
// The styles of the columns that work now (running or queued), asked once each.
async function styPrime() { const seen = new Set(); for (const k of S.cols || []) { if (!(k.st === "running" || k.st === "queued") || !styAsks(k) || seen.has(styStyleOf(k))) continue; seen.add(styStyleOf(k)); await styEnsure(k); } }
/* What the briefs and the review form know about the column's style picture. state: "none" (no Evani art style: a code item, an old tag), "ok",
   "missing" (Evani.App said it can't give it: error) or "pending" (not asked yet: asked now, in the background). */
function styInfo(k) {
  if (!styAsks(k)) return { state: "none" };
  const c = STY_CACHE[styStyleOf(k)];
  if (!c || !c.res) { styEnsure(k).catch(() => {}); return { state: "pending" }; }
  if (Date.now() - c.at >= STY_TTL) styEnsure(k).catch(() => {});
  const r = c.res;
  if (!r.applies) return { state: "none" };
  if (!r.available) return { state: "missing", error: String(r.error || "the style picture isn't available") };
  const abs = typeof absPath === "function" && r.path ? absPath(r.path) : r.path;
  return { state: "ok", id: r.id, name: r.name || r.id, rel: r.path, abs, sha256: r.sha256, url: r.url || "https://evani.app/styles#" + r.id, source: r.source || "" };
}
// A review of this column must carry style_fidelity: categories scoring, with a style picture in the request.
const styRequired = k => typeof catOn === "function" && catOn(k) && styInfo(k).state === "ok";
const styShort = h => String(h || "").slice(0, 12);
// The author's job and brief (as4.js jobsRead, as2.js workerBrief).
function styJobFacts(k) {
  const i = styInfo(k);
  if (i.state === "ok") return { style_reference_path: i.rel, style_reference_file: i.abs, style_reference_sha256: i.sha256, style_reference_url: i.url, style_reference_id: i.id };
  if (i.state === "none") return {};
  return { style_reference_missing: i.state === "missing" ? i.error : "the tab hasn't checked the style picture yet; read jobs again in a moment" };
}
function styAuthorLines(k) {
  const i = styInfo(k);
  if (i.state === "none") return [];
  if (i.state === "ok") return ["- STYLE REFERENCE (stay true to evani.app/styles): open " + i.abs + " (" + i.name + ", " + i.url + ", sha256 " + styShort(i.sha256) + "…) before every round and keep the asset inside that art style: palette, value range, light and shadow, edges, surface detail, level of stylisation. It sets the look only; the subject is the asset. Never remake, replace or edit it. The reviewer scores style fidelity against it (0-20); a drift line in the fix list is a blocker."];
  return ["- STYLE REFERENCE NOT AVAILABLE: " + (i.error || "not checked yet") + " Say so in your first reply; don't go on from memory of the style."];
}
// Every review request, every round (as2.js reviewRequest).
function styReviewLines(k) {
  const i = styInfo(k);
  if (i.state === "none") return [];
  if (i.state === "ok") return ["STYLE FIDELITY: open " + i.abs + " (the style's official picture, " + i.name + ", evani.app/styles#" + i.id + ", sha256 " + styShort(i.sha256) + "…). Score how well the capture keeps that style, 0-20 with a reason, apart from the five categories (it is not added to their total); under " + STY_DRIFT_UNDER + " or reading as another style is drift. In pass 1 add style_fidelity: { score, reason, drift: true or false } to submit_review (required)."];
  return ["STYLE REFERENCE NOT AVAILABLE: " + (i.error || "not checked yet") + " Don't score style fidelity from memory: leave style_fidelity out and say in the summary that the style picture was unavailable."];
}
function styQueueFacts(k) {
  const i = styInfo(k);
  if (i.state === "ok") return { style_reference_path: i.rel, style_reference_file: i.abs, style_reference_sha256: i.sha256, style_reference_id: i.id, style_fidelity_required: styRequired(k) };
  if (i.state === "none") return {};
  return { style_reference_missing: i.state === "missing" ? i.error : "not checked yet", style_fidelity_required: false };
}
/* submit_review pass 1 (categories.js catReview): the reviewer's style_fidelity, or null when none is due. */
function styParse(k, a) {
  const raw = a && a.style_fidelity, need = styRequired(k), i = styInfo(k);
  if (raw == null) {
    if (need) throw new Error("style_fidelity is needed: this request carried the style's official picture (" + (i.abs || i.rel) + "). Add style_fidelity: { score: whole number 0-" + STY_MAX + ", reason: one line, drift: true or false } to the same submit_review, scored against that picture.");
    return null;
  }
  const o = typeof raw === "object" ? raw : { score: raw }, s = Number(o.score);
  if (!isFinite(s) || s < 0 || s > STY_MAX) throw new Error("style_fidelity.score needs a whole number 0-" + STY_MAX + ".");
  const score = Math.round(s), reason = String(o.reason || o.note || "").trim().slice(0, 300);
  if (need && !reason) throw new Error("style_fidelity needs a short reason: what in the capture keeps or breaks the style picture.");
  const drift = typeof o.drift === "boolean" ? o.drift : score < STY_DRIFT_UNDER;
  return Object.assign({ score, reason, drift: drift || score < STY_DRIFT_UNDER }, i.state === "ok" ? { id: i.id, sha256: i.sha256 } : {});
}
// What the author is told about it, with the other category lines (categories.js catFeedbackLines).
function styFeedbackLines(k, r) {
  const s = r && r.cat && r.cat.style; if (!s) return [];
  const out = ["- Style fidelity: " + s.score + "/20 (" + (s.drift ? "DRIFT" : "holds") + ", not part of the total)" + (s.reason ? ": " + s.reason : "")];
  if (s.drift) out.push("STYLE DRIFT: the capture left " + styleName(k.style) + "'s official picture" + (s.id ? " (" + s.id + ")" : "") + ". Open it again and bring the look back (palette, light and shadow, edges, surface detail, stylisation) in the next round; it is a fix, not a note.");
  return out;
}
// The fix a drift adds to the round's fix list.
const styDriftFix = (k, s) => s && s.drift ? "Style drift (" + styleName(k.style) + "): " + (s.reason || "the capture no longer keeps the style's official picture") + ". Compare with the style picture again and bring the look back." : "";
// "Style 15/20" beside a round's total.
function styBadge(r) {
  const s = r && r.cat && r.cat.style; if (!s || s.score == null) return "";
  return '<span class="stybadge' + (s.drift ? " drift" : "") + '" title="Style fidelity against the style\'s official picture (not part of the total)' + (s.reason ? ": " + esc(s.reason) : "") + '">Style <b>' + esc(s.score) + "</b>/20" + (s.drift ? " · drift" : "") + "</span>";
}
const styRead = r => { const s = r && r.cat && r.cat.style; return s ? { score: s.score, reason: s.reason || "", drift: !!s.drift, style_id: s.id || null, reference_sha256: s.sha256 || null, counts_toward_total: false } : null; };
