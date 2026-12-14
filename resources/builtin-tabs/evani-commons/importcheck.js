"use strict";
/* Evani.commons (tab 1.5.100): what packs, imports. Loaded right after roundsend.js; the same scope.
   docs/EVANI_COMMONS.md "What packs, imports", DECISIONS.md "What packs, imports (2026-11-19)".

   The owner (Chris, 2026-11-19, the first Evani Library build stopped by one version): "this needs to be very robust, it just needs
   to work." The test site's build stopped on a cube version with an empty patch.diff, empty code.paths and no code.folded: it changes
   no code, so the importer refuses it, and the site took it anyway. Our packer (cargo xtask commons export) and Evani.App's submit check
   (cargo xtask commons submission) now prove a package imports at its own engine commit before it is kept or sent. This file is the
   tab's half of the same rule:
   1. A package posted to commons_packaged is read (commons.json, patch.diff) and held to the importer's own shape rule
      (tools/xtask/src/commons.rs verify): the files in patch.diff are code.paths, and an empty patch is only a round already folded into
      the main branch (code.folded). One that fails is recorded as "can't be packed" with one plain reason and never sent.
   2. The packer's own refusals of that kind ("it would not import", "it changes no code") are said the same way.
   3. One state: "Can't be packed: <plain reason>" (sendstate.js ssStateOf), no Retry button (packing it again gives the same package).
   Never: a send of such a package, a retry loop, a build-tool word on the card. */

const IC_LEAD = "can't be packed: ";
const IC_RE = /^packing failed: can't be packed: /;
const IC_NO_CODE = "it changes no code (settings alone, or nothing), so the Evani Library can't take it in; a new round with a real change is needed";
const IC_PATHS = "its list of changed files doesn't match its change, so the Evani Library can't take it in; pack the round again";
const IC_FOLDED = "it says its change is already in the main branch but still carries a change; pack the round again";
const IC_CLASH = "its change no longer fits the engine it names, so the Evani Library can't take it in; pack the round again from its own commit";
const IC_GONE = "the engine it was made on isn't in this project, so nothing can show it imports; update the project, then pack it again";

// The files a patch.diff changes, sorted (the "diff --git a/<path> b/<path>" lines the importer reads).
function icPatchFiles(diff) { return [...String(diff || "").matchAll(/^diff --git a\/(\S+) b\//gm)].map(m => m[1]).sort(); }
// Why the importer would refuse this package's shape (plain words), or "". Pure: the tests call it.
function icImportProblem(man, diff) {
  const code = (man && man.code) || {};
  const inPatch = icPatchFiles(diff), listed = (Array.isArray(code.paths) ? code.paths : []).map(String).sort();
  const folded = !!(code.folded && typeof code.folded === "object" && !Array.isArray(code.folded));
  if (folded && inPatch.length) return IC_FOLDED;
  if (JSON.stringify(inPatch) !== JSON.stringify(listed)) return IC_PATHS;
  if (!inPatch.length && !folded) return IC_NO_CODE;
  return "";
}
// The packer's refusal (its own words, posted as a problem) of this kind, in plain words, or "".
function icPlainOf(problems) {
  const t = (problems || []).map(x => String(typeof x === "string" ? x : (x && (x.message || x.reason)) || "")).join(" ");
  if (/changes no code/i.test(t)) return IC_NO_CODE;
  if (/don.t match code\.paths/i.test(t)) return IC_PATHS;
  if (/would not import|can.t be imported at engine/i.test(t)) {
    if (/isn.t in this project.s history/i.test(t)) return IC_GONE;
    if (/can.t be adopted|copy differs|base copies aren.t/i.test(t)) return IC_CLASH;
    if (/would change no file/i.test(t)) return IC_NO_CODE;
    return IC_CLASH;
  }
  return "";
}

// 1 and 2: commons_packaged holds a package the importer would refuse back, as "can't be packed".
if (typeof cmPackaged === "function") {
  const icPackaged0 = cmPackaged;
  cmPackaged = async function (a) {
    let why = "";
    const posted = !!(a && a.folder && !(Array.isArray(a.problems) && a.problems.length));
    if (a && Array.isArray(a.problems) && a.problems.length) why = icPlainOf(a.problems);
    else if (posted && typeof filesOn === "function" && filesOn() && typeof EV === "function") {
      const folder = String(a.folder || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
      let man = null, diff = null;
      try { man = JSON.parse((await EV().files.read(folder + "/commons.json", "text")).text); } catch (e) { man = null; }
      try { diff = (await EV().files.read(folder + "/patch.diff", "text")).text; } catch (e) { diff = null; }
      if (man && diff != null) why = icImportProblem(man, diff); // unreadable here: the packer's and Evani.App's own checks still run
    }
    if (!why) return icPackaged0(a);
    const b = Object.assign({}, a, { problems: [IC_LEAD + why] }); delete b.folder;
    const r = await icPackaged0(b);
    if (posted) throw new Error("Not taken: " + IC_LEAD + why + ". Nothing was sent. End your turn.");
    return r;
  };
}

// 3: one state for it.
if (typeof SS_LABEL === "object" && SS_LABEL) { SS_LABEL.unpackable = "Can't be packed"; if (typeof SS_CLS === "object" && SS_CLS) SS_CLS.unpackable = "warn"; }
if (typeof ssStateOf === "function") {
  const icState0 = ssStateOf;
  ssStateOf = function (e, now) {
    if (e && e.state === "failed" && !e.serverState && IC_RE.test(String(e.why || ""))) return { state: "unpackable", why: String(e.why).replace(IC_RE, "").replace(/[.\s]+$/, ""), retry: false };
    return icState0(e, now);
  };
}
