"use strict";
/* Evani.commons: sharp pictures.
   1) Builds the 880 px WebP reference pictures from their chunk files (img/*_N.js) and puts them on the bundled references.
   2) Click or Enter on any reference or round picture opens it in a lightbox, with a title, arrows and a gallery strip for the column (v1.3.6); since
      v1.5.115 the picture fills the space between the bar and the strip, keeping its shape (sharp.css), and is its full file when one exists. Esc, the Close button or a left click on the dark backdrop closes it;
      a click on the picture or a right click never does. The picture is a real <img>, so right-click gives the browser menu (Copy image);
      the Copy picture and Save picture buttons do the same without the menu.
   3) Shortens the long reference path label (the full path stays in the tooltip).
   4) Tells agents to send sharper round pictures than the old 256 px thumbnails. */
(function () {
  var MAP = { ico: "geometry-icosphere", cube: "geometry-cube-cuboid", uv: "geometry-uv-sphere" };
  var A = window.ASIMG || {}, R = (window.ASDATA && window.ASDATA.refs) || {};
  Object.keys(MAP).forEach(function (k) {
    var parts = [], i = 0;
    while (typeof A[k + "_" + i] === "string") { parts.push(A[k + "_" + i]); i++; }
    if (parts.length && R[MAP[k]]) R[MAP[k]].img = "data:image/webp;base64," + parts.join("").replace(/\s+/g, "");
  });

  /* agents: sharper round pictures */
  var OLD = "a small JPEG data URL (about 256 px)";
  var NEW = "a sharp JPEG data URL (about 800 px wide, quality about 80; lower the quality or size only as far as needed to stay under 160 000 characters)";
  function sharpen(list) {
    if (Array.isArray(list)) list.forEach(function (j) { if (j && typeof j.how === "string") j.how = j.how.split(OLD).join(NEW); });
    return list;
  }
  try {
    var E = window.evani;
    if (E && typeof E.handleRead === "function") {
      var orig = E.handleRead.bind(E);
      E.handleRead = function (name, fn) {
        if (name !== "jobs") return orig(name, fn);
        return orig(name, function () { return Promise.resolve(fn.apply(this, arguments)).then(sharpen); });
      };
    }
  } catch (e) { /* the old wording stays */ }

  /* lightbox (v1.3.6: title, kind + round, arrows and a thumbnail gallery for the whole column)
     Opening any picture of a column shows that column's pictures in order: the reference first, then each round's pictures. The title line is the column's
     own ("#11 Volumetric-looking clouds · Photoreal"); under it REFERENCE or RESULT, "Round 3 result", the view when a round has several (main, close-up, low)
     and "picture 4 of 7". The arrows and the keys ← → stop at the first and last picture (the arrow dims; the count says where you are). The gallery strip along
     the bottom has one thumbnail per picture (Ref, R1, R2 …), the current one marked; a click jumps to it. The strip is read from the column when the viewer
     opens; the shown picture is always the original (same src as in the column), never a smaller copy. */
  var boxUrl = null, boxPng = null, boxSeq = 0, LB = null;
  var VIEW_NAMES = ["main", "close-up", "low"];
  function closeBox() {
    var b = document.getElementById("asLightbox"); if (b) b.remove();
    if (boxUrl) { try { URL.revokeObjectURL(boxUrl); } catch (e) { /* nothing to free */ } boxUrl = null; }
    boxPng = null; boxSeq++; LB = null;
  }
  // The picture as a PNG blob at its own pixel size (the clipboard takes PNG); made once per shown picture.
  function pngOf(im) {
    if (boxPng) return boxPng;
    boxPng = new Promise(function (ok, bad) {
      try {
        var c = document.createElement("canvas"); c.width = im.naturalWidth; c.height = im.naturalHeight;
        if (!c.width || !c.height) { bad(new Error("The picture is not loaded yet")); return; }
        c.getContext("2d").drawImage(im, 0, 0);
        c.toBlob(function (bl) { if (bl) ok(bl); else bad(new Error("The picture could not be turned into a PNG")); }, "image/png");
      } catch (e) { bad(e); }
    });
    return boxPng;
  }
  function fileName(label, im) {
    var n = String(label || "picture").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "picture";
    return n + "-" + im.naturalWidth + "x" + im.naturalHeight + ".png";
  }
  // The column's pictures in order: the reference (the big one in the reference box), then every round's pictures.
  function collect(col) {
    var items = [], ref = col.querySelector(".refbox .pic img");
    if (ref) items.push({ el: ref, src: ref.src, kind: "ref", round: 0, view: 0, views: 1, tag: "Ref", what: "Reference picture" });
    col.querySelectorAll(".round").forEach(function (rd) {
      var b = rd.querySelector(".rh b"), m = b && /Round\s+(\d+)/.exec(b.textContent), n = m ? +m[1] : items.length;
      var imgs = rd.querySelectorAll(".pic.big img"), cnt = imgs.length;
      imgs.forEach(function (im, vi) {
        var vn = cnt > 1 ? (im.getAttribute("data-view") || VIEW_NAMES[vi] || "view " + (vi + 1)) : "";
        items.push({ el: im, src: im.src, kind: "res", round: n, view: vi, views: cnt, vname: vn, tag: "R" + n + (cnt > 1 ? " " + (vi + 1) + "/" + cnt : ""),
          what: "Round " + n + " result" + (vn ? " · " + vn + " view" : "") });
      });
    });
    return items;
  }
  /* v1.5.10: a picture in a "Reviews sent back" pair (.rvpics) opens exactly that pair: Reference, then Ours · round N, with the stars and score in the
     sub line. A missing picture is a placeholder, so the pair is always two. The Side by side button shows both at once, each half the width. */
  var NOPIC = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#17171b"/><text x="400" y="310" fill="#e0b050" font-family="sans-serif" font-size="34" text-anchor="middle">no picture</text></svg>');
  function pairItems(box) {
    var rd = +box.getAttribute("data-round") || 0, out = [], slots = box.querySelectorAll(".rvslot");
    /* v1.5.34: the column's own card (data-cmp) is Target | Released version, named by its two labels; the other pair is Reference | Ours \u00b7 round N */
    var cmp = box.hasAttribute("data-cmp"), lab = function (i) { var l = slots[i] && slots[i].querySelector(".rvlab"); return l ? l.textContent.trim() : ""; };
    /* v1.5.144: the pair on every item (view/pics.js, data-cfp) is Reference | Latest */
    var cfp = box.hasAttribute("data-cfp");
    (cmp ? [["ref", cfp ? "Ref" : "Target", lab(0) || "Target", cfp ? "REFERENCE" : "TARGET"], ["res", cfp ? "Latest" : "Released", lab(1) || "Released version", cfp ? "LATEST" : "RELEASED"]] : [["ref", "Ref", "Reference"], ["res", "R" + rd, "Ours \u00b7 round " + rd]]).forEach(function (d, i) {
      var sl = slots[i], im = sl && sl.querySelector("img");
      out.push({ el: im, src: im ? startSrc(im) : NOPIC, cfp: im ? im.getAttribute("data-cfp-id") : null, pick: im ? im.getAttribute("data-pick") : null, kind: d[0], kl: d[3], round: i && !cmp ? rd : 0, view: 0, views: 1, tag: d[1], what: d[2], missing: !im }); // v1.5.53: a Workshop thumbnail opens its full picture (data-full)
    });
    return out;
  }
  /* 1.5.186 (the owner, 2026-12-01: "Some type of error happening in these pictures aren't showing when I clicked open"): a pair
     picture of view/pics.js names its source (data-cfp-id). Its full copy is a blob address that view/pics.js frees once 60 newer
     ones are read, so the data-full the card was drawn with can be dead by the time the viewer opens (it showed its words and two
     broken thumbnails). The viewer starts from the full copy only while it still works (CF.picsFullNow), else from the picture the
     card itself shows, and asks CF.picsFull for the full copy, read again when it was freed. A picture that still will not load
     tries that once more, then the card's own copy, and only then says "picture not found" (never a broken image). */
  var NOTFOUND = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#17171b"/><text x="400" y="310" fill="#e0b050" font-family="sans-serif" font-size="34" text-anchor="middle">picture not found</text></svg>');
  function picsApi(fn) { var C = window.CF; return C && typeof C[fn] === "function" ? C[fn] : null; }
  function startSrc(im) {
    var id = im.getAttribute("data-cfp-id"), now = id && picsApi("picsFullNow");
    if (now) { try { var s = now(id); if (s) return s; } catch (e) { /* the card's own picture */ } return im.getAttribute("src") || im.src; }
    return im.getAttribute("data-full") || im.src;
  }
  /* v1.5.115: the full file. A card picture may carry data-pick ("t:<column>" its target, "o:<column>:<round>" a round's result): the viewer asks
     the page (picPickSrc, as3.js) for that picture's best address now, the original read from disk when it is there, else what the card showed
     (its data-full). Asking also starts the disk read; when it lands (the page's "aspics" event) the open viewer swaps the bigger file in, so a
     viewer opened before the original had loaded never stays on the small copy the round was sent with. */
  function bestSrc(it) {
    if (it && it.pick && typeof window.picPickSrc === "function") { try { var s = window.picPickSrc(it.pick); if (s) return s; } catch (e) { /* what the card showed */ } }
    return it ? it.src : "";
  }
  // The picture's shape for the fit-to-space sizing (sharp.css --ar); its own pixels are never changed.
  function arOf(t) { if (t && t.naturalWidth && t.naturalHeight) t.style.setProperty("--ar", (t.naturalWidth / t.naturalHeight).toFixed(5)); }
  document.addEventListener("aspics", function () { if (LB && LB.upgrade) LB.upgrade(); });
  function openBox(clicked) {
    closeBox();
    var pairBox = clicked.closest ? clicked.closest(".rvpics") : null, pairItem = pairBox && pairBox.closest(".item");
    var col = clicked.closest ? clicked.closest(".col") : null, items = pairBox ? pairItems(pairBox) : col ? collect(col) : [];
    var score = pairBox && pairBox.hasAttribute("data-score") ? +pairBox.getAttribute("data-score") : null, total = pairBox && pairBox.hasAttribute("data-total") ? +pairBox.getAttribute("data-total") : null;
    var at = -1;
    items.forEach(function (it, i) { if (at < 0 && it.el === clicked) at = i; });
    if (at < 0 && clicked.closest && clicked.closest(".pic.rf")) at = items.length && items[0].kind === "ref" ? 0 : -1; // the small reference on a round card is the reference
    if (at < 0) { items.push({ el: clicked, src: startSrc(clicked), cfp: clicked.getAttribute("data-cfp-id"), pick: clicked.getAttribute("data-pick"), kind: "res", round: 0, view: 0, views: 1, tag: "Pic", what: clicked.alt || "Picture" }); at = items.length - 1; }
    var tn = col && col.querySelector(".title .n"), title = (tn && tn.textContent.trim()) || "Picture";
    if (pairBox && pairBox.getAttribute("data-title")) title = pairBox.getAttribute("data-title");
    if (pairItem) { var tg = pairItem.querySelector(".tag"), nm = pairItem.querySelector(".tag + b"); title = ((tg ? tg.textContent + " \u00b7 " : "") + (nm ? nm.textContent : "")).trim() || title; }

    var d = document.createElement("div"); d.id = "asLightbox"; d.setAttribute("role", "dialog"); d.setAttribute("aria-label", title);
    var bar = document.createElement("div"); bar.className = "lbbar";
    var head = document.createElement("div"); head.className = "lbhead";
    var ttl = document.createElement("div"); ttl.className = "lbtitle"; ttl.textContent = title; ttl.title = title;
    var sub = document.createElement("div"); sub.className = "lbsub";
    var kind = document.createElement("span"); kind.className = "lbkind";
    var what = document.createElement("span"); what.className = "lbwhat";
    var cap = document.createElement("span"); cap.className = "cap";
    var sc = document.createElement("span"); sc.className = "lbscore"; sc.hidden = score == null || !isFinite(score);
    if (!sc.hidden) sc.innerHTML = total != null && isFinite(total) ? "<b>" + EvaniScore100.num(total) + "</b>/100" : "<b>" + EvaniScore100.num(EvaniScore100.fromStars(score)) + "</b>/100"; // v1.5.36: totals out of 100; star scores are legacy, x 20
    sub.appendChild(kind); sub.appendChild(what); sub.appendChild(sc); sub.appendChild(cap);
    head.appendChild(ttl); head.appendChild(sub);
    var btns = document.createElement("div"); btns.className = "lbbtns";
    var copy = document.createElement("button"); copy.type = "button"; copy.className = "lbcopy pri"; copy.textContent = "Copy picture";
    var save = document.createElement("a"); save.className = "lbsave"; save.textContent = "Save picture"; save.setAttribute("role", "button");
    save.title = "Save the picture as a PNG file"; save.setAttribute("aria-disabled", "true");
    var closeB = document.createElement("button"); closeB.type = "button"; closeB.className = "lbclose"; closeB.textContent = "Close";
    var sbsB = document.createElement("button"); sbsB.type = "button"; sbsB.className = "lbsbs"; sbsB.textContent = "Side by side"; sbsB.setAttribute("aria-pressed", "false");
    sbsB.title = (pairBox && pairBox.hasAttribute("data-cmp") ? "Show the target and the released version at once" : "Show the reference and ours at once") + ", each half the width"; sbsB.hidden = !pairBox;
    btns.appendChild(sbsB); btns.appendChild(copy); btns.appendChild(save); btns.appendChild(closeB);
    var msg = document.createElement("span"); msg.className = "lbmsg"; msg.setAttribute("role", "status"); msg.setAttribute("aria-live", "polite");
    bar.appendChild(head); bar.appendChild(btns); bar.appendChild(msg);

    var main = document.createElement("div"); main.className = "lbmain";
    var scroll = document.createElement("div"); scroll.className = "lbscroll";
    var im = document.createElement("img"); im.className = "lbpic"; im.title = "Right-click and choose Copy image, or use Copy picture";
    im.addEventListener("load", function () { arOf(im); });
    var row = document.createElement("div"); row.className = "lbrow";
    var goneNote = function () { var g = document.createElement("div"); g.className = "lbgone"; g.setAttribute("role", "status"); g.hidden = true; g.textContent = "Picture not found: its file isn't on this computer any more."; return g; };
    var goneA = goneNote(), goneB = goneNote();
    var figA = document.createElement("figure"); figA.className = "lbfig"; var capA = document.createElement("figcaption"); figA.appendChild(capA); figA.appendChild(im); figA.appendChild(goneA);
    var im2 = document.createElement("img"); im2.className = "lbpic lbpic2"; im2.title = im.title;
    im2.addEventListener("load", function () { arOf(im2); });
    var figB = document.createElement("figure"); figB.className = "lbfig"; figB.hidden = true; var capB = document.createElement("figcaption"); figB.appendChild(capB); figB.appendChild(im2); figB.appendChild(goneB);
    row.appendChild(figA); row.appendChild(figB); scroll.appendChild(row);
    var sbs = false, want = false;
    var cp = function () { return sbs && cur.i === 1 ? im2 : im; }; // the picture Copy / Save act on
    var prev = document.createElement("button"); prev.type = "button"; prev.className = "lbnav lbprev"; prev.textContent = "‹"; prev.setAttribute("aria-label", "Previous picture"); prev.title = "Previous picture (←)";
    var next = document.createElement("button"); next.type = "button"; next.className = "lbnav lbnext"; next.textContent = "›"; next.setAttribute("aria-label", "Next picture"); next.title = "Next picture (→)";
    main.appendChild(scroll); main.appendChild(prev); main.appendChild(next);

    var strip = document.createElement("div"); strip.className = "lbstrip"; strip.setAttribute("role", "list"); strip.setAttribute("aria-label", "Pictures in this column");
    var ths = items.map(function (it, i) {
      var b = document.createElement("button"); b.type = "button"; b.className = "lbth " + it.kind; b.setAttribute("role", "listitem");
      b.setAttribute("aria-label", it.what + ", picture " + (i + 1) + " of " + items.length); b.title = it.what;
      var t = document.createElement("img"); t.alt = ""; t.decoding = "async"; t.draggable = false; t.onerror = function () { heal(i); }; t.src = it.src;
      var l = document.createElement("span"); l.textContent = it.tag;
      b.appendChild(t); b.appendChild(l);
      b.onclick = function () { show(i); };
      strip.appendChild(b);
      return b;
    });
    d.appendChild(bar); d.appendChild(main); d.appendChild(strip);

    var tell = function (t, bad) { msg.textContent = t; msg.className = "lbmsg" + (bad ? " bad" : t ? " ok" : ""); };
    var cur = { i: at, label: "" };
    LB = { go: function (n) { show(n); }, step: function (dlt) { var n = cur.i + dlt; if (n >= 0 && n < items.length) show(n); }, count: items.length,
      upgrade: function () { // a full file landed: take it for every picture that has one, and redraw the shown one when it changed
        var shown = false;
        items.forEach(function (it, j) {
          var s = it.missing ? "" : bestSrc(it); if (!s || s === it.src) return;
          it.src = s; var t = ths[j] && ths[j].querySelector("img"); if (t) t.src = s;
          if (j === cur.i || (sbs && j < 2)) shown = true;
        });
        if (shown) show(cur.i);
      } };
    var lb = LB;
    var setSrc = function (j, s) { var it = items[j]; it.src = s; var t = ths[j] && ths[j].querySelector("img"); if (t) t.src = s; if (j === cur.i || (sbs && j < 2)) show(cur.i); };
    // the full copy of each pair picture, asked for now (it may have to be read again)
    var full = picsApi("picsFull");
    if (full) items.forEach(function (it, j) {
      if (!it.cfp || it.missing) return;
      Promise.resolve().then(function () { return full(it.cfp); }).then(function (s) { if (s && LB === lb && !it.missing && s !== it.src) setSrc(j, s); }, function () { /* it stays on the card's picture */ });
    });
    // a picture that would not load: its full copy read again (once), else the card's own picture, else "picture not found"
    function heal(j) {
      var it = items[j]; if (!it || it.missing || it.healing || LB !== lb) return;
      var failed = it.src, again = it.cfp && !it.healed && full ? (it.healed = true, Promise.resolve().then(function () { return full(it.cfp); })) : Promise.resolve(null);
      it.healing = true;
      again.then(null, function () { return null; }).then(function (s) {
        it.healing = false;
        if (LB !== lb || it.missing || it.src !== failed) return; // closed, or another address came in meanwhile
        if (s && s !== failed) return setSrc(j, s);
        var own = it.el && it.el.naturalWidth && it.el.src && !/^data:image\/svg/.test(it.el.src) ? it.el.src : "";
        if (own && own !== failed && !it.ownTried) { it.ownTried = true; return setSrc(j, own); }
        it.missing = true; it.gone = true; setSrc(j, NOTFOUND);
      });
    }
    var words = function () {
      var t = cp();
      return "picture " + (cur.i + 1) + " of " + items.length + " · " + (t.naturalWidth && !(items[cur.i] && items[cur.i].missing) ? "native size " + t.naturalWidth + " × " + t.naturalHeight + " · " : "") + "click outside the picture or press Esc to close";
    };
    function ready(tok) {
      var t = cp();
      if (tok !== boxSeq || !t.naturalWidth || t._done === tok) return; t._done = tok;
      cap.textContent = words();
      if (items[cur.i] && items[cur.i].missing) return; // nothing real to copy or save
      pngOf(t).then(function (bl) { // Save is ready as soon as the picture is
        if (tok !== boxSeq || !document.getElementById("asLightbox") || boxUrl) return;
        boxUrl = URL.createObjectURL(bl); save.href = boxUrl; save.download = fileName(cur.label, t); save.removeAttribute("aria-disabled");
      }, function () { /* Copy shows the reason when pressed */ });
    }
    function show(n) {
      var it = items[n]; if (!it) return;
      [it].concat(want && pairBox && items.length === 2 ? items : []).forEach(function (x) { // the full file when it is there (bestSrc)
        if (x.missing) return; var s = bestSrc(x); if (s && s !== x.src) { x.src = s; var t = ths[items.indexOf(x)] && ths[items.indexOf(x)].querySelector("img"); if (t) t.src = s; }
      });
      cur.i = n; cur.label = title + " " + it.what;
      boxSeq++; var tok = boxSeq; boxPng = null; im._done = 0; im2._done = 0;
      if (boxUrl) { try { URL.revokeObjectURL(boxUrl); } catch (e) { /* nothing to free */ } boxUrl = null; }
      save.removeAttribute("href"); save.removeAttribute("download"); save.setAttribute("aria-disabled", "true");
      tell("");
      kind.textContent = it.kl || (it.kind === "ref" ? "REFERENCE" : "RESULT"); kind.className = "lbkind " + it.kind;
      what.textContent = it.what; im.alt = title + " · " + it.what;
      sbs = !!(want && pairBox && items.length === 2); // side by side only on a pair
      d.classList.toggle("sbs", sbs); figB.hidden = !sbs; figA.classList.toggle("on", sbs && n === 0); figB.classList.toggle("on", sbs && n === 1);
      sbsB.setAttribute("aria-pressed", sbs ? "true" : "false"); sbsB.classList.toggle("on", sbs);
      capA.textContent = sbs ? items[0].what : ""; capB.textContent = sbs ? items[1].what : "";
      if (sbs) im2.alt = title + " · " + items[1].what;
      copy.disabled = !!it.missing;
      cap.textContent = words();
      prev.disabled = n <= 0; next.disabled = n >= items.length - 1;
      ths.forEach(function (b, j) { var on = j === n; b.classList.toggle("cur", on); if (on) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current"); });
      // keep the current thumbnail in view (only the strip scrolls, never the page)
      var cb = ths[n], left = cb.offsetLeft - (strip.clientWidth - cb.offsetWidth) / 2;
      try { strip.scrollTo({ left: Math.max(0, left), behavior: "auto" }); } catch (e) { strip.scrollLeft = Math.max(0, left); }
      scroll.scrollTop = 0; scroll.scrollLeft = 0;
      im.onload = function () { ready(tok); }; im2.onload = im.onload;
      var ia = sbs ? 0 : n;
      im.onerror = function () { if (tok === boxSeq) heal(ia); }; im2.onerror = function () { if (tok === boxSeq) heal(1); };
      goneA.hidden = !items[ia].gone; im.hidden = !!items[ia].gone; goneB.hidden = !(sbs && items[1].gone); im2.hidden = !!(sbs && items[1].gone);
      im.src = sbs ? items[0].src : it.src; if (sbs) im2.src = items[1].src;
      if (im.complete) arOf(im); if (sbs && im2.complete) arOf(im2);
      if (cp().complete && cp().naturalWidth) ready(tok);
    }
    sbsB.onclick = function () { want = !want; show(cur.i); };
    copy.onclick = function () {
      tell("Copying…");
      pngOf(cp()).then(function (bl) {
        if (!navigator.clipboard || typeof navigator.clipboard.write !== "function" || typeof ClipboardItem === "undefined") throw Object.assign(new Error("no clipboard API in this window"), { name: "NoClipboard" });
        return navigator.clipboard.write([new ClipboardItem({ "image/png": bl })]).then(function () {
          tell("Copied (" + cp().naturalWidth + " × " + cp().naturalHeight + " PNG)");
        });
      }).catch(function (e) {
        var n = e && e.name ? e.name : "", m = e && e.message ? e.message : String(e);
        var blocked = n === "NotAllowedError" || n === "NoClipboard" || n === "SecurityError";
        tell(blocked ? "Copy was blocked: Evani.App gives this tab no clipboard access yet (" + m + "). Try right-click → Copy image, or Save picture." : "Could not copy: " + m, true);
      });
    };
    closeB.onclick = closeBox;
    prev.onclick = function () { LB && LB.step(-1); };
    next.onclick = function () { LB && LB.step(1); };
    save.onclick = function (e) {
      if (!save.href) { e.preventDefault(); tell("The picture is still being prepared. Try again in a moment.", true); }
      else tell("Saving… if nothing downloads, right-click the picture and choose Save image as.");
    };
    // only a left click on the dark backdrop (the empty part around the picture) closes it: not the picture, the bar, the arrows or the gallery, never a right click
    d.addEventListener("click", function (e) { if ((e.target === d || e.target === main || e.target === scroll || e.target === row) && e.button === 0) closeBox(); });
    document.body.appendChild(d);
    show(at);
    try { copy.focus({ preventScroll: true }); } catch (e) { /* focus is a nicety */ }
  }
  window.asOpenBox = openBox; // v1.5.144: view/pics.js opens its pair here itself (a Tree card under it must not take the click)
  document.addEventListener("click", function (e) {
    var t = e.target;
    if (t && t.tagName === "IMG" && t.closest && t.closest(".pic") && !t.closest("#asLightbox")) openBox(t);
  });
  document.addEventListener("keydown", function (e) {
    var open = !!document.getElementById("asLightbox");
    if (e.key === "Escape") closeBox();
    else if (open && LB && (e.key === "ArrowLeft" || e.key === "ArrowRight") && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) { e.preventDefault(); LB.step(e.key === "ArrowLeft" ? -1 : 1); }
    else if ((e.key === "c" || e.key === "C") && (e.ctrlKey || e.metaKey) && open && !String(window.getSelection ? window.getSelection() : "").length) {
      var b = document.querySelector("#asLightbox .lbcopy"); if (b) { e.preventDefault(); b.click(); }
    } else if (e.key === "Enter" && e.target && e.target.tagName === "IMG" && e.target.closest(".pic") && !e.target.closest("#asLightbox")) openBox(e.target);
  });

  /* tidy what the tab draws: path label and keyboard access */
  function tidy() {
    document.querySelectorAll(".refbox .lab span:last-child").forEach(function (s) {
      var t = s.textContent;
      if (t.indexOf("/") < 0 || t.charAt(0) === "…") return;
      var p = t.split("/");
      s.textContent = "…/" + p.slice(-2).join("/");
    });
    document.querySelectorAll(".pic img:not([tabindex])").forEach(function (im) { im.tabIndex = 0; im.title = "Click to enlarge"; });
  }
  function start() { tidy(); new MutationObserver(tidy).observe(document.body, { childList: true, subtree: true }); }
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);
})();
