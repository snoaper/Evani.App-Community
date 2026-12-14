"use strict";
/* The tree explorer (v1.5.34+; Chris 2026-11-09, "Pop-out vertical dependency tree explorer"). The column's "Open tree" button opens a
   full-size window inside the tab (#xtOverlay; ✕ or Esc closes it). Unlike the inline bracket (blocks.js, which belongs to one column),
   the explorer has its own root and its own picker:
   - left: a Style pick list (the tab's own STYLES), kind tabs (Assets, Scenes, Behaviours, Materials, My items: only kinds that have items;
     Procedure items are split by their reference class, refclass.js: object = Assets, scene = Scenes, behaviour = Behaviours; a scene-class
     item that is one block (shown alone on a staging, or marked single_block in library.json: classes.js staging_of / single_block_of)
     is listed under Assets, since a scene is always made of several blocks: the owner, 2026-12-01), a Search
     box and the items as the tree's own cards. Clicking an item (or a block in the tree) puts it at the top.
   - right: the root at the top, its building blocks (catalog/procedural/blocks.json through blocks.js) in rows below, joined by brackets.
   - right-click (or the context-menu key) on any card: "Edit reference prompt…" (v1.5.43, below) and "Work on this": its column in the chosen style is opened (scrolled to and
     highlighted) or added (newCol, as add_column does). It never starts a job (v1.5.40; Chris 2026-11-10: "maybe having this start
     immediately was short sighted as i need to set the goal and model"): the owner sets the column's goal and model there and presses Go.
     Go's own path (At once, the queue order, the unattended run, "Stop all after this round", the building-block gate, the Evani
     credit check) is untouched. A column that is already running or queued is only opened.
   - size: the tree opens fitted to its area both ways (never below XT_ZMIN, so the cards stay readable); a row of blocks too wide for
     that is split into two rows hung from a trunk on the left. − / + / Fit buttons, Ctrl+wheel (a touchpad pinch) or a two-finger
     pinch zoom it; dragging moves it. Below 900 px the picker folds into an "Items" drawer so the tree gets the width.
   Nothing here changes blocks.json, scoring, the reviewer loop or the saved board's format. */
