"use strict";
/* Building blocks (v1.5.26; docs/ASSET_STUDIO_GUIDE.md "Building blocks"). Chris, 2026-11-08: like a football tournament bracket, a landscape
   is built from blocks (trees need bark; landscapes need trees, grass, rock and sky) and every block reaches the goal score before the
   landscape that uses it. The graph is catalogue data: catalog/procedural/blocks.json, checked and copied into blockdata.js
   (window.ASBLOCKS) by tools/procedural/gen_blocks.mjs. The tab reads it only through blocksLoad().
   - The tree: picking a landscape in a column opens its bracket (#blockPanel): leaves on the left, the landscape on the right, each block
     with its status and best TRUSTED score (autosend.js trustedBest) in the column's style. A block is done at the Goal at the top.
     A mix (planned:<id> in blocks.json; rules R4 and R11: a named mix of its parts, such as turf = short grass on loam) has no generator
     of its own: it is BUILT AS AN ASSEMBLY of its finished parts (v1.5.71; Chris 2026-11-13: "I would right click and hit Work on this,
     and that would build it, right?"). It is a catalogue item of its own column type, "Mix" (category "mix", its name; MIX_TYPE below):
     Work on this and the tree run give it a column like any block, its reference prompt is written from its note and its links
     (mixPrompt), and its author only lays the finished parts together (mixBriefLines). v1.5.119 (bottom-up; Chris, 2026-11-22: "how is it
     that we are working on flat terrain and yet Turf is not completed and why does flat terrain not contain fog"): a mix is ready only
     once its own ASSEMBLED round has a trusted score at the goal, as for any block (it used to count as ready once its parts were, so a
     landscape ran before its mix was ever put together). A mix that isn't is a missing block: it gets its column and is put together.
     Its id and its "planned" class names are kept; the words on screen say "mix".
   - The gate (begin): a column whose blocks are not all done does not start; it waits (k.blockWait), says which blocks and why, and its
     missing blocks get columns. Those whose own blocks are done start through the normal Go (the At once limit holds them until there is
     room); the rest wait too. A waiting column starts by itself once its blocks are done (blocksTick).
   - v1.5.119: EVERY round is gated, not just the first (blocksHold): a column that already has rounds (Mountains, Rivers, Flat terrain...)
     finishes the round it is on, and once that round is reviewed it holds (stopped, k.blockWait, stopKind "blocks") until its blocks are
     at the goal; then it resumes by itself from its last round. Its missing blocks get columns and start. The owner's own Stop clears the
     wait (it no longer resumes by itself). */
/* How a child feeds its parent (v1.5.33, typed links; catalog/procedural/blocks.json version 2): layer (blended into the parent's surface
   by a mask), scatter (instanced copies) or base (the parent's shape). gen_blocks.mjs writes each link's kind, params and a short "use"
   label; an older copy without kinds still loads: each link gets the generator's default kind (snow and moss blend, materials are the
   surface, planned blocks are part of the shape, the rest is scattered), marked as a default. */
const BLK_KINDS = ["layer", "scatter", "base"];
function blkDefaultKind(child, kind) { return /snow|moss/.test(child) ? "layer" : kind === "material" || kind === "planned" ? "base" : /^(sky-|effects-|architecture-|terrain-)|^water-|^rocks-(scree-slopes|rock-walls)$/.test(child) ? "base" : "scatter"; }
function blkEdge(x, nodes) {
  const typed = BLK_KINDS.includes(x.kind);
  const kind = typed ? x.kind : blkDefaultKind(x.block, (nodes[x.block] || {}).kind);
  const use = typed && typeof x.use === "string" && x.use ? x.use : kind === "layer" ? "blend" : kind;
  return { block: x.block, why: String(x.why || ""), kind, params: typed && x.params && typeof x.params === "object" ? x.params : null, use, typed };
}
function blkUseTitle(e, parent) {
  const p = e.params || {}, pn = blkName(parent);
  if (!e.typed) return "How it is used: " + e.kind + " (a default: this copy of the blocks has no kinds yet)";
  if (e.kind === "layer") return "Layer: blended into " + pn + "'s surface where " + e.use.replace(/^blend: /, "") + " (weight " + p.blend + ", soft edge " + p.falloff + (p.condition ? "; drawn as the engine's " + p.condition + " layer" : "; no engine layer draws it yet") + ")";
  if (e.kind === "scatter") return "Scatter: " + p.density + " copies per m² on " + pn + ", scale " + (p.scale || []).join("–") + (p.slope ? ", slopes " + p.slope.join("–") + "°" : "") + (p.height ? ", heights " + p.height.join("–") : "") + (p.avoid_water ? ", out of water" : "") + "; lower detail from " + p.lod + " m" + (p.impostor ? ", impostor from " + p.impostor + " m" : "");
  return "Base: " + (p.join === "surface" ? pn + " wears its surface" : p.join === "part" ? "its own piece, drawn with " + pn : "joined into " + pn + "'s shape");
}
/* v1.5.71: a mix's column identity. Every node of kind "planned" (and only those: keyed on the kind, never on a name) is the catalogue
   item MIX_TYPE / MIX_CAT / its name, so the same column, Work on this, reference and tree-run code builds it as it builds any block. */
