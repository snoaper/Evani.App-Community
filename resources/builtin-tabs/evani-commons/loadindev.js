"use strict";
/* Load in Evani.dev (v1.5.67; Chris 2026-11-13: "one thing i want to happen is to load in Evani.dev, obviously mean that everything needs a
   version that can be loaded when packing"). The Tree's Selected asset panel (workshop.js wsSelPaint) has a "Load in Evani.dev" button: it
   opens a preview of the selected item, with every building block under it, in Evani.App's Evani.dev tab.
   - What is loaded: the item's load plan (cargo xtask commons export writes it beside every package, <package folder>.load.json; cargo xtask
     commons load-plan writes it for a package made before plans, or for a catalogue material, which is never packed). The plan names the
     app, its exact features (the item, every asset block under it, composition on) and the view (docs/EVANI_COMMONS.md "Load in Evani.dev").
   - When: only when the item is done and every block under it is done (a mix with no asset of its own counts as done when its parts are:
     blocks.js blockReady), the item has a packed round (a library item), its plan is usable (when it exists: one packed before plans is
     made on its first load), and Evani.App has the call. Otherwise the button is disabled and the panel says, in plain words, what is missing.
   - How: evani.commons.loadInDev({ item, style, name, package, plan, blocks } | { item, material, style, name, plan, blocks: [] }) from the
     owner's click; Evani.App makes the plan if it is missing, builds and shows it in its Evani.dev tab, and answers { loaded, reason?, fix? }.
     An Evani.App without it: "Evani.App needs an update to load this". Nothing is uploaded, sent or changed in the project's code. */
const LD = { plans: {}, last: {}, pend: {} }; // plans: plan path -> { state: "reading" | "ok" | "bad" | "none", problems }; last: item key -> { ok, text, at }; pend: item key -> the click's grant waiting for its pack or repair (v1.5.80)
const ldHost = () => { const E = window.evani; return !!(E && E.commons && typeof E.commons.loadInDev === "function"); };
const LD_OUT = "evani/commons/out";
// A catalogue material's id: its block id (material:<id>), else its name (cargo xtask commons load-plan --material takes either).
const ldMaterialId = it => it.bid && /^material:/.test(it.bid) ? it.bid.slice(9) : it.name || it.n || "";
const ldSlug = s => String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
/* v1.5.96: Load from ANY project (the owner, 2026-11-18: "it should exist at the evani level not restricted to the evani.dev area and this
   should be the same for our users"). In a project that is not the Evani.Dev engine (a game, any other project, a PC with no engine source or
   build tools) "Soil, dark loam" didn't load: Evani.App made its load plan with `cargo xtask commons load-plan` in that project, and there
   cargo has no xtask ("error: no such command: `xtask`"). Packing and plan repairs need the engine too. So the tab first finds out, read
   only, whether this project is the engine (ldEngineProbe: does tools/xtask hold a Cargo.toml). In the engine nothing changes. Elsewhere:
   - a catalogue material is asked for as before (Evani.App opens it in the Evani library it keeps on every PC: no plan, nothing to build);
   - a library item with no package here is asked for by name only ({ item, style, name, blocks, package: null, plan: null }): Evani.App
     opens the library's copy, or builds it in the project on this PC that made it; nothing is packed or repaired here (no engine to do it);
   - what the owner reads is plain: never a build tool's words (ldPlain). An Evani.App that can't do this yet says so in one line, with the
     project where it does load. Evani.App's half: .evani/tmp/load-in-dev/for-evani-app-2.md; docs/EVANI_COMMONS.md "From any project". */
