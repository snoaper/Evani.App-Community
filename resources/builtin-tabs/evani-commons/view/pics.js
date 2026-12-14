/* Evani.commons 1.5.144: two pictures on everything (the owner, 2026-11-24, Bible REPO-44: "anthing in Evani.commons
   must have a picture, both the reference and the latest result").
   One small pair, the same everywhere the tab shows an item: "Reference" and "Latest", side by side, each opening larger
   on a click (hd.js's viewer, both pictures in it). A picture that does not exist is a tidy tile in words ("No reference
   yet", "No result yet"), never a broken image; a picture that is still being read says "loading…".
   - CF.picsHtml(key, opts): the pair as markup (the Tree's cards are markup); CF.pics(key, opts): the same as an element.
     `key`: a block key "<asset>@<style>": its two pictures by hash from state().pictures (Evani.App's pictures.ts).
     opts.reference / opts.latest: more places to look, tried in order after the block's own: a picture's SHA-256 (the
     flow's store), a data: or blob: address, { mine: id, style } (My items' own reference), { pic } (the global store's
     round capture), { newestOf: { t, c, n, style } } (the old flow's newest round capture of an item in the global
     store), or { key, get } (get: a function answering a promise of an address, another of these sources, or
     null; key: its own name, so it is read once). opts.none / opts.noneLatest: the tiles' words; opts.title: the viewer's title; opts.size "s" (a
     list row), "m" (a card, the default) or "l" (a panel).
   - Pictures are read as the pair is drawn, at most three at a time, through Evani.App's read-only calls
     (file, minePicture, assetPicture), and kept here as small copies (the viewer gets the full picture). Reading sends
     nothing and keeps nothing on disk. */