const MIX_TYPE = "Mix", MIX_CAT = "mix", MIX_LABEL = "Mixes";
const isMixCol = k => !!k && k.t === MIX_TYPE;
function blocksLoad(raw) { // the one loader: everything below reads the lists from here
  if (!raw || typeof raw !== "object" || !raw.nodes || !raw.needs) return null;
  const nodes = {}, needs = {}, byCol = {};
  Object.keys(raw.nodes).forEach(id => { const n = raw.nodes[id]; if (n && typeof n.name === "string") nodes[id] = n.kind === "planned" ? Object.assign({}, n, { t: MIX_TYPE, c: MIX_CAT, n: n.name }) : n; });
  Object.keys(raw.needs).forEach(id => { const l = raw.needs[id]; if (nodes[id] && Array.isArray(l)) needs[id] = l.filter(x => x && nodes[x.block] && x.block !== id).map(x => blkEdge(x, nodes)); });
  Object.keys(nodes).forEach(id => { const n = nodes[id]; if (n.t && n.c && n.n) byCol[n.t + "|" + n.c + "|" + n.n] = id; });
  return { nodes, needs, byCol, landscapes: raw.landscapes || {}, draft: String(raw.draft || ""), rule: String(raw.rule || "") };
}
const BLK = blocksLoad(typeof window !== "undefined" ? window.ASBLOCKS : null);
const blkKids = id => (BLK && BLK.needs[id]) || [];
const blockIdOf = k => (BLK && k && BLK.byCol[k.t + "|" + k.c + "|" + k.n]) || null;
const isLandscapeId = id => !!(BLK && id && BLK.landscapes[id]);
const hasBlocks = k => blkKids(blockIdOf(k)).length > 0;
const blkName = id => (BLK && BLK.nodes[id] && BLK.nodes[id].name) || id;
const blkGoal = () => hdrGoal();
/* A new block (kind "new", blocks.json new_blocks; catalog/procedural/scene_elements.json): a thing a scene's reference picture shows
   that no library asset or material is yet. It shows in the trees as not started, but it has no column until it is added to the
   library (the library's tests allow built assets only), so it never holds a scene back, is never queued by a tree run, and its
   Work on this says what is needed instead. */
const isNewBlock = id => !!(BLK && BLK.nodes[id] && BLK.nodes[id].kind === "new");
const NEW_TEXT = "not started · new, not in the library yet";
// The mixes as a catalogue of their own (as1.js catsOf / catOf / thirdOf / assetKey read these for the "Mix" type).
const mixIds = () => BLK ? Object.keys(BLK.nodes).filter(id => BLK.nodes[id].kind === "planned") : [];
function mixCats() { return mixIds().length ? [[MIX_CAT, MIX_LABEL]] : []; }
function mixCat(c) { return c === MIX_CAT && mixIds().length ? { id: MIX_CAT, name: MIX_LABEL, items: mixIds().map(id => BLK.nodes[id].name) } : null; }
const mixIdOf = k => (BLK && k && BLK.byCol[MIX_TYPE + "|" + MIX_CAT + "|" + k.n]) || null;
// How each part of a mix is laid, in words (the reference prompt and the author's and reviewer's briefs share it).
function mixLinkLines(id) {
  return blkKids(id).map(e => { const p = e.params || {}, nm = blkName(e.block);
    return e.kind === "scatter" ? nm + " scattered at about " + p.density + " per square metre" + (e.why ? " (" + e.why + ")" : "")
      : e.kind === "layer" ? nm + " blended in " + String(e.use || "").replace(/^blend: /, "where ") + (e.why ? " (" + e.why + ")" : "")
      : nm + (p.join === "surface" ? " as the base surface" : " as the base") + (e.why ? " (" + e.why + ")" : ""); });
}
// The reference prompt of a mix (v1.5.71): its own note and how each part is laid, framed as a ground cover seen alone (as Short grass is):
// written from the catalogue, never by hand per mix.
function mixPrompt(k) {
  const id = mixIdOf(k), n = id && BLK.nodes[id]; if (!n) return "";
  const lead = canonStyle(k.style) === "photoreal" ? "Photo of " : styleName(k.style) + " render of ";
  return lead + n.name.toLowerCase() + ": " + String(n.note || "").replace(/\.$/, "") + ". Made of " + mixLinkLines(id).join("; ") + ". Seen from a standing person's eye height (1.7 m), looking down at the ground so it fills the whole frame: no sky, horizon or other scenery. Soft daylight, no text. " + styleName(k.style) + " reference for a mix assembled from its parts.";
}
/* The assembly lines of a mix column's author and reviewer briefs (as2.js; docs/ASSET_STUDIO_GUIDE.md "Mixes: built as an assembly"):
   the finished parts are used as their best rounds left them; only how they go together is worked on and judged. [] for any other column. */
