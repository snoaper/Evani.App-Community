"use strict";
/* Evani.commons (tab 1.5.89): certified reference prompts. PURE: no tab globals, no bridge calls, so the unit test loads it in plain Node
   (tools/studio/commons-tab-test/certify.mjs). The tab's glue is promptlock.js. docs/EVANI_COMMONS.md section 4, docs/EVANI_COMMONS_SUBMIT.md,
   DECISIONS.md "The reviewer is what must be trusted; certified reference prompts".

   The owner (Chris, 2026-11-17): "all blocks must contain the reference prompts that we have identified and the certified prompts cannot be
   changed by others. They can only be updated by us here. In other words by me."

   - An item's (a block's) CERTIFIED reference prompt is Evani.app's: the item card gives its text, prompt_id, prompt_version (an integer,
     1 and up) and prompt_sha256 (SHA-256 of the text as UTF-8). The tab keeps a copy with the item read and never makes one up.
   - Only the owner changes it, from his own click in Evani.commons, through Evani.App's owner-only update call; each change bumps the
     version by exactly one. Everyone and everything else (a worker, a round, an import, a package, another person's tab) can only
     PROPOSE a change, which is stored and never applied.
   - A block with no certified prompt or no locked reference image is flagged, and its rounds stay own versions. */

const CP_SHA = /^[0-9a-f]{64}$/;
const CP_ID = /^[A-Za-z0-9._:@\/-]{1,160}$/;
const CP_MAX = 8000;
const cpText = t => String(t == null ? "" : t).replace(/[\u0000-\u0008\u000b-\u001f]/g, " ");
const cpHex = s => (CP_SHA.test(String(s || "").toLowerCase()) ? String(s).toLowerCase() : "");
const cpVer = v => (Number.isInteger(v) && v >= 1 ? v : typeof v === "string" && /^[1-9]\d{0,8}$/.test(v) ? Number(v) : 0);
// The prompt id Evani.app gives an item: "<asset>@<style>/prompt".
const cpIdOf = item => String(item || "") + "/prompt";

/* The item card's certified prompt. it: the card ({ prompt, prompt_id, prompt_version, prompt_sha256 }); sha: the SHA-256 the caller worked
   out of it.prompt ("" when it couldn't). -> { ok, rec: { id, version, sha256, text }, why } */
function cpFromCard(it, sha) {
  if (!it || typeof it !== "object") return { ok: false, why: "Evani.app gave no item card" };
  const text = typeof it.prompt === "string" ? it.prompt : "";
  if (!text.trim()) return { ok: false, why: "Evani.app has no reference prompt for this item" };
  const id = typeof it.prompt_id === "string" && CP_ID.test(it.prompt_id.trim()) ? it.prompt_id.trim() : "";
  const version = cpVer(it.prompt_version);
  if (!id || !version) return { ok: false, why: "Evani.app's item card names no certified prompt id and version for this item" };
  if (text.length > CP_MAX) return { ok: false, why: "Evani.app's prompt for this item is longer than " + CP_MAX + " characters" };
  const given = cpHex(it.prompt_sha256), mine = cpHex(sha);
  if (given && mine && given !== mine) return { ok: false, why: "Evani.app's prompt for this item doesn't match its own hash" };
  const sha256 = given || mine;
  if (!sha256) return { ok: false, why: "the certified prompt's hash is unknown" };
  return { ok: true, rec: { id, version, sha256, text }, why: "" };
}

/* THE rule for changing a certified prompt. rec: the current one (null: the item has none yet); change: { text, from_version, id };
   actor: { owner: true only when Evani.App says the signed-in Evani.app account is the owner's, click: true only for a real click in the
   visible tab }. -> { ok, next: { id, from_version, version, text } } or { ok: false, why, propose: true when it is kept as a proposal } */