(function () {
  "use strict";
  const CF = window.CF;
  if (!CF) return;
  const el = CF.el;
  const SHA = /^[0-9a-f]{64}$/;
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const THUMB = 320;

  // ---- sources: a short id for each place a picture may come from (markup can't carry a function) ----
  const FN = new Map(), URLS = new Map(); let urlN = 0;
  function srcId(s) {
    if (!s) return "";
    if (typeof s === "string") {
      if (SHA.test(s)) return "f:" + s;
      if (/^(data:image\/|blob:)/.test(s)) { for (const [k, v] of URLS) if (v === s) return k; const k = "u:" + (++urlN); URLS.set(k, s); if (URLS.size > 400) URLS.delete(URLS.keys().next().value); return k; }
      return "";
    }
    if (typeof s === "object") {
      if (typeof s.key === "string" && typeof s.get === "function") { const k = "x:" + s.key; FN.set(k, s.get); return k; }
      if (typeof s.mine === "string") return "m:" + s.mine + "|" + String(s.style || "");
      if (typeof s.pic === "string") return "g:" + s.pic;
      // { newestOf: { t, c, n, style } }: the old flow's newest round capture of an item in the global store.
      if (s.newestOf && typeof s.newestOf === "object") return "a:" + JSON.stringify({ t: s.newestOf.t, c: s.newestOf.c, n: s.newestOf.n, style: s.newestOf.style });
      if (typeof s.sha256 === "string" && SHA.test(s.sha256)) return "f:" + s.sha256;
    }
    return "";
  }
  CF.picsSrc = srcId;
  // The three read-only calls, each only when this Evani.App has it (an older one: no picture, a tile in words).
  const has = fn => !!(window.evani && window.evani.commons && typeof window.evani.commons[fn] === "function");
  const safe = async p => { try { return await p; } catch (e) { return null; } };
  async function fetchSrc(id) {
    const kind = id.slice(0, 2), v = id.slice(2);
    if (kind === "f:") { if (!has("file")) return null; const a = await safe(window.evani.commons.file({ sha256: v })); return a && a.ok === true && a.kind === "picture" && typeof a.url === "string" ? a.url : null; }
    if (kind === "m:") { if (!has("minePicture")) return null; const i = v.indexOf("|"), st = v.slice(i + 1); const a = await safe(window.evani.commons.minePicture(st ? { id: v.slice(0, i), style: st } : { id: v.slice(0, i) })); return a && typeof a.dataUrl === "string" ? a.dataUrl : null; }
    if (kind === "g:") { if (!has("assetPicture")) return null; const a = await safe(window.evani.commons.assetPicture({ pic: v })); return a && typeof a.dataUrl === "string" ? a.dataUrl : null; }
    if (kind === "a:") {
      if (!has("assets") || !has("assetPicture")) return null;
      let f = null; try { f = JSON.parse(v); } catch (e) { return null; }
      const a = await safe(window.evani.commons.assets(f));
      const r = a && Array.isArray(a.rounds) ? a.rounds.find(x => x && typeof x.pic === "string") : null;
      if (!r) return null;
      const p = await safe(window.evani.commons.assetPicture({ pic: r.pic }));
      return p && typeof p.dataUrl === "string" ? p.dataUrl : null;
    }
    if (kind === "u:") return URLS.get(id) || null;
    return null;
  }

  // ---- the small copies (kept), and the full pictures for the viewer (a few, as blob addresses) ----
  const TH = new Map();      // source id -> { thumb, full } | null (it has none)
  const WAIT = new Map();    // source id -> promise
  const FULL = new Map();    // source id -> blob: address
  const keep = (m, k, v, max, drop) => { m.set(k, v); while (m.size > max) { const o = m.keys().next().value; if (drop) drop(m.get(o)); m.delete(o); } };
  function shrink(url) {
    return new Promise(done => {
      if (typeof Image !== "function") return done(url);
      const im = new Image();
      im.onload = () => {
        try {
          const w = im.naturalWidth, h = im.naturalHeight, sc = Math.min(1, THUMB / Math.max(w, h, 1));
          if (sc > 0.9 && url.length < 400000) return done(url);
          const cv = document.createElement("canvas"); cv.width = Math.max(1, Math.round(w * sc)); cv.height = Math.max(1, Math.round(h * sc));
          cv.getContext("2d").drawImage(im, 0, 0, cv.width, cv.height);
          done(cv.toDataURL("image/jpeg", 0.86));
        } catch (e) { done(url); }
      };
      im.onerror = () => done(null);
      im.src = url;
    });
  }
  // A big picture's full copy as a blob address (a short attribute; the bytes stay in one place).
  function fullOf(id, url) {
    if (!/^data:[^;,]+;base64,/.test(url) || url.length < 200000 || typeof Blob !== "function" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return url;
    const had = FULL.get(id); if (had) return had;
    try {
      const i = url.indexOf(","), bin = atob(url.slice(i + 1)), b = new Uint8Array(bin.length);
      for (let j = 0; j < bin.length; j++) b[j] = bin.charCodeAt(j);
      const u = URL.createObjectURL(new Blob([b], { type: url.slice(5, url.indexOf(";")) }));
      keep(FULL, id, u, 60, x => { try { URL.revokeObjectURL(x); } catch (e) { /* already freed */ } });
      return u;
    } catch (e) { return url; }
  }
  let running = 0; const queue = [];
  function pump() {
    while (running < 3 && queue.length) {
      const job = queue.shift(); running++;
      job().then(() => { running--; pump(); }, () => { running--; pump(); });
    }
  }
  function load(id) {
    if (TH.has(id)) return Promise.resolve(TH.get(id));
    if (WAIT.has(id)) return WAIT.get(id);
    // A function source (the old page's reference, a lookup in the global store) answers an address, or another source
    // to read ({ pic }, { mine }, a hash). It may wait a while, so it waits outside the three-at-a-time queue and never
    // holds up the other pictures; what it hands back is read in the queue like any other.
    if (id.slice(0, 2) === "x:") {
      let go = null;
      const p = new Promise(r => { go = r; }).then(async () => {
        const f = FN.get(id), u = f ? await safe(Promise.resolve().then(f)) : null;
        let out = null;
        if (typeof u === "string" && u && !SHA.test(u)) { const t = await shrink(u); if (t) out = { thumb: t, full: fullOf(id, u), id }; }
        else { const next = u ? srcId(u) : ""; if (next && next.slice(0, 2) !== "x:") out = await load(next); }
        keep(TH, id, out, 900); WAIT.delete(id);
        return out;
      });
      WAIT.set(id, p); go();
      return p;
    }
    const p = new Promise(done => queue.push(async () => {
      let out = null;
      const url = await fetchSrc(id);
      if (url) { const t = await shrink(url); if (t) out = { thumb: t, full: fullOf(id, url), id }; }
      keep(TH, id, out, 900); WAIT.delete(id); done(out);
    }));
    WAIT.set(id, p); pump();
    return p;
  }
  // The first of these sources that has a picture.
  async function first(ids) { for (const id of ids) { const r = await load(id); if (r) return r; } return null; }

  /* 1.5.186 (the owner, 2026-12-01: "Some type of error happening in these pictures aren't showing when I clicked open"):
     a full copy kept as a blob address lives only while FULL holds it (the newest 60); an older one is freed for memory.
     A tile's small copy (TH, 900) and the card on the page outlive it, so the address they were drawn with may already be
     dead when the viewer opens: the viewer then showed its words and two broken thumbnails. So a tile's picture names its
     source (data-cfp-id) and its full copy is asked for when it is wanted, never taken from an old attribute:
     - fullNow(r): the full copy's address while it still works, else null (it was freed);
     - CF.picsFullNow(id): that, at once, for the viewer's first frame (else it starts from the tile's small copy);
     - CF.picsFull(id): the full copy's working address, read again when it was freed; asking keeps it among the newest. */
  const fullNow = r => (!r || !r.full ? null : !/^blob:/.test(r.full) ? r.full : FULL.get(r.id) === r.full ? r.full : null);
  // The tile's record for a source (its small copy may have been dropped from TH by now: then a bare one, read again).
  const holder = id => { const r = TH.get(id); return r && r.id ? r : id ? { id, full: FULL.get(id) || null } : null; };
  CF.picsFullNow = function (id) {
    const r = holder(String(id || "")); const u = fullNow(r);
    if (u && FULL.get(r.id) === u) { FULL.delete(r.id); FULL.set(r.id, u); } // the viewer's picture is the newest: the last to be freed
    return u;
  };
  const AGAIN = new Map(); // source id -> promise of its full copy being read again
  async function readFull(id) {
    if (id.slice(0, 2) === "x:") {
      const f = FN.get(id), u = f ? await safe(Promise.resolve().then(f)) : null;
      if (typeof u === "string" && u && !SHA.test(u)) return u;
      const next = u ? srcId(u) : "";
      return next && next.slice(0, 2) !== "x:" ? readFull(next) : null;
    }
    return fetchSrc(id);
  }
  CF.picsFull = function (id) {
    id = String(id || "");
    const now = CF.picsFullNow(id); if (now) return Promise.resolve(now);
    const r = holder(id); if (!r || !/^[fmgaux]:/.test(r.id)) return Promise.resolve(null);
    if (AGAIN.has(r.id)) return AGAIN.get(r.id);
    const p = readFull(r.id).then(url => {
      AGAIN.delete(r.id);
      if (!url) return null;
      r.full = fullOf(r.id, url); // the tile's own record follows, so the next card drawn from it is right too
      return r.full;
    }, () => { AGAIN.delete(r.id); return null; });
    AGAIN.set(r.id, p);
    return p;
  };

  // ---- the pair: what each tile shows now ----
  function sourcesOf(key, which, extra) {
    const out = [], p = key && CF.state && CF.state.pictures ? CF.state.pictures[key] : null;
    if (p && p[which]) out.push("f:" + p[which]);
    for (const s of [].concat(extra == null ? [] : extra)) { const id = srcId(s); if (id && out.indexOf(id) < 0) out.push(id); }
    return out;
  }
  function tile(label, ids, none) {
    const known = ids.map(id => (TH.has(id) ? TH.get(id) : undefined));
    const at = known.findIndex(x => x);
    // Drawn at once when every source before it is known to have none (no flash of "loading…" on a redraw).
    if (at >= 0 && known.slice(0, at).every(x => x === null)) return { label, img: known[at] };
    if (known.every(x => x === null)) return { label, none };
    return { label, none, ids };
  }
  function model(key, o) {
    o = o || {};
    const p = key && CF.state && CF.state.pictures ? CF.state.pictures[key] : null;
    const code = p && p.code && !p.latest ? "Code item: no picture (its last run " + (p.code.pass ? "passed" : "failed") + ")" : "";
    return { key, title: o.title || "", size: o.size === "s" || o.size === "l" ? o.size : "m",
      tiles: [tile("Reference", sourcesOf(key, "reference", o.reference), o.none || "No reference yet"), tile("Latest", sourcesOf(key, "latest", o.latest), o.noneLatest || code || "No result yet")] };
  }
  CF.picsModel = model;
  CF.picsHtml = function (key, opts) {
    const m = model(key, opts);
    return '<div class="rvpics cfp cfp-' + m.size + '" data-cmp data-cfp' + (m.title ? ' data-title="' + esc(m.title) + '"' : "") + (key ? ' data-cfp-key="' + esc(key) + '"' : "") + ">" + m.tiles.map(t =>
      '<div class="rvslot cfps"><div class="rvlab">' + esc(t.label) + "</div>" +
      (t.img ? '<div class="pic cfpi"><img alt="' + esc(t.label) + '" decoding="async" src="' + esc(t.img.thumb) + '" data-full="' + esc(fullNow(t.img) || t.img.thumb) + '"' + (t.img.id ? ' data-cfp-id="' + esc(t.img.id) + '"' : "") + "></div>"
        : t.ids ? '<div class="pic cfpi cfpwait" data-cfp-src="' + esc(t.ids.map(encodeURIComponent).join(" ")) + '" data-cfp-none="' + esc(t.none) + '" data-cfp-alt="' + esc(t.label) + '"><span class="cfpn">loading…</span></div>'
          : '<div class="pic cfpi cfpnone"><span class="cfpn">' + esc(t.none) + "</span></div>") + "</div>").join("") + "</div>";
  };
  function imgOf(alt, r) { const im = document.createElement("img"); im.setAttribute("alt", alt); im.setAttribute("decoding", "async"); im.setAttribute("src", r.thumb); im.setAttribute("data-full", fullNow(r) || r.thumb); if (r.id) im.setAttribute("data-cfp-id", r.id); return im; }
  CF.pics = function (key, opts) {
    const m = model(key, opts);
    const box = el("div", { class: "rvpics cfp cfp-" + m.size, "data-cmp": true, "data-cfp": true, "data-title": m.title || null, "data-cfp-key": key || null }, ...m.tiles.map(t => {
      const pic = t.img ? el("div", { class: "pic cfpi" }, imgOf(t.label, t.img))
        : t.ids ? el("div", { class: "pic cfpi cfpwait", "data-cfp-src": t.ids.map(encodeURIComponent).join(" "), "data-cfp-none": t.none, "data-cfp-alt": t.label }, el("span", { class: "cfpn", text: "loading…" }))
          : el("div", { class: "pic cfpi cfpnone" }, el("span", { class: "cfpn", text: t.none }));
      return el("div", { class: "rvslot cfps" }, el("div", { class: "rvlab", text: t.label }), pic);
    }));
    scan(box);
    return box;
  };

  // ---- filling: a waiting tile is read when it comes into view ----
  let watched = 0, filled = 0;
  function fill(t) {
    if (!t.hasAttribute("data-cfp-src")) return Promise.resolve();
    const ids = t.getAttribute("data-cfp-src").split(" ").filter(Boolean).map(x => { try { return decodeURIComponent(x); } catch (e) { return ""; } }).filter(Boolean), none = t.getAttribute("data-cfp-none") || "No picture yet", alt = t.getAttribute("data-cfp-alt") || "";
    t.removeAttribute("data-cfp-src"); filled++;
    /* 1.5.209 (the owner, 2026-12-10: "the flat terrain image got stuck inside the voxel scene"): the Tree patches its
       cards in place (as3.js morph), and two waiting tiles look alike, so this element may be handed another item's or
       style's sources while this read is still on its way. Each read is stamped; an answer to an older ask, or one that
       comes while a newer ask waits to be filled, is dropped: a tile only ever shows what it asks for now. */
    const ask = (t._cfpAsk = (t._cfpAsk || 0) + 1);
    return first(ids).then(r => {
      if (t._cfpAsk !== ask || t.hasAttribute("data-cfp-src")) return;
      t.classList.remove("cfpwait");
      if (r) { t.replaceChildren(imgOf(alt, r)); return; }
      t.classList.add("cfpnone");
      t.replaceChildren(el("span", { class: "cfpn", text: none }));
    });
  }
  // A waiting tile is read at once: the reads wait their turn three at a time and are kept, so a long list costs each
  // picture once. (Reading only what is in view lost tiles the Tree patches in place.)
  function watch(t) { watched++; return fill(t); }
  // Every waiting tile under `root` (an answer: when the ones read at once are drawn; the tests wait for it).
  function scan(root) { return Promise.all(root && root.querySelectorAll ? Array.from(root.querySelectorAll(".cfpi[data-cfp-src]")).map(watch) : []); }
  CF.picsScan = scan;
  // What the loader holds (for the width check's report when a tile stays on "loading…").
  CF.picsState = () => ({ kept: TH.size, waiting: [...WAIT.keys()], queued: queue.length, running, watched, filled });
  // Any pair put on the page (the Tree's markup, other views' elements) is filled without being asked; the Tree patches
  // its cards in place, so a tile that becomes a waiting one by an attribute counts too.
  if (typeof MutationObserver === "function" && document.body) {
    let due = false;
    new MutationObserver(ms => {
      if (due) return;
      if (!ms.some(m => (m.type === "attributes" ? m.target.hasAttribute("data-cfp-src") : Array.from(m.addedNodes).some(n => n.nodeType === 1 && (n.matches(".cfp,.cfpi") || n.querySelector(".cfpi[data-cfp-src]")))))) return;
      due = true;
      const go = () => { due = false; scan(document.body); };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(go); else setTimeout(go, 0);
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-cfp-src"] });
  }
  // A click on either picture opens the viewer with both, and goes no further (a Tree card under it is not re-rooted).
  document.addEventListener("click", e => {
    const im = e.target && e.target.tagName === "IMG" && e.target.closest ? e.target : null;
    if (!im || !im.closest(".cfp") || im.closest("#asLightbox") || typeof window.asOpenBox !== "function") return;
    e.stopPropagation(); e.preventDefault();
    window.asOpenBox(im);
  }, true);
})();
