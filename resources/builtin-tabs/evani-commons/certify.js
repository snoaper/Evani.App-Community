"use strict";
/* Evani.commons (tab 1.5.88, the rule changed in 1.5.89: the reviewer is what must be trusted): trusted models replace the server's scoring. PURE: no tab globals, no bridge calls, so the unit test loads
   it in plain Node (tools/studio/commons-tab-test/certify.mjs). The list is trusted-models.js (the one file); the tab's glue is
   trustsend.js. docs/EVANI_COMMONS.md section 4, DECISIONS.md "Trusted models replace server scoring".

   The owner (Chris, 2026-11-17): "remove the server authentication ... have the app authenticate through trusted helpers, with the AI
   worker ... As long as we're using the frontier models, then we trust the result, and we must use the reference images", and everything
   still goes to the website "as a user upload ... via myself, for approval". Before this, Evani's server re-rendered and re-scored a
   shared version itself unless a signed review record (Evani.App's key, the server's challenge, trust tiers) let it skip that.

   certify() answers whether a round is CERTIFIED (1.5.89): its reviewer helper's model (as the tab recorded it when it started that
   helper) is on the list, whoever authored it, and it was scored against the item's certified reference prompt and locked reference
   image (both Evani.app's). A certified round is sent to Evani.app as a user upload that waits for the owner's approval; an uncertified
   one is an "own version" and stays local. */

const TM_LIST = () => {
  const g = typeof EVANI_TRUSTED_MODELS === "object" && EVANI_TRUSTED_MODELS ? EVANI_TRUSTED_MODELS
    : typeof require === "function" ? require("./trusted-models.js").EVANI_TRUSTED_MODELS : null;
  return g && Array.isArray(g.models) ? g.models : [];
};
const tmVer = s => (String(s || "").trim() ? String(s).trim().split(".").map(Number) : []);
const tmCmp = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d; } return 0; };
const tmWords = list => list.map(t => t.name + (t.min ? " " + t.min + " or newer" : " (any version)")).join(", ");

/* Is this model name on the list? "gpt-6.1-sol", "Opus 5.5 medium", "claude-opus-5-5", "claude-opus-5-5-20261101", "Opus 6", "Sol 6.0",
   "Astra", "opus@5.5": the family word, then the run of numbers right after it (else right before it), compared part by part; a
   date-like number (1000 or more) ends the run.
   -> { ok, provider?, family?, version?: [..], name?, why } (why: plain words when not ok) */
function tmTrustOf(model, list) {
  const L = Array.isArray(list) ? list : TM_LIST(), words = tmWords(L);
  const raw = String(model == null ? "" : model).trim();
  if (!raw) return { ok: false, why: "no model recorded" };
  const toks = raw.toLowerCase().replace(/@/g, " ").replace(/([a-z])(\d)/g, "$1 $2").replace(/(\d)([a-z])/g, "$1 $2").split(/[^a-z0-9.]+/).filter(Boolean);
  const fi = toks.findIndex(t => L.some(x => x.family === t));
  if (fi < 0) return { ok: false, why: "model " + raw + " isn't on the trusted list (" + words + ")" };
  const T = L.find(x => x.family === toks[fi]), min = tmVer(T.min);
  const numRun = (from, step) => { const out = []; for (let i = from; i >= 0 && i < toks.length && /^\d+(\.\d+)*$/.test(toks[i]); i += step) { const parts = toks[i].split(".").map(Number); if (parts.some(n => n >= 1000)) break; if (step > 0) out.push(...parts); else out.unshift(...parts); } return out; };
  let ver = numRun(fi + 1, 1); if (!ver.length) ver = numRun(fi - 1, -1);
  ver = ver.slice(0, 3);
  const base = { provider: T.provider, family: T.family, name: T.name };
  if (!min.length) return Object.assign({ ok: true, version: ver, why: "" }, base);
  if (!ver.length) return Object.assign({ ok: false, why: "model " + raw + ": its version is unknown, so it can't count (" + T.name + " " + T.min + " or newer)" }, base);
  if (tmCmp(ver, min) < 0) return Object.assign({ ok: false, version: ver, why: "model " + raw + " is older than " + T.name + " " + T.min + " (trusted: " + words + ")" }, base);
  return Object.assign({ ok: true, version: ver, why: "" }, base);
}

