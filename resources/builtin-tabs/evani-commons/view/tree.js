/* Evani.commons 1.5.137: the Tree, as it was (the owner, 2026-11-24: "and you have changed the tree view i did not want
   this" and "what happened to the left hand bar bring that back").
   Under the new flow the Tree is the page's own building-block tree again (tree.js, workshop.js, whereused.js and the
   rest, unchanged): the Catalogue bar on the left (Style, the kind tabs, Search, the items), the tree with its brackets,
   zoom and Fit, the Show and Status filters, Details (the selected asset) and the right-click menu. Only where its cards
   and panels get their facts changes: from the new flow's records (state().columns and state().blocks) instead of the
   old board, which does not run under the new flow. Every fact goes in a place the old tree already had:
   - a card's pill: its column's state in the Workshop's own words (cards.js CF.pillOf), "done" at the goal, else
     "not started" (a mix: "waits for its parts" as before); its "#n": the column's number;
   - its stars: the block's best score, on this PC or on Evani.app;
   - "n of m blocks at the goal": the Goal in the header (out of 100, as stars).
   Its clicks that act go through the new flow, one cmd each, or are not offered:
   - Work on this (the menu, and Details' Work on this asset): a block with a column opens it in the Workshop; one with
     none gets one ({ type: "column.add", block }). It starts nothing, as before.
   - View in Workshop: the Workshop, scrolled to the column's card.
   - Build tree / Improve tree, Edit reference prompt… and Browse versions belong to the old flow (its run, its prompt
     store, its column's versions): they are left out here. A tree run is the new flow's cmd { type: "tree" }.
   1.5.139 (the owner, 2026-11-24: "The tree can happen anywhere. But what is Project-specific is the workshop"): the
   Tree's facts are every project's columns (state().tree_columns), so it is the same in every project's tab; the
   Workshop (cards.js) is this project's own columns only. A block in another project's Workshop shows its state with
   that project's name, and Work on this and View in Workshop say where it is worked on instead of acting here.
   Looking around the tree reads only: it sends nothing and keeps nothing. */
