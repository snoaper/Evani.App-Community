"use strict";
/* Local packs (v1.5.74; docs/EVANI_COMMONS.md "Load in Evani.dev"). Loaded after loadindev.js; the same scope.
   The owner (Chris, 2026-11-14): "when something's been created, then clicking that load should packet it if it's not already packet. But
   everything should be packeted. That's now basic that when you finish your round, you packet it ... so that it's ready to be loaded in
   Evani Dev", and on a card: "Items should get packed every time the reach a new level".
   - A new level: a column's best finished round changes (a round with an independent score that becomes its best: apBest, the same ranking
     as auto-send's, any reviewer), which includes the round that brings it to its goal ("done"). The tab then packs that round ON THIS
     COMPUTER by itself: the packer's own brief (packBrief, the same export command, triangle stats and checks), but it posts nothing to the
     tab and sends nothing: the package and its load plan simply appear in evani/commons/out, where the tab finds them (apDisk). It never
     touches the send record (CM.sent) or the column's Pack/Share box (CM.pkgs), so a local pack can never start a send.
   - One local packer at a time, only inside an open run, only when the tab has a free helper place, and after any send waiting for its
     packer (sends go first). A packer that ends without a package is tried once more (AP_TRIES), then the round waits for the next level;
     since v1.5.109 the tries are counted per round (AP.tried) and a brief its packer refused is never sent again unchanged.
   - Pressing Load in Evani.dev on an item with a finished round but no package packs it the same way, at once (the owner's click).
   - A load plan that is stale or can't be used is written again by a small fixer helper (cargo xtask commons load-plan, then load-scan
     --repair): pressing Load starts it, and so does Evani.App refusing a load for its plan. Never "pack it again" by hand.
   Evani.App opens a load only from the owner's own click; since 1.5.80 the click asks for a one-shot grant (loadindev.js, evani.commons.loadInDevAfter),
   so a pack or fix that the Load click started opens the load by itself when it ends (ldAfterRun, called from apBoot). A pack the tab starts by itself
   (via "level") never asks for a grant and never loads anything. Without the grant the panel asks for one more press of Load, as in 1.5.74. */
const AP = { disk: {}, diskAt: 0, listing: null, man: {}, runs: {}, busy: false };
const AP_STORE = "evani.commons.localpack.v1", AP_LIMIT = 45 * 60000, AP_TICK = 60000, AP_TRIES = 2, AP_DISK_EVERY = 30000;
const AP_DIR = /^([a-z0-9-]+)@([a-z0-9-]+)-([0-9a-f]{12})$/;
function apLoadRuns() { try { const v = JSON.parse(localStorage.getItem(AP_STORE) || "{}"); AP.runs = v && typeof v === "object" ? v : {}; } catch (e) { AP.runs = {}; } apLoadTried(); apLoadKept(); }
function apSaveRuns() { try { localStorage.setItem(AP_STORE, JSON.stringify(AP.runs)); } catch (e) { /* kept in memory */ } apKeep(); }
/* v1.5.109: each round's local-pack tries, kept apart from AP.runs. Before, the tries lived on AP.runs[column], which the column's next run
   of any kind replaces: a load-plan fixer in between (or a Load click's packer) set the count back to 1, so the tick sent the very same
   brief again and again after the same refusal (Soil round 3 and Snow round 1: four identical briefs each). Now a round's record
   (column:round) counts every pack of it, keeps the brief's fingerprint and how its last packer ended, and the tick:
   - never packs a round AP_TRIES times or more (whatever ran in between, across reloads);
   - never sends a brief identical to one whose packer already ended without a package and said why (a refusal): the same brief only
     meets the same refusal. A packer that ended without a word (it crashed or was cut off) is still tried once more.
   The owner's own Load click still packs at once (his click). */
