"use strict";
/* Used in this project (v1.5.183; Bible TOOL-43; the owner, 2026-11-28: "the project needs to keep a list of this and what revision that it
   has. And then, if there is an update to what is in Evani Commons, we can easily see if there's been an improvement that could then be
   bought into our version"). Loaded last; it only adds to the page:
   - a third view in the header, "Used here", with the count of open updates ("3 updates");
   - its panel: the project's register (evani-commons.lock, which Evani.App keeps: evani.commons.register) as a list, each item with its
     picture where this PC has one, name, kind, source, the revision in use and its state (Up to date, Update available, No longer
     available, Only on this PC, Not checked), and filters (All, Updates available, Own);
   - for an update: the version in use beside the newer one (pictures and scores where the app has them) and two choices. "Bring this
     update into my project" copies a ready-written request for this project's chat and shows it: he sends it himself; nothing in the
     project changes by the click, and the register's revision changes only when the newer version has really been brought in.
     "Not now" (evani.commons.registerNotNow, his click) quietens that very update until a still newer one appears.
   - when updates exist, one plain line to this project's orchestrator (evani.notify, data, never an instruction), once per new update.
   Read only otherwise: it changes no item, version, score or trust, and starts, downloads or sends nothing. */
const RG_VER = "1.5.183";
const RG = { open: false, data: null, filter: "all", busy: false, pics: {}, copied: null, err: "" };
const rgEsc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const rgEv = () => (typeof window !== "undefined" && window.evani) || null;
const rgVer = ref => { const s = String(ref || ""); const i = s.lastIndexOf("#"); return i > 0 ? s.slice(i + 1) : ""; };
const RG_STATE_WORDS = { "up-to-date": "Up to date", update: "Update available", gone: "No longer available", "own-only": "Only on this PC", unknown: "Not checked", engine: "Comes with the engine" };
const RG_SOURCE_WORDS = { official: "Official", community: "Community", own: "Your own", engine: "Engine" };
// How it came in. A download is the proof of which approved version was fetched, never "installed" or "usable in this game": a block
// draws only when the game's engine holds that version (the engine's own check says so per block: engine_holds).
const RG_VIA_WORDS = { download: "Downloaded", recipe: "From a pinned recipe", scene: "From a scene", fold: "Folded in", agent: "Recorded by an agent", reconcile: "Found by Evani" };
const rgViaWords = v => String(v || "").startsWith("part-of:") ? "Part of " + String(v).slice(8) : RG_VIA_WORDS[v] || "Version recorded";
const rgCountWords = n => n === 1 ? "1 update" : n + " updates";

function rgButton() {
  const nav = document.querySelector("header .wsviews");
  if (!nav || nav.querySelector('[data-ws-view="register"]')) return;
  const b = document.createElement("button");
  b.type = "button"; b.setAttribute("data-ws-view", "register");
  b.title = "The Evani.commons items this project uses, and which have an update";
  b.innerHTML = 'Used here <span class="rgcount" hidden></span>';
  nav.appendChild(b);
}
// Opening marks "Used here" as the current view; closing only unmarks it (workshop.js marks Workshop or Tree itself).
function rgMark(on) {
  document.querySelectorAll("header .wsviews [data-ws-view]").forEach(b => {
    const me = b.getAttribute("data-ws-view") === "register";
    if (on || me) { const cur = on && me; b.classList.toggle("on", cur); if (cur) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); }
  });
}
function rgPanel() {
  let p = document.getElementById("rgPanel");
  if (!p) { p = document.createElement("section"); p.id = "rgPanel"; p.className = "rgpanel"; p.hidden = true; p.setAttribute("aria-label", "Used in this project"); document.body.appendChild(p); }
  const h = document.querySelector("header.wsh");
  p.style.top = (h ? Math.round(h.getBoundingClientRect().bottom) : 0) + "px";
  return p;
}
function rgCount(n) {
  const c = document.querySelector('header .wsviews [data-ws-view="register"] .rgcount');
  if (!c) return;
  c.hidden = !n; c.textContent = n ? rgCountWords(n) : "";
}

async function rgLoad(told) {
  const ev = rgEv();
  if (!ev || !ev.commons || typeof ev.commons.register !== "function") { RG.err = "This Evani.App can't show the register yet."; RG.data = null; return; }
  try {
    RG.data = await ev.commons.register(told ? { told } : {});
    RG.err = "";
  } catch (e) { RG.err = "The register couldn't be read: " + ((e && e.message) || e); }
  rgCount(RG.data ? RG.data.count : 0);
  const n = RG.data && RG.data.notice;
  if (n && n.line && typeof ev.notify === "function") {
    try { await ev.notify({ id: "commons-register-" + rgHash(n.key), text: String(n.line).slice(0, 600) }); RG.data = await ev.commons.register({ told: n.key }); } catch (_) { /* told again next time */ }
  }
}
function rgHash(s) { let h = 5381; const t = String(s); for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) >>> 0; return h.toString(36); }