const LD_ENGINE_DIR = "tools/xtask";
// LD.engine: undefined (not asked yet), "reading", true (the engine checkout) or false (any other project). Unknown counts as the engine (the
// behaviour before 1.5.96) until the answer comes; a read that fails for another reason (too many calls) asks again later.
function ldEngineProbe() {
  const E = window.evani;
  if (LD.engine !== undefined) return;
  if (!(E && E.files && typeof E.files.list === "function")) { LD.engine = true; return; }
  LD.engine = "reading";
  Promise.resolve().then(() => E.files.list(LD_ENGINE_DIR)).then(r => {
    LD.engine = !!(r && Array.isArray(r.entries) && r.entries.some(e => e && e.name === "Cargo.toml"));
  }, e => { LD.engine = e && (e.code === -32602 || e.code === -32004) ? false : undefined; })
    .then(() => { if (typeof wsSelPaint === "function") wsSelPaint(); });
}
const ldEngineHere = () => LD.engine !== false;
// Build-tool words never reach the owner (cargo, xtask, trunk, git, a load plan, "the Evani.Dev engine"): the full text goes to the console.
const LD_TOOL = /\b(cargo|xtask|trunk|rustc|rustup|wasm[\w-]*|git|worktree|commit|load plan|patch\.diff|Evani\.Dev engine|engine checkout|xtask commons)\b/i;
// Where the item does load today when this Evani.App can't open it here: the project that holds it (the shared Tree), else none named.
const ldWhere = (it, style) => { const b = typeof stOfIt === "function" ? stOfIt(it, style) : null; return b && b.own === false && b.project ? " Until then it loads in " + clip(String(b.project), 60) + ", where it was made." : ""; };
const ldNotYet = (it, style) => "Evani.App can't open " + it.name + " from this project yet: it needs an update, then it opens straight from the Evani library with nothing to build." + ldWhere(it, style);
// Evani.App's answer, in the owner's words: { ok, text }.
function ldPlain(r, it, style) {
  if (r && r.loaded) return { ok: true, text: "Opened in the Evani.dev tab" + (r.where && r.where !== "tab" ? " (" + clip(String(r.where), 40) + ")" : "") + "." };
  const raw = String((r && r.reason) || "Evani.App gave no reason") + (r && r.fix ? " " + String(r.fix) : "");
  if (!LD_TOOL.test(raw)) return { ok: false, text: "Didn't load: " + clip(String((r && r.reason) || "Evani.App gave no reason"), 300) + (r && r.fix ? " " + clip(String(r.fix), 200) : "") };
  try { console.warn("Evani.commons Load in Evani.dev: " + it.name + ": " + raw); } catch (e) { /* fine */ }
  return { ok: false, text: ldEngineHere() ? "Didn't load: " + it.name + " couldn't be opened on this computer this time; nothing was changed. Press Load in Evani.dev to try again." : ldNotYet(it, style) };
}
// The newest packed round of the item in the style (any of its columns): { folder, round } or null.
function ldPackage(it, style) {
  if (!it.t || it.t !== "Procedure" || typeof CM !== "object" || !CM) return null;
  const st = canonStyle(style), cols = S.cols.filter(x => x.t === it.t && x.c === it.c && x.n === it.n && canonStyle(x.style) === st);
  const keys = cols.map(k => itemKeyOf(k)), got = [];
  cols.forEach(k => { const P = CM.pkgs && CM.pkgs[k.id]; if (P && typeof P.folder === "string" && P.folder && P.state !== "packing" && P.state !== "failed") got.push({ folder: P.folder, round: +P.round || 0, hash: P.hash || "" }); });
  Object.keys(CM.sent || {}).forEach(x => { const e = CM.sent[x]; if (e && keys.includes(e.item) && typeof e.folder === "string" && e.folder) got.push({ folder: e.folder, round: +e.round || 0, hash: e.hash || "" }); });
  // v1.5.74: and the packages on disk (autopack.js apDisk): a local pack posts nothing, and older packs the record lost are still there
  if (typeof apDiskPkgs === "function") cols.forEach(k => apDiskPkgs(assetKey(k), style).forEach(p => got.push({ folder: p.folder, round: p.round, hash: p.hash })));
  got.sort((a, b) => b.round - a.round);
  return got[0] || null;
}
/* v1.5.74: the app.features rule our plan writer, cargo xtask commons load / load-scan and Evani.App's plan check share (Sun and moon discs
   didn't load on 2026-11-13: its evani-procedural-lib/<item> feature was refused as "not a plain name"): a plain Cargo feature name, or
   exactly one <plain>/<plain>; 1 to 64 of them, none twice. */