function mixBriefLines(k, role) {
  if (!isMixCol(k)) return [];
  const id = mixIdOf(k); if (!id) return [];
  const part = e => { const cols = blockColsOf(e.block, k.style), b = cols.map(c => ({ c, t: typeof trustedBest === "function" ? (typeof trLocalBest === "function" ? trLocalBest(c) : trustedBest(c)).best : null /* local progress (trustsend.js) */ })).filter(x => x.t && x.t.score != null).sort((x, y) => y.t.score - x.t.score)[0];
    return "- " + blkName(e.block) + " (" + e.block + "), " + e.use + ": " + (b ? "best round " + b.t.n + " of column #" + b.c.id + ", " + b.t.score.toFixed(1) + " of 5" : "no scored round in this style yet"); };
  const head = "A MIX, BUILT AS AN ASSEMBLY: " + k.n + " (" + id + ") has no generator of its own. It is its finished parts laid together (catalog/procedural/blocks.json needs[\"" + id + "\"]); how each is laid: " + mixLinkLines(id).join("; ") + ".";
  if (role === "author") return [head, "Its parts, each finished and scored in its own column:"].concat(blkKids(id).map(part), [
    "- Use every part exactly as its best round left it (folded in the library). Never edit, re-author, re-render or re-score a part, its generator or its material, and never touch a part's column.",
    "- What you work on: only how the parts go together: the link params in catalog/procedural/blocks.json needs[\"" + id + "\"] (a scatter's density, scale, slope and height bands; a layer's blend, falloff and mask; a base's join), regenerated with node tools/procedural/gen_blocks.mjs, and the capture's view.",
    "- Build it with the engine's composer (crates/evani-procedural/src/compose.rs, compose::assemble on \"" + id + "\" over a flat test patch of ground, as crates/evani-procedural-lib/src/compose_tests.rs does) and capture it framed like the reference: eye height, looking down, the ground filling the frame, no sky or scenery.",
    "- Fold rule: a round folds only its link params (blocks.json and what gen_blocks.mjs writes from it), never anything inside a part.", ""]);
  return [head, "Score how the parts go together against the reference: spacing and density, scale, how they blend, how much of each shows. Each part is finished and scored in its own column: never score a part's own look, and never put a part's generator, material or texture in fixes. Fixes may only change how the parts are laid (the link params) or the view.", ""];
}
/* v1.5.119: the compose lines of any OTHER composite (a landscape, or a block made of blocks: not a mix, whose lines are above) in its author's
   and reviewer's briefs and in a resume: it is put together from its finished blocks, never with its own copy of one (Chris, 2026-11-22:
   Flat terrain drew its own turf and its own haze instead of using Turf and Distance fog). [] for a column with no blocks. */