const AP_TRIED_STORE = "evani.commons.localpack.tried.v1", AP_TRIED_KEEP = 300;
AP.tried = {};
function apLoadTried() { try { const v = JSON.parse(localStorage.getItem(AP_TRIED_STORE) || "{}"); AP.tried = v && typeof v === "object" ? v : {}; } catch (e) { AP.tried = {}; } }
function apTrimTried() {
  const ks = Object.keys(AP.tried);
  if (ks.length > AP_TRIED_KEEP) ks.sort((a, b) => (AP.tried[a].at || 0) - (AP.tried[b].at || 0)).slice(0, ks.length - AP_TRIED_KEEP).forEach(x => { delete AP.tried[x]; });
}
function apSaveTried() {
  apTrimTried();
  try { localStorage.setItem(AP_TRIED_STORE, JSON.stringify(AP.tried)); } catch (e) { /* kept in memory */ }
  apKeep();
}
/* v1.5.123 (Evani.Dev, 2026-11-22: Turf · Voxel #87 round 1, 16,106,700 triangles, refused at the 100,000 limit five times; the brief never
   said "try 2"). The 5 Whys: a reopened tab packed round 1 again a minute after it loaded (tab-open 15:00:00, brief 15:01:09). Why? Its
   tries record was empty. Why? AP.runs and AP.tried lived in localStorage, and a custom tab's page is served "sandbox allow-scripts"
   (customTabsCore.ts): an opaque origin, where localStorage throws, so both were memory only and every reload forgot them. Now they are
   kept in the tab's own storage (Evani.App's, key AP_KEEP) as well: read at boot and before each tick, merged (the most tries, every
   refusal kept), written by the visible copy only (one writer: the hidden copy never packs). localStorage stays as a best-effort copy. */
const AP_KEEP = "localpack";
let AP_KEEP_CHAIN = Promise.resolve(), AP_KEEP_JSON = "";
AP.ready = null;
function apMergeKept(v) {
  if (!v || typeof v !== "object") return;
  const runs = v.runs && typeof v.runs === "object" ? v.runs : {}, tried = v.tried && typeof v.tried === "object" ? v.tried : {};
  Object.keys(runs).forEach(id => { const a = AP.runs[id], b = runs[id]; if (!b || typeof b !== "object") return; if (!a || (b.at || 0) > (a.at || 0)) AP.runs[id] = b; else if (a.at === b.at && b.ended && !a.ended) a.ended = b.ended; });
  Object.keys(tried).forEach(x => {
    const a = AP.tried[x], b = tried[x]; if (!b || typeof b !== "object") return;
    if (!a) { AP.tried[x] = b; return; }
    const keep = (+b.tries || 0) > (+a.tries || 0) || ((+b.tries || 0) === (+a.tries || 0) && (b.at || 0) > (a.at || 0)) ? Object.assign({}, a, b) : Object.assign({}, b, a);
    keep.tries = Math.max(+a.tries || 0, +b.tries || 0);
    if (!keep.unpackable && (a.unpackable || b.unpackable)) keep.unpackable = a.unpackable || b.unpackable; // a round marked can't-be-packed stays so
    AP.tried[x] = keep;
  });
}
async function apReadKept() { const E = window.evani; if (!(E && E.storage && typeof E.storage.get === "function")) return; try { apMergeKept(await E.storage.get(AP_KEEP)); } catch (e) { /* the memory copy is used */ } }
function apLoadKept() { AP.ready = apReadKept(); return AP.ready; }
function apKeep() {
  const E = window.evani;
  if ((typeof VIEW !== "undefined" && !VIEW) || !(E && E.storage && typeof E.storage.set === "function")) return AP_KEEP_CHAIN; // one writer: the visible copy
  AP_KEEP_CHAIN = AP_KEEP_CHAIN.then(async () => {
    await apReadKept(); // another copy's record first: a write never drops its tries
    apTrimTried();
    const snap = { v: 1, runs: AP.runs, tried: AP.tried }, json = JSON.stringify(snap);
    if (json === AP_KEEP_JSON) return;
    for (let i = 0; i < 4; i++) { try { await E.storage.set(AP_KEEP, snap); AP_KEEP_JSON = json; return; } catch (e) { if (!(e && (e.code === -32005 || e.code === -32009))) return; await new Promise(r => setTimeout(r, 1000 * (i + 1))); } }
  }).catch(() => {});
  return AP_KEEP_CHAIN;
}
/* v1.5.123: a refusal that won't change on retry makes the round unpackable for good, with its reason (shown on Load in Evani.dev):
   a refusal that names a lasting cause (AP_FOREVER_RE: the triangle limit, "for good", another reference), or any refusal its packer
   gave on its last try (AP_TRIES), or the same brief refused again. It is never briefed again by the tab. A round refused for its SIZE
   (over the triangle limit, by the tab's own count or the packer's words) is the round's own fault: the tab packs the best round below
   it that can be packed (apPackable), and the owner's Load click packs that one too, never the oversized one (the export refuses it for
   good, as overlimit.js says). Any other refusal is the item's (a later round would meet it too): the column waits for its next level,
   as before, and the owner's own Load click may still pack it. */
