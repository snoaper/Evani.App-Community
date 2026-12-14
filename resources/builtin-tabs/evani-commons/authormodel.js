"use strict";
/* Evani.commons (v1.5.72): which model authored a round, as the server reads it. PURE: no tab globals, no bridge calls, so
   the unit test loads it in plain Node (tools/studio/commons-tab-test/author-model.mjs). The tab's glue is authorsend.js.
   docs/EVANI_COMMONS.md section 5.1 ("The author's model"), docs/ASSET_STUDIO_GUIDE.md 2.4.

   Why (the owner, 2026-11-13: "the server does not need to score my submissions because i use trusted models"; "This should be a
   standard process so it should not fail though"): Evani's server lets a round skip its own scoring only when the package's signed review
   is by a trusted reviewer AND the package's author model is known and is not the reviewer's model. It reads both with its modelIdentity
   (Evani.App platform/protocol/commons.ts): a model's family and version from any way it is written, or null when it can't be told. A null
   author falls back to the server's own once-a-day scoring ("the author's model isn't known"); the same model on both sides is not an
   independent review. Before this, the author's model was free text the author helper typed, retyped by the packer, checked by nothing.

   amIdentity is that function, line for line, so the tab and the server give the same answer (the shared cases:
   tools/studio/commons-tab-test/fixtures/model-identity-cases.json). amResolve gives a round's author model from the tab's own record of
   the helper it started for that round (authorsend.js writes round.authorRec when the round is posted), never from a helper's own words. */

const AM_ANTHROPIC_RE = /^claude-(opus|fable|sonnet|haiku)-(\d{1,2})(?:-(\d{1,2}))?(?:-(\d{8}))?$/;
const AM_OPENAI_RE = /^gpt-(\d{1,2})(?:\.(\d{1,2}))?-([a-z]{2,20})(?:-(\d{4}-\d{2}-\d{2}))?$/;
const AM_FAMILIES = new Set(["opus", "fable", "sonnet", "haiku", "sol", "astra", "terra", "luna"]);
// The server's parseReviewerModel: an exact provider id, nothing more ("claude-opus-5-5", "gpt-6.1-sol"); null otherwise.
function amExact(model) {
  if (typeof model !== "string" || model.length > 120) return null;
  const a = AM_ANTHROPIC_RE.exec(model);
  if (a) { const v = a[3] === undefined ? [Number(a[2])] : [Number(a[2]), Number(a[3])]; return { provider: "anthropic", family: a[1], version: v }; }
  const o = AM_OPENAI_RE.exec(model);
  if (o) { const v = o[2] === undefined ? [Number(o[1])] : [Number(o[1]), Number(o[2])]; return { provider: "openai", family: o[3], version: v }; }
  return null;
}
// The server's modelIdentity: "family@major.minor", or null when it can't be told.
function amIdentity(text) {
  const exact = amExact(text);
  if (exact) return exact.family + "@" + exact.version[0] + "." + (exact.version[1] === undefined ? 0 : exact.version[1]);
  if (typeof text !== "string" || !text.trim() || text.length > 120) return null;
  const words = text.toLowerCase().match(/[a-z]+|[0-9]+/g) || [];
  const num = w => w !== undefined && /^[0-9]+$/.test(w) && Number(w) < 1000;
  for (let i = 0; i < words.length; i++) {
    if (!AM_FAMILIES.has(words[i])) continue;
    const after = [];
    for (let j = i + 1; num(words[j]); j++) after.push(Number(words[j]));
    const before = [];
    for (let j = i - 1; num(words[j]); j--) before.unshift(Number(words[j]));
    const v = after.length ? after : before;
    if (!v.length) return null;
    return words[i] + "@" + v[0] + "." + (v[1] === undefined ? 0 : v[1]);
  }
  return null;
}
// "opus@5.5" -> "Opus 5.5", for the column's plain words.
const amWords = id => { const m = /^([a-z]+)@(\d+)\.(\d+)$/.exec(String(id || "")); return m ? m[1].charAt(0).toUpperCase() + m[1].slice(1) + " " + m[2] + (m[3] === "0" ? "" : "." + m[3]) : String(id || ""); };