const XT = { open: false, style: "photoreal", kind: "scenes", q: "", root: null, from: null, z: null, fitZ: 1, wrap: new Map(), side: false, dragged: false };
const XT_ZMIN = 0.72, XT_ZLO = 0.25, XT_ZHI = 2, XT_NARROW = "(max-width: 899px)";
const XT_LIST_MAX = 200;
const XT_KINDS = [
  { id: "assets", label: "Assets", title: "Single blocks: standalone objects (judged as a studio still), and single sky, water or ground blocks such as clouds, fog or short grass (judged from the player's camera)" },
  { id: "scenes", label: "Scenes", title: "Whole places made of several blocks: landscapes, water, roads, weather (judged from the player's camera)" },
  { id: "behaviours", label: "Behaviours", title: "Things that move or act rather than sit still, such as wind and water currents (judged in a test scene)" },
  { id: "materials", label: "Materials", title: "Surface materials" },
  { id: "mine", label: "My items", title: "Your own items" },
  { id: "mechanics", label: "Mechanics", title: "Code-only starters: how a kind of game plays, on the grey zone with grey boxes (reviewed on code, never sent)" }, // v1.5.95 (mechanics.js)
];
// v1.5.95: a mechanic's style is always "code", whatever the Style list shows.
const xtStyleOf = (it, style) => (it && it.t === "Mechanic" ? "code" : canonStyle(style));
const xtKey = it => it.bid && (!it.t || it.planned) ? "b:" + it.bid : it.t + "|" + it.c + "|" + it.n; // a mix keeps its block key
function xtKindOf(it) {
  if (it.t === "Material") return "materials";
  if (it.t === "Mine") return "mine";
  if (it.t === "Mix") return "scenes"; // a mix is ground laid in scenes (it is reached through the trees, not the item list)
  if (it.t === "Mechanic") return "mechanics"; // v1.5.95
  const c = typeof refClass === "function" ? refClass(it) : "object";
  return c === "scene" && !xtOneBlock(it) ? "scenes" : c === "behaviour" ? "behaviours" : "assets";
}
// A scene-class item that is one block (classes.js, from library.json): shown alone on a staging, or marked single_block.
function xtOneBlock(it) {
  const R = typeof RCLS !== "undefined" ? RCLS : null, key = R && it && it.t === "Procedure" && typeof assetKey === "function" ? assetKey(it) : null;
  return !!key && !!((R.staging_of && R.staging_of[key]) || (R.single_block_of && R.single_block_of[key]));
}
// Every item the tab can make a column for, with its kind and its building-block id (if the block graph has it).
function xtItems() {
  const out = [], add = (t, c, n, sub) => { const it = { t, c, n, name: n, sub: sub || "", bid: (BLK && BLK.byCol[t + "|" + c + "|" + n]) || null }; it.kind = xtKindOf(it); it.cat = catName(it); out.push(it); };
  PROC.forEach(C => C.items.forEach(n => add("Procedure", C.id, n)));
  MAT.forEach(C => C.subs.forEach(s => s.items.forEach(n => add("Material", C.id, n, s.name))));
  if (typeof mineCats === "function") mineCats().forEach(m => thirdOf("Mine", m[0]).forEach(g => g.items.forEach(n => add("Mine", m[0], n))));
  if (typeof mechItems === "function") mechItems().forEach(m => add(m.t, m.c, m.n)); // v1.5.95: the starter mechanics (code items)
  return out;
}
// A mix (v1.5.71) is an item like any other (its own Mix column type, blocks.js), marked planned so its card still says "mix".
const xtNodeItem = bid => { const n = BLK && BLK.nodes[bid]; if (!n) return null; const it = { t: n.t, c: n.c, n: n.n, name: n.name, bid }; if (n.kind === "planned") it.planned = true; it.kind = n.t ? xtKindOf(it) : ""; return it; };
function xtCols(it, style) { const st = xtStyleOf(it, style); return it.t ? S.cols.filter(x => x.t === it.t && x.c === it.c && x.n === it.n && canonStyle(x.style) === st) : []; }
// What an item is doing in a style: blocks.js's blockInfo for a block, the same rules for any other item.
function xtInfo(it, style) {
  if (it.bid && BLK && BLK.nodes[it.bid]) return blockInfo(it.bid, style);
  const cols = xtCols(it, style); let score = null;
  cols.forEach(x => { const t = typeof trustedBest === "function" ? (typeof trLocalBest === "function" ? trLocalBest(x) : trustedBest(x)).best : null /* local progress (trustsend.js) */; if (t && t.score != null && (score == null || t.score > score)) score = +t.score; });
  if (score != null && score >= blkGoal()) return { st: "done", text: "done", cls: "done", score, col: cols[0] || null };
  const run = cols.find(x => x.st === "running" || x.st === "queued");
  if (run) return { st: "running", text: "running", cls: "run", score, col: run };
  if (cols.length) { const c = cols[0]; return { st: c.st === "idle" ? "idle" : "stopped", text: c.st === "idle" ? "column added, not started" : (PILL[c.st] || PILL.idle)[0], cls: c.st === "idle" ? "" : "max", score, col: c }; }
  return { st: "none", text: "not started", cls: "", score, col: null };
}
function xtCardKind(it) {
  if (it.planned) return "planned";
  if (it.bid && BLK && BLK.nodes[it.bid]) { const n = BLK.nodes[it.bid]; return n.kind === "material" ? "material" : isLandscapeId(it.bid) ? "landscape" : "asset"; }
  return it.kind === "materials" ? "material" : it.kind === "mechanics" ? "mechanic" : it.kind === "mine" ? "my item" : it.kind === "scenes" ? "scene" : it.kind === "behaviours" ? "behaviour" : "asset";
}
// The card: the same markup and classes as the inline bracket's (blocks.js btCard), for any item.
function xtCard(it, style, o) {
  o = o || {};
  const I = xtInfo(it, style), kind = xtCardKind(it), kids = it.bid ? blkKids(it.bid).length : 0, nb = typeof mechNotBuilt === "function" && mechNotBuilt(it); // 1.5.145: a starter mechanic with no code yet says so on its card
  const sc = I.score != null ? stars(I.score) : '<span class="small">' + (it.planned ? "not put together yet" : "no trusted score") + "</span>";
  const line = o.why ? o.why : o.list ? (it.sub ? it.sub + " · " : "") + it.cat + (kids ? " · " + kids + " block" + (kids === 1 ? "" : "s") : "") : "";
  return '<div class="btcard ' + kind.replace(/ /g, "") + (o.root ? " root" : "") + (o.sel ? " sel" : "") + (nb ? " notbuilt" : "") + " st-" + I.st + '" tabindex="0" data-xt="' + esc(xtKey(it)) + '"' + (it.bid ? ' data-bt="' + esc(it.bid) + '"' : "") + (I.col ? ' data-btcol="' + I.col.id + '"' : "") +
    ' title="' + esc(it.name + (o.why ? " → why it helps: " + o.why : "") + (it.planned ? " · " + mixNote(it.bid, style) + " Right-click: Work on this" : " · right-click: Work on this")) + '">' +
    '<div class="btn1"><span class="btname">' + esc(it.name) + '</span><span class="btkind">' + esc(kind === "planned" ? "mix" : kind) + "</span></div>" +
    '<div class="btn2"><span class="pill ' + I.cls + '">' + esc(I.text) + "</span>" + (nb ? '<span class="pill nobuild" data-mech-notbuilt title="This starter is in the catalogue but its code is not written yet: a game can’t start from it">not built yet</span>' : "") + (I.col ? '<span class="small">#' + I.col.id + "</span>" : "") + "</div>" +
    '<div class="btn3">' + sc + "</div>" + (line ? '<div class="btwhy">' + esc(line) + "</div>" : "") + "</div>";
}
// Top-down: the card, then its blocks in a row below, joined by a bracket. A scene inside a scene (the hills or the waterfall behind a
// road, scene_elements.json) is one card: it has its own tree, which opens when it is clicked (it goes to the top), so a scene's
// tree shows the things in it rather than every scene's tree again.
function xtNode(it, style, edge, parentBid, path, depth) {
  const nested = depth > 0 && it.bid && isLandscapeId(it.bid) && blkKids(it.bid).length;
  const kids = it.bid && !path.includes(it.bid) && !nested ? blkKids(it.bid) : [], p = it.bid ? path.concat([it.bid]) : path;
  if (nested && edge) edge = Object.assign({}, edge, { why: (edge.why || "") + " · a scene of its own: click to open its " + blkKids(it.bid).length + " blocks" });
  const use = edge ? '<span class="xtedge btedge k-' + edge.kind + (edge.typed ? "" : " dflt") + '" data-btedge="' + edge.kind + '" title="' + esc(blkUseTitle(edge, parentBid)) + '">' + esc(edge.use) + "</span>" : "";
  const nodes = kids.map(x => { const c = xtNodeItem(x.block); return c ? xtNode(c, style, x, it.bid, p, depth + 1) : ""; }).filter(Boolean);
  // A row too wide for the window is split into two rows, or three if two are still too wide (XT.wrap: path from the root → rows).
  const key = p.join(">"), rows = Math.min(XT.wrap.get(key) || 1, Math.floor(nodes.length / 2));
  const attrs = ' data-xt-path="' + esc(key) + '" data-n="' + nodes.length + '" data-rows="' + Math.max(1, rows) + '"';
  let sub = "";
  if (nodes.length >= 4 && rows >= 2) {
    const per = Math.ceil(nodes.length / rows), parts = [];
    for (let i = 0; i < nodes.length; i += per) parts.push('<div class="xtrow">' + nodes.slice(i, i + per).join("") + "</div>");
    sub = '<div class="xtkids wrap"' + attrs + ">" + parts.join("") + "</div>";
  } else if (nodes.length) sub = '<div class="xtkids' + (nodes.length === 1 ? " one" : "") + '"' + attrs + ">" + nodes.join("") + "</div>";
  return '<div class="xtnode" data-depth="' + depth + '">' + use + xtCard(it, style, { why: edge ? edge.why : "", root: depth === 0 }) + sub + "</div>";
}
/* ---------- the window ---------- */
function xtFind(key) {
  if (!key) return null;
  if (key.startsWith("b:")) return xtNodeItem(key.slice(2));
  const [t, c, ...rest] = key.split("|"), n = rest.join("|");
  const it = { t, c, n, name: n, bid: (BLK && BLK.byCol[t + "|" + c + "|" + n]) || null };
  if (it.bid && BLK.nodes[it.bid]) { it.name = BLK.nodes[it.bid].name; if (BLK.nodes[it.bid].kind === "planned") it.planned = true; }
  it.kind = xtKindOf(it); it.cat = catName(it); return it;
}
function openTreeExplorer(colId) {
  const k = colById(colId);
  XT.open = true; XT.from = colId || null; XT.q = ""; XT.z = null; XT.wrap = new Map();
  if (k) { XT.style = canonStyle(k.style); XT.root = k.t + "|" + k.c + "|" + k.n; XT.kind = xtKindOf(k); }
  XT.side = !xtFind(XT.root); // narrow windows: the Items drawer starts open only when there is no tree to show yet
  xtBuild(); xtSide(XT.side); xtPaint(true); xtCenter();
  const sel = document.querySelector("#xtOverlay .xtlist .btcard.sel"); if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: "nearest" });
  const x = document.querySelector("#xtOverlay [data-xt-close]"); if (x) x.focus();
}
function closeTreeExplorer() {
  XT.open = false; xtMenuClose(); xtRpClose();
  const o = $("#xtOverlay"); if (o) o.remove();
  document.documentElement.classList.remove("xtopen");
}
function xtBuild() {
  let o = $("#xtOverlay");
  if (o) return o;
  o = document.createElement("div"); o.id = "xtOverlay"; o.className = "xt"; o.setAttribute("role", "dialog"); o.setAttribute("aria-modal", "true"); o.setAttribute("aria-label", "Building-block tree");
  o.innerHTML = '<div class="xthead"><button type="button" class="xtsidebtn" data-xt-side aria-controls="xtSide" aria-expanded="false" title="Show or hide the item list">☰ Items</button><b class="xttitle">Building-block tree</b><span class="small xtsub" data-xt-sub></span><span class="sp"></span><button class="x" data-xt-close aria-label="Close the building-block tree" title="Close (Esc)">✕</button></div>' +
    '<div class="xtbody"><aside class="xtside" id="xtSide" aria-label="Pick the item at the top of the tree">' +
    '<label class="xtlab">Style <select data-xt-style aria-label="Style"></select></label>' +
    '<div class="xttabs" role="tablist" aria-label="Kind" data-xt-tabs></div>' +
    '<input type="search" data-xt-q placeholder="Search" aria-label="Search the items">' +
    '<div class="small xtcount" data-xt-count aria-live="polite"></div>' +
    '<div class="xtlist" role="list" data-xt-list></div></aside>' +
    '<section class="xtmain" aria-label="The tree"><div class="xtbar"><div class="xtroot small" data-xt-rootline></div>' +
    '<div class="xtzoom" role="group" aria-label="Zoom"><button type="button" data-xt-zoom="out" title="Zoom out (Ctrl+wheel or pinch)" aria-label="Zoom out">−</button>' +
    '<span class="small xtzpct" data-xt-zpct aria-live="polite">100%</span><button type="button" data-xt-zoom="in" title="Zoom in (Ctrl+wheel or pinch)" aria-label="Zoom in">+</button>' +
    '<button type="button" data-xt-zoom="fit" title="Fit the whole tree in the window">Fit</button></div></div><div class="xttree" data-xt-tree></div>' +
    '<div class="small xtleg">The item at the top is built from the blocks below it. Click an item or a block to put it at the top; right-click one (or press the menu key) for <b>Work on this</b>. Hover a block for why it helps and how it is used. Drag to move the tree; Ctrl+wheel or pinch to zoom.</div></section></div>';
  document.body.appendChild(o);
  document.documentElement.classList.add("xtopen");
  const sel = o.querySelector("[data-xt-style]");
  sel.innerHTML = STYLES.concat(STYLES.some(x => x[0] === XT.style) ? [] : [[XT.style, styleName(XT.style)]]).map(x => '<option value="' + esc(x[0]) + '">' + esc(x[1]) + "</option>").join("");
  sel.value = XT.style; sel.title = styleName(XT.style); // 1.5.175: a long Styles page name shortens with "…"; the whole name is its tooltip
  sel.onchange = () => { XT.style = sel.value; sel.title = styleName(XT.style); xtPaint(); };
  const q = o.querySelector("[data-xt-q]");
  q.oninput = () => { XT.q = q.value; xtPaintList(); };
  o.querySelector("[data-xt-close]").onclick = closeTreeExplorer;
  o.addEventListener("click", e => {
    if (e.target.closest("[data-xt-side]")) { xtSide(!XT.side); return; }
    const zb = e.target.closest("[data-xt-zoom]"); if (zb) { const w = zb.getAttribute("data-xt-zoom"); if (w === "fit") xtFitNow(); else xtZoomTo(xtZ() * (w === "in" ? 1.25 : 0.8)); return; }
    const tab = e.target.closest("[data-xt-tab]"); if (tab) { XT.kind = tab.getAttribute("data-xt-tab"); xtPaintTabs(); xtPaintList(); if (typeof wk16Palette === "object" && wk16Palette.touched()) xtPaintTree(true); return; } // v1.5.202: the Materials list of a style (wk16-materials.js) shows or leaves its own workspace
    const card = e.target.closest(".btcard[data-xt]");
    if (card && o.contains(card)) {
      if (XT.dragged && card.closest("[data-xt-tree]")) { XT.dragged = false; return; } // the end of a drag is not a click
      const fromList = !!card.closest("[data-xt-list]"); // asked before xtSetRoot redraws the list
      if (fromList && xtNarrow()) xtSide(false); // narrow: the drawer gives the tree its room back
      xtSetRoot(card.getAttribute("data-xt"));
    }
  });
  o.addEventListener("keydown", e => {
    const card = e.target.closest && e.target.closest(".btcard[data-xt]");
    if (!card) return;
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); xtSetRoot(card.getAttribute("data-xt")); }
    else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) { e.preventDefault(); const r = card.getBoundingClientRect(); xtMenuOpen(card.getAttribute("data-xt"), r.left + 12, r.bottom - 4); }
  });
  o.addEventListener("contextmenu", e => {
    const card = e.target.closest(".btcard[data-xt]"); if (!card) return;
    e.preventDefault(); xtMenuOpen(card.getAttribute("data-xt"), e.clientX, e.clientY);
  });
  const T = o.querySelector("[data-xt-tree]");
  T.addEventListener("scroll", xtMenuClose, { passive: true });
  o.querySelector("[data-xt-list]").addEventListener("scroll", xtMenuClose, { passive: true });
  // Ctrl+wheel (and a touchpad pinch, which the browser sends as Ctrl+wheel) zooms about the pointer.
  T.addEventListener("wheel", e => { if (!e.ctrlKey) return; e.preventDefault(); xtZoomTo(xtZ() * Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.006), e.clientX, e.clientY); }, { passive: false });
  // Drag to move (mouse, pen or one finger), two fingers to pinch-zoom. A press that moves under 5 px is still a click.
  const P = new Map(); let pan = null, pinch = null;
  const two = () => { const [a, b] = Array.from(P.values()); return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
  T.addEventListener("pointerdown", e => {
    if (e.button !== 0 || e.target.closest("button,a,input,select,textarea")) return;
    P.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (P.size === 1) { XT.dragged = false; pan = { id: e.pointerId, x: e.clientX, y: e.clientY, sl: T.scrollLeft, st: T.scrollTop }; }
    else if (P.size === 2) { pan = null; const g = two(); pinch = { d: g.d, z: xtZ() }; XT.dragged = true; }
  });
  T.addEventListener("pointermove", e => {
    if (!P.has(e.pointerId)) return;
    P.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && P.size >= 2) { const g = two(); xtZoomTo(pinch.z * g.d / pinch.d, g.x, g.y); return; }
    if (!pan || e.pointerId !== pan.id) return;
    const dx = e.clientX - pan.x, dy = e.clientY - pan.y;
    if (!XT.dragged) { if (Math.hypot(dx, dy) < 5) return; XT.dragged = true; xtMenuClose(); T.classList.add("panning"); try { T.setPointerCapture(e.pointerId); } catch { /* gone */ } }
    T.scrollLeft = pan.sl - dx; T.scrollTop = pan.st - dy;
  });
  const end = e => { P.delete(e.pointerId); if (P.size < 2) pinch = null; if (!P.size) { pan = null; T.classList.remove("panning"); } };
  T.addEventListener("pointerup", end); T.addEventListener("pointercancel", end);
  return o;
}
/* ---------- size: fit, zoom and the two-row split ---------- */
const xtNarrow = () => !!(window.matchMedia && matchMedia(XT_NARROW).matches);
function xtSide(on) {
  XT.side = !!on; const o = $("#xtOverlay"); if (!o) return;
  o.classList.toggle("side-open", XT.side);
  const b = o.querySelector("[data-xt-side]"); if (b) b.setAttribute("aria-expanded", String(XT.side));
}
const xtZ = () => XT.z == null ? XT.fitZ : XT.z;
// The tree's free area (inside its padding) and its natural (unscaled) size.
function xtRoom(T) { const s = getComputedStyle(T); return { w: T.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight), h: T.clientHeight - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom) }; }
function xtNatural(T) { const w = T.querySelector(".xtwrap"); return w ? { w: w.offsetWidth, h: w.offsetHeight } : { w: 1, h: 1 }; }
// Scale the drawn tree: the stage takes the scaled size, so the area scrolls exactly as far as the scaled tree reaches.
function xtApplyZoom() {
  const T = $("#xtOverlay [data-xt-tree]"); if (!T) return;
  const st = T.querySelector(".xtstage"), w = T.querySelector(".xtwrap"), z = xtZ(); if (!st || !w) return;
  const n = xtNatural(T);
  st.style.width = Math.ceil(n.w * z) + "px"; st.style.height = Math.ceil(n.h * z) + "px";
  w.style.transform = "scale(" + z + ")";
  T.dataset.zoom = z.toFixed(3);
  const p = $("#xtOverlay [data-xt-zpct]"); if (p) p.textContent = Math.round(z * 100) + "%";
  const zo = $('#xtOverlay [data-xt-zoom="out"]'), zi = $('#xtOverlay [data-xt-zoom="in"]');
  if (zo) zo.disabled = z <= XT_ZLO + 1e-3; if (zi) zi.disabled = z >= XT_ZHI - 1e-3;
}
/* Fit: the largest scale (at most 100%) that shows the whole tree, never below XT_ZMIN. While even XT_ZMIN is too wide, the widest
   row of four or more blocks is split into two rows, then one row more (two blocks a row at least), up to 40 steps (a scene of 20 or more things needs more than 12); after that the
   area scrolls (a tall tree scrolls downwards, which keeps every row whole). */