const AP_FOREVER_RE = /triangles?\b[^.]{0,120}\b(limit|budget)|over the [^.]{0,40}(limit|budget)|for good|can.?not be packed|can.t be packed|never be packed|won.t (change|pass)|made against a different reference/i;
const AP_SIZE_RE = /triangles?\b[^.]{0,120}\b(limit|budget)|over the [^.]{0,40}triangle|triangle (limit|budget)/i;
function apUnpackable(k, r) { const t = k && r ? AP.tried[apTryKey(k, r)] : null; return t && t.unpackable ? t.unpackable : null; }
// The round's own size keeps it out (over the limit by the tab's count, or its packer said so): { why } or null.
function apTooBig(k, r) { const o = apOver(k, r); if (o) return { why: o.text }; const u = apUnpackable(k, r); return u && u.size ? u : null; }
// Why a round is not packed by itself now (over the limit, marked unpackable, or tried enough), else "".
function apBlocked(k, r) {
  const o = apOver(k, r); if (o) return o.text;
  const u = apUnpackable(k, r); if (u) return "can't be packed: " + u.why;
  const t = AP.tried[apTryKey(k, r)];
  return t && (+t.tries || 0) >= AP_TRIES ? "packed " + t.tries + " times without a package" : "";
}
// The rounds that count as a level, best first (apBest's ranking).
function apRanked(k) {
  return (k && k.rounds || []).filter(r => r && r.score != null && !r.strat && !r.self && r.reviewer && r.reviewer.model && !(r.cat && !r.cat.became && !(typeof srGoalMet === "function" && srGoalMet(k, r))))
    .slice().sort((a, b) => sendPts(b) - sendPts(a) || (b.n || 0) - (a.n || 0));
}
// The column's round to pack: its best round, or, past the rounds too big to pack, the best one below them. A round with a package
// already is the level (returned as it is). Whether the tick may brief it now is apBlocked's answer.
function apPackable(k) {
  for (const r of apRanked(k)) { if (apHasPkg(k, r)) return r; if (!apTooBig(k, r)) return r; }
  return null;
}
// The rounds of an item that can't be packed, with why: [{ k, r, why }] (the Load panel says them).
function apUnpackableOf(it, style) {
  const out = [];
  xtCols(it, style).forEach(k => apRanked(k).forEach(r => { const o = apOver(k, r), u = apUnpackable(k, r); if (o || u) out.push({ k, r, why: o ? o.text : u.why }); }));
  return out;
}
// The round's own identity, not just its number (Evani.App review, 1.5.110): a fresh Go starts the column's rounds at 1 again and a column
// can change item, so "column:round" alone would let an old round's count stop a new round 1 from ever packing on its own.
const apTryKey = (k, r) => k.id + ":" + (r && r.n) + "|" + (typeof itemKeyOf === "function" ? itemKeyOf(k) : k.n + "@" + k.style) + (r && r.openedAt ? "|" + r.openedAt : "");
// A short fingerprint of a brief (the same brief gives the same one).
function apSig(s) { let h = 5381; s = String(s || ""); for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(16) + ":" + s.length; }
// The round's last packer ended without a package and said why: its words (a refusal), else "".
function apRefused(k, r) {
  const t = AP.tried[apTryKey(k, r)];
  return t && t.ended && t.said && !apHasPkg(k, r) ? t.said : "";
}
// A run is live until its helper ends (agent "result") or AP_LIMIT passes.
const apLive = r => !!r && !r.ended && Date.now() - (r.at || 0) < AP_LIMIT;