const AM_ROSTER_RE = /^[a-z][a-z0-9]*-(minimal|low|medium|high|xhigh|max|ultra)$/; // a helper type's roster name (models.js WORKER_RE)
const AM_OPENAI = "openai:";
const AM_UNKNOWN = "unknown"; // what the package says when the tab can't know the author's model (never empty: the export refuses empty)
// "openai:<account>|<model>|<effort>" -> its model id (the account may hold anything but the last two bars); "" when it isn't one.
function amOpenaiModel(v) {
  const s = String(v || "");
  if (!s.startsWith(AM_OPENAI)) return "";
  const p = s.slice(AM_OPENAI.length).split("|");
  if (p.length < 3) return "";
  p.pop(); const model = p.pop();
  return p.join("|") && model ? model : "";
}
/* The model a helper spec runs on, as a name the server reads, or "" when the tab can't tell it.
   spec: what the tab started the helper with: a roster name ("opus-xhigh") or "openai:<account>|<model>|<effort>".
   workers: Evani.App's helper types (evani.accounts.list().workers: [{ name, model: "Opus 5.5", effort, model_identity: "opus@5.5" | null }]; model_identity first, then the label's version); labels: the tab's own table of
   its four fixed helper types ({ "opus-xhigh": "Opus 5.5 xhigh", ... }), used only when Evani.App's list gives no version. */
function amFromSpec(spec, workers, labels) {
  const s = String(spec || "").trim();
  if (!s) return "";
  const o = amOpenaiModel(s);
  if (o) return amIdentity(o) ? o : "";
  if (AM_ROSTER_RE.test(s)) {
    const w = (Array.isArray(workers) ? workers : []).find(x => x && x.name === s);
    // v1.5.76: Evani.App's own reading of the type's model (workers[].model_identity, "fable@5.2"; null when it can't tell) comes first: it
    // covers Fable and Settings-switched types, whose display label can lack the version. Only a value the server's reading accepts counts.
    const mi = w && typeof w.model_identity === "string" ? w.model_identity.trim() : "";
    if (mi && /^[a-z]+@\d+\.\d+$/.test(mi) && amIdentity(mi) === mi) return (amWords(mi) + (w.effort ? " " + w.effort : "")).slice(0, 60);
    if (w && typeof w.model === "string" && amIdentity(w.model)) return (w.model + (w.effort ? " " + w.effort : "")).slice(0, 60);
    const l = labels && typeof labels[s] === "string" ? labels[s] : "";
    return l && amIdentity(l) ? l : "";
  }
  return amIdentity(s) ? s.slice(0, 60) : "";
}
/* A round's author model.
   round: { authorRec?: { spec, model, thread, src: "tab" | "outside" }, worker? (the author helper's own words, older rounds) }.
   -> { name: what goes into the package (never empty: AM_UNKNOWN when it can't be known), identity: amIdentity(name) or null,
        known: !!identity, how: "tab" | "older" | "", why: plain words for an unknown one } */
function amResolve(round, workers, labels) {
  const r = round || {}, R = r.authorRec && typeof r.authorRec === "object" ? r.authorRec : null;
  const ok = (name, how) => ({ name, identity: amIdentity(name), known: true, how, why: "" });
  const no = why => ({ name: AM_UNKNOWN, identity: null, known: false, how: "", why });
  if (R) {
    if (R.src === "outside") return no("it was posted by a helper the tab didn't start, so the tab has no record of its model");
    if (typeof R.model === "string" && amIdentity(R.model)) return ok(R.model, "tab");
    const m = amFromSpec(R.spec, workers, labels);
    if (m) return ok(m, "tab");
    return no(R.spec ? "its author ran as " + String(R.spec).slice(0, 60) + ", and the tab can't tell that helper type's model version" : "the tab didn't record which helper type its author ran as");
  }
  const w = String(r.worker || "").trim();
  if (!w) return no("the round has no author on record (for example a round from a saved board's review feed)");
  const m = amFromSpec(w, workers, labels);
  if (m) return ok(m, "older");
  return no("its recorded author \"" + w.slice(0, 60) + "\" " + (AM_ROSTER_RE.test(w) ? "is a helper type whose model version the tab can't tell" : "isn't a model name the server can read"));
}
// The same model on both sides (whatever the effort or account): its identity, else "". A different model of one vendor is fine.
function amSame(authorName, reviewerModel) {
  const a = amIdentity(authorName), b = amIdentity(reviewerModel);
  return a && b && a === b ? a : "";
}

if (typeof module === "object" && module && module.exports) module.exports = { amIdentity, amExact, amWords, amFromSpec, amResolve, amSame, amOpenaiModel, AM_UNKNOWN };
