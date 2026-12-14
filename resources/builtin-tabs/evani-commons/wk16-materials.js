"use strict";

// The Materials list of every style (DECISIONS.md 2026-12-07: one
// 48-material palette for every style; the wider catalogue stays as data).
// A style lists the 48 palette surfaces in that style's own blocks, every
// material a building-block tree uses, the Commons-built materials folded in
// that style (catalog/materials/palette_styles.json, written by the engine)
// and the materials this tab has a column for in that style. Each carries
// one label from the data: "Surface" (a recipe block) or "Dressed material"
// (built as geometry). The rest of the ~1,050-row catalogue is not listed;
// it stays in materials.json, so games and recipes still find it.
const wk16Palette = (() => {
  const store = {
    index: null, recipes: null, families: [], items: new Map(), values: new Map(), current: "",
    open: false, loaded: false, loading: null, error: "", drawRevision: 0, filter: "all", look: null
  };
  const look = () => {
    if (!store.index) return null;
    const want = canonStyle(XT.style);
    return store.index.styles.find(s => s.tab_id === want || canonStyle(s.tab_id) === want || canonStyle(styleId(s.short)) === want) || null;
  };
  // A project without the engine’s palette index (or a style it doesn’t know) keeps the tab’s own Materials list.
  const isStyle = () => !store.error && (!store.loaded || !!look());
  const active = () => XT.kind === "materials" && isStyle();
  const defaultId = () => store.families[0]?.materials[0]?.id || "";
  const label = kind => store.index?.labels[kind] || (kind === "dressed" ? "Dressed material" : "Surface");

  function load() {
    if (!store.loading && !store.loaded && !store.error) {
      store.loading = Promise.all(["palette_styles.json", "recipes.json"].map(file =>
        wk16Swatch.read("catalog/materials/" + file).then(JSON.parse)
      )).then(([index, recipes]) => {
        if (index.version !== 1 || index.styles?.length !== 24 || index.palette?.materials?.length !== 48 ||
            !index.labels?.surface || !index.labels?.dressed) {
          throw new Error("Invalid material palette index");
        }
        const families = new Map(index.palette.families.map(f => [f.id, { id: f.id, name: f.name, materials: [] }]));
        const seen = new Map();
        for (const m of index.palette.materials) {
          const recipe = recipes.recipes.find(r => r.id === m.recipe), family = families.get(m.family);
          if (!recipe || !family || seen.has(m.id)) throw new Error("Invalid palette material " + m.id);
          const item = { id: m.id, name: m.name, family: m.family, familyName: family.name, recipe, controls: m.controls,
            scale: m.scale, blocks: m.blocks, kind: "surface" };
          family.materials.push(item);
          seen.set(m.id, item);
        }
        store.index = index;
        store.recipes = recipes;
        store.families = [...families.values()];
        store.items = seen;
        store.loaded = true;
      }).catch(e => {
        store.error = e.message || String(e);
      }).finally(() => {
        store.loading = null;
        if (XT.open) xtPaint();
      });
    }
  }

  // The catalogue items the style lists besides the palette: tree parts,
  // Commons-built materials folded in this style, and this tab's own
  // material columns in this style. Each once, with its one label.
  function extras() {
    const L = look(); if (!L) return [];
    const byName = new Map(xtItems().filter(it => it.t === "Material").map(it => [it.n, it]));
    const dressedNames = new Set(store.index.dressed.map(d => d.name));
    const columnNames = new Set(S.cols.filter(x => x.t === "Material").map(x => x.n));
    const out = new Map();
    // A tree part the tab's item data doesn't name is shown by its tree block
    // (the block graph names every material it uses).
    const blockItem = id => {
      const n = typeof BLK === "object" && BLK && id ? BLK.nodes["material:" + id] : null;
      const it = n ? xtNodeItem("material:" + id) : null;
      if (it) it.cat = it.cat || "Material";
      return it;
    };
    const add = (name, why, id) => {
      const it = byName.get(name) || blockItem(id);
      if (!it || out.has(name)) return;
      // A Commons material column builds its material as a 3D sample, as the
      // library's folded ones do: geometry, so "Dressed material".
      const kind = dressedNames.has(name) || columnNames.has(name) ? "dressed" : "surface";
      out.set(name, { it, kind, why });
    };
    store.index.trees.forEach(t => add(t.name, "used in a building-block tree", t.id));
    store.index.dressed.filter(d => d.styles.includes(L.id)).forEach(d => add(d.name, "built in Evani.commons", d.id));
    S.cols.filter(x => x.t === "Material" && canonStyle(x.style) === canonStyle(XT.style)).forEach(x => add(x.n, "has a column in this style"));
    return [...out.values()];
  }
  const blockOf = m => store.values.get(m.id + "@" + (look()?.id || "")) || hexBytes(m.blocks[look()?.id || store.index.home_style]);
  function hexBytes(hex) { return new Uint8Array(hex.match(/../g).map(s => parseInt(s, 16))); }
  const selected = () => store.items.get(store.current) || store.items.get(defaultId());
  const colourOf = m => "#" + [...blockOf(m).slice(4, 7)].map(b => b.toString(16).padStart(2, "0")).join("");
  const chip = kind => '<span class="wk16-kind k-' + kind + '">' + esc(label(kind)) + "</span>";
  function option(m, labelled) {
    const isSelected = XT.root == null && selected()?.id === m.id;
    return '<button type="button" class="wk16-choice" data-wk16-choice="' + esc(m.id) +
      '" title="' + esc(m.name) + '" aria-pressed="' + isSelected + '"><span class="wk16-chip" aria-hidden="true" style="--wk16-chip:' + colourOf(m) + '"></span>' +
      '<span class="wk16-name">' + esc(m.name) + "</span>" + (labelled ? chip("surface") : "") + "</button>";
  }
  const words = () => XT.q.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = text => words().every(word => text.toLowerCase().includes(word));
  function rows() {
    const surfaces = [...store.items.values()].map(m => ({ kind: "surface", m, text: m.name + " " + m.familyName + " " + m.id }));
    const others = extras().map(x => ({ kind: x.kind, x, text: x.it.name + " " + x.it.cat + " " + (x.it.sub || "") + " " + x.why }));
    return surfaces.concat(others);
  }
  function list(overlay) {
    const l = overlay.querySelector("[data-xt-list]");
    if (!store.loaded) {
      const message = store.error ? "Could not read the material palette." : "Loading materials…";
      if (l.dataset.wk16Status !== message) {
        l.textContent = message;
        l.dataset.wk16Status = message;
        l._wsH = null;
      }
      overlay.querySelector("[data-xt-count]").textContent = "";
      return;
    }
    delete l.dataset.wk16Status;
    const all = rows(), kinds = { surface: 0, dressed: 0 };
    all.forEach(r => { kinds[r.kind]++; });
    const hits = all.filter(r => (store.filter === "all" || r.kind === store.filter) && matches(r.text));
    const filter = '<div class="wk16-filter" role="group" aria-label="Show">' + [["all", "All", all.length], ["surface", label("surface"), kinds.surface], ["dressed", label("dressed"), kinds.dressed]]
      .map(([id, name, n]) => '<button type="button" data-wk16-filter="' + id + '" aria-pressed="' + (store.filter === id) + '">' + esc(name) + ' <span class="small">' + n + "</span></button>").join("") + "</div>";
    const html = filter + (hits.map(r => '<div role="listitem">' + (r.kind === "surface" && r.m ? option(r.m, true)
      : '<div class="wk16-card">' + chip(r.kind) + xtCard(r.x.it, XT.style, { list: true, sel: xtKey(r.x.it) === XT.root, why: r.x.why }) + "</div>") + "</div>").join("") ||
      '<div class="small xtnone">No materials match.</div>');
    if (l._wsH !== html) {
      if (l.firstElementChild) morph(l, html); else l.innerHTML = html;
      l._wsH = html;
    }
    const name = look()?.name || styleName(XT.style);
    const count = overlay.querySelector("[data-xt-count]");
    count.textContent = (hits.length === all.length ? all.length : hits.length + " of " + all.length) + " materials in " + name;
    count.title = "The 48-material palette in " + name + ", every material a building-block tree uses, and the materials built in Evani.commons for this style: " +
      kinds.surface + " " + label("surface") + ", " + kinds.dressed + " " + label("dressed") + ". The rest of the catalogue stays available to games as data.";
  }

  function value(c, b) { return c.min + (c.max - c.min) * b[c.byte] / 255; }
  function valueText(c, b) {
    const x = value(c, b);
    return c.id === "seed" ? String(x) : x.toFixed(c.max <= 2 ? 3 : 2);
  }
  function preview(pane) {
    const m = selected(), slot = pane.querySelector("[data-wk16-preview]"), L = look();
    if (!m || !slot || !L) return;
    const key = m.id + "@" + L.id;
    if (slot.dataset.wk16Material === key) return;
    const b = blockOf(m);
    slot.dataset.wk16Material = key;
    slot.innerHTML = '<div><div class="small">' + esc(m.familyName) + " · " + esc(L.name) + "</div><h2>" + esc(m.name) +
      "</h2>" + chip("surface") + '</div><canvas width="384" height="384" aria-label="Rendered swatch of ' + esc(m.name) + " in " + esc(L.name) +
      '"></canvas><p class="wk16-feedback" role="status" data-wk16-feedback></p><div class="wk16-controls">' +
      m.controls.map((c, i) => "<label><span>" + esc(c.label) + '</span><output data-wk16-value="' + i + '">' + valueText(c, b) +
        '</output><input type="range" min="0" max="255" step="1" value="' + b[c.byte] + '" data-wk16-control="' + i +
        '" aria-valuetext="' + valueText(c, b) + '"></label>').join("") +
      '</div><button type="button" class="wk16-reset" data-wk16-reset>Reset material</button>';
    render(slot, m);
  }

  function render(slot, m) {
    const canvas = slot.querySelector("canvas"), status = slot.querySelector("[data-wk16-feedback]");
    const revision = ++store.drawRevision, L = look();
    const current = () => active() && slot.isConnected && revision === store.drawRevision;
    if (!canvas.dataset.wk16Rendered) status.textContent = "Rendering swatch…";
    queueMicrotask(() => {
      if (!current()) return;
      wk16Swatch.draw(canvas, m, blockOf(m), current, L && L.render).then(() => {
        if (current()) {
          canvas.dataset.wk16Frame = String(revision);
          canvas.dataset.wk16Style = L ? L.id : "";
          status.textContent = "";
        }
      }).catch(e => {
        if (current()) {
          status.textContent = "Preview unavailable in this window.";
          status.title = e.message || String(e);
        }
      });
    });
  }

  function workspace(overlay) {
    store.open = true;
    overlay.classList.add("wk16-active");
    const L = look();
    overlay.querySelector("[data-xt-sub]").textContent = "Materials · " + (L ? L.name : styleName(XT.style));
    overlay.querySelector("[data-xt-rootline]").textContent = "";
    const tree = overlay.querySelector("[data-xt-tree]");
    if (tree._wsH) tree._wsH = null;
    if (!store.loaded) {
      const message = store.error ? "Could not load the project’s material palette." : "Loading materials…";
      if (tree.dataset.wk16Status !== message) {
        tree.dataset.wk16Status = message;
        tree.innerHTML = '<div class="wk16-loading" role="status">' + esc(message) +
          (store.error ? ' <button type="button" data-wk16-retry>Retry</button>' : "") + "</div>";
      }
      load();
      return;
    }
    delete tree.dataset.wk16Status;
    let pane = tree.querySelector(".wk16-pane");
    if (!pane) {
      tree.innerHTML = '<div class="wk16-pane"><div class="wk16-grid" aria-label="Material palette"></div>' +
        '<section class="wk16-preview" data-wk16-preview aria-label="Material swatch and controls"></section></div>';
      pane = tree.firstElementChild;
    }
    const grid = pane.querySelector(".wk16-grid"), html = store.families.map(f => "<section><h2>" + esc(f.name) + '</h2><div class="wk16-family">' +
      f.materials.map(m => option(m, false)).join("") + "</div></section>").join("");
    if (grid._wsH !== html) { grid.innerHTML = html; grid._wsH = html; }
    preview(pane);
  }

  function leave(overlay) {
    if (!store.open) return;
    store.open = false;
    ++store.drawRevision;
    overlay.classList.remove("wk16-active");
    overlay.querySelector("[data-xt-tree]").replaceChildren();
  }

  function install(overlay) {
    if (overlay.wk16Listeners) return;
    overlay.wk16Listeners = true;
    overlay.addEventListener("click", e => {
      if (!active()) return;
      const f = e.target.closest("[data-wk16-filter]");
      if (f) { store.filter = f.dataset.wk16Filter; xtPaintList(true); return; }
      const button = e.target.closest("[data-wk16-choice]");
      if (button && store.items.has(button.dataset.wk16Choice)) {
        store.current = button.dataset.wk16Choice;
        XT.root = null; // the palette's workspace, not a tree
        const inList = !!button.closest("[data-xt-list]");
        if (inList && xtNarrow()) xtSide(false);
        xtPaintList(true);
        xtPaintTree();
        if (!inList) overlay.querySelector('[data-xt-list] button[aria-pressed="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
        return;
      }
      if (e.target.closest("[data-wk16-retry]")) { store.error = ""; load(); xtPaint(); return; }
      const reset = e.target.closest("[data-wk16-reset]");
      const m = selected();
      if (reset && m) {
        store.values.delete(m.id + "@" + (look()?.id || ""));
        reset.closest("[data-wk16-preview]").dataset.wk16Material = "";
        workspace(overlay);
        overlay.querySelector("[data-wk16-reset]")?.focus();
      }
    });
    overlay.addEventListener("input", e => {
      if (!active() || !e.target.matches("[data-wk16-control]")) return;
      const input = e.target, m = selected(), index = Number(input.dataset.wk16Control), c = m?.controls[index];
      if (!c) return;
      const b = blockOf(m).slice();
      b[c.byte] = Number(input.value);
      store.values.set(m.id + "@" + (look()?.id || ""), b);
      const slot = input.closest("[data-wk16-preview]");
      const text = valueText(c, b);
      slot.querySelector('[data-wk16-value="' + index + '"]').textContent = text;
      input.setAttribute("aria-valuetext", text);
      render(slot, m);
    });
  }

  const paintList = xtPaintList, paintTree = xtPaintTree, fit = xtFitNow;
  xtPaintList = function (keepScroll) {
    const overlay = $("#xtOverlay");
    if (!overlay || !active()) {
      const l = overlay?.querySelector("[data-xt-list]");
      if (l) { delete l.dataset.wk16Status; l._wsH = null; }
      return paintList(keepScroll);
    }
    if (!store.loaded) load();
    install(overlay);
    list(overlay);
  };
  // A tree material or Commons material picked in the list opens its tree
  // as before; the palette's workspace shows while no such item is on top.
  const onTop = () => XT.root != null && xtFind(XT.root)?.t === "Material";
  xtPaintTree = function (refit) {
    const overlay = $("#xtOverlay");
    if (!overlay || !active() || onTop()) {
      if (overlay) leave(overlay);
      return paintTree(refit);
    }
    XT.root = null;
    install(overlay);
    workspace(overlay);
  };
  xtFitNow = function () { if (!active() || onTop()) return fit(); };
  const close = closeTreeExplorer;
  closeTreeExplorer = function () {
    store.open = false;
    ++store.drawRevision;
    return close();
  };
  load();
  return {
    active: () => active() && !onTop(),
    // For the tree: the Materials workspace is showing or should show (a kind tab was clicked).
    touched: () => store.open || active(),
    count: () => (store.loaded && look() ? store.items.size + extras().length : 0),
    // For tests: the listed rows of the chosen style, with their labels.
    rows: () => (store.loaded && look() ? rows().map(r => ({ id: r.m ? r.m.id : r.x.it.n, kind: r.kind })) : [])
  };
})();