/* ---------- which round is a column's level ---------- */
// The column's best finished round: an independent score (any reviewer; the author's own never counts), a categories round only once it
// became the best version or reached the goal, the latest of equal bests. The same ranking as auto-send's trustedBest, without the trust list.
function apBest(k) {
  let best = null;
  (k && k.rounds || []).forEach(r => {
    if (!r || r.score == null || r.strat || r.self || !(r.reviewer && r.reviewer.model)) return;
    if (r.cat && !r.cat.became && !(typeof srGoalMet === "function" && srGoalMet(k, r))) return;
    if (!best || sendPts(r) > sendPts(best) || (sendPts(r) === sendPts(best) && (r.n || 0) >= (best.n || 0))) best = r;
  });
  return best;
}
// The item's column and round to pack: of its columns in the style, the one with the best finished round. { k, r } or null.
function apItemBest(it, style) {
  if (!it || !sendKind(it)) return null;
  let out = null;
  xtCols(it, style).forEach(k => { const r = apPackable(k); if (r && (!out || sendPts(r) > sendPts(out.r))) out = { k, r }; }); // v1.5.123: the best round that can be packed
  return out;
}

/* ---------- the packages on disk (evani/commons/out) ---------- */
// Lists the pack output folder (at most every AP_DISK_EVERY) and reads each new package's commons.json once.
async function apDiskRefresh(force) {
  const E = window.evani;
  if (!(E && E.files && typeof E.files.list === "function" && typeof E.files.read === "function")) return AP.disk;
  if (!force && Date.now() - AP.diskAt < AP_DISK_EVERY) return AP.disk;
  if (AP.listing) return AP.listing;
  AP.listing = (async () => {
    try {
      const l = await E.files.list(LD_OUT), names = ((l && l.entries) || []).filter(en => en && en.name && /^(folder|dir|directory)$/.test(String(en.type))).map(en => String(en.name)).filter(n => AP_DIR.test(n));
      const disk = {};
      for (const n of names) {
        if (!AP.man[n]) {
          try { const m = JSON.parse((await E.files.read(LD_OUT + "/" + n + "/commons.json", "text")).text); AP.man[n] = { key: String(m.asset && m.asset.key || ""), style: canonStyle(String(m.asset && m.asset.style || "photoreal")), round: +(m.version && m.version.round) || 0, column: m.version && m.version.column != null ? +m.version.column : null, score: m.score && m.score.value != null ? +m.score.value : null, hash: String(m.content_hash || "") }; }
          catch (e) { continue; } // still being written, or not a package: looked at again next time
        }
        disk[n] = AP.man[n];
      }
      AP.disk = disk; AP.diskAt = Date.now();
    } catch (e) { AP.diskAt = Date.now(); }
    finally { AP.listing = null; }
    return AP.disk;
  })();
  return AP.listing;
}
// The packages on disk of an asset in a style: [{ folder, round, column, score, hash }], newest round first.
function apDiskPkgs(key, style) {
  const st = canonStyle(style);
  return Object.keys(AP.disk).map(n => Object.assign({ folder: LD_OUT + "/" + n }, AP.disk[n])).filter(p => p.key === key && p.style === st).sort((a, b) => b.round - a.round);
}
// Has round r of column k a package already (the column's box, a send's, or one on disk)?
function apHasPkg(k, r) {
  const P = CM.pkgs && CM.pkgs[k.id];
  if (P && P.folder && P.round === r.n && P.state !== "packing" && P.state !== "failed") return true;
  if (Object.keys(CM.sent || {}).some(x => { const e = CM.sent[x]; return e && e.item === itemKeyOf(k) && e.round === r.n && typeof e.folder === "string" && e.folder; })) return true;
  return apDiskPkgs(libKey(k), k.style).some(p => p.round === r.n && (p.column == null || p.column === k.id) && (p.score == null || r.score == null || Number(p.score) === Number(r.score)));
}