function blocksBriefLines(k, role) {
  if (!BLK || !k || isMixCol(k) || k.t === "Mine") return [];
  const id = blockIdOf(k), kids = blkKids(id); if (!id || !kids.length) return [];
  const best = b => { let o = null; blockColsOf(b, k.style).forEach(c => { const t = typeof trustedBest === "function" ? (typeof trLocalBest === "function" ? trLocalBest(c) : trustedBest(c)).best : null; if (t && t.score != null && (!o || t.score > o.t.score)) o = { c, t }; }); return o; };
  const line = e => { const b = best(e.block), n = BLK.nodes[e.block] || {};
    return "- " + blkName(e.block) + " (" + e.block + (n.kind === "planned" ? ", a mix" : "") + "), " + e.use + ": " + (b ? "best round " + b.t.n + " of column #" + b.c.id + ", " + b.t.score.toFixed(1) + " of 5" : "no trusted score in this style yet") + (blockReady(e.block, k.style) ? "" : " (NOT at the goal yet: this column holds until it is)"); };
  const head = "COMPOSED FROM ITS BUILDING BLOCKS: " + k.n + " (" + id + ") is put together from its finished blocks (catalog/procedural/blocks.json needs[\"" + id + "\"]), each built and scored in its own column:";
  if (role === "author") return [head].concat(kids.map(line), [
    "- Compose the scene FROM these blocks, as their best rounds left them (folded in the library): their generators, materials and settings, read through the engine's composer (crates/evani-procedural/src/compose.rs, compose::assemble on \"" + id + "\").",
    "- Never draw your own version of a block: no own ground cover or turf where a turf or grass block exists, no own haze or fog where a fog block exists, no own sky where a sky block exists. If the engine can't read a block yet, say so in your round's steps (what is missing in the engine) instead of drawing a stand-in.",
    "- Never edit, re-author or re-score a block or its column. What you work on is this scene's own shape and how its blocks are laid on it (the link params in needs[\"" + id + "\"]).", ""]);
  return [head].concat(kids.map(line), ["- Check that every block above shows in the round as its own block (its turf, fog, sky...), not a stand-in the author drew. A missing block, or one drawn by hand instead of composed, is a fault: say which in wrong and fixes.", ""]);
}
// A mix's own scored rounds (in a style): once it has one, its own best round is what counts for it.
const mixOwnScored = (id, style) => blockColsOf(id, style).some(x => (x.rounds || []).some(r => r && r.score != null));
function blkUnder(id) { const out = new Set(), go = x => blkKids(x).forEach(c => { if (!out.has(c.block)) { out.add(c.block); go(c.block); } }); go(id); return out; } // every block under id
// The columns of a block in a style.
function blockColsOf(id, style) {
  const n = BLK && BLK.nodes[id]; if (!n || !n.t) return [];
  const st = canonStyle(style);
  return S.cols.filter(x => x.t === n.t && x.c === n.c && x.n === n.n && canonStyle(x.style) === st);
}
// The best trusted score of a block in a style (any of its columns), or null.
function blockScore(id, style) {
  let b = null;
  blockColsOf(id, style).forEach(x => { const t = typeof trustedBest === "function" ? (typeof trLocalBest === "function" ? trLocalBest(x) : trustedBest(x)).best : null /* local progress (trustsend.js) */; if (t && t.score != null && (b == null || t.score > b)) b = +t.score; });
  return b;
}
// A mix's parts in words ("Short grass and Soil, dark loam"), and the one sentence that says what a mix is and what is left to do (v1.5.71).
function mixParts(id) { const p = blkKids(id).map(x => blkName(x.block)); return p.length > 1 ? p.slice(0, -1).join(", ") + " and " + p[p.length - 1] : p[0] || "its parts"; }
function mixNote(id, style) {
  const head = "A mix of " + mixParts(id) + ": it is built by laying its finished parts together.";
  if (style == null) return head;
  const wait = blkKids(id).filter(x => !blockReady(x.block, style)).map(x => blkName(x.block));
  if (wait.length) return head + " Its parts come first: it can be put together once " + wait.join(" and ") + (wait.length === 1 ? " is" : " are") + " at the goal.";
  if (!mixOwnScored(id, style)) return head + " Its parts are done: Work on this sets up its column, and Go puts them together.";
  return head + " Its own best round counts now.";
}
function blockReady(id, style, memo) {
  memo = memo || {}; if (id in memo) return memo[id];
  memo[id] = false; // a cycle (the generator refuses them) can't loop here
  const n = BLK && BLK.nodes[id];
  // v1.5.119: every block, a mix included, is ready only at a trusted score at the goal (a mix's from its own assembled rounds; never its parts')
  const s = n ? blockScore(id, style) : null;
  const r = s != null && s >= blkGoal();
  memo[id] = r; return r;
}
// What a block is doing: { st: done | running | waiting | stopped | idle | none | planned | ready, text, cls, score, col }
function blockInfo(id, style) {
  const n = BLK.nodes[id], score = blockScore(id, style), cols = blockColsOf(id, style);
  if (n.kind === "new") return { st: "none", text: NEW_TEXT, cls: "", score: null, col: null };
  if (n.kind === "planned" && score == null && !cols.some(x => x.st === "running" || x.st === "queued")) { // a mix not put together yet
    const parts = blkKids(id).every(x => blockReady(x.block, style));
    return parts ? { st: "ready", text: cols.length ? "mix · parts done, column added" : "mix · parts done, not put together yet", cls: "", score, col: cols[0] || null } : { st: "planned", text: "mix · waits for its parts", cls: "", score, col: cols[0] || null };
  }
  if (score != null && score >= blkGoal()) return { st: "done", text: "done", cls: "done", score, col: cols[0] || null };
  const run = cols.find(x => x.st === "running" || x.st === "queued"), wait = cols.find(blkWaiting);
  if (run) return { st: "running", text: "running", cls: "run", score, col: run };
  if (wait) return { st: "waiting", text: "waiting for its blocks", cls: "wait", score, col: wait };
  if (cols.length) { const c = cols[0]; return { st: c.st === "idle" ? "idle" : "stopped", text: c.st === "idle" ? "column added, not started" : (PILL[c.st] || PILL.idle)[0], cls: c.st === "idle" ? "" : "max", score, col: c }; }
  return { st: "none", text: "not started", cls: "", score, col: null };
}
function blockReason(id, style) {
  const n = BLK.nodes[id];
  if (n.kind === "new") return "a new block its scene's reference shows (" + (n.note || n.name) + "): it is not in the library yet, so it has no column; it does not hold the scene back";
  if (n.kind === "planned" && !mixOwnScored(id, style)) { const m = blkKids(id).filter(x => !blockReady(x.block, style)).map(x => blkName(x.block)); return "a mix of " + mixParts(id) + ", not put together yet: " + (m.length ? "it can be put together once " + m.join(", ") + (m.length === 1 ? " is" : " are") + " done" : "its parts are done, so its own column puts them together next"); }
  const s = blockScore(id, style), I = blockInfo(id, style);
  return (s == null ? "no trusted score yet" : "best trusted score " + s.toFixed(1) + " of " + blkGoal().toFixed(1)) + " · " + I.text;
}
// The blocks directly under id that are not done: [{ block, name, why, reason }]
function blockingOf(id, style) {
  return blkKids(id).filter(x => !isNewBlock(x.block) && !blockReady(x.block, style)).map(x => ({ block: x.block, name: blkName(x.block), why: x.why, reason: blockReason(x.block, style) }));
}
// Every block under id that is not done and can have a column (asset or material), leaves first.
function missingUnder(id, style) {
  const out = [], seen = new Set();
  const go = x => { if (seen.has(x)) return; seen.add(x); blkKids(x).forEach(c => { if (!blockReady(c.block, style)) go(c.block); }); const n = BLK.nodes[x]; if (x !== id && n && n.kind !== "new" && !blockReady(x, style)) out.push(x); }; // v1.5.119: a mix not yet put together is missing too (it gets its column after its parts)
  go(id); return out;
}
const blockFresh = k => !(k.rounds && k.rounds.length); // never ran: a new launch
// v1.5.119: a column held for its blocks: idle before its first round, or stopped by blocksHold after a reviewed round.
const blkWaiting = k => !!(k && k.blockWait && (k.st === "idle" || (k.st === "stopped" && k.final === "stopped")));
// The blocks of k that are not done, or [] when k has none or isn't gated (My items).
function blkMissOf(k) {
  if (!BLK || !k || k.t === "Mine") return [];
  const id = blockIdOf(k); if (!id || !blkKids(id).length) return [];
  return blockingOf(id, k.style);
}
function blkWaitFor(k, miss) { k.blockWait = { at: (k.blockWait && k.blockWait.at) || Date.now(), missing: miss.map(x => x.block), ...(blockFresh(k) ? {} : { round: true }) }; }
/* begin()'s gate: true when the column waits for its blocks (nothing started). v1.5.119: every round, not only the first: a column with
   rounds that is Go'd (or resumed by itself) while its blocks are not all done waits too. */