(function () {
  "use strict";
  const CF = window.CF;
  const ready = () => typeof openTreeFromHeader === "function" && typeof xtFind === "function" && typeof XT === "object" && typeof BLK === "object" && !!BLK;
  if (!CF || !ready()) return;
  const RUNNING = ["check_online", "build", "review", "fold", "pack", "send"];
  const slug = s => String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const fit = k => (typeof skFit === "function" ? skFit(k) : k);

  // The new flow's block keys an item may have: the website's key (sendkind.js libKey), and the engine's own names for
  // a catalogue block (a mix: mix-<id>; a material: material-<its name>, src/main/commons/tree.ts).
  // 1.5.207 (docs/evani-commons.md 5.77): an own item (My items) is the block Evani.App works out for it, own-<id>-<hex>@<style>.
  const mineItemOf = it => { const want = String((it && (it.n || it.name)) || "").toLowerCase(); return ((CF.mine && CF.mine.items) || []).find(x => String(x.name).toLowerCase() === want) || null; };
  function keysOf(it, style) {
    const st = typeof xtStyleOf === "function" ? xtStyleOf(it, style) : style, out = [];
    if (it && it.t === "Mine") { const m = mineItemOf(it), r = m && m.refs && (m.refs[st] || m.refs[m.style]); return r && typeof r.block === "string" ? [r.block] : []; }
    if (it.t && typeof libKey === "function") { try { const k = libKey({ t: it.t, c: it.c, n: it.n }); if (k) out.push(k); } catch (e) { /* no key of that kind */ } }
    if (it.bid) {
      if (/^planned:/.test(it.bid)) out.push(fit("mix-" + slug(it.bid.slice(8))));
      else if (/^material:/.test(it.bid)) out.push("material-" + slug(it.name || it.bid.slice(9)));
      else out.push(it.bid);
    }
    return Array.from(new Set(out)).map(a => a + "@" + st);
  }
  // 1.5.139 (the owner, 2026-11-24: "The tree can happen anywhere. But what is Project-specific is the workshop"): the
  // Tree reads every project's columns (state().tree_columns), so it is the same from every project. A block's column is
  // this project's own first, then one in a Workshop that can work on it, then any other; one in another project's
  // Workshop is shown with that project's name and is read-only here (no jump, no new column), as the old shared Tree did.
  const treeCols = s => (Array.isArray(s.tree_columns) ? s.tree_columns : (s.columns || []).map(c => Object.assign({ own: true }, c)));
  function pick(cols, key) {
    const all = cols.filter(c => c.block === key);
    return all.find(c => c.own) || all.find(c => c.engine) || all[0] || null;
  }
  function find(it, style) {
    const s = CF.state || {}, cols = treeCols(s), recs = s.blocks || {}, keys = keysOf(it, style);
    for (const key of keys) {
      const col = pick(cols, key), rec = recs[key] || null;
      if (col || rec) return { key, col, rec };
    }
    return { key: keys[0] || "", col: null, rec: null };
  }
  // 1.5.182: an item's block id (asset@style) for Pin to chat (recipepin.js); "" when it has none.
  CF.blockKeyOf = (it, style) => { try { return find(it, style).key || ""; } catch (e) { return ""; } };
  // Another project's column: "Evani.Dev is working on this (its column 90): it is worked on in Evani.Dev's Workshop."
  CF.elsewhere = function (c) {
    if (!c || c.own !== false) return "";
    const p = String(c.project_name || c.project || "another project"), no = CF.columnNo(c.column);
    const busy = !c.stop && !c.blocked && RUNNING.indexOf(c.step) >= 0;
    return p + (busy ? " is working on this" : " holds this in its Workshop") + " (its column " + no + "): it is worked on in " + p + "’s Workshop, not here.";
  };
  const starsOf = sc => !sc ? null : typeof sc.stars === "number" ? sc.stars : typeof sc.total === "number" ? sc.total / 20 : null;
  function best(rec) {
    if (!rec) return null;
    const a = starsOf(rec.local && rec.local.score), b = starsOf(rec.live && rec.live.score);
    return a == null ? b : b == null ? a : Math.max(a, b);
  }
  const goal = () => (typeof blkGoal === "function" ? blkGoal() : 4.5);
  // The old card's column: its number, and "running" while it works (the menu's "Already working" note).
  function colOf(c) {
    const no = CF.columnNo(c.column);
    const st = c.blocked || c.stop ? "stopped" : c.step === "done" ? "done" : RUNNING.indexOf(c.step) >= 0 ? "running" : "idle";
    return { id: /^\d+$/.test(no) ? +no : no, st, block: c.block, cf: c };
  }
  function info(it, style) {
    const f = find(it, style), score = best(f.rec);
    if (f.col) {
      const c = f.col, p = CF.pillOf(c);
      const st = c.blocked || c.stop ? "stopped" : c.step === "done" ? "done" : c.wait ? "waiting" : RUNNING.indexOf(c.step) >= 0 ? "running" : "idle";
      const text0 = st === "idle" && c.step === "idle" ? "column added, not started" : p[1];
      // Another project's column: its state and that project's name; no column of this project (no jump, no View).
      if (c.own === false) return { st, text: text0 + " · " + String(c.project_name || c.project || "another project"), cls: p[0], score, col: null, ext: c };
      return { st, text: text0, cls: p[0], score, col: colOf(c) };
    }
    if (it.planned && score == null && it.bid) {
      const parts = (typeof blkKids === "function" ? blkKids(it.bid) : []).every(x => ready2(x.block, style));
      return parts ? { st: "ready", text: "mix · parts done, not put together yet", cls: "", score, col: null } : { st: "planned", text: "mix · waits for its parts", cls: "", score, col: null };
    }
    if (score != null && score >= goal()) return { st: "done", text: "done", cls: "done", score, col: null };
    return { st: "none", text: "not started", cls: "", score, col: null };
  }
  function ready2(bid, style) { const it = xtNodeItem(bid); const s = it ? best(find(it, style).rec) : null; return s != null && s >= goal(); }

  // The old tree's look-ups, answered from the new flow's records (these names are the page's own; only the Tree reads
  // them while the new flow runs, as the old board's start does not run).
  xtInfo = function (it, style) { return info(it, style); };
  blockInfo = function (id, style) { const it = xtNodeItem(id); return it ? info(it, style) : { st: "none", text: "not started", cls: "", score: null, col: null }; };
  blockScore = function (id, style) { const it = xtNodeItem(id); return it ? best(find(it, style).rec) : null; };
  blockReady = function (id, style) { return ready2(id, style); };

  function toWorkshop(colNo) {
    if (XT.open) closeTreeExplorer();
    CF.show("workshop");
    if (colNo == null) return;
    // 1.5.154: the redesigned Workshop (view/board.js) finds the column in its own sections and marks it.
    if (typeof CF.focusColumn === "function" && CF.focusColumn(colNo)) return;
    const card =Array.from(CF.shell.cols.querySelectorAll(".wscard")).find(w => {
      const sub = w.querySelector(".wsc-sub");
      return sub && new RegExp("column " + String(colNo).replace(/[^\w]/g, "") + "$").test(sub.textContent);
    });
    if (card && card.scrollIntoView) { card.scrollIntoView({ block: "nearest", inline: "center" }); return; }
    // 1.5.151: a finished column is not in the row; its Done entry is shown instead, where Run again brings it back.
    const col = ((CF.state && CF.state.columns) || []).find(c => CF.columnNo(c.column) === String(colNo));
    if (col && typeof CF.showDone === "function" && CF.showDone(col.column)) CF.say("Column " + colNo + " is done: it is in the Done log. Run again there brings it back into the Workshop.");
  }
  // 1.5.151 (the owner, 2026-11-25: "if I pick the log, maybe that opens them up in the tree"): a block of the Done log in
  // the Tree, at the top, selected in the list and with its Details open. It reads only: nothing is sent. Returns words
  // to show when the Tree has no item for the block, else "".
  CF.openInTree = function (key) {
    const s = String(key || ""), at = s.lastIndexOf("@"), style = at < 0 ? "" : s.slice(at + 1);
    let it = null;
    try { it = xtItems().find(x => keysOf(x, style || XT.style).indexOf(s) >= 0) || null; } catch (e) { it = null; }
    if (!it) return CF.block(s).name + " isn't in the building-block tree, so it can't be shown there.";
    if (style && style !== "code") XT.style = typeof canonStyle === "function" ? canonStyle(style) : style;
    XT.root = xtKey(it); XT.kind = it.kind;
    if (XT.open) closeTreeExplorer();
    openTreeExplorer(null);
    const o = document.getElementById("xtOverlay");
    if (o && typeof wsSelPaint === "function") {
      if (window.matchMedia && matchMedia("(max-width: 1499px)").matches) o.classList.add("sel-open");
      else if (typeof WS === "object" && WS) { WS.xselOpen = true; if (typeof wsTog === "function") wsTog(o, "xt-noside", false); if (typeof xtFitSoon === "function") xtFitSoon(); }
      wsSelPaint();
    }
    const root = o && o.querySelector("[data-xt-tree] .btcard.root");
    if (root && root.scrollIntoView) root.scrollIntoView({ block: "nearest", inline: "center" });
    return "";
  };
  // Work on this: the column in the Workshop, or a new one (one cmd; it starts nothing).
  // 1.5.177 (the owner, 28 Nov 2026: "Clicking Add Column in any project should allow me to add a column from the tree";
  // "the tree is not project-specific, meaning I can put anything from the tree and work on it in any project"): Add
  // column opens this tree to pick its item (CF.pickInTree). Its Work on this then asks for a draft column with that item
  // ({ type: "draft.add", block }, view/commands.js CF.addPicked), in this project's Workshop, whatever project this is.
  // A block another project's Workshop holds is asked for too: Evani.App answers where it is worked on and, on the owner's
  // own click, takes him there (one item, one place). Only a Workshop that can't hold columns at all keeps the words here.
  let adding = false, picking = false;
  CF.pickInTree = function () {
    if (!ready()) return false;
    picking = true;
    if (!XT.open) openTreeFromHeader();
    return true;
  };
  CF.picking = () => picking;
  xtWork = function (it, style) {
    if (!it) return null;
    const s = CF.state || {};
    const f = find(it, style);
    if (f.col && f.col.own === false && s.engine === false) { CF.say(it.name + ": " + CF.elsewhere(f.col)); return null; }
    if (f.col && f.col.own !== false) { toWorkshop(CF.columnNo(f.col.column)); return null; }
    // 1.5.207: My items' Work on this is their Create draft (view/mine.js CF.mineCreateDraft): it locks the item's picture
    // and description under its own block, then asks for its draft column exactly as any Work on this does.
    if (it.t === "Mine" && !(f.col && f.col.own !== false)) {
      if (XT.open) closeTreeExplorer();
      const m = mineItemOf(it);
      if (m && typeof CF.mineCreateDraft === "function") { CF.treeWork = CF.mineCreateDraft(m); return null; }
      CF.say(it.name + " is one of your own items (My items): its Create draft there opens its draft column. Nothing was added.");
      return null;
    }
    if (!f.key) { CF.say(it.name + " has no Evani.commons block here, so it can't have a column."); return null; }
    // 1.5.155: while the records can't be read (view/state.js CF.unread) the Tree adds no column either.
    if (CF.unread) { if (typeof CF.rest === "function") CF.rest(CF.unread); return null; }
    // 1.5.180 (the owner, 28 Nov 2026: "When you're in the Avani tree and you click work on this, or you try to work on
    // something, I think it should go into the draft, so you know you can change the model and edit how many runs it's
    // going to do, instead of going into the waiting queue."): every Work on this (the menu's, Details' Work on this asset,
    // Add column's pick) asks for a draft column with the item ({ type: "draft.add", block }, CF.addPicked), where he picks
    // the models, effort, rounds and goal; nothing is added to the queue or started before its Confirm and Go. Only a tab
    // without drafts keeps the old column.add below.
    // 1.5.190: an item with more than one block below it that has no column yet asks once which models and effort those
    // blocks' columns get (askParts below); the answer is kept as the default for new columns. One block or none: the
    // default as it is, nothing asked.
    if (asked !== xtKeyOf(it, style) && askParts(it, style)) return null;
    asked = "";
    if (typeof CF.addPicked === "function") { toWorkshop(null); CF.treeWork = CF.addPicked(f.key); return null; }
    if (adding || !window.evani || !window.evani.commons || typeof window.evani.commons.cmd !== "function") return null;
    adding = true;
    // CF.treeWork: the click's answer, for whoever waits for it (the tests)
    CF.treeWork = Promise.resolve(window.evani.commons.cmd({ type: "column.add", block: f.key }))
      .then(a => { CF.say(a && a.ok === true ? "" : (a && a.words) || "Evani.App refused that, without saying why"); if (a && a.ok === true) toWorkshop(null); else if (a && a.code === "elsewhere") toWorkshop(null); },
        e => CF.say("Evani.App did not answer (" + String((e && e.message) || e).slice(0, 120) + ")"))
      .then(() => { adding = false; });
    return null;
  };
  /* 1.5.190 (the owner, 1 Dec 2026: "all of these different blocks came in for me to work on, and they don't actually have
     the model selected", and "when there's more than one thing below it, it should ask what, uh, model, etc. to throw them
     in"): Work on this on an item with more than one block below it that has no column yet asks once, in a small box like
     the right-click menu, which Designer, Reviewer and effort those blocks' columns get, filled with the default for new
     columns (state().column_default: his last answer here, else Fable 5.2 for both at High). "Use these" keeps them as the
     default (ONE cmd { type: "column.defaults", model, reviewer_model, effort }; Evani.App gives them to every column with
     no models yet, never to one he set) and then does the Work on this as before. Cancel does nothing. Only the models the
     row's lists offer (state().draft_models) are offered here. An older Evani.App without the default: nothing is asked. */
  let asked = "", menuAt = null;
  const xtKeyOf = (it, style) => (typeof xtKey === "function" ? xtKey(it) : String(it && it.name)) + "|" + style;
  const EFF = [["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Extra high"], ["max", "Max"]];
  // The blocks under the item with no column (anywhere) and not at the goal yet: the columns its run will add.
  CF.partsToAdd = function (it, style) {
    if (!it || !it.bid || typeof blkUnder !== "function" || typeof xtNodeItem !== "function") return [];
    const out = [];
    for (const bid of blkUnder(it.bid)) {
      const x = xtNodeItem(bid);
      if (!x || !x.t || x.planned) continue;
      const f = find(x, style);
      if (f.col || !f.key) continue;
      const sc = best(f.rec);
      if (sc != null && sc >= goal()) continue;
      out.push(x);
    }
    return out;
  };
  function closeAsk() { const b = document.getElementById("cfDefPick"); if (b) b.remove(); }
  CF.closePartsAsk = closeAsk;
  function askParts(it, style) {
    const s = CF.state || {}, def = s.column_default, models = Array.isArray(s.draft_models) ? s.draft_models : null;
    const cmdOk = !!(window.evani && window.evani.commons && typeof window.evani.commons.cmd === "function");
    if (!def || !models || !models.length || !cmdOk) return false;
    const parts = CF.partsToAdd(it, style);
    if (parts.length < 2) return false;
    closeAsk();
    const el = CF.el, key = xtKeyOf(it, style);
    const sel = (field, label, list, value) => {
      const box = el("select", { class: "cfb-sp-sel", "data-cf-defpick": field, "aria-label": label + " for the blocks below " + it.name });
      box.append(...list.map(x => el("option", { value: x[0], text: x[1] })));
      box.value = String(value || "");
      if (box.value !== String(value || "") && value) { box.append(el("option", { value: String(value), text: String(value) })); box.value = String(value); }
      return el("label", { class: "cfb-dp-row" }, el("span", { text: label }), box);
    };
    const mlist = models.map(m => [m.model, m.name]);
    const msg = el("div", { class: "small xtmn", "data-cf-defpick-msg": "", role: "status" });
    const use = el("button", { type: "button", class: "pri", "data-cf-defpick-go": "", text: "Use these" });
    const no = el("button", { type: "button", "data-cf-defpick-cancel": "", text: "Cancel" });
    const box = el("div", { id: "cfDefPick", class: "xtmenu cfb-defpick", role: "dialog", "aria-label": "Models for the blocks below " + it.name },
      el("div", { class: "xtmh", text: it.name }),
      el("div", { class: "small xtmn", text: parts.length + " blocks below it get their own column when it runs. Give them:" }),
      sel("model", "Designer", mlist, def.model), sel("reviewer_model", "Reviewer", mlist, def.reviewer_model), sel("effort", "Effort", EFF, def.effort),
      el("div", { class: "small xtmn", text: "Kept as the default for new columns. Columns you set yourself keep theirs. Nothing starts until you press Go." }),
      msg, el("div", { class: "cfb-dp-acts" }, use, no));
    document.body.appendChild(box);
    // Where the right-click menu was (in the window, never off its edge); the middle when Details' button asked.
    if (typeof box.getBoundingClientRect === "function" && box.style) {
      const r = box.getBoundingClientRect(), W = window.innerWidth || 1280, H = window.innerHeight || 800;
      const at = menuAt || { x: (W - r.width) / 2, y: (H - r.height) / 3 };
      box.style.left = Math.max(4, Math.min(at.x, W - r.width - 4)) + "px";
      box.style.top = Math.max(4, Math.min(at.y, H - r.height - 4)) + "px";
    }
    no.addEventListener("click", () => closeAsk());
    if (typeof box.addEventListener === "function") box.addEventListener("keydown", e => { if (e.key === "Escape") { e.stopPropagation(); closeAsk(); } });
    use.addEventListener("click", async () => {
      const v = f => String(box.querySelector('[data-cf-defpick="' + f + '"]').value || "");
      // 1.5.200: pressed on the click itself ("Saving…", disabled); a second click while it is on its way does nothing
      if (use.hasAttribute("data-cf-press")) return;
      use.disabled = true;
      use.setAttribute("data-cf-press", "on");
      use.setAttribute("aria-busy", "true");
      use.textContent = "Saving…";
      let a;
      try { a = await window.evani.commons.cmd({ type: "column.defaults", model: v("model"), reviewer_model: v("reviewer_model"), effort: v("effort") }); }
      catch (e) { a = { ok: false, words: "Evani.App did not answer (" + String((e && e.message) || e).slice(0, 120) + ")" }; }
      use.removeAttribute("data-cf-press");
      use.removeAttribute("aria-busy");
      use.textContent = "Use these";
      if (!a || a.ok !== true) { use.disabled = false; msg.textContent = (a && a.words) || "Evani.App refused that, without saying why"; return; }
      closeAsk();
      asked = key;
      CF.defaultsSaid = a.words || "";
      xtWork(it, style);
      if (a.words) CF.say(a.words);
    });
    use.focus();
    return true;
  }
  // The old flow's own actions are not offered: Build tree / Improve tree (its run), Edit reference prompt… (its prompt store).
  const menu0 = xtMenuOpen;
  xtMenuOpen = function (key, x, y) {
    menuAt = typeof x === "number" && typeof y === "number" ? { x, y } : null;
    const r = menu0.apply(this, arguments);
    const m = document.getElementById("xtMenu");
    if (m) {
      m.querySelectorAll(".trsep,[data-xt-treerun],.trmn,.trset").forEach(e => e.remove()); // treerun.js trMenuAdd's part
      const rp = m.querySelector("[data-xt-refprompt]");
      if (rp) { rp.disabled = true; rp.title = "The reference prompt is the certified one in Evani.App's records; it isn't edited from this tab."; }
    }
    return r;
  };
  if (typeof wsSelPaint === "function" && typeof wsSelClick === "function") {
    const sel0 = wsSelPaint;
    wsSelPaint = function () {
      const r = sel0.apply(this, arguments);
      const a = document.querySelector("#xtOverlay #xtSel");
      if (a) {
        for (const w of ["prompt", "versions"]) {
          const b = a.querySelector('[data-ws-xa="' + w + '"]');
          if (b) { b.disabled = true; b.title = w === "prompt" ? "The reference prompt is the certified one in Evani.App's records; it isn't edited from this tab." : "The versions on Evani.app are Evani.App's to check and keep."; }
        }
      }
      return r;
    };
  }
  // 1.5.144 (the owner, 2026-11-24, Bible REPO-44: "anthing in Evani.commons must have a picture, both the reference and
  // the latest result"): every card, list row and the Details panel show the item's Reference and Latest side by side
  // (view/pics.js), where the old tree showed one small reference. The block's own pictures (state().pictures) come first;
  // then the old page's reference store (what the card showed before) and the old flow's newest round capture in the
  // global store; My items their own reference. A missing picture is a tile in words.
  const poll = fn => new Promise(done => {
    let n = 0;
    const go = () => { let r = null; try { r = fn(); } catch (e) { r = null; } if (r && r[0]) return done(r[0]); if (r && r[1] === "loading" && ++n < 8) return setTimeout(go, 1500); done(null); };
    go();
  });
  function picsOpts(it, style) {
    const st = xtStyleOf(it, style), o = { reference: [], latest: [], title: it.name + (st && st !== "code" ? " · " + (typeof styleName === "function" ? styleName(st) : st) : "") };
    const C = window.evani && window.evani.commons;
    const reads = !!(C && typeof C.assets === "function" && typeof C.assetPicture === "function");
    if (it.t === "Mine") {
      const want = String(it.n || it.name || "").toLowerCase(), m = ((CF.mine && CF.mine.items) || []).find(x => String(x.name).toLowerCase() === want);
      if (m) o.reference.push({ mine: m.id, style: st });
    }
    if (it.t && !it.planned && typeof rvRefSrc === "function" && typeof wsItemPseudo === "function") o.reference.push({ key: "o|" + st + "|" + xtKey(it), get: () => poll(() => rvRefSrc(wsItemPseudo(it, st))) });
    if (it.t && !it.planned && reads)
      o.latest.push({ newestOf: { t: it.t, c: it.c, n: it.n, style: st } });
    if (it.t === "Mechanic") { o.none = "No reference picture (a code item)"; o.noneLatest = "No picture yet (a code item)"; }
    return o;
  }
  if (typeof CF.picsHtml === "function" && typeof wsItemThumb === "function") {
    wsItemThumb = function (it, style, w) {
      if (!it) return '<span class="wsnoimg" aria-hidden="true">?</span>';
      return CF.picsHtml(find(it, style).key || null, Object.assign(picsOpts(it, style), { size: w >= 200 ? "l" : "m" }));
    };
  }

  // View in Workshop: the new flow's Workshop, at the column's card.
  document.addEventListener("click", e => {
    const b = e.target.closest && e.target.closest('#xtOverlay [data-ws-xa="view"]');
    if (!b || b.disabled) return;
    e.stopPropagation();
    const it = xtFind(XT.root), f = it ? find(it, XT.style) : null;
    if (f && f.col && f.col.own === false) CF.say(it.name + ": " + CF.elsewhere(f.col));
    else if (f && f.col) toWorkshop(CF.columnNo(f.col.column));
  }, true);
  // Closing the tree (✕, Esc, its Workshop button) is the Workshop again.
  const close0 = closeTreeExplorer;
  closeTreeExplorer = function () { picking = false; if (typeof CF.closePartsAsk === "function") CF.closePartsAsk(); const r = close0.apply(this, arguments); CF.show("workshop"); return r; };

  CF.parts.push({
    mount(sh) {
      const b = CF.el("button", { type: "button", "data-cf-tree": "", text: "Tree", title: "The building-block tree: what every asset is built from" });
      sh.views.append(b);
      b.addEventListener("click", () => { if (!XT.open) openTreeFromHeader(); });
    },
    paint(s) {
      // The Goal in the header (out of 100) is the tree's goal in stars.
      const g = Number(CF.shell && CF.shell.goal && String(CF.shell.goal.value).trim() !== "" ? CF.shell.goal.value : NaN);
      if (g >= 10 && g <= 100 && typeof S === "object" && S && S.settings) S.settings.goal = g / 20;
      if (XT.open && document.getElementById("xtOverlay")) xtPaint(false);
    }
  });
})();