// A picture this PC already has: an own item's reference, or the block's latest result in the Tree (never fetched from the website).
async function rgPictures(rows) {
  const ev = rgEv(); if (!ev || !ev.commons) return;
  let tree = null;
  for (const r of rows) {
    if (r.id in RG.pics) continue;
    RG.pics[r.id] = null;
    try {
      const own = /^mine:([a-z0-9][a-z0-9_-]*)(?:@([a-z0-9-]+))?$/.exec(r.id);
      if (own && typeof ev.commons.minePicture === "function") { const p = await ev.commons.minePicture({ id: own[1], style: own[2] }); RG.pics[r.id] = p && p.dataUrl || null; continue; }
      const m = /^([a-z0-9][a-z0-9-]*)@([a-z0-9-]+)$/.exec(r.id);
      if (!m || typeof ev.commons.treeState !== "function" || typeof ev.commons.assetPicture !== "function") continue;
      if (!tree) tree = await ev.commons.treeState({});
      const b = (tree && tree.blocks || []).find(x => x.style === m[2] && (x.key === m[1] || String(x.asset || "").endsWith("|" + m[1])) && x.pic);
      if (b) { const p = await ev.commons.assetPicture({ pic: b.pic }); RG.pics[r.id] = p && p.dataUrl || null; }
    } catch (_) { RG.pics[r.id] = null; }
  }
}

function rgRowHtml(r) {
  const pic = RG.pics[r.id];
  const st = r.state === "update" && r.quiet ? "Update available (not now)" : RG_STATE_WORDS[r.state] || r.state;
  const cls = r.state === "update" && !r.quiet ? "upd" : r.state === "gone" ? "gone" : "";
  const live = r.live && r.live.ref ? rgVer(r.live.ref) : "";
  const used = (r.used_in || []).slice(0, 3).join(", ");
  let cmp = "";
  if (r.state === "update") {
    const sc = r.live.score != null ? r.live.score.toFixed(1) + "★" : "not scored";
    const when = r.live.at ? String(r.live.at).slice(0, 10) : "";
    // The two versions side by side. This PC keeps one picture of an item (its latest result or own reference), never one per version, so
    // the picture is shown once, beside both, and never passed off as either version's.
    cmp = '<div class="rgcmp">' + (pic ? '<figure class="rgfig"><img alt="" src="' + rgEsc(pic) + '"><figcaption>Latest picture on this PC</figcaption></figure>' : "") +
      '<div class="rgv"><b>In use</b><span>version ' + rgEsc(rgVer(r.ref) || "not known") + "</span>" + (r.since ? "<span>since " + rgEsc(String(r.since).slice(0, 10)) + "</span>" : "") + "</div>" +
      '<div class="rgv new"><b>Newer</b><span>version ' + rgEsc(live) + "</span><span>" + rgEsc(sc) + (when ? " · live since " + rgEsc(when) : "") + "</span></div>" +
      '<div class="rgact"><button type="button" class="pri" data-rg-bring="' + rgEsc(r.id) + '">Bring this update into my project</button>' +
      (r.quiet ? "" : '<button type="button" data-rg-not="' + rgEsc(r.id) + '" data-rg-ref="' + rgEsc(r.live.ref) + '">Not now</button>') + "</div>" +
      (RG.copied === r.id ? '<p class="rgreq" role="status">Copied. Paste it into this project’s chat and send it when you want the update. Nothing changes until then.<textarea readonly rows="3">' + rgEsc(RG.data.requests[r.id] || "") + "</textarea></p>" : "") + "</div>";
  }
  return '<li class="rgrow ' + cls + '"><div class="rgmain">' + (pic ? '<img class="rgpic" alt="" src="' + rgEsc(pic) + '">' : '<span class="rgpic rgnone" aria-hidden="true"></span>') +
    '<div class="rgtx"><b title="' + rgEsc(r.name + " (" + r.id + ")") + '">' + rgEsc(r.name) + "</b>" +
    '<span class="rgsub">' + rgEsc(r.kind) + " · " + rgEsc(RG_SOURCE_WORDS[r.source] || r.source) + (r.approved === true ? " · approved" : "") + " · version " + rgEsc(rgVer(r.ref) || "not known") + " recorded · " + rgEsc(rgViaWords(r.via)) + (r.auto && r.via !== "reconcile" ? " (found by Evani)" : "") + "</span>" +
    (r.engine_holds === false ? '<span class="rgsub rgwarn">This game’s engine does not hold this version yet</span>' : "") +
    (used ? '<span class="rgsub" title="' + rgEsc((r.used_in || []).join("\n")) + '">Used in ' + rgEsc(used) + "</span>" : "") + "</div>" +
    '<span class="rgst ' + cls + '">' + rgEsc(st) + "</span></div>" + cmp + "</li>";
}