/* ---------- the briefs ---------- */
// The packer's own brief, with its first line (who it is, what happens after) and its posting step changed: nothing is posted or sent.
function apPackBrief(k, r, views) {
  const out = [];
  packBrief(k, r, views).split("\n").forEach((l, i) => {
    if (i === 0) { out.push("You are the Evani.commons LOCAL PACKER for Evani.commons column #" + k.id + " (" + k.n + " · " + styleName(k.style) + "), started by the Evani.commons tab. One job: pack round " + r.n + " ON THIS COMPUTER, so it can be loaded in Evani.dev (its loadable version, the load plan, is written beside the package). Nothing is sent: you upload, share and post nothing, and never ask anyone about sending; the tab's own send rules are not part of this job."); return; }
    // v1.5.110 (Evani.Dev d7aafb09): --local-only skips only the certification check; the package is marked local_only and can never
    // be sent (commons submission and Evani.App both refuse it). Soil r3 and Snow r1 were refused four times each without it.
    if (/^2\. Run: cargo xtask commons export /.test(l) && l.indexOf(" --local-only") < 0) {
      out.push(l.replace(/ --out evani\/commons\/out/, " --local-only --out evani/commons/out"));
      out.push("   --local-only: this pack is for Load in Evani.dev only. It skips the certification check (nothing here is certified or sent), and the package is marked local_only so it can never be sent. Keep --out evani/commons/out: Load in Evani.dev looks there.");
      return;
    }
    if (/^3\. /.test(l)) {
      out.push("3. Run: cargo xtask commons load-scan --repair (it checks every package's load plan in evani/commons/out by the rules Evani.App's load uses and writes any missing or unusable one again beside its package; it changes no package). Then run: cargo xtask commons load-scan and quote its last line in your reply.");
      out.push("3b. Do NOT post commons_packaged or any other tab action: the tab finds the new package in evani/commons/out by itself. On a refusal or failure, say it in your reply, word for word. The load plans load-scan writes sit beside the packages in evani/commons/out: that is allowed.");
      return;
    }
    out.push(l);
  });
  return out.join("\n");
}
function apPlanBrief(k, folder) {
  return [
    "You are the Evani.commons LOAD-PLAN FIXER for Evani.commons column #" + k.id + " (" + k.n + " · " + styleName(k.style) + "), started by the Evani.commons tab. One job: write the load plan (the loadable version) of the package " + folder + " again, so Load in Evani.dev can open it.",
    "",
    "STEPS (in " + projWord() + ")",
    "1. Run: cargo xtask commons load-plan " + folder + "  (through " + runLowCmd() + " if it has to build first).",
    "2. Run: cargo xtask commons load-scan --repair, then cargo xtask commons load-scan, and quote that last line in your reply.",
    "3. End your turn. Nothing is sent: never upload, publish, share or pack anything, never post a tab action, never change any other file (the plans sit beside the packages in evani/commons/out), never start helpers, never ask anyone. No GitHub.",
  ].concat(safetyLines()).join("\n");
}