/* v1.5.113: two names for different models? platform/protocol/commonsTrust.ts modelsDisagree, line for line: different families, or two
   written versions that differ in major.minor. A name with no known family, or no version written ("opus-xhigh"), can't be told apart and
   counts as agreeing. */
const TM_FAMILIES = ["opus", "fable", "sonnet", "haiku", "sol", "astra", "terra", "luna"];
function tmIdentity(text, list) {
  if (typeof text !== "string" || !text.trim() || text.length > 120) return null;
  const fams = new Set(TM_FAMILIES.concat((Array.isArray(list) ? list : TM_LIST()).map(t => t.family)));
  const w = text.toLowerCase().match(/[a-z]+|[0-9]+/g) || [], num = x => x !== undefined && /^[0-9]+$/.test(x);
  for (let i = 0; i < w.length; i++) {
    if (!fams.has(w[i])) continue;
    const after = [], before = [];
    for (let j = i + 1; num(w[j]); j++) if (Number(w[j]) < 1000) after.push(Number(w[j]));
    for (let j = i - 1; num(w[j]); j--) if (Number(w[j]) < 1000) before.unshift(Number(w[j]));
    return { family: w[i], version: (after.length ? after : before).slice(0, 3) };
  }
  return null;
}
function tmDisagree(a, b, list) {
  const x = tmIdentity(a, list), y = tmIdentity(b, list);
  if (!x || !y) return false;
  if (x.family !== y.family) return true;
  if (!x.version.length || !y.version.length) return false;
  return (x.version[0] || 0) !== (y.version[0] || 0) || (x.version[1] || 0) !== (y.version[1] || 0);
}

const TM_SHA = /^[0-9a-f]{64}$/;
const TM_PID = /^[A-Za-z0-9._:@\/-]{1,160}$/;
/* The certified reference prompt as data: { id, version (integer >= 1), sha256 (64 hex) } or null. Pure. */
function tmPrompt(p) {
  if (!p || typeof p !== "object") return null;
  const id = typeof p.id === "string" && TM_PID.test(p.id.trim()) ? p.id.trim() : "";
  const version = Number.isInteger(p.version) && p.version >= 1 ? p.version : 0;
  const sha256 = TM_SHA.test(String(p.sha256 || "").toLowerCase()) ? String(p.sha256).toLowerCase() : "";
  return id && version && sha256 ? { id, version, sha256 } : null;
}
/* The certification of one round (tab 1.5.89: THE REVIEWER is what must be trusted). Pure.
   The owner (Chris, 2026-11-17): "It doesn't matter who builds the model. It's that at least those models are reviewed by these ones that
   we identify." and "all blocks must contain the reference prompts that we have identified and the certified prompts cannot be changed by
   others". So a round is certified when its REVIEWER helper's model is on the list (whoever authored it: the author's model is recorded,
   never required), the score is independent, and it was scored against the item's CERTIFIED reference prompt and its LOCKED reference
   image (both Evani.app's).
   in  { author:   { model: the tab's own record of the author helper's model ("" when it can't know it), why } (recorded only)
         reviewer: { model: the tab's own record of the reviewer helper's model ("" when it can't know it), why,
                     typed: the model name the reviewer itself typed in its review (v1.5.113; information, never trusted: a typed name that
                            names another model than the record makes the round uncertified, and it is never what is trusted) }
         reference: { present: the round was scored against a reference picture the tab holds,
                      sha256: that picture's hash ("" when the tab can't tell it),
                      locked: Evani.app's locked picture's hash for the item ("" when the item has none) }
         prompt:   the item's certified reference prompt { id, version, sha256 } (Evani.app's), or null/absent when it has none
         promptWhy: why there is none, in plain words (optional)
         scoredWith: the certified prompt the round's review recorded { id, version, sha256 }, or null (a round from before 1.5.89)
         independent: false when the score is the author's own }
   out { certified, why (plain words when not; "" when certified), author, reviewer (tmTrustOf of each, with model),
         reference: { sha256, locked, by }, prompt: { id, version, sha256 } | null, refOnly?: true (only the picture is wrong) } */