function rgRender() {
  const p = rgPanel();
  const d = RG.data;
  const rows = d ? d.rows.filter(r => RG.filter === "all" || (RG.filter === "updates" ? r.state === "update" : r.source === "own")) : [];
  const f = (k, w) => '<button type="button" data-rg-filter="' + k + '"' + (RG.filter === k ? ' class="on" aria-pressed="true"' : ' aria-pressed="false"') + ">" + w + "</button>";
  p.innerHTML = '<div class="rgwrap"><div class="rghead"><h2>Used in this project</h2>' +
    (d ? '<span class="rgsum">' + d.rows.length + " item" + (d.rows.length === 1 ? "" : "s") + (d.count ? " · " + rgCountWords(d.count) : "") + "</span>" : "") +
    '<span class="sp"></span><div class="rgfilters" role="group" aria-label="Show">' + f("all", "All") + f("updates", "Updates available") + f("own", "Own") + "</div></div>" +
    '<p class="rgnote">Evani keeps this list as items come into the project. Bringing in a newer version is always your own step.' + (d && d.libraryAt ? " Checked against Evani.commons " + rgEsc(new Date(d.libraryAt).toLocaleString()) + "." : "") + "</p>" +
    (RG.err ? '<p class="rgerr" role="alert">' + rgEsc(RG.err) + "</p>" : "") +
    (d && d.problems && d.problems.length ? '<p class="rgerr">' + rgEsc(d.problems.join("; ")) + "</p>" : "") +
    (d && !d.rows.length ? '<p class="rgempty">This project doesn’t use anything from Evani.commons yet.</p>' : "") +
    (d && d.rows.length && !rows.length ? '<p class="rgempty">Nothing to show for this filter.</p>' : "") +
    '<ul class="rglist">' + rows.map(rgRowHtml).join("") + "</ul></div>";
}

async function rgOpen() {
  RG.open = true; rgMark(true);
  if (typeof XT === "object" && XT && XT.open && typeof closeTreeExplorer === "function") closeTreeExplorer();
  const p = rgPanel(); p.hidden = false; rgRender();
  await rgLoad(); rgRender();
  if (RG.data) { await rgPictures(RG.data.rows); rgRender(); }
}
function rgClose() { RG.open = false; const p = document.getElementById("rgPanel"); if (p) p.hidden = true; rgMark(false); }

document.addEventListener("click", async e => {
  const t = e.target && e.target.closest ? e.target : null; if (!t) return;
  const v = t.closest("[data-ws-view],[data-ws-xview]");
  if (v) { if ((v.getAttribute("data-ws-view") || "") === "register") { e.stopPropagation(); await rgOpen(); } else if (RG.open) rgClose(); return; }
  const fb = t.closest("[data-rg-filter]"); if (fb) { RG.filter = fb.getAttribute("data-rg-filter"); rgRender(); return; }
  const br = t.closest("[data-rg-bring]");
  if (br && RG.data) {
    const id = br.getAttribute("data-rg-bring"), text = RG.data.requests[id] || "";
    const ev = rgEv();
    try { if (ev && ev.clipboard && typeof ev.clipboard.writeText === "function") await ev.clipboard.writeText(text); else if (navigator.clipboard) await navigator.clipboard.writeText(text); } catch (_) { /* the text is shown to copy by hand */ }
    RG.copied = id; rgRender(); return;
  }
  const nb = t.closest("[data-rg-not]");
  if (nb && !RG.busy) {
    const ev = rgEv(); if (!ev || !ev.commons || typeof ev.commons.registerNotNow !== "function") return;
    RG.busy = true;
    try { await ev.commons.registerNotNow({ id: nb.getAttribute("data-rg-not"), ref: nb.getAttribute("data-rg-ref") }); await rgLoad(); } catch (err) { RG.err = "Not now didn't stick: " + ((err && err.message) || err); }
    RG.busy = false; rgRender();
  }
}, true);
window.addEventListener("resize", () => { if (RG.open) rgPanel(); });

rgButton();
// The count on the header, without opening the view (a read of the app's own records; nothing is fetched).
setTimeout(() => { void rgLoad().then(() => { if (RG.open) rgRender(); }); }, 1500);