function blocksGate(k) {
  const miss = blkMissOf(k);
  if (!miss.length) { delete k.blockWait; return false; }
  blkWaitFor(k, miss);
  const added = blocksQueue(k, true);
  k.stepNote = "Waiting for its building blocks: " + miss.map(x => x.name).join(", ") + (added.length ? ". Queued " + added.length + " new block column" + (added.length === 1 ? "" : "s") + "." : ".");
  goRefusedIf(k, "it waits for its building blocks: " + miss.map(x => x.name).join(", ") + ". It " + (blockFresh(k) ? "starts" : "carries on") + " by itself once they are at the goal.");
  if (typeof alog === "function") alog(k.id, "author", (blockFresh(k) ? "Not started" : "Not resumed") + ": its building blocks are not all at the goal (" + blkGoal().toFixed(1) + "): " + miss.map(x => x.name + " (" + x.reason + ")").join("; ") + ". It " + (blockFresh(k) ? "starts" : "carries on") + " by itself once they are.");
  return true;
}
function goRefusedIf(k, why) { if (!blockFresh(k) && typeof goRefused === "function") goRefused(k, why); } // a column with rounds: the plain reason shows on it (as1.js)
/* stopRule's gate after each reviewed round (v1.5.119; as1.js stopRule): a composite whose blocks are not all at the goal does not open its
   next round. It holds: stopped, stopKind "blocks", k.blockWait (blocksTick resumes it from its last round once they are), and its missing
   blocks get columns and start. true when it held. The goal and max rounds are checked before this (a finished column is finished). */
function blocksHold(k) {
  const miss = blkMissOf(k);
  if (!miss.length) return false;
  const names = miss.map(x => x.name).join(", ");
  k.st = "stopped"; k.final = "stopped"; k.phase = ""; k.stopKind = "blocks";
  k.stopWhy = "it waits for its building blocks (" + names + ") to reach the goal; it carries on from this round by itself once they are";
  blkWaitFor(k, miss);
  const added = blocksQueue(k, true);
  k.stepNote = "Waiting for its building blocks: " + names + (added.length ? ". Queued " + added.length + " new block column" + (added.length === 1 ? "" : "s") + "." : ".");
  if (typeof alog === "function") alog(k.id, "author", "Held after round " + ((k.rounds || []).length) + ": its building blocks are not all at the goal (" + blkGoal().toFixed(1) + "): " + miss.map(x => x.name + " (" + x.reason + ")").join("; ") + ". It carries on by itself once they are.");
  return true;
}
/* The blocks Go is waiting for (v1.5.60): exactly the gate's own test (blocksGate above), without starting or changing anything. A column
   that is running or queued is past the gate (its button is Stop). The Workshop card lists these above its Go row and hides Go while there
   are any: Go would do nothing but wait. Each: { block, name, why, reason, col } with col = the block's column in k's style, or null.
   v1.5.119: for a column with rounds too (every round is gated). */
function blocksUnmet(k) {
  if (!BLK || !k || k.t === "Mine" || k.st === "running" || k.st === "queued") return [];
  const id = blockIdOf(k); if (!id || !blkKids(id).length) return [];
  return blockingOf(id, k.style).map(x => Object.assign({ col: blockColsOf(x.block, k.style)[0] || null }, x));
}
const blkSig = new Map(); // column id → what its card last drew of the above (the clock repaints a card when it changes)
/* A column for every missing block under k (in k's style) that has none; with start, the blocks whose own blocks are done start through the
   normal Go (begin), the others wait. Returns the new columns. */