/* ---------- starting them ---------- */
// Starts a local packer (kind "pack") or plan fixer (kind "plan"). Returns "" when started, else the plain reason it waits.
async function apStart(kind, k, r, folder, via) {
  const prev = AP.runs[k.id];
  try {
    if (AP.ready) await AP.ready; // the kept record first (v1.5.123): a reopened tab knows what was tried
    const tk = kind === "pack" && r ? apTryKey(k, r) : "", t0 = tk ? AP.tried[tk] : null, tries0 = t0 ? +t0.tries || 0 : 0;
    // v1.5.123: a round marked unpackable is never briefed again by the tab; nor by a click when it is too big (the export refuses it for good)
    if (t0 && t0.unpackable && (via !== "click" || t0.unpackable.size)) return "round " + r.n + " can't be packed: " + String(t0.unpackable.why || "").slice(0, 200);
    // A tick (not the owner's click) never packs a round AP_TRIES times, whatever ran on the column in between.
    if (tk && via !== "click" && tries0 >= AP_TRIES) return "it was packed " + tries0 + " times already without a package; the next level packs again";
    if (via === "click" && typeof cmEnsureRun === "function") await cmEnsureRun(); // inside the owner's click: a run must be open
    const title = kind === "plan" ? "Evani.commons: load plan of #" + k.id + " " + k.n + " · " + styleName(k.style) + " (nothing is sent)" : "Evani.commons: local pack #" + k.id + " " + k.n + " · " + styleName(k.style) + " round " + r.n + " (for Load in Evani.dev; nothing is sent)" + (tries0 ? ", try " + (tries0 + 1) : "");
    const brief = kind === "plan" ? apPlanBrief(k, folder) : apPackBrief(k, r, await packViews(k, r));
    const sig = tk ? apSig(brief) : "", said = tk ? apRefused(k, r) : "";
    // The same brief after its refusal only meets the same refusal: not sent again (the owner's click still packs).
    if (tk && via !== "click" && said && t0.sig === sig) {
      if (tries0 < AP_TRIES) { t0.tries = AP_TRIES; t0.stoppedAt = Date.now(); }
      if (AP_REFUSAL_RE.test(said)) t0.unpackable = { why: String(said).slice(0, 300), at: Date.now(), ...(AP_SIZE_RE.test(said) ? { size: true } : {}) };
      apSaveTried(); // v1.5.123: the same brief only meets the same refusal
      return "its packer refused this round with the same brief already (" + String(said).slice(0, 160) + "); it isn't sent again, the next level packs again";
    }
    const st = await cmStart(kind === "plan" ? "lplan" : "lpack", k, title, brief);
    AP.runs[k.id] = { kind, round: r ? r.n : prev && prev.round || 0, folder: folder || "", at: Date.now(), agent: String((st && st.agentId) || ""), via, tries: tk ? tries0 + 1 : 1 };
    apSaveRuns();
    if (tk) { AP.tried[tk] = { tries: tries0 + 1, sig, agent: AP.runs[k.id].agent, at: Date.now(), via, col: k.id, round: r.n }; apSaveTried(); }
    return "";
  } catch (e) {
    if (typeof startBusy === "function" && startBusy(e)) return "every helper place is taken just now; it starts when one is free";
    if (e && e.code === RPC_CLICK) return "Evani.App starts it only inside a run: press Load in Evani.dev again";
    return "it couldn't start: " + (typeof whyFailed === "function" ? whyFailed(e) : String((e && e.message) || e));
  }
}
// v1.5.78: a round over the server's triangle limit is never packed (overlimit.js), here either: the export would refuse it anyway.
const apOver = (k, r) => (typeof olOver === "function" && k && r ? olOver(k, r) : null);
const apPackLocal = (k, r, via) => { const o = apOver(k, r); return o ? Promise.resolve(o.text + ", so it is not packed; the next round brings the mesh within the limit") : apStart("pack", k, r, "", via); };
const apFixPlan = (k, folder, via) => apStart("plan", k, null, folder, via);
// The item's local pack or fix in progress: the run, or null.
function apRunFor(it, style) { const cols = xtCols(it, style); for (const k of cols) { const r = AP.runs[k.id]; if (apLive(r)) return Object.assign({ col: k }, r); } return null; }