function xtFit() {
  const T = $("#xtOverlay [data-xt-tree]"); if (!T || !T.querySelector(".xtwrap")) return;
  const SB = 17; // room for a scroll bar when the tree is taller than the area
  const R = xtRoom(T);
  const fits = () => { const n = xtNatural(T), wide = n.h * XT_ZMIN > R.h ? R.w - SB : R.w; return n.w * XT_ZMIN <= wide; };
  for (let i = 0; i < 40 && !fits(); i++) {
    const c = Array.from(T.querySelectorAll(".xtkids")).filter(k => +k.dataset.n >= 4 && +k.dataset.rows < Math.floor(+k.dataset.n / 2)).sort((a, b) => b.offsetWidth - a.offsetWidth)[0];
    if (!c) break;
    XT.wrap.set(c.dataset.xtPath, +c.dataset.rows + 1); xtRenderTree(T);
  }
  const n = xtNatural(T);
  XT.fitZ = Math.max(XT_ZMIN, Math.min(1, R.w / n.w, R.h / n.h)); XT.z = null;
  xtApplyZoom();
}
function xtFitNow() { const T = $("#xtOverlay [data-xt-tree]"); if (!T) return; XT.wrap = new Map(); xtRenderTree(T); xtFit(); T.scrollLeft = 0; T.scrollTop = 0; }
// Zoom to z, keeping the point under (cx, cy) (default: the middle of the area) where it is.
function xtZoomTo(z, cx, cy) {
  const T = $("#xtOverlay [data-xt-tree]"), st = T && T.querySelector(".xtstage"); if (!st) return;
  const old = xtZ(); z = Math.max(XT_ZLO, Math.min(XT_ZHI, z)); if (Math.abs(z - old) < 1e-4) return;
  const tr = T.getBoundingClientRect(); if (cx == null) { cx = tr.left + T.clientWidth / 2; cy = tr.top + T.clientHeight / 2; }
  const s0 = st.getBoundingClientRect(), ux = (cx - s0.left) / old, uy = (cy - s0.top) / old;
  XT.z = z; xtApplyZoom(); xtMenuClose();
  const s1 = st.getBoundingClientRect();
  T.scrollLeft += s1.left + ux * z - cx; T.scrollTop += s1.top + uy * z - cy;
}
let xtResizeT = 0;
window.addEventListener("resize", () => { clearTimeout(xtResizeT); xtResizeT = setTimeout(() => { if (!XT.open || !$("#xtOverlay")) return; if (!xtNarrow() && XT.side) xtSide(false); if (XT.z == null) xtFitNow(); else xtApplyZoom(); }, 120); });
function xtSetRoot(key) {
  if (!xtFind(key)) return;
  XT.root = key; xtMenuClose(); xtPaintTree(true); xtPaintList(true); xtCenter();
}
// The root in the middle of the tree's view (a tree wider than its area starts centred on its root, not on its left edge).
function xtCenter() {
  const T = $("#xtOverlay [data-xt-tree]"), r = T && T.querySelector(".btcard.root"); if (!T) return;
  T.scrollTop = 0;
  if (r) { const tr = T.getBoundingClientRect(), rr = r.getBoundingClientRect(); T.scrollLeft = Math.max(0, T.scrollLeft + (rr.left + rr.width / 2) - (tr.left + T.clientWidth / 2)); }
}
function xtPaint(refit) { if (!XT.open || !$("#xtOverlay")) return; const s = $("#xtOverlay [data-xt-style]"); if (s && s.value !== XT.style) { s.value = XT.style; s.title = styleName(XT.style); } xtPaintTabs(); xtPaintList(true); xtPaintTree(refit); }
// The kind tabs: only kinds that have items.
function xtPaintTabs() {
  const o = $("#xtOverlay"); if (!o) return;
  const all = xtItems(), n = {}; all.forEach(it => { n[it.kind] = (n[it.kind] || 0) + 1; });
  if (n.materials && typeof wk16Palette === "object" && wk16Palette.count()) n.materials = wk16Palette.count(); // v1.5.202: a style lists its own materials, not the whole catalogue
  const kinds = XT_KINDS.filter(k => n[k.id]);
  if (!kinds.some(k => k.id === XT.kind) && kinds.length) XT.kind = kinds[0].id;
  const html = kinds.map(k => '<button type="button" role="tab" data-xt-tab="' + k.id + '" aria-selected="' + (k.id === XT.kind) + '" class="xttab' + (k.id === XT.kind ? " on" : "") + '" title="' + esc(k.title) + '">' + esc(k.label) + ' <span class="small">' + n[k.id] + "</span></button>").join("");
  const T = o.querySelector("[data-xt-tabs]"); if (T.innerHTML !== html) T.innerHTML = html;
}
function xtMatch(it, words) { if (!words.length) return true; const h = (it.name + " " + it.cat + " " + (it.sub || "") + " " + it.c).toLowerCase(); return words.every(w => h.includes(w)); }
function xtPaintList(keepScroll) {
  const o = $("#xtOverlay"); if (!o) return;
  const L = o.querySelector("[data-xt-list]"), y = L.scrollTop;
  const words = XT.q.toLowerCase().split(/\s+/).filter(Boolean);
  // Items with a tree first (in catalogue order), then the rest.
  const hits = xtItems().filter(it => it.kind === XT.kind && xtMatch(it, words));
  const sorted = hits.filter(it => it.bid && blkKids(it.bid).length).concat(hits.filter(it => !(it.bid && blkKids(it.bid).length)));
  const shown = sorted.slice(0, XT_LIST_MAX);
  L.innerHTML = shown.length ? shown.map(it => '<div role="listitem">' + xtCard(it, XT.style, { list: true, sel: xtKey(it) === XT.root }) + "</div>").join("") : '<div class="small xtnone">Nothing matches' + (XT.q ? " “" + esc(XT.q) + "”" : "") + ".</div>";
  o.querySelector("[data-xt-count]").textContent = sorted.length > shown.length ? "Showing " + shown.length + " of " + sorted.length + ": search to narrow it down" : sorted.length + " item" + (sorted.length === 1 ? "" : "s") + " in " + styleName(XT.style);
  if (keepScroll) L.scrollTop = y;
}
// refit: a new root (or a new window) starts fitted, with no rows split; otherwise the zoom, the splits and the scroll stay.
function xtPaintTree(refit) {
  const o = $("#xtOverlay"); if (!o) return;
  if (refit) { XT.z = null; XT.wrap = new Map(); }
  const T = o.querySelector("[data-xt-tree]"), it = xtFind(XT.root), x = T.scrollLeft, y = T.scrollTop;
  const sub = o.querySelector("[data-xt-sub]"), rl = o.querySelector("[data-xt-rootline]");
  if (!it) { T.innerHTML = '<div class="small xtnone">Pick an item on the left to see what it is built from.</div>'; sub.textContent = styleName(XT.style); rl.textContent = ""; return; }
  sub.textContent = it.name + " · " + styleName(XT.style);
  if (it.bid) {
    const all = blkUnder(it.bid), done = Array.from(all).filter(b => blockReady(b, XT.style)).length;
    rl.textContent = all.size ? done + " of " + all.size + " blocks at the goal (" + EvaniScore100.stars(blkGoal()) + ")" : "No building blocks are listed for it yet.";
  } else rl.textContent = "No building blocks are listed for it yet.";
  xtRenderTree(T, it);
  if (refit) xtFit(); else xtApplyZoom();
  T.scrollLeft = refit ? 0 : x; T.scrollTop = refit ? 0 : y;
}
function xtRenderTree(T, it) {
  it = it || xtFind(XT.root); if (!it) return;
  T.innerHTML = '<div class="xtstage"><div class="xtwrap" role="tree" aria-label="Building blocks of ' + esc(it.name) + '">' + xtNode(it, XT.style, null, null, [], 0) + "</div></div>";
  xtApplyZoom();
}
/* ---------- right-click: Work on this ---------- */
function xtMenuClose() { const m = $("#xtMenu"); if (m) m.remove(); }
function xtMenuOpen(key, x, y) {
  xtMenuClose();
  const it = xtFind(key); if (!it) return;
  // v1.5.71: a mix is worked on like any block (its own Mix column; Go puts its finished parts together).
  const can = !!(it.t && validAsset(it.t, it.c, it.n)), I = can ? xtInfo(it, XT.style) : null;
  const mech = it.t === "Mechanic", mm = mech && typeof MECH === "object" && MECH ? MECH.byName[it.n] : null; // v1.5.95: a mechanic is code: no reference prompt to edit; a built one can start a game
  const note = !can && it.bid && typeof isNewBlock === "function" && isNewBlock(it.bid) ? "A new block this scene's picture shows: it is not in the library yet, so it can't have a column until it is added there. It does not hold the scene back." : !can ? "This item is not in the tab's catalogue, so it can't have a column." : (it.planned ? mixNote(it.bid, XT.style) + " " : "") + (I.col && (I.col.st === "running" || I.col.st === "queued") ? "Already working: opens column #" + I.col.id + "." : (I.col ? "Opens column #" + I.col.id : "Adds a draft column") + (mech ? " for its code (no picture is made)" : " in " + styleName(XT.style)) + (I.col ? " so you can set its goal and model. Press Go to start it." : " where you pick its models, effort, rounds and goal. Nothing is queued or started until you confirm it."));
  const m = document.createElement("div"); m.id = "xtMenu"; m.className = "xtmenu"; m.setAttribute("role", "menu"); m.setAttribute("aria-label", it.name);
  m.innerHTML = '<div class="xtmh">' + esc(it.name) + '</div><button type="button" role="menuitem" data-xt-work' + (can ? "" : " disabled") + ">Work on this</button>" + '<div class="small xtmn">' + esc(note) + "</div>" +
    (mm ? '<div class="small xtmn" data-xt-starter>' + mechUseHtml(mm) + "</div>" : "") +
    '<button type="button" role="menuitem" class="xtmref" data-xt-refprompt' + (it.t && !mech ? "" : " disabled") + ' title="' + esc(mech ? "A mechanic is code: it has no reference picture. Its spec is in catalog/mechanics/mechanics.json" : !it.t ? "This item has no reference picture" : it.planned ? "Edit the words this mix's reference picture is made from (written from its note and how its parts are laid)" : "Edit the words this asset's reference picture is made from") + '">Edit reference prompt…</button>';
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  m.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 4)) + "px";
  m.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 4)) + "px";
  const b = m.querySelector("[data-xt-work]");
  b.onclick = () => { xtMenuClose(); xtWork(it, XT.style); };
  const rb = m.querySelector("[data-xt-refprompt]"); rb.onclick = () => xtRpOpen(key);
  if (!b.disabled) b.focus(); else if (!rb.disabled) rb.focus();
}
// Open or add the item's column in the style. It starts nothing (v1.5.40): the owner sets the goal and model in the column, then presses Go.
function xtWork(it, style) {
  if (!it || !it.t || !validAsset(it.t, it.c, it.n)) return null; // any block, a mix too (v1.5.71): its column is set up here
  const st = xtStyleOf(it, style);
  let k = S.cols.find(x => x.t === it.t && x.c === it.c && x.n === it.n && canonStyle(x.style) === st), added = false;
  if (!k) { k = newCol(it.t, it.c, it.n, st); k.mode = "live"; added = true; renderCols(); }
  paint(k); paintRev(); save();
  closeTreeExplorer();
  if (typeof wsShowCol === "function") wsShowCol(k.id, { jump: true }); else colJump(k.id); // the Workshop clears a filter that hides it, then jumps
  return { column: k.id, added, started: false };
}
/* ---------- Work on this: the column in front of you (v1.5.65; Chris 2026-11-13: "it doesn't navigate your view so that the one that
   you've clicked on is highlighted in front of you") ----------
   The board used to glide there (smooth scrollIntoView), and the sideways bar above the columns (topScrollSync, as3.js) pulled the board back to
   its own, lagging position on the glide's first step: the board stayed where it was. Work on this now jumps (no glide, nothing to cancel): the
   column is centred in the board's visible part, or as near as the board's edges allow, and in the window (a column taller than the window shows
   its top under the sticky bar), with the board's own highlight (.bthl). A column not drawn yet, still under the Tree, or laid out late is waited
   for (up to 8 s; a newer Work on this replaces it), never dropped silently. Only Work on this calls it: every other way to the board keeps its
   scroll position. */