const LD_PLAIN = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,79}$/;
const ldFeatureOk = f => { const p = typeof f === "string" ? f.split("/") : []; return p.length >= 1 && p.length <= 2 && p.every(x => LD_PLAIN.test(x)); };
// Why a plan can't be loaded as it is (""= it can): its own problems, its app, its features, or (a package's) another package than this one.
function ldPlanProblem(plan, pkg) {
  if (!plan || plan.format !== "evani-commons-load/1") return "its load plan can't be read";
  if (plan.ok !== true) return (Array.isArray(plan.problems) && plan.problems.length ? plan.problems : ["it says it can't be loaded"]).map(x => clip(String(x), 240)).join("; ");
  const app = plan.app || {};
  if (app.game) return "";
  const f = app.features;
  if (!Array.isArray(f) || !f.length || f.length > 64 || !f.every(ldFeatureOk) || new Set(f).size !== f.length) return "its list of build features doesn't follow the rule Evani.App checks";
  if (pkg) {
    const name = pkg.folder.replace(/[\\/]+$/, "").split(/[\\/]/).pop(), P = plan.package || {};
    if (P.folder && P.folder !== name) return "it was written for another package";
    if (pkg.hash && P.content_hash && P.content_hash !== pkg.hash) return "it was written before its package was packed again";
  }
  return "";
}
const ldPlanPath = (it, style, pkg) => pkg ? pkg.folder.replace(/[\\/]+$/, "") + ".load.json" : LD_OUT + "/material." + ldSlug(ldMaterialId(it)) + "@" + canonStyle(style) + ".load.json";
// Read a plan once (files ability): a missing one is "none" (made on the first load), a broken or unusable one says why.
// v1.5.74: a plan is checked against its package (pkg) by ldPlanProblem; a stale or unusable one is "bad", and Load writes it again.
function ldReadPlan(path, pkg) {
  const E = window.evani, P = LD.plans[path];
  if (P && P.state !== "reading" && (P.state === "ok" ? true : Date.now() - P.at < 20000)) return P; // a missing or bad one is read again (a fixer may have written it)
  if (P && P.state === "reading") return P;
  LD.plans[path] = { state: "reading", problems: [], at: Date.now() };
  if (!(E && E.files && typeof E.files.read === "function")) { LD.plans[path] = { state: "none", problems: [], at: Date.now() }; return LD.plans[path]; }
  E.files.read(path, "text").then(r => {
    let plan = null; try { plan = JSON.parse(r.text); } catch (e) { plan = null; }
    const why = ldPlanProblem(plan, pkg);
    LD.plans[path] = why ? { state: "bad", problems: [why], at: Date.now() } : { state: "ok", problems: [], at: Date.now(), kind: plan.item && plan.item.kind };
  }, () => { LD.plans[path] = { state: "none", problems: [], at: Date.now() }; }).then(() => { if (typeof wsSelPaint === "function") wsSelPaint(); });
  return LD.plans[path];
}
// Every block under the item that is not done, with what it is doing (blocks.js blockInfo): [{ name, why }]
function ldNotDone(it, style) {
  if (!it.bid || typeof BLK !== "object" || !BLK) return [];
  return Array.from(blkUnder(it.bid)).filter(b => !blockReady(b, style)).map(b => {
    const I = blockInfo(b, style);
    return { name: blkName(b), why: I.st === "planned" ? "a mix: its parts are not all done" : I.st === "none" ? "not started" : I.text };
  });
}
const ldList = (l, n) => l.slice(0, n).map(x => x.name + " (" + x.why + ")").join(", ") + (l.length > n ? " and " + (l.length - n) + " more" : "");
/* v1.5.80: ONE press of Load. Evani.App opens a load only from the owner's click, but (docs/evani-commons.md 5.9) it records a one-shot grant when
   the tab calls evani.commons.loadInDevAfter({ item, style } | { item, style, package, plan }) INSIDE that click, when a pack or a plan repair has
   to happen first: the load that follows (this item and style, this page load, this project, within 5 minutes, once) needs no second press.
   LD.pend[key] = { until, kind: "pack" | "repair", package, plan, agent, style }. Anything that stops the grant being used (host without the
   call, refused, expired, a reload, another item selected meanwhile, another package) leaves the 1.5.74 wording: press Load again.
   A pack started by the pack-by-itself rule never asks for a grant and never loads anything. */