function certify(i, list) {
  const I = i || {}, A = I.author || {}, R = I.reviewer || {}, F = I.reference || {};
  const am = String(A.model || "").trim(), rm = String(R.model || "").trim();
  const at = am ? tmTrustOf(am, list) : { ok: false, why: A.why ? "the tab has no record of its author's model (" + A.why + ")" : "the tab has no record of its author's model" };
  const typed = String(R.typed || "").trim();
  let rt = rm ? tmTrustOf(rm, list) : { ok: false, why: R.why ? "the tab has no record of its reviewer's model (" + R.why + ")" : "the tab has no record of its reviewer's model" };
  if (rm && typed && tmDisagree(rm, typed, list)) rt = Object.assign({}, rt, { ok: false, mismatch: true, why: "it typed its model as " + typed.slice(0, 60) + ", but the tab's record of that helper says " + rm.slice(0, 60) + ", so which model scored it can't be shown" });
  const sha = TM_SHA.test(String(F.sha256 || "").toLowerCase()) ? String(F.sha256).toLowerCase() : "";
  const locked = TM_SHA.test(String(F.locked || "").toLowerCase()) ? String(F.locked).toLowerCase() : "";
  const P = tmPrompt(I.prompt), W = tmPrompt(I.scoredWith);
  // locked: the round's picture is Evani.app's locked one. When the item is locked and the tab can't tell the picture by its hash, the
  // packer's own check decides (cargo xtask commons export --locked-sha256 refuses another picture), so `by` says "pack".
  const ref = { sha256: sha || locked, locked: !!(locked && (sha === locked || !sha)), by: locked && !sha ? "pack" : "tab" };
  const out = (ok, why, extra) => Object.assign({ certified: ok, why, author: Object.assign({ model: am, trusted: !!at.ok }, at), reviewer: Object.assign({ model: rm }, rt), reference: ref, prompt: P }, extra || {});
  if (I.independent === false) return out(false, "only the author's own score: a certified round needs an independent reviewer");
  if (!rt.ok) return out(false, "reviewer: " + rt.why);
  if (!P) return out(false, "no certified reference prompt" + (I.promptWhy ? " (" + String(I.promptWhy).replace(/[.\s]+$/, "") + ")" : " for this item on Evani.app yet") + ": a certified round is scored against the item's certified prompt");
  if (W && (W.id !== P.id || W.version !== P.version || W.sha256 !== P.sha256)) return out(false, "scored against an older certified reference prompt (version " + W.version + "; the item's is now version " + P.version + "): a new round is needed");
  if (!F.present) return out(false, "no reference picture: a certified round is scored against the item's locked reference image");
  if (!locked) return out(false, "no locked reference image for this item on Evani.app yet: a certified round is scored against the item's locked reference image");
  // refOnly: a trusted reviewer, only the picture is wrong: the round is re-scored against the locked picture (lockref.js) and can then go.
  if (sha && sha !== locked) return out(false, "made against a different reference: scored against another picture than Evani.app's locked reference for this item", { refOnly: true });
  return out(true, "");
}
// The plain line the column shows for an uncertified round.
const certOwnWords = c => "Own version (not certified): " + String((c && c.why) || "").replace(/[.\s]+$/, "") + ". It stays in this project; only a round reviewed by a trusted model against the item's certified prompt and locked reference goes to Evani.app for Evani.app approval.";

if (typeof module === "object" && module && module.exports) module.exports = { tmTrustOf, certify, certOwnWords, tmWords, tmPrompt, tmIdentity, tmDisagree };