let COLJUMP = null;
function colJump(id) {
  const job = COLJUMP = { id: +id, until: Date.now() + 8000 };
  const tryNow = () => {
    if (COLJUMP !== job) return true; // a newer Work on this took over
    const el = document.getElementById("col" + job.id), r = el && el.getBoundingClientRect();
    if (!el || !r.width || !r.height || document.getElementById("xtOverlay")) return false;
    COLJUMP = null; colJumpTo(el); colSettle(job.id, el); return true;
  };
  if (tryNow()) return true;
  const again = () => {
    if (tryNow()) return;
    if (Date.now() < job.until) { setTimeout(again, 50); return; }
    COLJUMP = null; if (typeof note === "function") note("Column " + job.id + " could not be shown on the board yet: press Work on this again.");
  };
  setTimeout(again, 50);
  return false;
}
// The board redraws a column (a picture arriving, a card repainted) as a new element. Watched at once (not on a timer) for the whole of the flash: within the first 1.5 s after
// landing the new element is brought in front too; later in the flash it only gets the outline back. Either way the outline restarts its full time when the element has landed
// (is laid out, has a width); an element that is still laid out empty is waited for. Nothing else moves the board here, so the owner's own scrolling is never fought.
const COLFLASH_MS = 2400, COLSETTLE_MS = 1500;
let COLMO = null;
function colSettle(id, el) {
  const wrap = $("#cols"); if (COLMO) { COLMO.disconnect(); COLMO = null; }
  if (!wrap || typeof MutationObserver !== "function") return;
  const t0 = Date.now(); let t1 = t0 + COLFLASH_MS, tm = 0, mo, pend = false, lastSeen = el;
  const done = () => { if (mo) mo.disconnect(); if (COLMO === mo) COLMO = null; clearTimeout(tm); };
  const check = () => {
    if (COLJUMP || Date.now() > t0 + 8000 || (!pend && Date.now() > t1)) { done(); return; } // a newer jump took over, or the flash is over (a replaced element still waiting for its layout is waited for, up to 8 s)
    const now = document.getElementById("col" + id);
    if (now && now !== el) {
      if (now !== lastSeen) { lastSeen = now; colFlash(now); } // the outline is on the new element at once, whatever the timers do
      if (!now.getBoundingClientRect().width) { pend = true; clearTimeout(tm); tm = setTimeout(check, 50); return; } // not laid out yet: the flash starts when it is
      pend = false; el = now; if (Date.now() - t0 <= COLSETTLE_MS) colJumpTo(now); else colFlash(now);
      t1 = Date.now() + COLFLASH_MS; // the full flash again, from this landing
    }
    clearTimeout(tm); tm = setTimeout(check, Math.max(30, t1 - Date.now() + 5)); // wakes at the end of the flash to stop watching
  };
  mo = COLMO = new MutationObserver(check);
  mo.observe(wrap, { childList: true });
  clearTimeout(tm); tm = setTimeout(check, COLFLASH_MS + 5);
}
// The outline: on from now, off COLFLASH_MS later (a newer landing on the same element restarts it).
function colFlash(el) { el.classList.add("bthl"); clearTimeout(el._bthlT); el._bthlT = setTimeout(() => el.classList.remove("bthl"), COLFLASH_MS); }
function colJumpTo(el) {
  const wrap = $("#cols"), se = document.scrollingElement || document.documentElement;
  if (wrap && wrap.contains(el)) { // sideways, inside the board: the browser keeps it within the board's edges
    const w = wrap.getBoundingClientRect(), r = el.getBoundingClientRect(), visL = Math.max(0, w.left), visR = Math.min(innerWidth, w.right);
    wrap.scrollLeft += (r.left + r.width / 2) - (visL + visR) / 2;
  }
  const bar = $("#topScroll"), top = bar && !bar.hidden ? bar.getBoundingClientRect().height : 0, room = innerHeight - top, r = el.getBoundingClientRect();
  se.scrollTop += r.height <= room - 16 ? (r.top + r.height / 2) - (top + room / 2) : r.top - top - 8; // up and down, in the window
  if (typeof topScrollSync === "function") topScrollSync(); // the bar above the columns follows at once (it never pulls the board back)
  colFlash(el);
}
/* ---------- right-click: Edit reference prompt… (v1.5.43; Chris 2026-11-11) ----------
   A small pop-up over the tree with the asset's reference-image prompt (refPrompt, as1.js: the owner's saved wording if there is one, else the built-in
   one). Save writes it through storeRefPrompt, into the same refs.<look> record as the column's reference pictures; refPrompt reads it first, so the
   next reference picture is made from it. Saving touches no column, round or job. "Save & make new reference" then calls the column's own Make new
   reference (newRefClick, as3.js: two clicks, Evani.App's own Allow and picture budget) and never starts a worker; it is refused, with the reason, for a
   column that is running, an asset with no column or no picture yet (Go makes the first one), and a My item (its own flow). Cancel discards the edit. */