const ldItemKey = (it, style) => xtKey(it) + "@" + canonStyle(style);
const ldPendLive = key => { const g = LD.pend[key]; return !!g && Date.now() < g.until; };
// Evani.App's reply to loadInDevAfter counts only when it is a grant for exactly what was asked (until is its own clock, ms).
const ldGrantOk = (g, a) => !!g && g.granted === true && typeof g.until === "number" && g.item === a.item && g.style === a.style && (g.package || null) === (a.package || null) && (g.plan || null) === (a.plan || null) && g.until > Date.now();
const ldLoadArgs = (it, style, pkg, plan) => ({ item: it.c + "-" + slug(it.n), style: canonStyle(style), name: it.name, package: pkg.folder, plan, blocks: it.bid ? Array.from(blkUnder(it.bid)) : [] });
// Reads a plan now (after a pack or repair): "ok", "none" (Evani.App makes it on the load) or "bad" with its problem.
async function ldPlanNow(path, pkg) {
  const E = window.evani; if (!(E && E.files && typeof E.files.read === "function")) return { state: "none", problems: [] };
  try { const r = await E.files.read(path, "text"); let plan = null; try { plan = JSON.parse(r.text); } catch (e) { plan = null; } const why = ldPlanProblem(plan, pkg); return why ? { state: "bad", problems: [why] } : { state: "ok", problems: [] }; }
  catch (e) { return { state: "none", problems: [] }; }
}
const ldAgain = what => what + ": press Load in Evani.dev again to open it.";
const ldDid = g => g.kind === "pack" ? "Packed on this computer" : "Its loadable version was written again on this computer";
// When the grant runs out the line says so (the pack still goes on, but it will not open by itself any more).
function ldWatchEnd(key) {
  const g = LD.pend[key]; if (!g) return;
  setTimeout(() => {
    if (LD.pend[key] !== g || Date.now() < g.until) return; // kept: when the helper ends, ldAfterRun says it was too late
    LD.last[key] = { ok: true, text: ldAgain((g.kind === "pack" ? "Still packing" : "Still writing its loadable version again") + " on this computer (nothing is sent); it took longer than the 5 minutes Evani.App allows for opening it by itself"), at: Date.now() };
    if (typeof wsSelPaint === "function") wsSelPaint();
  }, Math.max(0, g.until - Date.now()) + 500);
}
/* The pack or repair of a clicked load ended (autopack.js apBoot, after the packages on disk were read again): open it now when the grant still
   holds and the owner is still on that item; otherwise say plainly to press Load again. Once, for that item and style only. */
