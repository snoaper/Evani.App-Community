"use strict";
/* Evani.commons, part 3 of 4 (shares one scope with as1.js-as4.js). */
/* ---------- project files, OpenAI pictures, account names (abilities files / images / accounts) ---------- */
const hasAb = n => !!(ABIL && Array.isArray(ABIL.declared) && ABIL.declared.includes(n));
const filesOn = () => !!(EV() && EV().files && typeof EV().files.read === "function" && hasAb("files"));
const imagesOn = () => !!(EV() && EV().images && typeof EV().images.generate === "function" && hasAb("images"));
const accountsOn = () => !!(EV() && EV().accounts && typeof EV().accounts.list === "function" && hasAb("accounts"));
let CATALOG_LIVE = false;
// A path the tab may read: relative to the project folder (the main checkout), forward slashes, no "..".
function projectRel(p) {
  if (typeof p !== "string" || !p.trim()) return null;
  let t = p.trim().replace(/\\/g, "/");
  if (/^[a-z]:\//i.test(t) || t.startsWith("/")) { const r = absToRel(t); if (r == null) return null; t = r; } // v1.5.0: no fixed project folder
  t = t.replace(/^(\.\/)+/, "");
  if (!t || t.startsWith("/") || t.split("/").includes("..")) return null;
  return t;
}
const absPath = rel => projRoot() ? joinP(projRoot(), rel) : String(rel); // v1.5.0: relative to the project folder when its full path isn't set
// Original pictures straight from disk, as blob URLs (scaled only by CSS; the lightbox shows them at native size).
/* v1.5.18: a refused or failed read is never final at once. PICS[rel] holds the picture that is shown ({ url, w, h, size, ver }); PICST[rel] holds a read
   that is under way, waiting to be tried again, or given up on ({ ver, tries, phase: "queued" | "reading" | "wait" | "failed" }). A failed try is tried
   again 4 times (about 0.5, 1, 2 and 4 s; Evani.App's retryAfterMs when that is longer) and each try ends in repaintPics(): the page is never rebuilt.
   After the last one the picture shows "Couldn't load" and a Retry button (picRetry). At most PIC_MAX reads run at once, so opening the tab does not
   spend Evani.App's call limit in one burst. The key is the path; ver (the stored sha256, or the round's postedAt) says the same path now holds
   another picture: it is read again, the old picture stays until the new one has loaded, and only then is its blob URL revoked. */
const PICS = {}, PICST = {};
const PIC_BACKOFF = [500, 1000, 2000, 4000], PIC_MAX = 4;
let picFlight = 0, picPeak = 0; const picQ = [];
const picWant = path => { const rel = projectRel(path); return rel && VIEW && /\.(png|jpe?g|webp)$/i.test(rel) ? rel : null; };
function picLoad(rel) { // one read and decode; resolves { url, w, h, size }
  return EV().files.read(rel, "base64").then(r => new Promise((ok, bad) => {
    let url = "";
    try {
      const bin = atob(String(r && r.base64 || "")), u = new Uint8Array(bin.length);
      if (!bin.length) throw new Error("empty picture");
      for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      url = URL.createObjectURL(new Blob([u], { type: (r && r.mime) || "image/png" }));
    } catch (e) { return bad(e); }
    const im = new Image();
    im.onload = () => ok({ url, w: im.naturalWidth, h: im.naturalHeight, size: r.size });
    im.onerror = () => { URL.revokeObjectURL(url); bad(new Error("the picture could not be decoded")); };
    im.src = url;
  }));
}
function picPump() {
  while (picFlight < PIC_MAX && picQ.length) {
    const [rel, st] = picQ.shift();
    if (PICST[rel] !== st) continue; // forgotten or replaced while it waited
    picFlight++; if (picFlight > picPeak) picPeak = picFlight;
    picTry(rel, st).catch(() => {}).then(() => { picFlight--; picPump(); });
  }
}
function picTry(rel, st) {
  st.phase = "reading";
  return picLoad(rel).then(o => {
    if (PICST[rel] !== st) { URL.revokeObjectURL(o.url); return; }
    const old = PICS[rel]; o.ver = st.ver; PICS[rel] = o; delete PICST[rel];
    if (old && old.url && old.url !== o.url) setTimeout(() => URL.revokeObjectURL(old.url), 1500); // the redraw below has swapped it by then
    repaintPics();
    try { document.dispatchEvent(new Event("aspics")); } catch (e) { /* v1.5.115: an open viewer (hd.js) swaps the full file in */ }
  }, err => {
    if (PICST[rel] !== st) return;
    st.tries++; st.why = String(err && err.message || err || "").slice(0, 160);
    if (st.tries > PIC_BACKOFF.length) st.phase = "failed";
    else {
      const ra = err && err.data && +err.data.retryAfterMs, d = Math.max(PIC_BACKOFF[st.tries - 1], ra > 0 ? Math.min(ra, 30000) : 0);
      st.phase = "wait";
      st.timer = setTimeout(() => { if (PICST[rel] === st) { st.phase = "queued"; picQ.push([rel, st]); picPump(); } }, d);
    }
    repaintPics();
  });
}
function origPic(path, ver) {
  const rel = picWant(path); if (!rel) return null;
  const v = ver == null ? "" : String(ver), c = PICS[rel], st = PICST[rel];
  const stale = !!(c && v && c.ver !== v); // the same path, another picture
  if (c && c.url && !stale) return c;
  if (!filesOn()) return c && c.url ? c : null; // v1.3.4: a picture already read stays shown; only a new read needs the files ability
  if (st && st.ver === v) return st.phase === "failed" ? null : c && c.url ? c : null; // under way, waiting to be tried again, or given up on
  if (st) clearTimeout(st.timer);
  const n = PICST[rel] = { ver: v, tries: 0, phase: "queued", timer: 0 };
  picQ.push([rel, n]); picPump();
  return c && c.url ? c : null; // a changed picture: the old one stays until the new one has loaded
}
const picFailed = path => { const rel = picWant(path), st = rel && PICST[rel]; return !!(st && st.phase === "failed"); };
const picPending = path => { const rel = picWant(path); return !!(rel && filesOn() && !picFailed(path)); };
function picForget(path) { const rel = projectRel(path), st = rel && PICST[rel]; if (st) { clearTimeout(st.timer); delete PICST[rel]; } if (rel && PICS[rel] && !PICS[rel].url) delete PICS[rel]; }
// Retry on a "Couldn't load" box: the read starts over (a fresh set of tries) and the picture is drawn when it lands.
function picRetry(rel, skey) {
  const r = picWant(rel), st = r && PICST[r], v = st ? st.ver : "";
  if (r) { if (st) clearTimeout(st.timer); delete PICST[r]; if (PICS[r] && !PICS[r].url) delete PICS[r]; origPic(r, v); }
  if (skey && typeof picStoreRetry === "function") picStoreRetry(skey);
  repaintPics();
}
document.addEventListener("click", e => { // Retry works in a column card and in the "Reviews sent back" feed; it opens no lightbox
  const b = e.target && e.target.closest && e.target.closest("[data-picretry]");
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  picRetry(b.getAttribute("data-picretry"), b.getAttribute("data-picretry-key"));
}, true);
let repaintT = 0;
function repaintPics() { clearTimeout(repaintT); repaintT = setTimeout(() => { S.cols.forEach(paint); if (typeof paintRev === "function") paintRev(); }, 60); }
// The live catalog (procedural library, materials, looks, reference list) read from the project, in data.js's shape.
async function loadLiveCatalog() {
  if (!filesOn()) return false;
  try {
    const rd = async p => JSON.parse((await EV().files.read(p, "text")).text);
    const [lib, mat, looks, refs, sty] = await Promise.all([rd("catalog/procedural/library.json"), rd("catalog/materials/materials.json"), rd("catalog/looks.json"), rd("catalog/procedural/references.json").catch(() => ({ assets: {} })), rd("kits/evani-kit-material-view/data/styles.json").catch(() => null)]);
    const procedural = (lib.categories || []).filter(c => c && c.id).map(c => [String(c.id), String(c.name || c.id), (c.assets || []).map(a => String(a.name || "").replace(/\|/g, "/")).filter(Boolean).join("|")]);
    const cats = [], byCat = {};
    (mat.rows || []).forEach(r => {
      if (!r || !r.category || !r.subcategory || !r.name) return;
      let c = byCat[r.category]; if (!c) { c = byCat[r.category] = { id: String(r.category), subs: [], bySub: {} }; cats.push(c); }
      let s = c.bySub[r.subcategory]; if (!s) { s = c.bySub[r.subcategory] = [String(r.subcategory), []]; c.subs.push(s); }
      s[1].push(String(r.name).replace(/\|/g, "/"));
    });
    const materials = cats.map(c => [c.id, c.subs.map(s => [s[0], s[1].join("|")])]);
    const lk = (looks.looks || []).filter(l => l && l.id).map(l => [String(l.id), String(l.name || l.id), String(l.type || "")]);
    if (!procedural.length || !materials.length || !lk.length) return false;
    const old = D.refs || {}, R = {};
    Object.keys(refs.assets || {}).forEach(k => { const a = refs.assets[k]; if (a && typeof a.reference === "string") R[k] = { path: "apps/material-view/assets/" + a.reference, score: a.score, img: old[k] && old[k].img }; });
    const styles = sty && Array.isArray(sty.styles) ? sty.styles.map(x => x && String(x.short || x.name || "").trim()).filter(Boolean) : []; // the library's style strip, in its order; none read: the baked list in as1.js
    D = { built: "live", procedural, materials, looks: lk, styles, refs: R }; window.ASDATA = D;
    applyCatalog(); CATALOG_LIVE = true;
    return true;
  } catch (e) { return false; }
}
// Account names (no ids, emails or keys ever reach the tab) for the worker and reviewer pickers.
let ACCTS = null;
async function loadAccounts(keep) { // keep: a refresh; an answer that fails leaves the list as it was
  if (!keep) ACCTS = null;
  if (!accountsOn()) return;
  try { const r = await EV().accounts.list(); if (r && Array.isArray(r.accounts)) ACCTS = { accounts: r.accounts.filter(a => a && typeof a.name === "string" && a.name), workers: Array.isArray(r.workers) ? r.workers.filter(w => w && w.name) : [] }; } catch (e) { if (!keep) ACCTS = null; }
}
/* v1.5.36: the author's model list. It comes from Settings through the accounts ability (models.js); the four WORKERS only stand in when the bridge gives no
   helper types. A change in Settings shows at the next load, or when the tab is shown again (refreshModels). */
let AL = null, AL_SRC;
function authorList() { if (!AL || AL_SRC !== ACCTS) { AL = MODELS.build(ACCTS, WORKERS); AL_SRC = ACCTS; } return AL; }
const authorLabel = v => { const L = authorList(), e = MODELS.entryFor(L, v); return e ? e.label : MODELS.parseOpenai(v) ? MODELS.labelOf(L, v) : ""; };
function authorResolve(k) { return MODELS.resolve(authorList(), S.settings.defAgent, k.agent, WORKER_LABEL); } // { value, entry, note }
const authorOptions = () => authorList().entries.map(e => [e.value, e.label]); // flat, for the header's Default author
function authorHtml(k) { // the column's drop-down: Default first, then one group per model; an option shows the full name (the closed drop-down must say the model too), the group heads the list by model
  const L = authorList(), def = MODELS.resolve(L, S.settings.defAgent, "default", WORKER_LABEL);
  return '<option value="default">' + esc("Default (" + MODELS.labelOf(L, def.value, WORKER_LABEL) + ")") + "</option>" + MODELS.groups(L).map(g => '<optgroup label="' + esc(g.label) + '">' + g.entries.map(e => '<option value="' + esc(e.value) + '" title="' + esc(e.label) + '">' + esc(e.label) + "</option>").join("") + "</optgroup>").join("");
}
// the value the column's drop-down shows: the saved pick when the list has it, else "default" (the column then runs on the Default and says so)
const authorShown = k => (k.agent === "default" || !authorList().known || MODELS.entryFor(authorList(), k.agent) ? k.agent : "default");
let REV_SYNC = null; // as4.js sets it: the reviewer drop-down re-reads its list when Settings changes (Fable leaves it when switched off)
async function refreshModels() {
  const before = authorList().entries.map(e => e.value).join("|");
  await loadAccounts(true);
  if (REV_SYNC) REV_SYNC();
  if (authorList().entries.map(e => e.value).join("|") === before) return;
  CAT_GEN++; if (VIEW) { renderCols(); const h = $("#defAgent"); if (h) fillSel(h, authorOptions(), S.settings.defAgent); }
}
function accountKind(name) { const a = ACCTS && ACCTS.accounts.find(x => x.name === name); return a ? (a.kind === "openai" ? "openai" : "claude") : /openai/i.test(name || "") ? "openai" : "claude"; }
// Evani.App 9374b332+: kind "credit" (credit: true) is an account that spends money (Evani Cloud credit or a paid key): the picker says so.
const acctTag = a => (a.credit === true || a.kind === "credit" ? " (credit: spends money)" : a.kind === "openai" ? " (OpenAI)" : "");
function revAccountOptions() { return ACCTS && ACCTS.accounts.length ? ACCTS.accounts.filter(a => a.signedIn !== false).map(a => [a.name, a.name + acctTag(a)]) : Object.keys(ACCOUNTS).map(n => [n, n]); }
function workerAccountOptions() {
  const L = ACCTS && ACCTS.accounts.length ? ACCTS.accounts.filter(a => a.kind !== "openai" && a.signedIn !== false).map(a => [a.name, a.name + acctTag(a)]) : Object.keys(ACCOUNTS).filter(n => !/openai/i.test(n)).map(n => [n, n]);
  return [["", "Auto (Claude bundle)"]].concat(L);
}
function workerOptions() { // only the worker types the manifest declares
  const roster = ACCTS ? ACCTS.workers.filter(w => AGENTS.includes(w.name)) : [];
  return roster.length ? roster.map(w => [w.name, WORKER_LABEL[w.name] || w.name]) : WORKERS;
}
function reviewerOptions(acc) {
  if (accountKind(acc) !== "openai") return ACCTS ? MODELS.reviewers(ACCTS, WORKERS) : WORKERS;
  const a = ACCTS && ACCTS.accounts.find(x => x.name === acc), models = a && a.models && a.models.length ? a.models : ["gpt-6.1-sol"];
  return models.flatMap(m => ["high", "medium", "xhigh"].map(e => [m + "|" + e, m + " · " + e]));
}
function asRevAgent(v) { const s = String(v || ""); if (s.includes("|")) return s; const m = /^(gpt-[\d.]+)\s+(\S+)\s+(low|medium|high|xhigh)$/i.exec(s); return m ? m[1] + "-" + m[2] + "|" + m[3].toLowerCase() : asWorker(s) || s; }
/* The reference picture made by the tab itself (OpenAI, the owner's ChatGPT plan). The tab STORES it the moment the picture exists
   (v1.3.1), before anything else: a Stop, a closed tab or a helper that can't start no longer loses it. info and prompt are taken
   before the first await, so the picture belongs to this asset and look whatever happens to the column meanwhile. */
async function makeAndStoreRef(k, replace) {
  const info = assetInfo(k), prompt = refPrompt(k), was = replace ? refFor(k) : null, run = openRun();
  await run;
  // v1.3.9: an ask that never answers no longer holds the column for ever (refRescue then looks for a late picture before asking again)
  let gt = 0;
  if (typeof holdGate === "function") await holdGate("making a reference picture"); // v1.5.125: Hold all
  const r = await Promise.race([EV().images.generate({ prompt, style: k.style }), new Promise((_, rej) => { gt = setTimeout(() => { const e = new Error("OpenAI took longer than " + secsTxt(GEN_TIMEOUT)); e.timeout = true; rej(e); }, GEN_TIMEOUT); })]).finally(() => clearTimeout(gt));
  const path = String(r && r.path || "").slice(0, 300);
  const now = Date.now();
  const base = { path, source_path: path, source_model: GENERATOR, generator: GENERATOR, prompt, at: now, created_at: new Date(now).toISOString(), stored_by: "tab", column: k.id };
  if (r && +r.size) base.bytes = +r.size;
  if (r && r.style_ref && r.style_ref.id) base.style_ref = { id: String(r.style_ref.id), sha256: String(r.style_ref.sha256 || "") }; // v1.5.117: which style picture this reference was made from (TOOL-38)
  if (typeof multiView === "function" && multiView(k)) base.views = refViews(k).map(v => v.id); // v1.5.8: a multi-view picture says which views it holds
  const res = await storeRef(info, base, { replace, was: was ? { path: was.path, source_model: was.source_model || was.generator || "", stored_by: was.bundled ? "bundled" : was.stored_by || "" } : null });
  if (res.stored) { try { const f = await picFacts(path); if (f.sha256) await storeRef(info, Object.assign({ path }, f), { enrich: true }); } catch (e) { /* the record is kept without its hash */ } }
  copyRefs().catch(() => {}); // the durable copy, when the host offers it
  return res.stored || res.kept;
}
async function makeRefThenStart(k) {
  const L = lc(k), key = "col:" + k.id;
  if (typeof allHeld === "function" && allHeld()) { L.pending = "ref"; L.note = holdLine(); return; } // v1.5.125: Hold all: no picture is asked for
  if (inflight.has(key) || starts.has(k.id)) return;
  inflight.add(key); starts.add(k.id); L.block = null; L.pending = null; L.why = ""; L.note = "Creating the reference picture with OpenAI…"; L.state = ""; L.refFail = "";
  /* v1.3.9: the picture's ask is noted before it goes (not awaited: the run opens first, inside the click). If this page goes away while
     OpenAI makes it (a reload, the tab hidden, Evani.App's background copy taking over), the next copy finds the column with this note
     and nothing on its way, and refRescue picks the picture up from generated-images/ instead of leaving the column on "making ref". */
  L.refGen = { at: Date.now(), asset: assetKey(k), look: k.style }; L.refTries = (+L.refTries || 0) + 1; saveLoop();
  const last = () => k.steps.length - 1;
  k.steps[last()] = { txt: "Creating the reference picture with <b>OpenAI (ChatGPT image)</b>", cls: "act" }; paint(k);
  let ref = null;
  try {
    ref = await makeAndStoreRef(k, false); // opens the run inside this click first
    L.refGen = null;
    await syncState(); k = colById(k.id) || k;
    if (ref && k.st === "running" && k.phase === "getref") acceptReference(k, ref); // the warning goes, round 1 opens
    L.note = "Reference saved: " + (ref ? ref.path : "");
    await save();
  } catch (e) {
    const c = e && e.code;
    if (e && e.timeout) { // v1.3.9: no answer yet: the picture may still land. refRescue looks for it, and asks again only after REF_WAIT
      inflight.delete(key); starts.delete(k.id); L.refLost = Date.now(); L.note = "OpenAI hasn't answered yet; the tab keeps looking for the picture";
      alog(k.id, "author", e.message + ": looking for the picture in the project before asking again.");
      await saveLoop(); paint(k); return;
    }
    L.refGen = null; // the ask came back (with no picture): nothing is on its way
    if (c === RPC_CLICK && autoOn()) { inflight.delete(key); starts.delete(k.id); L.block = "pause"; L.pending = "ref"; L.note = ""; autoPause("click", (e && e.message) || "the picture needs a click"); await saveLoop(); paint(k); return; } // v1.3.3: no click mid-run
    if (c === RPC_CLICK) { inflight.delete(key); starts.delete(k.id); L.block = "click"; L.pending = "ref"; L.why = "Click Go to continue: the OpenAI picture needs your click (then Evani.App's card)."; L.note = ""; await saveLoop(); paint(k); paintBanner(); return; }
    await syncState(); k = colById(k.id) || k;
    const fallback = c === RPC_BUDGET ? "The picture budget is used up" : c === RPC_NOT_ALLOWED ? "Pictures weren't allowed" : "OpenAI made no picture (" + clip((e && e.message) || e, 120) + ")";
    if (k.phase === "getref") k.steps[last()] = { txt: esc(fallback) + "; the worker makes the reference itself (ChatGPT image)", cls: "warn" };
    L.refFail = fallback; // v1.3.9: said in the column, with "Try the picture again"
    alog(k.id, "author", fallback + ": no reference picture yet. The column's author makes it, or press Try the picture again.");
    L.note = "";
    await save();
  }
  inflight.delete(key); starts.delete(k.id); // released and taken again with no await between: nothing can slip in
  const kk = colById(k.id);
  if (!kk || kk.st !== "running") { await saveLoop(); if (kk) paint(kk); return; } // stopped or removed meanwhile: the reference is kept, no worker starts
  await startWorker(kk);
}
/* v1.3.9: a column's picture step that was cut off (2026-11-06, column 12 Canyons: Go at 10:48:55, the page reloaded at 10:49:16, OpenAI's
   picture came back at 10:49:32 to the page that had gone, so it was never stored and the column sat on "making ref" with nothing running).
   On load and every REF_LOOK_EVERY ms, a live column still making its reference with no picture call on its way in this copy, no stored
   reference and no hold is looked after:
   1. the picture is looked for in generated-images/ (Evani.App's own names: <date>_<HHMM>_<words of the prompt>) and, when one of this
      asset and look is there, stored like the tab's own (never over a stored one), and round 1 opens: no new picture;
   2. none yet: it waits REF_WAIT from the ask (a late picture still lands), then asks OpenAI once more (REF_AUTO_TRIES asks in all);
   3. still none: the column says so plainly and offers "Try the picture again" (the owner's click). Nothing is ever asked twice at once. */
let REF_LOOK_EVERY = 20 * 1000, REF_WAIT = 8 * 60 * 1000, GEN_TIMEOUT = 10 * 60 * 1000;
const REF_AUTO_TRIES = 2;
const listOn = () => { const E = EV(), m = ABIL && ABIL.files && ABIL.files.methods; return !!(E && E.files && typeof E.files.list === "function" && hasAb("files") && (!Array.isArray(m) || m.includes("list"))); };
const REF_STOP = new Set(["of", "and", "the", "a", "an", "in", "on", "for", "with", "to", "at", "by", "or", "as"]);
const refWords = s => String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/* Does a generated-images file name come from this prompt? Its words (after the date and time) must follow the prompt's words in order,
   skipping only small words (of, and...), from the first word on; at least the look's lead and the asset's own words. */
function picOfPrompt(name, prompt, k) {
  const m = /^(\d{4})-(\d\d)-(\d\d)_(\d\d)(\d\d)_([a-z0-9-]+)\.(png|jpe?g|webp)$/i.exec(String(name || ""));
  if (!m) return null;
  const nw = m[6].toLowerCase().split("-").filter(Boolean), pw = refWords(prompt);
  let i = 0, j = 0;
  while (i < nw.length && j < pw.length) { if (nw[i] === pw[j]) { i++; j++; } else if (REF_STOP.has(pw[j])) j++; else return null; }
  if (i < nw.length) return null;
  const need = refWords(prompt.split("(")[0]).filter(w => !REF_STOP.has(w)).length; // the lead and the asset's name, before "(category)"
  if (nw.length < Math.min(need, 3) || (nw.join("-").length < 40 && nw.length < need)) return null; // a short name must hold the whole asset name
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime(); // Evani.App names it in local time, to the minute
}
async function findLostPic(k, since) {
  const r = await EV().files.list("generated-images"), prompt = refPrompt(k);
  const hits = ((r && r.entries) || []).filter(e => e && e.type !== "folder").map(e => ({ name: String(e.name), t: picOfPrompt(e.name, prompt, k) }))
    .filter(x => x.t != null && (!since || x.t >= since - 60000 - (since % 60000)));
  hits.sort((a, b) => b.t - a.t || (a.name < b.name ? 1 : -1));
  return hits.length ? "generated-images/" + hits[0].name : null;
}
let rescuing = false, rescueAt = 0;
async function refRescue(force) {
  if (!VIEW || !agentsOn() || rescuing || !refsOn()) return;
  if (typeof allHeld === "function" && allHeld()) return; // v1.5.125: Hold all
  const now = Date.now(); if (!force && now - rescueAt < REF_LOOK_EVERY) return;
  rescueAt = now; rescuing = true;
  try {
    for (const k0 of S.cols.slice()) {
      const k = colById(k0.id); if (!k || !loopCol(k) || k.mode !== "live" || k.st !== "running" || k.phase !== "getref" || storedRef(k)) continue;
      if (starts.has(k.id) || inflight.has("col:" + k.id)) continue; // its picture (or its author) is on its way in this copy
      const L = lc(k); if (L.block || L.pending === "ref") continue; // held for Go: Go asks for it
      if (L.refFail && !L.refGen) continue; // OpenAI said no: the owner's Try the picture again (or the author's set_reference)
      const since = L.refGen && L.refGen.asset === assetKey(k) && L.refGen.look === k.style ? +L.refGen.at : 0;
      if (!L.refLost) { L.refLost = since || now; L.refTries = Math.max(+L.refTries || 0, 1); alog(k.id, "author", "The reference picture's ask was cut off (the tab reloaded while OpenAI made it): looking for the picture in the project."); }
      let path = null;
      if (listOn()) { try { path = await findLostPic(k, since); } catch (e) { path = null; } }
      if (path) { await adoptLostPic(k, path); continue; }
      if (now - L.refLost < REF_WAIT) { const n = "Waiting for the reference picture: the tab reloaded while OpenAI made it, so it looks for it every " + secsTxt(REF_LOOK_EVERY) + " (asks again in " + secsTxt(L.refLost + REF_WAIT - now) + ")"; if (L.note !== n) { L.note = n; await saveLoop(); paint(k); } continue; }
      if ((+L.refTries || 0) < REF_AUTO_TRIES && imagesOn()) { // one more ask, by itself, inside the open run
        alog(k.id, "author", "No picture came back after " + secsTxt(now - L.refLost) + ": asking OpenAI once more (" + ((+L.refTries || 0) + 1) + " of " + REF_AUTO_TRIES + ").");
        L.refLost = 0; await saveLoop();
        await makeRefThenStart(k);
        continue;
      }
      L.refGen = null; L.refLost = 0; L.note = "";
      L.refFail = "No reference picture came back from OpenAI after " + (+L.refTries || 0) + " asks";
      alog(k.id, "author", L.refFail + ". Press Try the picture again in the column.");
      await saveLoop(); await save(); paint(k);
    }
  } finally { rescuing = false; }
}
async function adoptLostPic(k, path) {
  const L = lc(k), info = assetInfo(k), now = Date.now();
  const base = { path, source_path: path, source_model: GENERATOR, generator: GENERATOR, prompt: refPrompt(k), at: now, created_at: new Date(now).toISOString(), stored_by: "tab", recovered: true, column: k.id };
  let f = {}; try { f = await picFacts(path); } catch (e) { f = {}; }
  const res = await storeRef(info, Object.assign(base, f));
  copyRefs().catch(() => {});
  const ref = res.stored || res.kept; if (!ref) return;
  L.refGen = null; L.refLost = 0; L.refFail = ""; L.refTries = 0;
  await syncState(); const kk = colById(k.id);
  if (kk && kk.st === "running" && kk.phase === "getref") acceptReference(kk, ref);
  L.note = "Reference saved: " + ref.path + " (the picture made before the tab reloaded; no new picture)";
  alog(k.id, "author", "Found the reference picture made before the tab reloaded and saved it: " + ref.path + ". Round 1 opens.");
  await save(); await saveLoop();
  if (!kk || kk.st !== "running") { if (kk) paint(kk); return; }
  paint(kk);
  if (!workerLive(L)) await startWorker(kk); // round 1's author (it waits for a free place like any start)
}
// The owner's "Try the picture again" (a real click: the run opens inside it).
function refRetryClick(k) { const L = lc(k); L.refFail = ""; L.refLost = 0; L.refTries = 0; return makeRefThenStart(k); }
/* "Make new reference" (the owner's two clicks in the reference box): a new OpenAI picture replaces the stored one, which is kept
   in backups. Only on a column that isn't running; never starts a worker. */
let newRefArm = null; // { col, until }: the first click arms, a second within 6 s makes it
const newRefBusy = new Set();
function canNewRef(k) { const R = refFor(k); return !!R && imagesOn() && !(k.st === "running" || k.st === "queued") && !colBusy(k); }
async function newRefClick(k) {
  if (!canNewRef(k) || newRefBusy.has(k.id)) return;
  if (!newRefArm || newRefArm.col !== k.id || Date.now() > newRefArm.until) { newRefArm = { col: k.id, until: Date.now() + 6000 }; paint(k); setTimeout(() => { if (newRefArm && newRefArm.col === k.id && Date.now() > newRefArm.until) { newRefArm = null; paint(k); } }, 6100); return; }
  newRefArm = null; newRefBusy.add(k.id);
  k.refNote = "Making a new reference picture with OpenAI…"; paint(k);
  try {
    const ref = await makeAndStoreRef(k, true);
    await syncState(); k = colById(k.id) || k;
    k.refNote = "New reference saved: " + (ref ? ref.path : "") + ". The old one is kept as a backup.";
  } catch (e) {
    await syncState(); k = colById(k.id) || k;
    const c = e && e.code;
    k.refNote = c === RPC_CLICK || c === RPC_NOT_ALLOWED ? "No new picture: Evani.App needs your click and its Allow. Press Make new reference again." : c === RPC_BUDGET ? "No new picture: the picture budget is used up." : "No new picture: " + clip((e && e.message) || e, 160) + ". The current reference is unchanged.";
  } finally { newRefBusy.delete(k.id); }
  await save(); paint(k);
}

/* ---------- drawing ---------- */
/* v1.5.5: the item dropdown shows each item's best independent score (the reviewers' scores of every column's rounds) in the column's
   style: "Item · 70/100" (1.5.161: out of 100), or "Item · not rated". Only the option text changes; its value stays the item's name. */
function bestScore(t, c, n, style) {
  const key = assetKey({ t, c, n }), st = canonStyle(style); let b = null;
  S.cols.forEach(x => { if (x.t !== t || canonStyle(x.style) !== st || assetKey(x) !== key) return; (x.rounds || []).forEach(r => { if (r && r.score != null && (b == null || +r.score > b)) b = +r.score; }); });
  const g = typeof globalBest === "function" ? globalBest(t, c, n, style) : null; // v1.5.12: the best across every board (Evani.App's global store)
  if (g != null && (b == null || g > b)) b = g;
  return b;
}
/* v1.5.16: with no round score anywhere, the library catalogue's own score (catalog/procedural/references.json, photoreal) is shown as an
   older score, marked "catalogue": it comes from no reviewer round of this tab, so it never sends anything (auto-send reads rounds only). */
function catalogScore(t, c, n, style) { if (t !== "Procedure" || canonStyle(style) !== "photoreal") return null; const R = D.refs && D.refs[assetKey({ t, c, n })]; return R && typeof R.score === "number" && isFinite(R.score) ? R.score : null; }
function rateText(k, i) { const s = bestScore(k.t, k.c, i, k.style); if (s != null) return i + " · " + EvaniScore100.stars(s); const o = catalogScore(k.t, k.c, i, k.style); return i + " · " + (o == null ? "not rated" : EvaniScore100.stars(o) + " catalogue (older score)"); }
function rateLabels(d, k) { const sN = d && d.querySelector("[data-n]"); if (!sN) return; sN.querySelectorAll("option").forEach(o => { const t = rateText(k, o.value); if (o.textContent !== t) o.textContent = t; }); }
// 1.5.161 (the owner, 2026-11-26: "score out of 100 should be standard,"): a score kept out of 5 is shown out of 100 (×20),
// as "<b>80</b>/100", through the tab's one helper (score100.js). Display only: it was five star glyphs before.
function stars(v) { const n = Number(v); if (!isFinite(n)) return ""; return '<span class="sc100"><b>' + EvaniScore100.num(EvaniScore100.fromStars(n)) + '</b><span class="small">/100</span></span>'; }
function fillSel(el, list, val) { el.innerHTML = list.map(x => { const v = Array.isArray(x) ? x[0] : x, l = Array.isArray(x) ? x[1] : x; return '<option value="' + esc(v) + '"' + (v === val ? " selected" : "") + ">" + esc(l) + "</option>"; }).join(""); }
function hue(k) { let h = 0; for (const ch of k.n) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; }
// o: an original read from disk ({ url, w, h }): its label says so; the lightbox shows it at native size.
function img(src, label, cls, o) { return '<div class="pic ' + (cls || "") + (o ? " orig" : "") + '"><img decoding="async" src="' + esc(src) + '" alt="' + esc(label) + '"' + (o ? ' data-native="' + (o.w | 0) + " × " + (o.h | 0) + '"' : "") + "><i>" + esc(label + (o && o.w ? " · original " + o.w + "×" + o.h : "")) + "</i></div>"; }
const refVer = R => R && R.sha256 ? String(R.sha256) : ""; // another picture under the same path shows as another sha256
// A picture that is not shown: loading (gradient), or given up on ("Couldn't load" and a Retry button; the box keeps its size). retry: { rel, skey } of what to read again.
const retryBtn = r => '<button class="lk" type="button" data-picretry="' + esc(r && r.rel || "") + '"' + (r && r.skey ? ' data-picretry-key="' + esc(r.skey) + '"' : "") + ">Retry</button>";
function picNoteBox(small, kind, retry, cls, bg) {
  if (kind === "fail") return '<div class="pic pfail ' + (cls || "") + '"' + (bg ? ' style="' + bg + '"' : "") + '><span class="pnote">Couldn\'t load' + (small ? " " : "<br>") + retryBtn(retry) + "</span></div>";
  return '<div class="pic pend ploading ' + (cls || "") + '"' + (bg ? ' style="' + bg + '"' : "") + '><span class="pnote">' + esc(small ? "…" : "loading the picture") + '<span class="dots"></span></span></div>';
}
function refPic(k, small) {
  const R = refFor(k), o = R && origPic(R.path, refVer(R)), rf = small ? "rf" : "";
  if (o) return img(o.url, small ? "ref" : "reference", rf, small ? null : o);
  if (!R && k.madeRef) {
    const m = origPic(k.madeRef.path);
    if (m) return img(m.url, small ? "ref" : "made by OpenAI", rf, small ? null : m);
    if (picFailed(k.madeRef.path)) return picNoteBox(small, "fail", { rel: projectRel(k.madeRef.path) }, rf);
    return '<div class="pic pend ' + rf + '">' + (small ? "ref" : "loading the OpenAI picture") + "</div>";
  }
  if (R && okPic(R.img)) return img(R.img, small ? "ref" : "reference", rf);
  if (R) {
    const h = hue(k), bg = "background:radial-gradient(circle at 38% 34%,hsl(" + h + " 55% 62%),hsl(" + h + " 50% 30%) 70%,hsl(" + h + " 40% 14%))";
    if (picFailed(R.path)) return picNoteBox(small, "fail", { rel: projectRel(R.path) }, rf, bg);
    if (picPending(R.path)) return picNoteBox(small, "load", null, rf, bg);
    return '<div class="pic ' + rf + '" style="' + bg + '"><i>' + (small ? "ref" : "reference (no picture sent)") + "</i></div>"; // no path, or no picture to read
  }
  return '<div class="pic none">' + (small ? "no ref" : "No reference yet") + "</div>";
}
function refWhen(R) { const t = +R.at || Date.parse(R.created_at || ""); if (!t) return ""; const d = new Date(t); return d.toLocaleDateString(undefined, { day: "numeric", month: "short" }) + " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }); }
// v1.5.43: the reference prompt the next reference picture is made from (the owner's saved wording from the tree explorer's "Edit reference prompt…", else the built-in one).
function refPromptLine(k) {
  if (!validAsset(k.t, k.c, k.n)) return "";
  const own = savedRefPrompt(k), p = refPrompt(k);
  return '<details class="refprompt" data-refprompt><summary class="small">Reference prompt' + (own ? " · edited" : "") + '</summary><div class="small refpt" data-refprompt-text>' + esc(p) + "</div></details>";
}
function refBox(k) {
  const R = refFor(k), made = !R && k.madeRef, src = R ? R.path : made ? made.path : "none for this style";
  const src2 = R && (R.source_model || R.generator), saved = R && !R.bundled && (R.sha256 || R.stored_by);
  const nb = R && R.asset_key && REFS[k.style] && REFS[k.style].backups[R.asset_key] ? REFS[k.style].backups[R.asset_key].length : 0;
  const armed = newRefArm && newRefArm.col === k.id && Date.now() <= newRefArm.until;
  const mineBtn = k.t === "Mine" && typeof mineNewRefBtn === "function"; // My items: their own flow (mine.js): upload, drop, paste or ChatGPT
  const btn = mineBtn && R ? mineNewRefBtn(k) : R && imagesOn() ? '<button class="lk" data-newref' + (canNewRef(k) && !newRefBusy.has(k.id) ? "" : " disabled") + ' title="' + (canNewRef(k) ? "Makes a new OpenAI picture for this asset and look. The current one is kept as a backup." : "Stop the column first: the reference can't change while it runs.") + '">' + (newRefBusy.has(k.id) ? "Making a new reference…" : armed ? "Click again: make a new one (this one is kept as a backup)" : "Make new reference") + "</button>" : "";
  const cmp = !!(k.style && k.t && k.c && k.n); // v1.5.34: the two-up card shows once look, type, category and asset all have a value
  return '<div class="refbox">' + (cmp ? cmpCard(k) : '<div class="small">Pick the look, type, category and asset to see the target and the released version.</div>') + '<div class="lab"><span title="' + esc(src) + '">' + esc(src) + "</span></div>" +
    (R ? (src2 || saved || btn ? '<div class="small refsrc">' + (saved ? "Saved as this asset's " + esc(styleName(k.style)) + " reference" + (src2 ? " · " + esc(src2) : "") + (R.width ? " · " + R.width + "×" + R.height : "") + (refWhen(R) ? " · <span class=\"nw\">" + esc(refWhen(R)) + "</span>" : "") + (nb ? " · " + nb + " older kept" : "") : src2 ? "Source: " + esc(src2) : "") + " " + btn + "</div>" : "") : made ? '<div class="small">Created by OpenAI; not saved yet.</div>' : '<div class="small">First job: create one with OpenAI (ChatGPT image).</div>') +
    (mineBtn && typeof mineNewRefBox === "function" ? mineNewRefBox(k) : "") + (typeof classBox === "function" ? classBox(k) : "") + (cmp ? refPromptLine(k) : "") + (k.refNote ? '<div class="small refnote">' + esc(k.refNote) + "</div>" : "") + "</div>";
}
function roundPic(k, r, ph) {
  const wt = typeof waitText === "function" && ph === "work" ? waitText(k) : ""; // v1.5.1: a column queued for a place is not "working"
  if (wt) return '<div class="pic big pend waitpl">' + esc(wt) + "</div>";
  if (ph === "work") return '<div class="pic big pend">' + "waiting for the worker" + '<span class="dots"></span></div>';
  if (r.steps == null) return '<div class="pic big pend">working<span class="dots"></span></div>';
  const o = origPic(r.capture, r.postedAt);
  if (o) return img(o.url, "round " + r.n, "big", o);
  const p = roundPicUrl(r); // v1.5.2: the picture is in its own key (picKey), loaded once by loadPics
  if (p) return img(p, "round " + r.n, "big");
  const sk = roundPicState(r); // v1.5.18: each way to the picture is tried again, then "Couldn't load" and Retry
  if (sk) return sk.failed ? picNoteBox(false, "fail", sk.retry, "big") : picNoteBox(false, "load", null, "big");
  return '<div class="pic big pend">no picture sent<br>' + esc(r.capture || "") + "</div>";
}
/* v1.5.10: reference and ours side by side, same size, with the stars beside them (the "Reviews sent back" feed). Each slot is a labelled
   picture (object-fit: contain, so nothing is cropped) or a clear "no picture" box. A click on a picture opens the pair in the lightbox (hd.js). */
// A round whose picture is not shown yet: null when nothing can be read for it, else { failed, retry } (failed: every way to it was given up on).
function roundPicState(r) {
  const fileSrc = !!(picWant(r.capture) && filesOn()), storeSrc = !!r.picKey;
  if (storeSrc && typeof loadPics === "function") loadPics();
  if (!fileSrc && !storeSrc) return null;
  const failed = (!fileSrc || picFailed(r.capture)) && (!storeSrc || (typeof picStoreFailed === "function" && picStoreFailed(r.picKey)));
  return { failed, retry: { rel: fileSrc ? projectRel(r.capture) : "", skey: storeSrc ? r.picKey : "" } };
}
// pick (v1.5.115): which picture this is ("t:<column>" or "o:<column>:<round>"), so the viewer (hd.js) can ask picPickSrc for its full file.
function rvSlot(label, src, why, retry, pick) {
  const pend = why === "pending" || why === "released-nopic"; // v1.5.34: the column card's right side before a first release: a plain grey box, not a warning
  const note = why === "loading" ? 'loading<span class="dots"></span>' : why === "failed" ? "Couldn't load<br>" + retryBtn(retry) : why === "pending" ? "Pending first release" : why === "released-nopic" ? "Released, no picture sent" : 'no picture<br><span class="small">' + esc(why || "") + "</span>";
  return '<div class="rvslot"><div class="rvlab" title="' + esc(label) + '">' + esc(label) + "</div>" +
    (src ? '<div class="pic rvp"><img decoding="async" src="' + esc(src) + '" alt="' + esc(label) + '"' + (pick ? ' data-pick="' + esc(pick) + '"' : "") + "></div>" : '<div class="pic none rvp rvnone' + (why === "failed" ? " pfail" : "") + (pend ? " rvpend" : "") + '">' + note + "</div>") + "</div>";
}
function rvRefSrc(k) {
  if (!k) return [null, "no column"];
  const R = refFor(k), path = R ? R.path : k.madeRef ? k.madeRef.path : null, o = R ? origPic(R.path, refVer(R)) : k.madeRef ? origPic(k.madeRef.path) : null;
  if (o) return [o.url];
  if (R && okPic(R.img)) return [R.img];
  if (path && picFailed(path)) return [null, "failed", { rel: projectRel(path) }];
  if (path && picPending(path)) return [null, "loading"];
  return [null, R ? "reference not loaded" : "no reference"];
}
function rvOursSrc(r) {
  if (!r) return [null, "round not found"];
  const o = origPic(r.capture, r.postedAt); if (o) return [o.url];
  const p = roundPicUrl(r); if (p) return [p];
  const sk = roundPicState(r);
  if (sk) return sk.failed ? [null, "failed", sk.retry] : [null, "loading"];
  return [null, r.capture ? "not loaded" : "none sent"];
}
/* v1.5.115: the best address of a card's picture for the full-screen viewer (hd.js): "t:<column>" its target, "o:<column>:<round>" a round's
   result. The same choice the cards make (the original from disk once read, else the copy sent with the round); asking starts the disk read. */
function picPickSrc(pick) {
  const m = /^(t|o):(-?\d+)(?::(\d+))?$/.exec(String(pick || "")); if (!m) return null;
  const k = typeof colById === "function" ? colById(+m[2]) : null; if (!k) return null;
  if (m[1] === "t") return rvRefSrc(k)[0] || null;
  const rs = k.rounds || []; let r = null;
  for (let i = rs.length - 1; i >= 0 && !r; i--) if (rs[i] && rs[i].n === +m[3]) r = rs[i];
  return r ? rvOursSrc(r)[0] || null : null;
}
function rvPair(k, r, round, score) {
  const a = rvRefSrc(k), b = rvOursSrc(r), has = typeof score === "number" && isFinite(score);
  return '<div class="pics rvpics" data-round="' + (round | 0) + '"' + (has ? ' data-score="' + score + '"' : "") + (r && r.cat && r.cat.total != null ? ' data-total="' + r.cat.total + '"' : "") + ">" + rvSlot("Reference", a[0], a[1], a[2], k ? "t:" + k.id : "") + rvSlot("Ours · round " + round, b[0], b[1], b[2], k && r ? "o:" + k.id + ":" + r.n : "") +
    (has ? (typeof scoreBlock === "function" ? scoreBlock(k, r, score, "feed") : '<div class="rvscore">' + stars(score) + "</div>") : "") + "</div>"; // v1.5.36: the round's radar and total /100 (legacy rounds: stars x 20)
}
/* v1.5.34: the column's reference box shows the Reviewer's "Reference | Ours" card, with the target on the left and the asset's released version on
   the right. "Released version" = the version Evani.commons has published for this asset and look (CM.pub[asset@look].published, its picture from the
   same record's versions[].pics, the small render the site sends with it); when none is published, the version this column adopted (CM.adopted[col]).
   Never the round being worked on. It is read from the site through the same call as "Check Evani.app" and kept in memory only (looking saves nothing). */
const CMP_ASKED = {};
function relVer(k) { // { src } | { why: "loading" | "pending" | "released-nopic" }
  if (!k || !sendKind(k)) return { why: "pending" }; // only kinds sent to Evani.app have Evani.commons versions (sendkind.js)
  const key = itemKeyOf(k), P = CM.pub[key], now = Date.now(), on = commonsOn();
  if (on && (!P || !P.full || now - (P.at || 0) > PUB_EVERY) && now - (CMP_ASKED[key] || 0) > 60000) {
    CMP_ASKED[key] = now;
    cmFetch(k, true, true).then(() => { const kk = colById(k.id); if (kk) paint(kk); }, () => { /* the card stays as it is */ });
  }
  const vs = (P && P.versions) || [], pubId = P && P.published && P.published.version_id, ad = CM.adopted[k.id];
  const withPic = id => id && vs.find(x => x && x.version_id === id && x.pics && x.pics.length);
  const v = withPic(pubId) || withPic(ad && ad.ok && ad.version_id);
  if (v) return { src: v.pics[0] };
  if (on && !(P && (P.full || P.err))) return { why: "loading" };
  return { why: pubId ? "released-nopic" : "pending" };
}
function cmpCard(k) {
  const a = rvRefSrc(k), r = relVer(k);
  return '<div class="pics rvpics cmp" data-cmp="1">' + rvSlot("Target: " + k.n + " · " + styleName(k.style), a[0], a[1], a[2], "t:" + k.id) + rvSlot("Released version", r.src || null, r.why) + "</div>";
}
const PILL = { idle: ["idle", ""], running: ["working", "run"], queued: ["in review queue", "wait"], done: ["goal reached", "done"], max: ["max rounds", "max"], stopped: ["stopped", "max"], budget: ["over budget", "bad"], failed: ["stopped: failed", "bad"] };
// Owner notes being typed survive a redraw (agent events redraw the column).
function keepInputs(body) { const a = document.activeElement, out = {}; body.querySelectorAll("[data-note]").forEach(i => { out[i.dataset.note] = { v: i.value, f: i === a, s: i.selectionStart }; }); return out; }
function putInputs(body, kept) { Object.keys(kept).forEach(n => { const i = body.querySelector('[data-note="' + n + '"]'); if (!i) return; if (i.value !== kept[n].v) i.value = kept[n].v; if (kept[n].f && document.activeElement !== i) { i.focus(); try { i.setSelectionRange(kept[n].s, kept[n].s); } catch (e) { /* fine */ } } }); }

/* ---------- redraws that keep the page where the owner left it ----------
   A redraw never throws a container away: morph() patches the existing nodes in place (text, attributes, appended or removed rows), so scroll positions,
   the focus and caret in "Add your own note" and the open / closed state of <details> stay as they are. snapScroll / restoreScroll are the safety net
   for any node that does have to be replaced: they put each scroll container back (top and left), and keep it pinned to the end only when the owner was
   already at the end (within 24 px). */
const AT_END_PX = 24;
const atEndOf = e => e.scrollTop + e.clientHeight >= e.scrollHeight - AT_END_PX;
function snapScroll(root, sels) { // sels: selectors of scroll containers inside root; null = root itself
  const rec = [], add = (el, sel, idx) => rec.push({ sel, idx, top: el.scrollTop, left: el.scrollLeft, end: atEndOf(el), can: el.scrollHeight > el.clientHeight + 1 });
  if (sels === null) add(root, null, 0); else sels.forEach(sel => root.querySelectorAll(sel).forEach((el, i) => add(el, sel, i)));
  return rec;
}
function restoreScroll(root, rec, pinEmpty) { // pinEmpty: a container that was not scrollable yet follows its end once it grows (the round timeline)
  rec.forEach(r => {
    const el = r.sel === null ? root : root.querySelectorAll(r.sel)[r.idx]; if (!el) return;
    const pin = r.end && (r.can || (pinEmpty && r.sel === ".tl"));
    if (pin) el.scrollTop = el.scrollHeight;
    else if (el.scrollTop !== r.top) el.scrollTop = r.top;
    if (el.scrollLeft !== r.left) el.scrollLeft = r.left;
  });
}
const OPAQUE = "data-said,data-revsaid"; // agent text set with textContent after the draw: the patch leaves its content alone
function sameNode(x, y) {
  if (x.nodeType !== y.nodeType) return false;
  if (x.nodeType !== 1) return true;
  return x.nodeName === y.nodeName && x.className === y.className && x.getAttribute("data-note") === y.getAttribute("data-note") && x.getAttribute("data-addnote") === y.getAttribute("data-addnote");
}
function patchNode(x, y) {
  if (x.nodeType !== 1) { if (x.nodeValue !== y.nodeValue) x.nodeValue = y.nodeValue; return; }
  const details = x.nodeName === "DETAILS";
  Array.from(x.attributes).forEach(a => { if (!y.hasAttribute(a.name) && !(details && a.name === "open")) x.removeAttribute(a.name); });
  Array.from(y.attributes).forEach(a => { if (details && a.name === "open") return; if (x.getAttribute(a.name) !== a.value) x.setAttribute(a.name, a.value); });
  if (!OPAQUE.split(",").some(a => x.hasAttribute(a))) morphKids(x, y);
}
function morphKids(a, b) {
  const an = a.childNodes, bn = b.childNodes;
  for (let i = 0; i < bn.length; i++) {
    const x = an[i], y = bn[i];
    if (!x) a.appendChild(y.cloneNode(true));
    else if (!sameNode(x, y)) a.replaceChild(y.cloneNode(true), x);
    else patchNode(x, y);
  }
  while (an.length > bn.length) a.removeChild(a.lastChild);
}
function morph(el, html) { const t = document.createElement("template"); t.innerHTML = html; morphKids(el, t.content); }
const secsLeft = L => Math.max(0, Math.ceil((L.fbDue - Date.now()) / 1000));
function loopLines(k) {
  const L = lcIf(k); if (!L) return "";
  let h = "";
  /* v1.3.3: no Go button in a column. A run Evani.App ended needs ONE Go: the one at the top (Go all, or the banner's), for every column. */
  if (L.block === "click") h += '<div class="step warn">! <span>' + esc(String(L.why || "Waiting for Go.").replace(/Click Go to continue[:.]?\s*/, "")) + ' Press Go at the top once: every column carries on.</span></div>';
  else if (L.block === "pause") h += '<div class="step warn">‖ <span>Paused with the run (see the top). It carries on by itself.</span></div>';
  else if (k.st === "queued" && revIf(k) && (revIf(k).block === "click" || revIf(k).block === "pause")) h += '<div class="step warn">‖ <span>The reviewer waits for the run' + (revIf(k).block === "click" ? ": press Go at the top once." : " (paused, see the top); it carries on by itself.") + '</span></div>';
  h += autoLines(k);
  h += supLines(k); // v1.4.0: "Taken over at 12:40: ..." (sup.js)
  if (typeof robustLines === "function") h += robustLines(k); // v1.5.20: plateau, reviewer retries and fallbacks (robust.js)
  if (L.block === "budget" || k.st === "budget") h += '<div class="step bad">■ <span><b>Stopped: ' + esc(stopShort()) + '.</b> ' + esc(String(L.why || "the tab used what you allowed").replace(/\.+\s*$/, "")) + '. This column stopped. Press <b>Run again</b> to open a fresh run.</span></div>';
  if (L.busy && !L.block) h += busyLine(L, "");
  { const R = revIf(k); if (R && R.busy && !R.block) h += busyLine(R, "reviewer"); }
  if (L.attn && !L.block) h += '<div class="step warn">! <span>' + esc(L.attn) + '</span></div>' + (L.id && (k.st === "running") ? '<div class="row loopbtn"><button data-remind>Remind</button><span class="small">Wakes the worker with a reminder</span></div>' : "");
  if (L.refFail && !L.block && k.st === "running" && k.phase === "getref" && !storedRef(k)) h += '<div class="step warn">! <span>' + esc(L.refFail) + (/^No reference picture/.test(L.refFail) ? "" : ". No reference picture yet") + (L.id ? "; the column's author is making one" : "") + '.</span></div><div class="row loopbtn"><button class="pri" data-refretry' + (starts.has(k.id) ? " disabled" : "") + '>Try the picture again</button><span class="small">Asks OpenAI (ChatGPT image) for one new picture</span></div>'; // v1.3.9
  { const R = revIf(k); if (R && (R.id || R.note || R.attn)) h += '<div class="step ' + (R.block || R.attn ? "warn" : busySt(R.state) ? "act" : "ok") + '">' + (R.block || R.attn ? "!" : busySt(R.state) ? "▶" : "✓") + " <span>Reviewer" + (R.state ? " " + esc(R.state) : "") + (R.note ? ": " + esc(R.note) : "") + (R.attn ? " · " + esc(R.attn) : "") + "</span></div>"; }
  if (L.note) h += '<div class="step ' + (L.state === "working" || L.state === "starting" ? "act" : "ok") + '">' + (L.state === "working" || L.state === "starting" ? "▶" : "✓") + " <span>" + esc(L.note) + (L.state ? ' <span class="small">· author ' + esc(L.state) + "</span>" : "") + "</span></div>";
  if (L.text) h += '<details class="said"><summary>Worker\'s last reply (as plain text)</summary><div class="saidt" data-said></div></details>';
  return h;
}
function fbSendLine(k, r, isLast) {
  if (!loopCol(k) || !isLast) return "";
  const L = lcIf(k); if (!L || !L.id) return "";
  if (L.fbSent >= r.n) return '<div class="sendst ok">✓ Sent to the worker' + (k.final ? " (final)" : "") + '. Notes you add now go with the next review.</div>';
  if (L.block === "click") return '<div class="sendst warn">Waiting for Go at the top to send it.</div>';
  if (L.block === "pause") return '<div class="sendst warn">Paused with the run: it is sent when the run goes again.</div>';
  if (L.busy) return '<div class="sendst">' + (L.stuck ? "Evani.App stayed busy: press Retry above." : "Evani.App is busy; it goes again in <b data-busycount>" + busySecs(L) + "</b> s (or as soon as a helper finishes).") + "</div>";
  if (L.hold) return '<div class="sendst warn">Held: add your notes, then send. <button data-sendnow>Send now</button></div>';
  return '<div class="sendst">Sends to the worker in <b data-count>' + secsLeft(L) + '</b> s with your notes. <button data-sendnow>Send now</button> <button data-hold>Hold</button></div>';
}
const colEl = k => document.getElementById("col" + k.id);
/* The goal choice: first entry "Default (<header value>)" (kept current when the header moves), then 3.0 to 5.0 in half stars. */
function syncGoalSel(sel, k) {
  const first = sel.options[0], t = "Default (" + Math.round(hdrGoal() * 20) + "/100)";
  if (first && first.textContent !== t) first.textContent = t;
  const want = ownGoal(k) == null ? "default" : String(ownGoal(k));
  if (sel.value !== want) sel.value = want;
}
// v1.5.34: a change to a running or queued column's launch choices is refused (the selectors are also disabled while it runs): the job stays as it is,
// the owner gets the plain reason, and the column is drawn again so the dropdown shows the column's real choice. True = refused.
function lockRefuse(k) {
  const kk = colById(k.id) || k;
  if (!colLocked(kk)) return false;
  note("#" + kk.id + " " + kk.n + ": " + LOCK_REFUSED);
  if (typeof alog === "function") alog(kk.id, "author", "Choice change refused while the column runs (" + kk.st + ").");
  renderCols();
  return true;
}
function renderCols() {
  if (!VIEW) return;
  if (REST) { REST_DIRTY = true; return; }
  const wrap = $("#cols"), se = document.scrollingElement || document.documentElement;
  const page = { x: se.scrollLeft, y: se.scrollTop }, lane = wrap.scrollLeft;
  // A column that is already drawn for the same choices is kept as it is (its scrolling timeline, the note box, open details); only its content is patched by paint().
  const have = {};
  Array.from(wrap.children).forEach(c => { if (c.classList.contains("col") && S.cols.some(k => "col" + k.id === c.id)) have[c.id] = c; else c.remove(); });
  if (!S.cols.length) wrap.innerHTML = '<div class="empty" style="width:100%">No workers yet. Press <b>+ Add item</b>.</div>';
  const txt = v => (v == null ? "" : String(v));
  const sameColumn = (e, k) => e._gen === CAT_GEN && [["[data-t]", k.t], ["[data-c]", k.c], ["[data-n]", k.n], ["[data-s]", k.style], ["[data-a]", authorShown(k)]].every(p => { const s = e.querySelector(p[0]); return s && s.value === txt(p[1]); });
  S.cols.forEach((k, idx) => {
    const old = have["col" + k.id];
    if (old && sameColumn(old, k)) { if (wrap.children[idx] !== old) wrap.insertBefore(old, wrap.children[idx] || null); paint(k); return; }
    const d = document.createElement("div"); d.className = "col"; d.id = "col" + k.id; d._gen = CAT_GEN;
    if (old) wrap.replaceChild(d, old); else wrap.insertBefore(d, wrap.children[idx] || null);
    // v1.5.82: the settings and the rest of the column in one box (.wsrest), so the Workshop strip gives them one shared row (workshop.css)
    d.innerHTML ='<div class="wsrest"><div class="hd"><div class="title"><span class="n"></span><span class="pill" data-p></span><button class="lk hchat" data-hchat hidden title="Open this column\'s author chat in Threads">Chat</button><button class="x" data-rm title="Remove column" aria-label="Remove column">✕</button></div>' +
      '<div class="tierline" data-tier></div>' + // v1.5.12: Official, or My item (mine.js)
      '<div class="row"><select data-s aria-label="Artistic style"></select></div>' +
      '<div class="row"><select data-t aria-label="Type"><option value="Material">Material</option><option value="Procedure">Procedure</option>' + (typeof mineTypeOpt === "function" ? mineTypeOpt(k) : "") + (k.t === "Mix" ? '<option value="Mix">Mix (its finished parts laid together)</option>' : "") + (typeof mechCats === "function" && mechCats().length ? '<option value="Mechanic">Mechanic (code, no picture)</option>' : "") + '</select></div>' + // v1.5.71: a mix's column (blocks.js); v1.5.95: mechanics (mechanics.js)
      '<div class="row"><select data-c aria-label="Category"></select></div>' +
      '<div class="row"><select data-n aria-label="Sub-category or asset"></select></div>' +
      '<div class="row"><span class="glab" title="The total out of 100 this column stops at. Default follows the Goal at the top.">Goal</span><select data-g aria-label="Goal for this column" title="The score this column stops at. Default follows the Goal at the top."></select></div>' +
      (typeof loopOptions === "function" ? '<div class="row"><select data-loop aria-label="Loop strategy for this column" title="How the author and reviewer of this column work each round. Standard is the loop as it was (the default); the others are the plateau-test strategies."></select></div>' : "") +
      (typeof scoringOptions === "function" ? '<div class="row"><select data-scoring aria-label="Scoring for this column" title="Categories (the default): five scores out of 20 (shape, separate parts, texture, colour, light) for a total out of 100, drawn as a radar chart, plus a closer check against the best version in both orders. Classic: one 0-5 half-star score per round (legacy)."></select></div>' : "") +
      '<div class="row"><select data-a aria-label="Worker agent"></select><button class="pri" data-go>Go</button></div><div class="small agentnote" data-anote hidden></div></div><div data-body></div></div>';
    const sT = d.querySelector("[data-t]"), sC = d.querySelector("[data-c]"), sN = d.querySelector("[data-n]"), sS = d.querySelector("[data-s]"), sA = d.querySelector("[data-a]"), sG = d.querySelector("[data-g]");
    sT.value = k.t;
    const fillN = () => {
      const g = thirdOf(k.t, k.c);
      if (!g.some(x => x.items.includes(k.n))) k.n = g.length ? g[0].items[0] : "";
      sN.innerHTML = g.map(x => { const o = x.items.map(i => '<option value="' + esc(i) + '"' + (i === k.n ? " selected" : "") + ">" + esc(rateText(k, i)) + "</option>").join(""); return x.g ? '<optgroup label="' + esc(x.g) + '">' + o + "</optgroup>" : o; }).join("");
      sN.value = k.n; paint(k);
    };
    const fillC = () => { const L = catsOf(k.t); if (!L.some(x => x[0] === k.c)) k.c = L[0][0]; fillSel(sC, L, k.c); fillN(); };
    // Every style can be picked, also one with no work yet (it then starts by making its reference picture). A style an older column holds that is not on the list stays pickable as it is.
    // v1.5.95: a mechanic has one "style", code (no art style): its list holds only that; every other type gets the art styles.
    const fillS = () => { sS.innerHTML = k.t === "Mechanic" ? '<option value="code">' + esc(styleName("code")) + "</option>" : STYLES.concat(STYLES.some(x => x[0] === k.style) ? [] : [[k.style, styleName(k.style)]]).map(x => '<option value="' + esc(x[0]) + '"' + (x[0] === "photoreal" ? ' title="' + esc(PHOTOREAL_HINT) + '"' : "") + ">" + esc(x[1]) + "</option>").join(""); sS.value = k.style; };
    fillS();
    sA.innerHTML = authorHtml(k); // v1.5.36: every model Settings has switched on (models.js)
    sA.value = authorShown(k);
    sG.innerHTML = '<option value="default"></option>' + GOAL_STEPS.map(g => '<option value="' + g + '">' + Math.round(g * 20) + "/100</option>").join(""); syncGoalSel(sG, k);
    fillC();
    const changed = () => { if (k.st === "done" || k.st === "max") { k.st = "idle"; k.rounds = []; k.steps = []; k.final = null; k.lastScore = null; } if (typeof minePicked === "function") minePicked(k); paint(k); save(); }; // My items: the picked item's picture comes into this project
    sT.onchange = () => { if (lockRefuse(k)) return; const was = k.t; k.t = sT.value; k.c = ""; k.n = ""; if ((was === "Mechanic") !== (k.t === "Mechanic")) { k.style = k.t === "Mechanic" ? "code" : "photoreal"; fillS(); const sSc0 = d.querySelector("[data-scoring]"), sL0 = d.querySelector("[data-loop]"); if (sSc0) sSc0.innerHTML = scoringOptions(k); if (sL0) sL0.innerHTML = loopOptions(k); } fillC(); changed(); }; // v1.5.95: to or from a mechanic: its style, scoring and loop lists follow
    sC.onchange = () => { if (lockRefuse(k)) return; k.c = sC.value; k.n = ""; fillN(); changed(); };
    sN.onchange = () => { if (lockRefuse(k)) return; k.n = sN.value; changed(); if (typeof blocksPicked === "function") blocksPicked(k); }; // v1.5.26: a landscape opens its building-block tree
    sS.title = styleName(k.style); // 1.5.175: the whole Styles page name as its tooltip (a long one shortens with "…")
    sS.onchange = () => { if (lockRefuse(k)) return; k.style = sS.value; sS.title = styleName(k.style); changed(); };
    sA.onchange = () => { if (lockRefuse(k)) return; k.agent = sA.value; paint(k); save(); };
    const sL = d.querySelector("[data-loop]"); // v1.5.27: the loop strategy (plateau.js)
    if (sL) { sL.innerHTML = loopOptions(k); sL.onchange = () => { if (lockRefuse(k)) return; const kk = colById(k.id) || k; loopSet(kk, sL.value, "Chris"); paint(kk); save(); }; }
    const sSc = d.querySelector("[data-scoring]"); // v1.5.29: classic or categories scoring (categories.js)
    if (sSc) { sSc.innerHTML = scoringOptions(k); sSc.onchange = () => { if (lockRefuse(k)) return; const kk = colById(k.id) || k; if (!scoringSet(kk, sSc.value, "Chris")) sSc.innerHTML = scoringOptions(kk); paint(kk); save(); }; }
    sG.onchange = () => { const kk = colById(k.id) || k; if (sG.value === "default") delete kk.goal; else kk.goal = +sG.value; paint(kk); paintSum(); save(); }; // the stop check reads it at this column's next review
    d.querySelector("[data-go]").onclick = () => {
      const kk = colById(k.id) || k;
      if (loopCol(kk) && (starts.has(kk.id) || startPending(lcIf(kk)))) return; // a start is on its way: a second click does nothing (it must not become Stop)
      if (kk.st === "running" || kk.st === "queued") { stopColumn(kk, "stopped", "owner"); return; }
      if (finishOn() && agentsOn()) finishEndForGo("Chris (Go on column " + kk.id + ")"); // v1.5.41: a spent Stop-after-this-round switch ends here; else begin() shows why
      { const R = revIf(kk); if (R && R.block && agentsOn()) continueRev(kk); } // the same click lets this column's waiting reviewer go on too
      kk.ownerRunAt = Date.now(); // v1.5.103: the owner's own Go / Run again (restartcol.js counts agents' restarts since it)
      if (typeof capRunAdd === "function") capRunAdd(kk); // v1.5.122: his Go / Run again adds Max rounds to the rounds already finished
      begin(kk); paint(kk); paintRev(); save();
    };
    d.querySelector("[data-rm]").onclick = () => { const kk = colById(k.id) || k; if (typeof removeAsk === "function" && !d._rmGo) return removeAsk(kk, d, () => { d._rmGo = true; try { d.querySelector("[data-rm]").onclick(); } finally { d._rmGo = false; } }); /* v1.5.30: ✕ asks first (restore.js) */ if (typeof trashCol === "function") trashCol(kk); clearTimeout(kk.timer); const L = lcIf(kk), R = revIf(kk); if (L || R) { Promise.all([L ? stopAgent(L) : null, R ? stopAgent(R) : null]).then(() => { delete LOOP.cols[kk.id]; delete LOOP.revs[kk.id]; saveLoop(); }); } /* a removed column's two helpers go with it */ S.queue = S.queue.filter(q => q.col !== kk.id); S.cols = S.cols.filter(x => x !== kk); S.removed = (S.removed || []).concat([kk.id]).slice(-200); /* v1.5.2: a merge never brings it back */ renderCols(); paintRev(); save(); };
    paint(k);
  });
  if (wrap.scrollLeft !== lane) wrap.scrollLeft = lane;
  if (se.scrollTop !== page.y) se.scrollTop = page.y;
  if (se.scrollLeft !== page.x) se.scrollLeft = page.x;
  topScrollSync();
  colSort();
}
/* v1.5.34: the Workers columns are laid out by run state (display only): working first (author or reviewer busy, incl. awaiting its score),
   then queued (waiting for a free place, Go or the run), then stopped, max rounds, done, failed or never started. Column number inside a group.
   Done with CSS "order": the nodes never move in the DOM, so dropdowns, notes, focus and each column's inner scroll all stay. A column whose
   owner is typing or has a dropdown focused holds its slot until focus leaves it. Ids, numbering, S.cols, saves and the scheduler are untouched. */
function colRank(k) {
  const lp = loopCol(k) ? loopPill(k) : null;
  if (lp) return lp[1] === "run" || lp[0] === "reviewing" || lp[0] === "feedback" ? 0 : lp[1] === "wait" ? 1 : 2;
  return k.st === "running" || k.st === "queued" ? 0 : 2;
}
const COL_TYPING = "input,textarea,select,[contenteditable]";
function colSort() {
  if (!VIEW || REST) return;
  const wrap = $("#cols"); if (!wrap) return;
  const els = Array.from(wrap.children).filter(c => c.classList.contains("col")); if (!els.length) { if (typeof colViewAfter === "function") colViewAfter([], 0); return; }
  const byId = {}; S.cols.forEach(k => { byId["col" + k.id] = k; });
  const vcmp = typeof colViewCmp === "function" ? colViewCmp() : null; // colview.js: the chosen Sort; ties fall back to the normal order below
  const sorted = els.filter(e => byId[e.id]).sort((a, b) => (vcmp ? vcmp(byId[a.id], byId[b.id]) : 0) || colRank(byId[a.id]) - colRank(byId[b.id]) || +byId[a.id].id - +byId[b.id].id);
  const ae = document.activeElement, held = ae && ae.matches && ae.matches(COL_TYPING) ? ae.closest(".col") : null;
  if (held && sorted.includes(held)) { // it stays where it is shown now; the others sort around it
    const cur = els.slice().sort((a, b) => (a._ord == null ? 1e9 : a._ord) - (b._ord == null ? 1e9 : b._ord)), at = Math.max(0, cur.indexOf(held));
    sorted.splice(sorted.indexOf(held), 1); sorted.splice(Math.min(at, sorted.length), 0, held);
  }
  sorted.forEach((e, i) => { if (e._ord !== i) { e._ord = i; e.style.order = String(i); } });
  if (typeof colViewShows === "function") { // colview.js: the Status filter hides columns (class only; nothing is removed or reordered in S.cols)
    let shown = 0;
    sorted.forEach(e => { const on = colViewShows(byId[e.id]); if (on) shown++; if (e.classList.contains("cvhide") === on) e.classList.toggle("cvhide", !on); });
    if (typeof colViewAfter === "function") colViewAfter(S.cols, shown);
  }
}
let colSortT = 0;
function colSortSoon() { if (!colSortT) colSortT = setTimeout(() => { colSortT = 0; colSort(); }, 0); }
document.addEventListener("focusout", e => { if (e.target && e.target.closest && e.target.closest("#cols")) setTimeout(colSortSoon, 0); }, true); // a held column moves once focus has left it
// v1.5.34: a sideways scroll bar above the columns, kept in step with the strip's own bar (which sits far down under tall columns).
let TOPSCROLL_ON = false;
function topScrollSync() {
  const bar = $("#topScroll"), inner = $("#topScrollIn"), wrap = $("#cols");
  if (!bar || !inner || !wrap) return;
  if (!TOPSCROLL_ON) {
    TOPSCROLL_ON = true;
    // No feedback loop: the other bar is only set when it differs, so its own scroll event finds both equal and stops.
    const follow = (from, to) => from.addEventListener("scroll", () => { if (Math.abs(to.scrollLeft - from.scrollLeft) > 0.5) to.scrollLeft = from.scrollLeft; }, { passive: true });
    follow(wrap, bar); follow(bar, wrap);
    bar.addEventListener("wheel", e => { // plain wheel or Shift+wheel over the bar scrolls the columns sideways
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!d || bar.hidden) return;
      e.preventDefault(); bar.scrollLeft += d;
    }, { passive: false });
    if (window.ResizeObserver) { const ro = new ResizeObserver(() => topScrollSync()); ro.observe(wrap); ro.observe(bar.parentElement); }
    new MutationObserver(() => topScrollSync()).observe(wrap, { childList: true });
    window.addEventListener("resize", topScrollSync);
  }
  const over = wrap.scrollWidth > wrap.clientWidth + 1;
  if (bar.hidden === over) bar.hidden = !over;
  if (!over) return;
  const w = wrap.scrollWidth + "px";
  if (inner.style.width !== w) inner.style.width = w;
  if (Math.abs(bar.scrollLeft - wrap.scrollLeft) > 0.5) bar.scrollLeft = wrap.scrollLeft;
}