const XTRP = { it: null, a: null, saved: "" };
function xtRpClose(focusBack) { const p = $("#xtRefEdit"); if (p) p.remove(); XTRP.it = XTRP.a = null; if (focusBack) { const b = document.querySelector("#xtOverlay [data-xt-close]"); if (b) b.focus(); } }
const xtRpSame = (x, a) => x.t === a.t && x.c === a.c && x.n === a.n && canonStyle(x.style) === a.style;
// The column the new picture is made in: one that is not running first.
function xtRpCol(a) { const cs = S.cols.filter(x => xtRpSame(x, a)); return cs.find(x => !(x.st === "running" || x.st === "queued")) || cs[0] || null; }
function xtRpMake(a) { // { ok, why, col }
  const col = xtRpCol(a);
  if (!col) return { ok: false, why: "It has no column in " + styleName(a.style) + " yet: use Work on this first, then make the picture there." };
  if (col.t === "Mine") return { ok: false, why: "A My item makes its new picture in its column (Make new reference there); the prompt is saved for it.", col };
  if (!imagesOn()) return { ok: false, why: "Pictures are switched off in this tab; the prompt is saved for later.", col };
  if (col.st === "running" || col.st === "queued") return { ok: false, why: "Its column #" + col.id + " is working: the prompt is saved and used the next time a picture is made. Stop the column first to make one now.", col };
  if (!refFor(col)) return { ok: false, why: "It has no reference picture yet: pressing Go in column #" + col.id + " makes the first one from this prompt.", col };
  if (!canNewRef(col)) return { ok: false, why: "Column #" + col.id + " is busy: try again in a moment.", col };
  return { ok: true, why: "", col };
}
async function xtRpOpen(key) {
  const it = xtFind(key); if (!it || !it.t) return;
  xtMenuClose(); xtRpClose();
  const o = $("#xtOverlay"); if (!o) return;
  const a = { t: it.t, c: it.c, n: it.n, style: canonStyle(XT.style) }, valid = !!validAsset(a.t, a.c, a.n);
  try { const v = await window.evani.storage.get(REF_KEY(a.style)); if (v && v.v === 1 && v.items) { const L = REFS[a.style] || (REFS[a.style] = freshRefs(a.style)); L.prompts = v.prompts || L.prompts; } } catch (e) { /* the copy in memory is used */ }
  if (!$("#xtOverlay") || $("#xtRefEdit")) return;
  let text = ""; try { text = valid ? refPrompt(a) : savedRefPrompt(a); } catch (e) { text = ""; }
  XTRP.it = it; XTRP.a = a; XTRP.saved = text;
  const p = document.createElement("div"); p.id = "xtRefEdit"; p.className = "xtrp"; p.setAttribute("role", "dialog"); p.setAttribute("aria-modal", "true"); p.setAttribute("aria-labelledby", "xtRpT");
  p.innerHTML = '<div class="xtrpbox"><div class="xtrph"><b id="xtRpT">Reference prompt</b><span class="small xtrpfor">' + esc(it.name) + " · " + esc(styleName(a.style)) + "</span></div>" +
    '<div class="small xtrpnote">The words the reference picture of this asset is made from. Saving changes nothing that is running: the new prompt is used the next time a reference picture is made.</div>' +
    '<div class="small xtrpempty" data-rp-empty hidden>No reference prompt yet: write one.</div>' +
    '<textarea data-rp-text rows="9" maxlength="' + REF_PROMPT_MAX + '" spellcheck="true" aria-label="Reference prompt for ' + esc(it.name) + '" placeholder="No reference prompt yet: write one"></textarea>' +
    '<div class="small xtrpmsg" data-rp-msg role="status" aria-live="polite"></div>' +
    '<div class="xtrpbtns"><button type="button" class="pri" data-rp-save>Save</button><button type="button" data-rp-make>Save &amp; make new reference</button><button type="button" data-rp-cancel>Cancel</button></div></div>';
  o.appendChild(p);
  const ta = p.querySelector("[data-rp-text]"), msg = p.querySelector("[data-rp-msg]"), bSave = p.querySelector("[data-rp-save]"), bMake = p.querySelector("[data-rp-make]"), bCancel = p.querySelector("[data-rp-cancel]"), empty = p.querySelector("[data-rp-empty]");
  ta.value = text;
  const say = (t, bad) => { msg.textContent = t || ""; msg.classList.toggle("bad", !!bad); };
  const dirty = () => ta.value.trim() !== XTRP.saved.trim();
  const sync = () => { empty.hidden = !!ta.value.trim(); bCancel.textContent = dirty() ? "Cancel" : "Close"; };
  const mk = xtRpMake(a); // the reason is shown at once, so a refused make is never a surprise
  const armed = () => { const c = mk.col; return !!(c && newRefArm && newRefArm.col === c.id && Date.now() <= newRefArm.until); };
  const label = () => { bMake.textContent = armed() ? "Click again: make the new picture" : "Save & make new reference"; };
  bMake.title = mk.ok ? "Saves the prompt, then makes a new OpenAI picture from it in column #" + mk.col.id + " (two clicks; the current picture is kept as a backup)." : mk.why;
  if (!mk.ok) say(mk.why);
  ta.oninput = () => { sync(); if (armed() && dirty()) { newRefArm = null; label(); } };
  const save = async () => {
    const info = (() => { try { return assetInfo(a); } catch (e) { return { type: a.t, category: a.c, asset: a.n, asset_key: assetKey(a), style: a.style, style_name: styleName(a.style) }; } })();
    await storeRefPrompt(info, ta.value);
    const now = savedRefPrompt(a); // empty text removed it: the built-in wording is back
    if (!now) { try { XTRP.saved = valid ? refPrompt(a) : ""; } catch (e) { XTRP.saved = ""; } ta.value = XTRP.saved; } else XTRP.saved = now;
    S.cols.filter(x => xtRpSame(x, a)).forEach(x => paint(x));
    sync(); return true;
  };
  bSave.onclick = async () => {
    bSave.disabled = bMake.disabled = true;
    try { await save(); say(savedRefPrompt(a) ? "Saved. It is used the next time a reference picture is made." : "Saved: the built-in prompt is used again."); }
    catch (e) { say("Not saved: " + clip((e && e.message) || e, 160), true); }
    bSave.disabled = false; bMake.disabled = false;
  };
  bMake.onclick = async () => {
    if (!mk.ok) { say(mk.why, true); return; }
    const c = mk.col;
    if (armed() && !dirty()) { // the second click goes straight to the column's own path: Evani.App needs it to be the owner's click
      bSave.disabled = bMake.disabled = bCancel.disabled = true; say("Making a new reference picture with OpenAI…"); bMake.textContent = "Making a new reference…";
      try { await newRefClick(c); } catch (e) { /* newRefClick puts its own reason in the note */ }
      const k2 = colById(c.id) || c; say(k2.refNote || "Done."); bSave.disabled = bMake.disabled = bCancel.disabled = false; label(); sync();
      return;
    }
    bSave.disabled = bMake.disabled = true;
    try {
      await save();
      const again = xtRpMake(a); Object.assign(mk, again);
      if (!again.ok) say("Saved. " + again.why);
      else { await newRefClick(again.col); label(); say("Saved. Click the button again within 6 seconds to make the new picture: it replaces the current one, which is kept as a backup. Evani.App may ask you to allow it."); }
    } catch (e) { say("Not saved: " + clip((e && e.message) || e, 160), true); }
    bSave.disabled = false; bMake.disabled = false; label();
  };
  bCancel.onclick = () => xtRpClose(true);
  p.addEventListener("keydown", e => { // Tab stays inside the pop-up
    if (e.key !== "Tab") return;
    const f = [...p.querySelectorAll("textarea,button")].filter(x => !x.disabled && x.offsetParent !== null); if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  sync(); label(); ta.focus(); try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (e) { /* fine */ }
}
document.addEventListener("keydown", e => {
  if (e.key !== "Escape" || !XT.open || document.getElementById("asLightbox")) return;
  if ($("#xtRefEdit")) { xtRpClose(true); e.preventDefault(); return; } // Esc closes the pop-up first (an edit not saved is discarded, as Cancel)
  if ($("#xtMenu")) { xtMenuClose(); e.preventDefault(); return; }
  if (e.target && e.target.matches && e.target.matches("[data-xt-q]") && e.target.value) return; // the first Esc clears the search box
  if (XT.side && xtNarrow()) { xtSide(false); e.preventDefault(); return; } // then the Items drawer of a narrow window
  e.preventDefault(); closeTreeExplorer();
});
document.addEventListener("mousedown", e => { const m = $("#xtMenu"); if (m && !m.contains(e.target)) xtMenuClose(); }, true);
window.addEventListener("resize", xtMenuClose);
// The clock (blocksTick, every 5 s): scores and pills stay current; not while a card has the keyboard focus or the menu is open.
function xtTick() { const a = document.activeElement; if (XT.open && $("#xtOverlay") && !$("#xtMenu") && !(a && a.closest && a.closest("#xtOverlay .btcard"))) { xtPaintList(true); xtPaintTree(); } }
// The header's "Open tree" (v1.5.36; Chris 2026-11-09: in the top bar, prominent). No column is in context, so the window opens on the first
// landscape that has an item to show (blocks.js's landscapes), or on its own item list when there is none. It reuses openTreeExplorer.
function openTreeFromHeader() {
  const first = BLK && Object.keys(BLK.landscapes).map(xtNodeItem).find(it => it && it.t);
  if (first) { XT.root = xtKey(first); XT.kind = first.kind; XT.style = canonStyle(XT.style); } else XT.root = null;
  openTreeExplorer(null);
}
{ const b = $("#treeBtn"); if (b) b.onclick = openTreeFromHeader; }