function cpChange(rec, change, actor) {
  const A = actor || {}, C = change || {}, text = cpText(C.text).trim(), from = rec ? rec.version : 0;
  if (!(A.owner === true && A.click === true)) return { ok: false, propose: true, why: "only the owner can change a certified reference prompt, from his own click in Evani.commons; this is kept as a proposal for him" };
  if (!text) return { ok: false, why: "the new prompt is empty" };
  if (text.length > CP_MAX) return { ok: false, why: "the new prompt is longer than " + CP_MAX + " characters" };
  if (rec && text === cpText(rec.text).trim()) return { ok: false, why: "it is the same as version " + from + ": nothing to update" };
  if (C.from_version !== from) return { ok: false, why: "the certified prompt changed meanwhile (it is now version " + from + "): open it again" };
  const id = rec ? rec.id : typeof C.id === "string" && CP_ID.test(C.id) ? C.id : "";
  if (!id) return { ok: false, why: "the item has no prompt id" };
  return { ok: true, next: { id, from_version: from, version: from + 1, text } };
}
/* Evani.App's answer to the owner's update -> { ok, rec } or { ok: false, why }. sha: the SHA-256 of next.text the caller worked out. */
function cpAfterUpdate(next, ans, sha) {
  const a = ans || {};
  if (a.ok !== true) return { ok: false, why: "Evani.app didn't update it: " + String(a.why || "it gave no reason").slice(0, 200) };
  const v = cpVer(a.prompt_version), s = cpHex(a.prompt_sha256) || cpHex(sha);
  if (v !== next.version) return { ok: false, why: "Evani.app answered version " + (a.prompt_version == null ? "none" : String(a.prompt_version).slice(0, 12)) + ", not " + next.version + ": check Evani.app again" };
  if (typeof a.prompt_id === "string" && a.prompt_id && a.prompt_id !== next.id) return { ok: false, why: "Evani.app answered another prompt id: check Evani.app again" };
  if (!s || (cpHex(sha) && s !== cpHex(sha))) return { ok: false, why: "Evani.app's hash of the new prompt doesn't match its text: check Evani.app again" };
  return { ok: true, rec: { id: next.id, version: v, sha256: s, text: next.text } };
}

/* A block (an item) loaded or created without its certified prompt or its locked reference image: plain words, else "".
   b: { prompt: rec | null, promptWhy, locked: the locked image's hash | "" } */
function cpBlockFlag(b) {
  const B = b || {}, miss = [];
  if (!(B.prompt && B.prompt.id && B.prompt.version)) miss.push("no certified reference prompt" + (B.promptWhy ? " (" + String(B.promptWhy).replace(/[.\s]+$/, "") + ")" : ""));
  if (!cpHex(B.locked)) miss.push("no locked reference image");
  return miss.length ? "Not certifiable yet: " + miss.join(" and ") + " on Evani.app. Its rounds stay own versions until the owner certifies them." : "";
}

/* A package's prompt (its commons.json reference) against the item's certified prompt: plain words when they differ, else "". */
function cpPackWhy(ref, rec) {
  if (!rec) return "";
  const R = ref || {}, id = typeof R.prompt_id === "string" ? R.prompt_id : "", v = cpVer(R.prompt_version), s = cpHex(R.prompt_sha256);
  if (id === rec.id && v === rec.version && s === rec.sha256) return "";
  return "the package names reference prompt " + (id || "none") + " version " + (v || "none") + ", but the item's certified prompt is " + rec.id + " version " + rec.version + ": pack it again with the brief's --prompt-id, --prompt-version and --prompt-sha256";
}

/* A proposal: stored for the owner, never applied. -> the record, or null when there is nothing to keep. */
function cpProposal(item, rec, p, now) {
  const P = p || {}, text = cpText(P.text).trim().slice(0, CP_MAX);
  if (!text || !item) return null;
  return { item: String(item).slice(0, 160), prompt_id: rec ? rec.id : cpIdOf(item), from_version: rec ? rec.version : 0, text, why: cpText(P.why).trim().slice(0, 300), by: cpText(P.by || "unknown").trim().slice(0, 80), at: +now || 0 };
}

if (typeof module === "object" && module && module.exports) module.exports = { cpFromCard, cpChange, cpAfterUpdate, cpBlockFlag, cpPackWhy, cpProposal, cpIdOf, CP_MAX };