/* ---------- the clock: pack each column's new level ---------- */
async function apTick() {
  if (typeof VIEW === "undefined" || !VIEW || AP.busy) return;
  if (typeof allHeld === "function" && allHeld()) return; // v1.5.125: Hold all: no packer starts and no package is retried
  AP.busy = true;
  try {
    if (AP.ready) await AP.ready;
    await apReadKept(); // v1.5.123: what another copy or an earlier page of the tab tried (kept in the tab's storage)
    await apDiskRefresh(true);
    await apLook();
    const live = Object.keys(AP.runs).some(id => apLive(AP.runs[id]));
    if (live || (typeof packerWaiting === "function" && packerWaiting())) return; // one at a time; a send waiting for its packer goes first
    if (typeof tabPlaceBusy === "function" && tabPlaceBusy("")) return;
    if (typeof feedbackWaiting === "function" && feedbackWaiting() > 0) return; // v1.5.111: a review waiting for its author (as2.js fbWaiting) takes the next place first
    if (typeof runOpen === "function" && !(await runOpen())) return; // no open run: the next one (never a prompt)
    const cols = S.cols.filter(k => k && sendKind(k));
    // v1.5.78: the rounds' triangle counts are read first, so a round over the limit is skipped (never packed). v1.5.123: the top three
    // ranked rounds of each column, since the round to pack is the best one that can be packed (apPackable), not only the best.
    if (typeof olRead === "function") for (const k of cols) for (const r of apRanked(k).slice(0, 3)) { try { await olRead(k, r); } catch (e) { /* no count: the packer measures it */ } }
    const todo = cols.map(k => ({ k, r: apPackable(k) })).filter(x => x.r && !apHasPkg(x.k, x.r)).filter(x => {
      // tried enough (counted per round, whatever ran on the column in between), refused or over the limit: never packed by itself again
      if (apBlocked(x.k, x.r)) return false;
      const P = CM.pkgs && CM.pkgs[x.k.id];
      if (P && P.round === x.r.n && P.state === "packing") return false; // a send's packer is on it
      return !(typeof sentFor === "function" && sentFor(x.k).some(e => e.round === x.r.n && AS_PEND[e.state]));
    });
    // done columns (at their goal) first, then the highest score
    todo.sort((a, b) => ((b.r.score >= blkGoal()) - (a.r.score >= blkGoal())) || sendPts(b.r) - sendPts(a.r));
    for (const x of todo) { if (apOver(x.k, x.r)) continue; await apPackLocal(x.k, x.r, "level"); break; }
  } catch (e) { /* the next tick tries again */ } finally { AP.busy = false; }
}
/* ---------- v1.5.78: a local packer holds its helper place ----------
   The 5 Whys (tree-run.mjs R3 failed after 1.5.74): a reload in the middle of a tree run was followed by one more helper start. Why? The run
   had asked Evani.App to start Distance fog's author and was told "busy" eleven times, and it went on asking after the reload. Why busy? The
   three places were taken: the clouds author, Turf's author and a local packer this file had started inside the run. Why did the run ask
   at all? The tab's own count (workingNow, packerHold) said two were working. Why? A local packer was kept only in AP.runs, which no count
   read: apTick checked for a free place before it started and then let the place go. Now a live local packer or plan fixer is one place
   in every count the tab decides by (an author's or reviewer's start through packersHeld, a send's packer through tabPlaceBusy, the tree
   run through authorSlotFree), and its end is looked up in Evani.App (apLook), so a reload that missed its "result" frees the place too. */