async function ldAfterRun(agentId) {
  const key = Object.keys(LD.pend).find(k => LD.pend[k] && LD.pend[k].agent === agentId); if (!key) return;
  const g = LD.pend[key]; delete LD.pend[key]; // used or not, this grant is over
  const say = (ok, text) => { LD.last[key] = { ok, text, at: Date.now() }; if (typeof wsSelPaint === "function") wsSelPaint(); };
  const same = () => { const x = xtFind(XT.root); return x && ldItemKey(x, XT.style) === key ? x : null; };
  let plan = "";
  try {
    if (Date.now() >= g.until) { say(true, ldAgain(ldDid(g) + ", but not within the 5 minutes Evani.App allows for opening it by itself")); return; }
    let it = same(); if (!it) { say(true, ldAgain(ldDid(g) + "; you moved to another item, so it didn't open")); return; }
    const pkg = ldPackage(it, g.style);
    if (!pkg) { say(false, "Not packed: no package of " + it.name + " was found when its helper ended. Press Load in Evani.dev to try again."); return; }
    if (g.kind === "repair" && pkg.folder !== g.package) { say(true, ldAgain("It was packed again meanwhile")); return; }
    plan = ldPlanPath(it, g.style, pkg);
    const P = await ldPlanNow(plan, pkg);
    if (P.state === "bad") { say(false, "Its loadable version can't be used yet (" + P.problems.join("; ") + "). Press Load in Evani.dev to write it again."); return; }
    if (g.kind === "repair" && plan !== g.plan) { say(true, ldAgain("Its plan changed meanwhile")); return; }
    it = same(); if (!it) { say(true, ldAgain(ldDid(g) + "; you moved to another item, so it didn't open")); return; } // the read took a moment
    say(true, "Loading " + it.name + " in the Evani.dev tab…");
    const r = await window.evani.commons.loadInDev(ldLoadArgs(it, g.style, pkg, plan)); // no click: Evani.App takes the click's grant
    const said = ldPlain(r, it, g.style);
    LD.last[key] = { ok: said.ok, text: said.text + (r && !r.loaded && /load plan/i.test(String(r.reason || "")) ? " Press Load in Evani.dev to write its loadable version again." : ""), at: Date.now() };
  } catch (e) {
    LD.last[key] = { ok: false, text: e && e.code === -32007 ? ldAgain(ldDid(g) + ", but Evani.App needs your click to open it") : e && e.code === -32003 ? "The Evani.dev tab is hidden in this project: show it, then press Load in Evani.dev again." : ldPlain({ loaded: false, reason: (e && e.message) || String(e) }, xtFind(XT.root) || { name: "it" }, g.style).text, at: Date.now() };
  }
  if (plan) delete LD.plans[plan];
  if (typeof wsSelPaint === "function") wsSelPaint();
}
/* Can the item be loaded now? { ok, why, pkg, plan, material } — why is the plain reason the panel shows when it can't. */
function ldState(it, style) {
  if (!it) return { ok: false, why: "Pick an item in the catalogue first." };
  if (it.planned) return { ok: false, why: it.name + " is a mix of its parts, laid together inside the items that use it: load one of those." }; // v1.5.71: a mix has a column and rounds, but no engine build of its own
  if (it.t === "Mine") return { ok: false, why: "My items stay on this computer and have no engine build to load." };
  if (it.t === "Mechanic" && typeof mechLdState === "function") return mechLdState(it); // v1.5.95: a starter mechanic loads the grey zone with its one feature (mechanics.js)
  if (it.t !== "Procedure" && it.t !== "Material") return { ok: false, why: "This item has no engine build to load." };
  const I = xtInfo(it, style);
  const miss = ldNotDone(it, style);
  const material = it.t === "Material";
  // v1.5.74: a library item loads once it has a finished round (not only at its goal); off only while nothing has been made yet.
  const best = material || typeof apItemBest !== "function" ? null : apItemBest(it, style);
  // v1.5.123: every finished round is one that can't be packed (over the limit, or its packer's refusal won't change): said, with why
  const unp = !material && !best && typeof apUnpackableOf === "function" ? apUnpackableOf(it, style) : [];
  if (unp.length) return { ok: false, why: "Can't be packed: " + unp.slice(0, 2).map(x => "round " + x.r.n + " (" + String(x.why).replace(/[.\s]+$/, "").slice(0, 200) + ")").join("; ") + ". The next round that fits is packed by itself." };
  if (material ? I.st !== "done" : !best) return { ok: false, why: material ? "Not done yet: " + it.name + " is " + (I.st === "none" ? "not started" : I.text) + (miss.length ? "; also not done: " + ldList(miss, 4) : "") + "." : "Nothing to load yet: " + it.name + " has no finished round (" + (I.st === "none" ? "not started" : I.text) + "). It can be loaded once a round of it is scored." };
  if (miss.length) return { ok: false, why: "Not every building block is done: " + ldList(miss, 5) + "." };
  const run = !material && typeof apRunFor === "function" ? apRunFor(it, style) : null;
  const gk = ldItemKey(it, style), gl = ldPendLive(gk) && LD.pend[gk].kind === "pack";
  if (run && run.kind === "pack") return { ok: false, why: "Packing " + it.name + " round " + run.round + " on this computer (nothing is sent). " + (gl ? "It opens in Evani.dev by itself when it is packed." : "When it is packed, press Load in Evani.dev again.") };
  const pkg = material ? null : ldPackage(it, style);
  if (!ldHost()) return { ok: false, why: "Evani.App needs an update to load this (it has no Load in Evani.dev yet).", pkg };
  // v1.5.96: not the engine: nothing can be packed or written again here, so Evani.App is asked for it by name (it finds its copy)
  ldEngineProbe();
  const here = ldEngineHere();
  if (!material && !pkg) return here ? { ok: true, why: "", pack: best } : { ok: true, why: "", remote: true }; // the engine: the click packs it first (autopack.js)
  const plan = ldPlanPath(it, style, pkg), P = ldReadPlan(plan, pkg);
  if (!here && !material && P.state === "bad") return { ok: true, why: "", remote: true };
  if (run && run.kind === "plan" && P.state !== "ok") return { ok: false, why: "Writing its loadable version again on this computer (nothing is sent). " + (ldPendLive(gk) && LD.pend[gk].kind === "repair" ? "It opens in Evani.dev by itself when it is ready." : "When it is ready, press Load in Evani.dev again."), pkg, plan };
  if (P.state === "bad") {
    const tried = !material && run === null && typeof AP === "object" && Object.keys(AP.runs).some(c => AP.runs[c] && AP.runs[c].kind === "plan" && AP.runs[c].folder === pkg.folder && AP.runs[c].ended && Date.now() - AP.runs[c].ended < 2 * 3600000);
    if (tried || material) return { ok: false, why: "Its loadable version can't be made: " + P.problems.join("; ") + ".", pkg, plan };
    return { ok: true, why: "", pkg, plan, repair: P.problems.join("; "), col: best && best.k };
  }
  return { ok: true, why: "", pkg, plan, material, fresh: P.state === "none" };
}
// The panel's button (the panel's own button style) and, when it can't load, the reason under it.
function ldButton(it, style) {
  const L = ldState(it, style), last = it ? LD.last[xtKey(it) + "@" + canonStyle(style)] : null;
  const title = L.ok ? (L.remote ? "Opens a preview of " + it.name + " with every building block under it in Evani.App's Evani.dev tab; nothing is built or changed in this project" : L.pack ? "Packs " + it.name + "'s best round (round " + L.pack.r.n + ") on this computer first, with its loadable version; nothing is sent. Then press Load in Evani.dev again to open it" : L.repair ? "Its loadable version is out of date (" + L.repair + "): pressing Load writes it again on this computer first; nothing is sent" : "Opens a preview of " + it.name + " with every building block under it in Evani.App's Evani.dev tab" + (L.fresh ? " (its loadable version is made first: it was packed before loadable versions)" : "")) : L.why;
  return { html: '<button type="button" data-ws-xa="load"' + (L.ok ? "" : " disabled") + ' title="' + esc(title) + '">Load in Evani.dev</button>', why: L.ok ? "" : L.why, last: last && Date.now() - last.at < 600000 ? last : null };
}
async function ldClick(it, style) {
  const L = ldState(it, style); if (!L.ok) { wsSelPaint(); return; }
  if (L.mechanic && typeof mechLdClick === "function") return mechLdClick(it, style, L); // v1.5.95 (mechanics.js)
  const key = xtKey(it) + "@" + canonStyle(style);
  // v1.5.74 (autopack.js): no package yet: pack it here first; a stale or unusable plan: write it again first. Nothing is sent.
  if (L.pack || L.repair) {
    // v1.5.80: the grant is asked for FIRST, in this very turn of the click, with nothing awaited before it; then the pack or repair starts (its own click-bound
    // calls follow at once, with nothing waited for in between). Without the call, or refused, this is 1.5.74: the line asks for one more press.
    const item = it.c + "-" + slug(it.n), gArgs = L.pack ? { item, style: canonStyle(style) } : { item, style: canonStyle(style), package: L.pkg.folder, plan: L.plan };
    let gp = null;
    const E = window.evani;
    if (E && E.commons && typeof E.commons.loadInDevAfter === "function") { try { gp = Promise.resolve(E.commons.loadInDevAfter(gArgs)); } catch (e) { gp = Promise.reject(e); } gp.catch(() => {}); }
    delete LD.pend[key];
    LD.last[key] = { ok: true, text: L.pack ? "Packing " + it.name + " round " + L.pack.r.n + " on this computer…" : "Writing its loadable version again…", at: Date.now() }; wsSelPaint();
    const col = L.pack ? L.pack.k : L.col || xtCols(it, style)[0];
    const wait = L.pack ? await apPackLocal(L.pack.k, L.pack.r, "click") : await apFixPlan(col, L.pkg.folder, "click");
    let grant = null;
    if (gp) { try { grant = await gp; } catch (e) { grant = null; } }
    const run = col && AP.runs[col.id], one = !wait && ldGrantOk(grant, gArgs) && !!run && !!run.agent && !run.ended;
    if (one) LD.pend[key] = { until: grant.until, kind: L.pack ? "pack" : "repair", package: L.pkg ? L.pkg.folder : "", plan: L.plan || "", agent: run.agent, style: canonStyle(style) };
    const what = L.pack ? "Packing it on this computer (nothing is sent)" : "Writing its loadable version again (nothing is sent)";
    LD.last[key] = wait ? { ok: false, text: (L.pack ? "Not packed yet: " : "Its loadable version wasn't written yet: ") + wait + ".", at: Date.now() }
      : { ok: true, text: what + (one ? ": it opens in the Evani.dev tab by itself when it is ready." : ": when it is ready, press Load in Evani.dev again to open it."), at: Date.now() };
    if (L.repair) delete LD.plans[L.plan];
    if (one) ldWatchEnd(key);
    wsSelPaint(); return;
  }
  const blocks = it.bid ? Array.from(blkUnder(it.bid)) : [];
  const args = L.material ? { item: "material:" + ldMaterialId(it), material: ldMaterialId(it), style: canonStyle(style), name: it.name, plan: L.plan, blocks: [] }
    : L.remote ? { item: it.c + "-" + slug(it.n), style: canonStyle(style), name: it.name, package: null, plan: null, blocks } // v1.5.96: by name: Evani.App finds its copy
    : { item: it.c + "-" + slug(it.n), style: canonStyle(style), name: it.name, package: L.pkg.folder, plan: L.plan, blocks };
  LD.last[key] = { ok: true, text: "Loading " + it.name + " in the Evani.dev tab…", at: Date.now() }; wsSelPaint();
  try {
    const r = await window.evani.commons.loadInDev(args); // inside the owner's click
    // v1.5.74: Evani.App refused the plan itself (never the build): write it again here, never "pack it again" by hand (only the engine can)
    if (r && !r.loaded && !L.material && !L.remote && ldEngineHere() && /load plan/i.test(String(r.reason || "")) && typeof apFixPlan === "function") {
      try { console.warn("Evani.commons Load in Evani.dev: " + it.name + ": " + String(r.reason)); } catch (e) { /* fine */ }
      const wait = await apFixPlan((apItemBest(it, style) || {}).k || xtCols(it, style)[0], L.pkg.folder, "click");
      LD.last[key] = { ok: !wait, text: "Evani.App couldn't use its loadable version. " + (wait ? "Writing it again didn't start: " + wait + "." : "It is being written again on this computer (nothing is sent): when it is ready, press Load in Evani.dev again."), at: Date.now() };
      delete LD.plans[L.plan]; wsSelPaint(); return;
    }
    LD.last[key] = Object.assign(ldPlain(r, it, style), { at: Date.now() });
  } catch (e) {
    // v1.5.96: an Evani.App that can't take a load by name yet refuses its arguments (-32602): one plain line, never its words
    LD.last[key] = { ok: false, text: e && e.code === -32007 ? "Press Load in Evani.dev again: it needs your click." : e && e.code === -32003 ? "The Evani.dev tab is hidden in this project: show it, then press Load again." : L.remote && e && e.code === -32602 ? ldNotYet(it, style) : ldPlain({ loaded: false, reason: (e && e.message) || String(e) }, it, style).text, at: Date.now() };
  }
  delete LD.plans[L.plan]; // a plan made on this load is read again
  wsSelPaint();
}
