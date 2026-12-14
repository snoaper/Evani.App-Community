"use strict";
/* Evani.commons (tab 1.5.107): every block kind the Tree shows can be sent to Evani.app, not only models.
   The owner (2026-11-21, relayed by this project's orchestrator): "every block kind that can appear in the Tree (model, playground,
   material and any other kind) must be sendable to the Evani.app library". Before, every send step let only a Procedure column
   (Assets, Scenes, Behaviours in the Tree) through, and a material such as "Soil, dark loam" said "Not sent to Evani.app: this is a
   material". Loaded right after as1.js; the same scope (as1.js assetKey, slug, subOf; blocks.js mixIdOf; mechanics.js mechIdOf are read
   only when called).
   - Which kinds go (skSendable): Procedure (asset, scene, behaviour), Material and Mix (a block laid from its finished parts). They are
     all made in rounds, scored against a reference picture and packed by the engine's own packer, so they take the same path.
   - My items (Mine) never go: they are the owner's own and stay on this computer (unchanged).
   - A mechanic (code only, no reference picture) can't be packed yet: the engine's packer only packs the procedural library and the
     material crates, and every Evani.commons version needs a reference picture. Its card says so plainly (SK_MECH_WORDS); it waits for
     an Evani.Dev packer that packs a mechanic's code.
   - The key Evani.app knows it by (skLibKey): a model keeps its library key (rocks-pebbles), so nothing sent before changes. Another kind
     gets a key of lower-case letters, digits and dashes (Evani.app's and the packer's one key rule, platform/protocol/commons.ts
     ASSET_KEY_RE), starting with its kind: material-<category>-<group>-<name>, mix-<id>. No model category is called "material" or "mix",
     so the two can never meet. The tab's own keys (assetKey: material.<category>.<group>.<name>, planned:<id>) stay as they are for the
     Tree, references and Load in Evani.dev. Over 80 characters: cut and ended with a short fingerprint of the whole key.
   - Its kind on Evani.app (skBlockKind): "model", "material", "mix", "mechanic"; Evani.app shows it on the item's card ("Material") and
     filters by it, and reads any key that doesn't start with a kind as a model (platform/protocol/commons.ts commonsBlockKindOf). */

const SK_SEND_TYPES = ["Procedure", "Material", "Mix"];
const SK_KEY_MAX = 80;
const SK_MECH_WORDS = "Not sent to Evani.app yet: a mechanic is code with no reference picture, and the engine's packer can only pack the procedural library and the material crates. Its rounds stay in this project until Evani.Dev's packer can pack a mechanic.";
const skSlug = s => String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
// FNV-1a (32 bits) as 8 hex digits: a short, stable fingerprint of a long key (no crypto needed, the same in every copy).
function skHash8(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return ("0000000" + h.toString(16)).slice(-8); }
function skFit(key) {
  const k = String(key || "").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  if (k.length <= SK_KEY_MAX) return k;
  return k.slice(0, SK_KEY_MAX - 9).replace(/-+$/, "") + "-" + skHash8(k);
}
const skSendable = k => !!k && SK_SEND_TYPES.includes(k.t);
const skBlockKind = t => (t === "Material" ? "material" : t === "Mix" ? "mix" : t === "Mechanic" ? "mechanic" : t === "Mine" ? "mine" : "model");
// The key Evani.app knows the item by. o: { assetKey (the tab's own key), sub (a material's group), mixId (a mix's block id) }.
// "" when the kind is never sent.
function skLibKey(t, c, n, o) {
  const O = o || {};
  if (t === "Procedure") return String(O.assetKey || "");
  if (t === "Material") return skFit("material-" + [c, O.sub, n].map(skSlug).filter(Boolean).join("-"));
  if (t === "Mix") return skFit("mix-" + skSlug(String(O.mixId || n || "").replace(/^planned:/, "")));
  return "";
}

if (typeof module === "object" && module && module.exports) module.exports = { SK_SEND_TYPES, SK_MECH_WORDS, skSlug, skHash8, skFit, skSendable, skBlockKind, skLibKey, sendKind, libKey };

// In the tab: sendKind(k) and libKey(k) for every send step (commons.js itemKeyOf, the share, the pack brief, the locked picture).
function sendKind(k) { return skSendable(k); }
function libKey(k) {
  if (!k) return "";
  const own = typeof assetKey === "function" ? assetKey(k) : "";
  if (!skSendable(k)) return own; // My items and mechanics keep their own key (they are never sent)
  const key = skLibKey(k.t, k.c, k.n, { assetKey: own, sub: k.t === "Material" && typeof subOf === "function" ? subOf(k) : "", mixId: k.t === "Mix" && typeof mixIdOf === "function" ? mixIdOf(k) : "" });
  return key || own;
}
