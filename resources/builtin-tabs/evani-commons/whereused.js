"use strict";
/* See where used, and one card size in the tree (Chris 2026-11-12: "we need some type of see where used button when you right click on a box
   and all boxes should conform to a set size"). Loaded after tree.js and workshop.js; it only adds to them:
   - the tree's right-click menu (tree.js xtMenuOpen) gets "See where used" after its own entries (Work on this, Edit reference prompt… stay).
     It opens a small panel next to the card listing every place that uses the item: other catalogue items (the reverse of the building
     blocks, blockdata.js), games and kits (usedata.js, written by tools/procedural/gen_whereused.mjs from every evani.toml and kit
     Cargo.toml). A catalogue item in the list puts that item at the top of the tree (xtSetRoot); a game or kit shows its name and folder
     (the tab has no way to open one). Nothing used anywhere says so. Read-only: it changes no catalogue, column or pack.
   - every card (xtCard) carries its full name, status and reason as hover titles, so a name cut short by the fixed card size (whereused.css)
     still shows whole on hover. */
const WU = (function load(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.users) || !raw.items) return { users: [], hows: [], items: {} };
  return { users: raw.users, hows: Array.isArray(raw.hows) ? raw.hows : [], items: raw.items };
})(typeof window !== "undefined" ? window.ASUSES : null);

// Everything that uses an item: { items: [{ key, name, use }], games: [{ name, path, how }], kits: [...] }.
function wuFor(it) {
  const out = { items: [], games: [], kits: [] };
  if (!it) return out;
  if (it.bid && typeof BLK === "object" && BLK) {
    Object.keys(BLK.needs).forEach(p => {
      const e = BLK.needs[p].find(x => x.block === it.bid); if (!e) return;
      const c = typeof xtNodeItem === "function" ? xtNodeItem(p) : null; if (!c) return;
      out.items.push({ key: xtKey(c), name: c.name, use: e.use || e.kind || "" });
    });
    out.items.sort((a, b) => a.name.localeCompare(b.name));
  }
  if (it.t) (WU.items[it.t + "|" + it.c + "|" + it.n] || []).forEach(x => {
    const u = WU.users[x[0]]; if (!u) return;
    (u.kind === "kit" ? out.kits : out.games).push({ name: u.name, path: u.path, how: WU.hows[x[1]] || "" });
  });
  return out;
}
const wuCount = w => w.items.length + w.games.length + w.kits.length;

/* ---------- the panel ---------- */
function wuClose(focusBack) {
  const p = document.getElementById("xtUses"); if (!p) return;
  const key = p.getAttribute("data-for"); p.remove();
  if (focusBack) { const c = wuCardOf(key); if (c && c.focus) c.focus(); }
}
function wuCardOf(key) {
  if (!key) return null;
  const all = Array.from(document.querySelectorAll("#xtOverlay .btcard[data-xt]")).filter(c => c.getAttribute("data-xt") === key);
  return all.find(c => c.closest("[data-xt-tree]")) || all[0] || null;
}
function wuOpen(key, at) {
  wuClose(); if (typeof xtMenuClose === "function") xtMenuClose();
  const it = xtFind(key); if (!it) return null;
  const w = wuFor(it), n = wuCount(w);
  const sec = (title, list, row) => list.length ? '<div class="wuh small"><b>' + esc(title) + "</b> (" + list.length + ')</div><ul class="wul" role="list">' + list.map(row).join("") + "</ul>" : "";
  const p = document.createElement("div"); p.id = "xtUses"; p.className = "xtmenu xtuses"; p.setAttribute("role", "dialog"); p.setAttribute("aria-label", "Where " + it.name + " is used"); p.setAttribute("data-for", key);
  p.innerHTML = '<div class="wuhead"><div class="xtmh">Where it is used</div><button type="button" class="x" data-wu-close aria-label="Close" title="Close (Esc)">✕</button></div>' +
    '<div class="small wufor" title="' + esc(it.name) + '">' + esc(it.name) + "</div>" +
    (n ? '<div class="small wun" data-wu-count>Used in ' + n + " place" + (n === 1 ? "" : "s") + "</div>" +
      sec("Other items", w.items, x => '<li><button type="button" data-wu-root="' + esc(x.key) + '" title="Put ' + esc(x.name) + ' at the top of the tree"><b>' + esc(x.name) + '</b><span class="small">uses it as ' + esc(x.use) + "</span></button></li>") +
      sec("Games", w.games, x => '<li class="wuu" title="' + esc(x.how) + '"><b>' + esc(x.name) + '</b><span class="small">game · ' + esc(x.path) + "</span></li>") +
      sec("Kits", w.kits, x => '<li class="wuu" title="' + esc(x.how) + '"><b>' + esc(x.name) + '</b><span class="small">kit · ' + esc(x.path) + "</span></li>")
      : '<div class="small wuempty" data-wu-empty>Not used anywhere yet: no game, kit or other item uses it.</div>');
  document.body.appendChild(p);
  wuPlace(p, key, at);
  p.addEventListener("click", e => {
    if (e.target.closest("[data-wu-close]")) { wuClose(true); return; }
    const r = e.target.closest("[data-wu-root]"); if (r) { const k = r.getAttribute("data-wu-root"); wuClose(); xtSetRoot(k); }
  });
  const f = p.querySelector("[data-wu-root]") || p.querySelector("[data-wu-close]"); if (f) f.focus();
  return { count: n, items: w.items.length, games: w.games.length, kits: w.kits.length };
}
// Next to the card: on its right if there is room, else on its left, else over it; always inside the window.
function wuPlace(p, key, at) {
  const r = p.getBoundingClientRect(), c = wuCardOf(key), cr = c ? c.getBoundingClientRect() : null, W = innerWidth, H = innerHeight;
  let x, y;
  if (cr && cr.width) { x = cr.right + 8 + r.width <= W - 4 ? cr.right + 8 : cr.left - 8 - r.width >= 4 ? cr.left - 8 - r.width : cr.left; y = cr.top; }
  else { x = at ? at.x : 8; y = at ? at.y : 8; }
  p.style.left = Math.max(4, Math.min(x, W - r.width - 4)) + "px";
  p.style.top = Math.max(4, Math.min(y, H - r.height - 4)) + "px";
}

