"use strict";
/* Evani.commons 1.5.118: the first version of an item Evani.app holds nothing of. Loaded right after promptlock.js; the same scope; it
   only wraps cmFetchNow (as promptlock.js does).

   The owner's card, 2026-11-22 (asked by Evani.App's orchestrator: "Should finished rounds for items with nothing on the website be sent to
   your approval queue, even when the item has no approved reference prompt or catalogue entry yet?"): "Yes, send them for my approval (but
   it should have been sent automatically anyway)". Bible REPO-09 and REPO-22.

   Before, an item Evani.app had no page for (column #69, Soil, dark loam · Photoreal, round 3 at 70.5 of a goal of 70) could never be
   sent: no certified prompt, no locked picture, "not in the official catalogue". Now, when the item read answers "not there" (P.missing):
   - the column's OWN reference prompt is the item's prompt as version 1 (id "<asset>@<style>/prompt", the SHA-256 of its words exactly as
     the packer's brief passes them), kept in CM.pub[item].cert through cpWrite with first: true; the brief then passes --prompt-id,
     --prompt-version 1 and --prompt-sha256 as for a certified item;
   - the column's OWN reference picture is the locked one (CM.pub[item].ref, its SHA-256), so the packer gets --locked-sha256 and a round
     scored against another picture still isn't certified.
   Everything else is unchanged: only a round a trusted model reviewed (the tab's own record) is certified, Evani.App checks the trust
   record and its own record of the reviewer, the package goes to the Community area, the server checks the picture's content credentials,
   and the send waits for the owner's approval. The first send creates the item (its picture and prompt become version 1); a later round
   of the same column names the same words and picture. Once Evani.app has the item, its own card replaces all this on the next read. */

// The words as the packer's brief passes them (promptlock.js cpQ, without the quotes), so the hash is of exactly what the package says.
const fsWords = s => String(s == null ? "" : s).replace(/["\\\r\n`$]/g, " ").replace(/\s+/g, " ").trim().slice(0, typeof CP_MAX === "number" ? CP_MAX : 8000);
// The column's own prompt, never an earlier first-version record of it (refPrompt reads a kept certificate first).
function fsOwnPrompt(k, P) {
  const kept = P.cert; delete P.cert;
  try { return fsWords(refPrompt(k)); } catch (e) { return ""; } finally { if (kept) P.cert = kept; }
}
async function fsFirst(k) {
  if (!k || typeof sendKind !== "function" || !sendKind(k) || k.t === "Mine") return false;
  const key = itemKeyOf(k), P = CM.pub && CM.pub[key];
  if (!P || P.err || !P.missing) return false;
  const text = fsOwnPrompt(k, P), ref = typeof refFor === "function" ? refFor(k) : null;
  const sha = text ? await cpSha(text) : "", pic = ref && typeof ref.sha256 === "string" && /^[0-9a-f]{64}$/i.test(ref.sha256) ? ref.sha256.toLowerCase() : "";
  const was = JSON.stringify([P.cert || null, P.certWhy || "", P.ref || "", !!P.first]);
  P.first = true;
  if (pic) P.ref = pic; else delete P.ref;
  if (text && sha) cpWrite(key, { ok: true, rec: { id: key + "/prompt", version: 1, sha256: sha, text, first: true } });
  else cpWrite(key, { ok: false, why: "Evani.app has nothing of this item yet, and the column has no reference prompt of its own to send as its first version" });
  return JSON.stringify([P.cert || null, P.certWhy || "", P.ref || "", !!P.first]) !== was;
}
if (typeof cmFetchNow === "function") {
  const fsFetchNow0 = cmFetchNow;
  cmFetchNow = async function (k, full, noSave) {
    await fsFetchNow0(k, full, noSave);
    try { if (await fsFirst(k) && !noSave) await cmSave(); } catch (e) { /* the item stays as the read left it */ }
  };
}

if (typeof module === "object" && module && module.exports) module.exports = { fsWords };