function blocksQueue(k, start) {
  const id = blockIdOf(k), added = []; if (!id) return added;
  missingUnder(id, k.style).forEach(b => {
    const n = BLK.nodes[b]; let col = blockColsOf(b, k.style)[0];
    if (!col) { if (!validAsset(n.t, n.c, n.n)) return; col = newCol(n.t, n.c, n.n, k.style); col.mode = "live"; added.push(col); }
    col.blockFor = Array.from(new Set((col.blockFor || []).concat([k.n]))).slice(0, 12);
    if (!start || !blockFresh(col) || col.st === "running" || col.st === "queued") return;
    if (blockingOf(b, col.style).length) col.blockWait = col.blockWait || { at: Date.now(), missing: blockingOf(b, col.style).map(x => x.block) };
    else if (typeof agentsOn === "function" && agentsOn()) { begin(col); }
    else col.blockWait = col.blockWait || { at: Date.now(), missing: [] }; // no helpers here: it starts with the next Go all
  });
  if (added.length && VIEW) renderCols();
  return added;
}
/* The clock (VIEW only): a waiting column whose blocks are now done starts (Go's path), or (v1.5.119) one held after a round resumes from
   its last round; a landscape column that already has rounds gets its missing blocks as idle columns once. */
let blkAt = 0;
function blocksTick(force) {
  if (!BLK || !VIEW || !BOOTED) return;
  const now = Date.now(); if (!force && now - blkAt < 5000) return; blkAt = now;
  let dirty = false;
  S.cols.slice().forEach(k => {
    if (blkWaiting(k) && !blkMissOf(k).length && (blockFresh(k) || (typeof canResume === "function" && canResume(k)))) { // a held column only resumes (never a fresh series that would clear its rounds)
      const held = !blockFresh(k);
      delete k.blockWait; if (k.stopKind === "blocks") { delete k.stopKind; delete k.stopWhy; }
      k.stepNote = "Its building blocks are done: " + (held ? "carrying on." : "starting.");
      if (typeof alog === "function") alog(k.id, "author", "Its building blocks reached the goal: the column " + (held ? "carries on from its last round." : "starts."));
      begin(k); paint(k); dirty = true;
    } else if (!blockFresh(k) && !k.blocksQueued && isLandscapeId(blockIdOf(k))) {
      k.blocksQueued = now; blocksQueue(k, false); dirty = true; // saved with the board: done once per column
    }
  });
  S.cols.forEach(k => { // v1.5.60: a card's required-blocks list (and its Go) follows its blocks as they reach the goal
    const sig = blocksUnmet(k).map(x => x.block + ":" + (x.col ? x.col.id : "")).join("|");
    if (blkSig.get(k.id) !== sig) { const had = blkSig.has(k.id); blkSig.set(k.id, sig); if (had) paint(k); }
  });
  if (dirty) { save(); paintRev(); }
  if (BT.open) paintBlockTree();
  if (typeof xtTick === "function") xtTick(); // the big tree window (tree.js)
}
/* ---------- drawing ---------- */
function blocksBox(k) {
  if (!BLK) return "";
  const id = blockIdOf(k), kids = blkKids(id), parts = [];
  if (kids.length) {
    const all = new Set(), go = x => blkKids(x).forEach(c => { if (!all.has(c.block)) { all.add(c.block); go(c.block); } }); go(id);
    const done = Array.from(all).filter(b => blockReady(b, k.style)).length, miss = blockingOf(id, k.style);
    parts.push('<div class="bkh"><b>Building blocks</b><span class="bkacts"><button class="lk" data-blk-pop title="Open the tree in a big window: top-down, pick any item on the left, right-click a block to work on it">Open tree</button><button class="lk" data-blk-open title="Show the tree of blocks this ' + (isLandscapeId(id) ? "landscape" : "block") + ' is made of in the small view under the top bar">Small view</button></span><span class="small bkcount">' + done + " of " + all.size + " done</span></div>");
    const live = k.st === "running" || k.st === "queued"; // v1.5.119: a running column finishes its round, then holds
    if (miss.length) parts.push('<div class="small bkmiss">' + (blkWaiting(k) ? "<b>Waiting for:</b> " : live ? "<b>Still missing:</b> " : "<b>Go waits for:</b> ") + miss.map(x => esc(x.name)).join(", ") + (live ? " (it holds after this round until they are done)" : "") + "</div>");
    else parts.push('<div class="small bkok">All its blocks are at the goal.</div>');
    if (blkWaiting(k)) parts.push('<button class="lk" data-blk-stop title="It won\'t ' + (blockFresh(k) ? "start" : "carry on") + ' by itself; Go checks its blocks again">Don\'t ' + (blockFresh(k) ? "start" : "carry on") + " by itself</button>");
  }
  if (k.blockFor && k.blockFor.length) parts.push('<div class="small bkfor">Block for: ' + esc(k.blockFor.join(", ")) + "</div>");
  return parts.length ? '<div class="blocks" data-blocks="1">' + parts.join("") + "</div>" : "";
}
function blocksWire(body, k) {
  const o = body.querySelector("[data-blk-open]"); if (o) o.onclick = () => openBlockTree(k.id);
  const p = body.querySelector("[data-blk-pop]"); if (p) p.onclick = () => { if (typeof openTreeExplorer === "function") openTreeExplorer(k.id); }; // the big tree window (tree.js)
  const s = body.querySelector("[data-blk-stop]"); if (s) s.onclick = () => { const kk = colById(k.id) || k; delete kk.blockWait; kk.stepNote = ""; paint(kk); save(); };
}
// A landscape picked in a column's item list opens its tree (the "top column dropdown", Chris's placement).
function blocksPicked(k) { if (BLK && isLandscapeId(blockIdOf(k))) openBlockTree(k.id); else if (BT.open && BT.col === k.id) closeBlockTree(); }
const BT = { open: false, col: null };
function openBlockTree(colId) { BT.open = true; BT.col = colId; paintBlockTree(); const p = $("#blockPanel"); if (p && p.scrollIntoView) p.scrollIntoView({ block: "nearest" }); }
function closeBlockTree() { BT.open = false; const p = $("#blockPanel"); if (p) { p.hidden = true; p.innerHTML = ""; } }
function btCard(id, style, why, root) {
  const n = BLK.nodes[id], I = blockInfo(id, style), kind = n.kind === "planned" ? "planned" : n.kind === "material" ? "material" : isLandscapeId(id) ? "landscape" : "asset";
  const sc = I.score != null ? stars(I.score) : '<span class="small">' + (n.kind === "planned" ? "not put together yet" : "no trusted score") + "</span>";
  return '<div class="btcard ' + kind + (root ? " root" : "") + " st-" + I.st + '"' + (why ? ' title="' + esc(n.name + " → why it helps: " + why) + '"' : "") + ' data-bt="' + esc(id) + '"' + (I.col ? ' data-btcol="' + I.col.id + '"' : "") + ">" +
    '<div class="btn1"><span class="btname">' + esc(n.name) + '</span><span class="btkind">' + (kind === "planned" ? "mix" : kind) + "</span></div>" +
    '<div class="btn2"><span class="pill ' + I.cls + '">' + esc(I.text) + "</span>" + (I.col ? '<span class="small">#' + I.col.id + "</span>" : "") + "</div>" +
    '<div class="btn3">' + sc + "</div>" + (why && !root ? '<div class="btwhy">' + esc(why) + "</div>" : "") + "</div>";
}
// A scene inside a scene (scene_elements.json) is one card here too: its own tree opens from its own column or the big tree window.
const btFolded = (id, depth, path) => path.includes(id) || (depth > 0 && isLandscapeId(id));
function btNode(id, style, why, depth, path, edge, parent) {
  const kids = btFolded(id, depth, path) ? [] : blkKids(id), p = path.concat([id]);
  const use = edge ? '<span class="btedge k-' + edge.kind + (edge.typed ? "" : " dflt") + '" data-btedge="' + edge.kind + '" title="' + esc(blkUseTitle(edge, parent)) + '">' + esc(edge.use) + "</span>" : "";
  return '<div class="btnode">' + (kids.length ? '<div class="btkids' + (kids.length === 1 ? " one" : "") + '">' + kids.map(x => btNode(x.block, style, x.why, depth + 1, p, x, id)).join("") + "</div>" : "") + btCard(id, style, why, depth === 0) + use + "</div>";
}
// How many levels the small tree has (the card widths share the panel's width between them: blocks.css, --bd).
function btDepth(id, path) { const p = path.concat([id]), k = btFolded(id, path.length, path) ? [] : blkKids(id); return 1 + Math.max(0, ...k.map(x => btDepth(x.block, p))); }
function paintBlockTree() {
  const P = $("#blockPanel"); if (!P) return;
  const k = colById(BT.col), id = k && blockIdOf(k);
  if (!BT.open || !k || !id || !BLK) { P.hidden = true; P.innerHTML = ""; return; }
  const L = BLK.landscapes[id], miss = blockingOf(id, k.style), all = new Set(), go = x => blkKids(x).forEach(c => { if (!all.has(c.block)) { all.add(c.block); go(c.block); } }); go(id);
  const done = Array.from(all).filter(b => blockReady(b, k.style)).length;
  const others = L ? Object.keys(BLK.landscapes).filter(o => o !== id).map(blkUnder) : [];
  const shared = Array.from(all).filter(b => others.some(u => u.has(b)));
  // The heading: the title and its buttons on the first line (the buttons wrap under the title before anything is cut off), the
  // status on its own line below it, so neither squeezes the other (v1.5.35 layout fix: it used to be one crowded line with no Open tree).
  const head = '<div class="bth"><div class="bthrow"><b class="bthtitle">Building blocks · ' + esc(k.n) + " · " + esc(styleName(k.style)) + '</b><span class="bthacts">' +
    '<button data-bt-pop title="Open the tree in a big window: top-down, pick any item on the left, right-click a block to work on it">Open tree</button>' +
    (missingUnder(id, k.style).some(b => !blockColsOf(b, k.style).some(c => c.st === "running" || c.st === "queued")) ? '<button data-bt-queue title="Add a column for every missing block and start those whose own blocks are done">Start the missing blocks</button>' : "") +
    '<button class="x" data-bt-close aria-label="Close the building-block tree">✕</button></span></div><span class="small bthsub">column #' + k.id + " · " + done + " of " + all.size + " blocks at the goal (" + blkGoal().toFixed(1) + ")" + (L ? " · worked out from its " + esc(L.evidence === "picture" ? "reference picture" : L.evidence === "framing" ? "framing" : "name only") : "") + "</span></div>";
  const draft = BLK.draft ? '<div class="small btdraft">' + esc(BLK.draft) + "</div>" : "";
  const status = miss.length
    ? '<div class="btblock"><b>' + (blkWaiting(k) ? (blockFresh(k) ? "Waiting: it starts by itself once these are done" : "Held: it carries on by itself once these are done") : k.st === "running" || k.st === "queued" ? "Still missing (it holds after this round until these are done)" : "Go waits until these are done") + ":</b><ul>" + miss.map(x => "<li><b>" + esc(x.name) + "</b>: " + esc(x.reason) + ' <span class="small">· why it is needed: ' + esc(x.why) + "</span></li>").join("") + "</ul></div>"
    : '<div class="btblock ok"><b>All its blocks are at the goal:</b> Go starts it as normal.</div>';
  const legend = '<div class="small btleg">Leaves on the left, ' + esc(k.n) + ' on the right. Each link says how the block is used: <span class="btkey k-layer">blend</span> a material layer painted onto its parent\'s surface where the mask holds, <span class="btkey k-scatter">scatter</span> copies spread over it, <span class="btkey k-base">base</span> part of its shape or its surface. A block shared with other landscapes shows under each of them' + (shared.length ? " (here: " + esc(shared.map(blkName).join(", ")) + ")" : "") + ". Hover a block for why it helps; click one with a column to go to it.</div>";
  const html = head + draft + '<div class="bttree" style="--bd:' + btDepth(id, []) + '" role="tree" aria-label="Building blocks of ' + esc(k.n) + '">' + btNode(id, k.style, "", 0, []) + "</div>" + status + legend;
  P.hidden = false;
  const sc = P.querySelector(".bttree"), x = sc ? sc.scrollLeft : 0;
  if (typeof morph === "function") morph(P, html); else P.innerHTML = html;
  const sc2 = P.querySelector(".bttree"); if (sc2 && x) sc2.scrollLeft = x;
  const c = P.querySelector("[data-bt-close]"); if (c) c.onclick = closeBlockTree;
  const o = P.querySelector("[data-bt-pop]"); if (o) o.onclick = () => { if (typeof openTreeExplorer === "function") openTreeExplorer(BT.col); }; // the big tree window (tree.js)
  const q = P.querySelector("[data-bt-queue]"); if (q) q.onclick = () => { const kk = colById(BT.col); if (!kk) return; blocksQueue(kk, true); paintAll(); save(); paintBlockTree(); };
  P.querySelectorAll("[data-btcol]").forEach(e => { e.onclick = () => { const el = colEl({ id: +e.getAttribute("data-btcol") }); if (el && el.scrollIntoView) { el.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" }); el.classList.add("bthl"); setTimeout(() => el.classList.remove("bthl"), 1600); } }; });
}
/* ---------- for agents: the "blocks" read and the columns read's fields ---------- */
function blocksFacts(k) {
  const id = blockIdOf(k); if (!BLK || !id || !blkKids(id).length) return k.blockFor ? { block_for: k.blockFor } : {};
  const miss = blockingOf(id, k.style);
  return Object.assign({ blocks_ready: !miss.length }, miss.length ? { blocked_by: miss.map(x => x.name + ": " + x.reason) } : {}, blkWaiting(k) ? { waiting_for_blocks: true } : {}, k.blockFor ? { block_for: k.blockFor } : {});
}
function blocksRead() {
  if (!BLK) return { error: "no building-block data in this tab" };
  const styles = id => Array.from(new Set(["photoreal"].concat(S.cols.filter(x => blockIdOf(x) === id).map(x => canonStyle(x.style)))));
  return { goal: blkGoal(), draft: BLK.draft, landscapes: Object.keys(BLK.landscapes).flatMap(id => styles(id).map(st => ({
    landscape: blkName(id), asset_key: id, style: st, ready: !blockingOf(id, st).length, evidence: BLK.landscapes[id].evidence,
    blocking: blockingOf(id, st).map(x => ({ block: x.name, id: x.block, why: x.why, reason: x.reason, use: (blkKids(id).find(c => c.block === x.block) || {}).use || "" })),
    columns: S.cols.filter(x => blockIdOf(x) === id && canonStyle(x.style) === st).map(x => x.id),
  }))) };
}
(function blocksRegister() {
  const E = typeof window !== "undefined" && window.evani;
  if (!E || typeof E.handleRead !== "function") return;
  E.handleRead("blocks", async () => withState(() => plain(blocksRead()), false));
})();