/* ---------- the menu entry ---------- */
if (typeof xtMenuOpen === "function") {
  const wuMenu0 = xtMenuOpen;
  xtMenuOpen = function (key, x, y) {
    wuClose();
    const r = wuMenu0.apply(this, arguments);
    const m = document.getElementById("xtMenu");
    if (m && !m.querySelector("[data-xt-uses]")) {
      const b = document.createElement("button"); b.type = "button"; b.setAttribute("role", "menuitem"); b.className = "xtmuse"; b.setAttribute("data-xt-uses", "");
      b.title = "List every game, kit and item that uses it"; b.textContent = "See where used";
      m.appendChild(b);
      b.onclick = () => wuOpen(key, { x, y });
      const mr = m.getBoundingClientRect(); // the menu grew: keep it inside the window
      m.style.top = Math.max(4, Math.min(y, innerHeight - mr.height - 4)) + "px";
    }
    return r;
  };
}
/* ---------- full names on hover (the cards have one fixed size, whereused.css) ---------- */
if (typeof xtCard === "function") {
  const wuCard0 = xtCard;
  xtCard = function (it, style, o) {
    const h = wuCard0.apply(this, arguments);
    try {
      return h.replace('<span class="btname">', '<span class="btname" title="' + esc(it.name) + '">')
        .replace(/<span class="pill ([^"]*)">([^<]*)<\/span>/, (m, c, t) => '<span class="pill ' + c + '" title="' + t + '">' + t + "</span>")
        .replace(/<div class="btwhy">([^<]*)<\/div>/, (m, t) => '<div class="btwhy" title="' + t + '">' + t + "</div>")
        .replace(" · right-click: Work on this\"", " · right-click: Work on this, See where used\"");
    } catch (e) { return h; }
  };
}
// A box whose content is taller than the one box size gives up its reason line: two lines, then one, then none (whereused.css).
function wuFit(root) {
  if (!root) return;
  root.querySelectorAll(".xtnode>.btcard, [data-xt-list] .btcard").forEach(c => {
    c.classList.remove("wu-t1", "wu-t0", "wu-n1");
    const full = () => c.scrollHeight > c.clientHeight + 1;
    if (!full()) return;
    if (c.querySelector(".btwhy")) { c.classList.add("wu-t1"); if (full()) { c.classList.remove("wu-t1"); c.classList.add("wu-t0"); } }
    if (full()) c.classList.add("wu-n1"); // still full (a long word in the name): the name on one line, whole on hover
  });
}
const wuFitAll = () => { const o = document.getElementById("xtOverlay"); if (o) { wuFit(o.querySelector("[data-xt-tree]")); wuFit(o.querySelector("[data-xt-list]")); } };
if (document.fonts) { document.fonts.addEventListener("loadingdone", wuFitAll); if (document.fonts.ready) document.fonts.ready.then(wuFitAll); } // a late font changes how names wrap
if (typeof xtRenderTree === "function") { const wuTree0 = xtRenderTree; xtRenderTree = function (T) { const r = wuTree0.apply(this, arguments); try { wuFit(T); } catch (e) { /* the next paint */ } return r; }; }
if (typeof xtPaintList === "function") { const wuList0 = xtPaintList; xtPaintList = function () { const r = wuList0.apply(this, arguments); try { wuFit(document.querySelector("#xtOverlay [data-xt-list]")); } catch (e) { /* the next paint */ } return r; }; }
document.addEventListener("keydown", e => { if (e.key === "Escape" && document.getElementById("xtUses")) { e.preventDefault(); e.stopImmediatePropagation(); wuClose(true); } }, true);
document.addEventListener("mousedown", e => { const p = document.getElementById("xtUses"); if (p && !p.contains(e.target) && !e.target.closest("#xtMenu")) wuClose(); }, true);
window.addEventListener("resize", () => wuClose());
if (typeof closeTreeExplorer === "function") { const wuShut0 = closeTreeExplorer; closeTreeExplorer = function () { wuClose(); return wuShut0.apply(this, arguments); }; }
if (typeof xtSetRoot === "function") { const wuRoot0 = xtSetRoot; xtSetRoot = function () { wuClose(); return wuRoot0.apply(this, arguments); }; }
{ const T = document.querySelector("#xtOverlay [data-xt-tree]"); if (T) T.addEventListener("scroll", () => wuClose(), { passive: true }); }
if (typeof xtBuild === "function") {
  const wuBuild0 = xtBuild;
  xtBuild = function () {
    const had = !!document.getElementById("xtOverlay"), o = wuBuild0.apply(this, arguments);
    if (!had && o) { const T = o.querySelector("[data-xt-tree]"); if (T) T.addEventListener("scroll", () => wuClose(), { passive: true }); }
    return o;
  };
}