const apHeld = () => Object.keys(AP.runs).filter(id => apLive(AP.runs[id])).length;
if (typeof packerHold === "function") { const apHold0 = packerHold; packerHold = function () { return apHold0.apply(this, arguments) + apHeld(); }; }
if (typeof tabPlaceBusy === "function") {
  const apPlace0 = tabPlaceBusy;
  tabPlaceBusy = function (self) {
    const w = apPlace0.apply(this, arguments), n = apHeld(); if (w || !n) return w;
    const cols = workingNow(), revs = typeof reviewsWaiting === "function" ? reviewsWaiting() : 0, pk = packingNow(self), lim = packerLimit();
    if (cols + pk + revs + n < lim) return "";
    return "queued: waiting for a free helper place (" + (cols + pk + n) + " of " + lim + " helpers are working, " + n + " of them packing on this computer); its packer takes the next free place, ahead of new column rounds";
  };
}
// Asks Evani.App how each live local packer stands (at most every AP_TICK each): one that has ended frees its place, even when the tab
// was closed or reloaded as it ended (the "result" event was missed).
async function apLook() {
  const E = window.evani; if (!(E && E.agents && typeof E.agents.status === "function")) return;
  let changed = false;
  for (const id of Object.keys(AP.runs)) {
    const r = AP.runs[id]; if (!apLive(r) || !r.agent || Date.now() - (r.lookedAt || 0) < AP_TICK) continue;
    r.lookedAt = Date.now();
    let s = ""; try { const a = await E.agents.status(r.agent); s = String((a && a.state) || "").toLowerCase(); } catch (e) { s = e && e.code === -32602 ? "gone" : ""; }
    if (/^(stopped|failed|error|ended|done|idle|finished|gone)$/.test(s)) { r.ended = Date.now(); changed = true; }
  }
  if (changed) apSaveRuns();
}
/* v1.5.123: how a local packer ended, once the package folder was looked at: no package and a refusal that won't change (the triangle
   limit, a reference mismatch, "for good"), or a refusal on its last try, marks the round unpackable with its words. A packer that said
   nothing (cut off) is tried once more, as before. */
const AP_REFUSAL_RE = /refus|not packed|wasn.t packed|isn.t packed|couldn.t (be )?pack|could not (be )?pack|no package|nothing was packed/i;
function apJudgeEnd(tk) {
  const t = AP.tried[tk]; if (!t || !t.said || t.unpackable) return;
  const k = (S.cols || []).find(c => c && c.id === t.col), r = k && (k.rounds || []).find(x => x && x.n === t.round);
  if (!k || !r || apTryKey(k, r) !== tk || apHasPkg(k, r) || !AP_REFUSAL_RE.test(t.said)) return;
  if (AP_FOREVER_RE.test(t.said) || (+t.tries || 0) >= AP_TRIES) { t.unpackable = { why: t.said, at: Date.now(), ...(AP_SIZE_RE.test(t.said) ? { size: true } : {}) }; apSaveTried(); if (typeof wsSelPaint === "function") { try { wsSelPaint(); } catch (e) { /* the next paint */ } } }
}
function apBoot() {
  apLoadRuns();
  const E = window.evani;
  if (E && E.on) E.on("agent", ev => {
    if (!ev || ev.type !== "result") return;
    const id = Object.keys(AP.runs).find(c => AP.runs[c] && AP.runs[c].agent === ev.agentId); if (!id) return;
    AP.runs[id].ended = Date.now(); apSaveRuns();
    // How the round's packer ended (its last words): a refusal stops the same brief from being sent again (apStart).
    const tk = Object.keys(AP.tried).find(x => AP.tried[x] && AP.tried[x].agent && AP.tried[x].agent === ev.agentId);
    if (tk) {
      const t = AP.tried[tk]; t.ended = Date.now(); t.said = String((ev.result && ev.result.text) || ev.text || "").replace(/\s+/g, " ").trim().slice(0, 300);
      apSaveTried();
    }
    if (LD && LD.plans) Object.keys(LD.plans).forEach(p => { delete LD.plans[p]; }); // read every plan again: one was just written
    apDiskRefresh(true).then(() => { if (tk) apJudgeEnd(tk); }).then(() => (typeof ldAfterRun === "function" ? ldAfterRun(ev.agentId) : null)).then(() => { if (typeof wsSelPaint === "function") wsSelPaint(); setTimeout(apTick, 2000); });
  });
  if (E && E.on) E.on("changed", () => { setTimeout(apTick, 1500); }); // a review just landed: a new level, maybe
  setInterval(apTick, AP_TICK); // the first tick a minute after the tab opens: the board and the record are read by then
  setTimeout(() => { apDiskRefresh(true).then(() => { if (typeof wsSelPaint === "function" && typeof XT === "object" && XT && XT.open) wsSelPaint(); }); }, 1500);
}
apBoot();
