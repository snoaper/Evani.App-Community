/* Evani.commons 1.5.140: My items in the new view (the owner, 2026-11-24: "you've removed the capability for people to
   do their own versions of Evani Commons"; REPO-09: "they can still do their own versions with their own button").
   The old page's "+ Add your own item" (index.html #mineBtn, mine.js) sat in the header's tool row, beside Add column;
   the new view hides the old page, so the button and the list went with it. Here they are again, in the same place:
   - "+ Add your own item" in the header's tool row, after Add column. It opens a small panel: a name, an art style and
     your own reference picture (chosen, dropped or pasted). "Add to My items" is ONE call, evani.commons.mineAdd, the
     same store as before (Evani.App's commons-global folder): saved once for the PC, shown in every project.
   - "My items" in the header opens the list: each item with its style and the words "stays on this computer".
   Anyone can use it: it needs no trusted model and no sign-in. My items are never sent: Evani.App refuses to share
   them (commonsMineCore.ts shareBlock), and nothing here sends anything.
   Without the bridge (an older Evani.App) the buttons stay hidden. */
(function () {
  "use strict";
  const CF = window.CF, el = CF && CF.el;
  if (!CF) return;
  const C = () => (window.evani && window.evani.commons) || null;
  const on = () => { const c = C(); return !!(c && typeof c.mine === "function" && typeof c.mineAdd === "function"); };
  const MAX = 20 * 1024 * 1024;
  const M = { items: [], note: "", read: false, busy: false, picture: "", from: "", open: false, list: false };
  CF.mine = M;

  function styles() {
    const sel = CF.shell && CF.shell.style;
    const out = sel ? Array.from(sel.options || sel.querySelectorAll("option")).map(o => [o.value || o.getAttribute("value"), o.textContent]).filter(x => x[0]) : [];
    if (out.length) return out;
    // 1.5.175: the Styles page's list (evani-styles.js), its names in its order.
    try { if (typeof EVANI_STYLES !== "undefined") return EVANI_STYLES.styles.map(s => [s.key, s.name]); } catch (e) { /* the list is not loaded */ }
    return [["photoreal", "Cinematic Realism"]];
  }
  CF.mineRead = async function () {
    if (!on()) return M;
    try {
      const r = await window.evani.commons.mine();
      M.items = (r && Array.isArray(r.items)) ? r.items : [];
      M.note = (r && r.note) || "My items stay on this computer and aren't shared";
      M.broken = (r && r.broken) || "";
    } catch (e) { M.broken = "My items could not be read (" + String((e && e.message) || e).slice(0, 120) + ")"; }
    M.read = true;
    draw();
    return M;
  };

  let panel = null, listBox = null;
  function msg(t, bad) { const m = panel && panel.querySelector("[data-cf-mine-msg]"); if (m) { m.textContent = t || ""; m.classList.toggle("bad", !!bad); } }
  function canAdd() { const n = panel && panel.querySelector("[data-cf-mine-name]"); return !!(n && n.value.trim() && M.picture && !M.busy); }
  function paintAdd() { const b = panel && panel.querySelector("[data-cf-mine-add]"); if (b) b.disabled = !canAdd(); }
  function takeFile(f) {
    if (!f) return;
    if (!/^image\/(png|jpeg|webp)$/.test(f.type)) { msg("The picture must be a PNG, JPEG or WebP.", true); return; }
    if (f.size > MAX) { msg("A picture can be up to 20 MB.", true); return; }
    const rd = new FileReader();
    rd.onload = () => {
      M.picture = String(rd.result || ""); M.from = f.name || "your picture";
      const prev = panel.querySelector("[data-cf-mine-prev]");
      const img = el("img", { alt: "Reference picture", src: M.picture }); img.style.maxWidth = "100%"; img.style.maxHeight = "140px";
      prev.replaceChildren(img);
      msg(M.from); paintAdd();
    };
    rd.onerror = () => msg("That picture could not be read.", true);
    rd.readAsDataURL(f);
  }
  function openPanel(prefill) {
    if (!on()) return;
    M.open = true; M.picture = ""; M.from = "";
    const input = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp", hidden: true, "data-cf-mine-input": "" });
    const name = el("input", { "data-cf-mine-name": "", maxlength: "60", placeholder: "e.g. Garden gate", autocomplete: "off", "aria-label": "Name" });
    if (typeof prefill === "string" && prefill) name.value = prefill.slice(0, 60);
    const style = el("select", { "data-cf-mine-style": "", "aria-label": "Art style" }, ...styles().map(x => el("option", { value: x[0], text: x[1] })));
    if (Array.from(style.options || []).some(o => o.value === "photoreal")) style.value = "photoreal"; // the default stays Cinematic Realism (the page lists it last)
    const drop = el("div", { class: "cf-drop", tabindex: "0", "data-cf-mine-drop": "", "aria-label": "Reference picture: drop or paste a picture here" },
      el("div", { "data-cf-mine-prev": "" }, el("span", { class: "small", text: "No picture yet" })),
      el("span", { class: "small", text: "Drop or paste a picture here (PNG, JPEG or WebP, up to 20 MB), or " }),
      el("button", { type: "button", "data-cf-mine-file": "", text: "Choose a picture…" }), input);
    panel = el("section", { class: "cf-panel", "data-cf": "minepanel", role: "group", "aria-label": "Add your own item" },
      el("div", { class: "cf-panel-h" }, el("b", { text: "Add your own item" }), el("span", { class: "pill", text: "My items (unofficial)" })),
      el("p", { class: "small", text: "Your own version: a name, an art style and your own reference picture. It shows in every project, stays on this computer and is never sent." }),
      el("div", { class: "cf-fields" }, el("label", {}, "Name", name), el("label", {}, "Style", style)),
      drop,
      el("div", { class: "cf-panel-f" },
        el("button", { type: "button", class: "pri", "data-cf-mine-add": "", disabled: true, text: "Add to My items" }),
        el("button", { type: "button", "data-cf-mine-cancel": "", text: "Cancel" }),
        el("span", { class: "small", "data-cf-mine-msg": "", "aria-live": "polite" })));
    name.addEventListener("input", paintAdd);
    input.addEventListener("change", () => takeFile(input.files && input.files[0]));
    drop.addEventListener("dragover", e => e.preventDefault());
    drop.addEventListener("drop", e => { e.preventDefault(); takeFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]); });
    drop.addEventListener("paste", e => { const it = Array.from((e.clipboardData && e.clipboardData.items) || []).find(i => /^image\//.test(i.type)); if (it) takeFile(it.getAsFile()); });
    panel.addEventListener("click", e => {
      if (e.target.closest("[data-cf-mine-file]")) input.click();
      else if (e.target.closest("[data-cf-mine-cancel]")) closePanel();
      else if (e.target.closest("[data-cf-mine-add]")) add();
    });
    CF.shell.panels.replaceChildren(panel);
    name.focus();
  }
  function closePanel() { M.open = false; panel = null; if (CF.shell.panels.querySelector("[data-cf=\"minepanel\"]")) CF.shell.panels.replaceChildren(); }
  // 1.5.143: a scene's block that isn't in the library ("Add as your own item" in the scene window) opens this panel
  // with its name filled in; the owner still adds the picture and presses Add.
  CF.mineOpen = function (name) { openPanel(name); if (panel && panel.scrollIntoView) panel.scrollIntoView({ block: "nearest" }); };
  async function add() {
    if (!canAdd()) return;
    const name = panel.querySelector("[data-cf-mine-name]").value.trim(), style = panel.querySelector("[data-cf-mine-style]").value;
    // 1.5.200: the button itself says so on the click ("Adding…", disabled); canAdd() takes no second click meanwhile
    const btn = panel.querySelector("[data-cf-mine-add]");
    M.busy = true; paintAdd(); msg("Adding…");
    if (btn) { btn.textContent = "Adding…"; btn.setAttribute("aria-busy", "true"); }
    let a = null, err = "";
    try { a = await window.evani.commons.mineAdd({ name, style, picture: M.picture, from: M.from }); }
    catch (e) { err = String((e && e.message) || e).slice(0, 200); }
    M.busy = false;
    if (btn) { btn.textContent = "Add to My items"; btn.removeAttribute("aria-busy"); }
    if (!a || !a.item) { msg(err || "Evani.App refused that, without saying why", true); paintAdd(); return; }
    closePanel();
    CF.say("“" + a.item.name + "” is in My items: it stays on this computer and shows in every project.");
    await CF.mineRead();
    M.list = true; draw();
  }

  // 1.5.144 (Bible REPO-44: everything in Evani.commons shows its reference and its latest result): an item's own saved
  // reference (evani.commons.minePicture, read only), and its newest round's capture in the global store, if it had one.
  function picsOf(it) {
    const c = C(), st = it.style;
    return {
      size: "s", title: it.name + " · My items",
      reference: [{ mine: it.id, style: st }],
      latest: c && typeof c.assets === "function" ? [{ newestOf: { t: "Mine", n: it.name, style: st } }] : []
    };
  }
  /* 1.5.206: each row's actions (the owner, 9 Dec 2026, typed in Evani.Dev's chat with a picture of this list: "I would
     like to see a button here that allows you to delete, upload to evani.commons if not already there, and of course when
     nothign exists also create a draft").
     - Delete: one click opens a confirm in the row itself; "Delete it" is ONE call, evani.commons.mineRemove (a real
       click): the item leaves My items for the whole PC and its own pictures go to the Recycle Bin. Nothing else is
       touched, and nothing online.
     1.5.207 (docs/evani-commons.md 5.77; his card answer, 9 Dec 2026: "Yes, as a new job"; Bible REPO-22): an own item can
     become an Evani.commons item of its own, worked in the Workshop like any block Evani.app holds nothing of.
     - Create draft (nothing of it in any Workshop or on Evani.commons yet): ONE evani.commons.mineDraft (a click) locks its
       picture and its description (the ChatGPT prompt that made the picture, else the words he types in the row's box)
       under its own block id; then exactly Work on this: CF.addPicked(block), the draft card, its Confirm and Go.
     - No Upload: own items stay on this computer (his confirmed brief, 9 Dec 2026, "Keep own items local"); their rounds
       are kept here and never sent. Once its column or draft exists the row says "In the Workshop" as a link to it.
     CF.mineActions() is the one place that decides; the tests read it. */
  const hasRemove = () => { const c = C(); return !!(c && typeof c.mineRemove === "function"); };
  const hasDraft = () => { const c = C(); return !!(c && typeof c.mineDraft === "function") && typeof CF.addPicked === "function"; };
  const RUNNING = ["check_online", "build", "review", "fold", "pack", "send"];
  const PMIN = 40, PMAX = 1500;
  // The item's own block (Evani.App works it out: refs[style].block), for the style it was added with.
  CF.mineBlockOf = function (it, style) {
    const st = style || (it && it.style), ref = it && it.refs && it.refs[st];
    return ref && typeof ref.block === "string" ? ref.block : "";
  };
  const lockOf = (it, st) => (it && it.library && it.library[st]) || null;
  const needsWords = (it, st) => { const ref = it && it.refs && it.refs[st]; return !lockOf(it, st) && !(ref && typeof ref.prompt === "string" && ref.prompt.trim()); };
  // Where the item's block is: this project's column, another project's, its record (live or waiting) and an open draft.
  function whereOf(block, s0) {
    const s = s0 || CF.state || {};
    const cols = Array.isArray(s.tree_columns) ? s.tree_columns : (s.columns || []).map(c => Object.assign({ own: true }, c));
    const here = (s.columns || []).find(c => c.block === block) || null;
    const other = here ? null : (cols.find(c => c.block === block && c.own === false) || null);
    const rec = (s.blocks || {})[block] || null;
    const draft = typeof CF.draftFor === "function" ? CF.draftFor(block, s) : null;
    return { here, other, rec, draft };
  }
  // What a row offers. `s`: the board's state (CF.state when left out). 1.5.207 (the owner's confirmed brief, 9 Dec 2026):
  // own items stay on this computer: no Upload, no send. Every own row has Create draft; once its column or draft exists
  // the row says "In the Workshop" as a link to it, and Create draft takes him there instead of making a second one.
  CF.mineActions = function (it, s) {
    const own = !!(it && typeof it.id === "string" && (!it.key || String(it.key).indexOf("mine:") === 0));
    const st = it && it.style, block = own ? CF.mineBlockOf(it, st) : "";
    const out = { block, remove: { show: own && hasRemove(), words: "Delete" }, draft: { show: false }, status: "", go: null };
    if (!own || !block) { out.draft = { show: true, can: false, words: "Create draft", why: "Create draft needs a newer Evani.App." }; return out; }
    const w = whereOf(block, s);
    const no = c => (typeof CF.columnNo === "function" ? CF.columnNo(c.column) : c.column);
    if (w.other) {
      const p = String(w.other.project_name || w.other.project || "another project");
      out.status = "Worked on in " + p + "’s Workshop (its column " + no(w.other) + ")";
      out.draft = { show: true, can: false, words: "Create draft", why: "It is worked on in " + p + "’s Evani.commons tab." };
      return out;
    }
    if (w.here) {
      const c = w.here, busy = !c.stop && !c.blocked && RUNNING.indexOf(c.step) >= 0;
      out.status = "In the Workshop: column " + no(c) + (busy ? ", at work" : "");
      out.go = { column: c.column };
    } else if (w.draft) {
      out.status = "In the Workshop: its draft column, waiting for its models";
      out.go = { draft: w.draft.draft };
    }
    out.draft = hasDraft()
      ? { show: true, can: !CF.unread, open: !!out.go, words: "Create draft", needsWords: !out.go && needsWords(it, st), why: CF.unread || "" }
      : { show: true, can: false, words: "Create draft", why: "Create draft needs a newer Evani.App." };
    return out;
  };
  // "In the Workshop": its column's card, or its draft card.
  CF.mineGo = function (go) {
    if (!go) return;
    if (go.column && typeof CF.focusColumn === "function") CF.focusColumn(CF.columnNo(go.column));
    else if (go.draft && typeof CF.showDraft === "function") CF.showDraft(go.draft);
  };
  const CONFIRM = { id: "", busy: false, msg: "", bad: false };
  const WORDS = { id: "", text: "", busy: false, msg: "", bad: false }; // Create draft's description box
  function rowActions(it) {
    const a = CF.mineActions(it);
    const status = a.status
      ? (a.go ? el("button", { type: "button", class: "cf-mi-st cf-mi-go small", "data-cf-mine-go": it.id, title: a.status + " (shows it)", text: a.status }) : el("div", { class: "cf-mi-st small", "data-cf-mine-status": it.id, title: a.status, text: a.status }))
      : null;
    const why = !a.draft.can && a.draft.why ? el("div", { class: "cf-mi-why small", "data-cf-mine-why": "draft", title: a.draft.why, text: a.draft.why }) : null;
    const del = a.remove.show && CONFIRM.id !== it.id
      ? el("button", { type: "button", class: "quiet", "data-cf-mine-del": it.id, title: "Deletes “" + it.name + "” from My items on this computer, after you confirm. Its pictures go to the Recycle Bin. Nothing on Evani.commons changes.", text: "Delete" })
      : null;
    const draft = a.draft.show && WORDS.id !== it.id
      ? el("button", { type: "button", class: "pri", "data-cf-mine-draft": it.id, disabled: a.draft.can ? null : true,
        title: !a.draft.can ? String(a.draft.why || "") : a.draft.open ? "Takes you to it in the Workshop." : "Opens a draft column for “" + it.name + "” in this Workshop, with its picture, style and name. Pick its models there, then Confirm and Go. It stays on this computer: nothing is sent.",
        text: "Create draft" })
      : null;
    return { status, why, del, draft };
  }
  function confirmBox(it) {
    if (CONFIRM.id !== it.id) return null;
    return el("div", { class: "cf-mi-c", role: "group", "aria-label": "Delete " + it.name + "?", "data-cf-mine-confirm": it.id },
      el("div", { class: "small" }, el("b", { text: "Delete “" + it.name + "”?" }),
        " It leaves My items in every project, and its reference pictures go to the Recycle Bin (you can get them back from there). Copies already put in a project stay there. Nothing on Evani.commons changes."),
      el("div", { class: "cf-mi-cb" },
        el("button", { type: "button", class: "danger", "data-cf-mine-yes": it.id, disabled: CONFIRM.busy ? true : null, "aria-busy": CONFIRM.busy ? "true" : null, text: CONFIRM.busy ? "Deleting…" : "Delete it" }),
        el("button", { type: "button", "data-cf-mine-no": it.id, disabled: CONFIRM.busy ? true : null, text: "Keep it" }),
        CONFIRM.msg ? el("span", { class: "small" + (CONFIRM.bad ? " bad" : ""), "aria-live": "polite", text: CONFIRM.msg }) : null));
  }
  // Create draft's box, for an item whose picture came with no words (an upload): his description becomes its locked
  // reference prompt (40 to 1,500 characters, the package's rule). Nothing is sent from it.
  const countWords = n => n + " of " + PMIN + "–" + PMAX.toLocaleString("en-GB") + " characters";
  function wordsBox(it) {
    if (WORDS.id !== it.id) return null;
    const n = WORDS.text.trim().length, ok = n >= PMIN && n <= PMAX && !WORDS.busy;
    const ta = el("textarea", { "data-cf-mine-words": it.id, rows: "3", maxlength: String(PMAX), placeholder: "e.g. A weathered oak garden gate with iron hinges, seen straight on in soft daylight", "aria-label": "Describe " + it.name });
    ta.value = WORDS.text;
    return el("div", { class: "cf-mi-c", role: "group", "aria-label": "Describe " + it.name, "data-cf-mine-wordsbox": it.id },
      el("div", { class: "small" }, el("b", { text: "Describe “" + it.name + "”" }),
        " in a sentence or two. Your words and its picture become its locked reference: every round is scored against them, and they can’t be changed afterwards."),
      ta,
      el("div", { class: "cf-mi-cb" },
        el("button", { type: "button", class: "pri", "data-cf-mine-words-go": it.id, disabled: ok ? null : true, "aria-busy": WORDS.busy ? "true" : null, text: WORDS.busy ? "Creating…" : "Create draft" }),
        el("button", { type: "button", "data-cf-mine-words-no": it.id, disabled: WORDS.busy ? true : null, text: "Cancel" }),
        el("span", { class: "small" + (WORDS.bad ? " bad" : ""), "aria-live": "polite", "data-cf-mine-words-n": "", text: WORDS.msg || countWords(n) })));
  }
  function rowOf(it) {
    const a = rowActions(it);
    const btns = [a.draft, a.del].filter(Boolean);
    return el("li", { class: "cf-mi", "data-cf-mine-item": it.id },
      CF.pics ? CF.pics(null, picsOf(it)) : null,
      el("div", { class: "cf-mi-t" },
        el("div", { class: "cf-mi-n" }, el("b", { text: it.name }), el("span", { class: "small", text: " · " + (Object.keys(it.refs || {}).join(", ") || it.style) + " · stays on this computer" })),
        a.status, a.why),
      btns.length ? el("div", { class: "cf-mi-a" }, ...btns) : null,
      confirmBox(it), wordsBox(it));
  }
  // A row changed: the list is drawn again (pics.js keeps every picture it read, so nothing flashes or is read twice).
  function paintRow() { if (listBox && M.list) draw(); }
  // Create draft: the lock (ONE mineDraft, a click), then Work on this's own draft (CF.addPicked). Also the Tree's Work on
  // this on an own item (view/tree.js).
  CF.mineCreateDraft = async function (it, prompt) {
    if (!it || !hasDraft()) return { ok: false, words: "Create draft needs a newer Evani.App." };
    if (CF.unread) { if (typeof CF.rest === "function") CF.rest(CF.unread); return { ok: false, words: CF.unread }; }
    const st = it.style, a0 = CF.mineActions(it);
    if (a0.go) { CF.mineGo(a0.go); return { ok: true, already: true }; } // its column or draft is there: shown, nothing more is made
    if (typeof prompt !== "string" && needsWords(it, st)) {
      Object.assign(WORDS, { id: it.id, text: "", busy: false, msg: "", bad: false });
      M.list = true; draw();
      const t = listBox && listBox.querySelector("[data-cf-mine-words]");
      if (t) { t.focus(); if (t.scrollIntoView) t.scrollIntoView({ block: "nearest" }); }
      return { ok: false, asked: true };
    }
    WORDS.busy = WORDS.id === it.id; paintRow();
    let r = null, err = "";
    try { r = await window.evani.commons.mineDraft(Object.assign({ id: it.id, style: st }, typeof prompt === "string" ? { prompt } : {})); }
    catch (e) { err = String((e && e.message) || e).slice(0, 240); }
    WORDS.busy = false;
    if (!r || !r.block) {
      const said = err || "Evani.App refused that, without saying why. Nothing was changed.";
      if (WORDS.id === it.id) { WORDS.msg = said; WORDS.bad = true; paintRow(); } else CF.say(said);
      return { ok: false, words: said };
    }
    Object.assign(WORDS, { id: "", text: "", msg: "", bad: false });
    const i = M.items.findIndex(x => x.id === it.id);
    if (i >= 0 && r.item) M.items[i] = r.item;
    draw();
    const a = await CF.addPicked(r.block);
    if (a && a.ok === true && !a.already && r.words) CF.say(r.words);
    CF.mineRead();
    return a;
  };
  async function removeIt(id) {
    const it = M.items.find(x => x.id === id);
    if (!it || CONFIRM.busy || !hasRemove()) return;
    CONFIRM.busy = true; CONFIRM.msg = ""; CONFIRM.bad = false; paintRow(id); // the button says so on the click
    let r = null, err = "";
    try { r = await window.evani.commons.mineRemove({ id }); } catch (e) { err = String((e && e.message) || e).slice(0, 220); }
    CONFIRM.busy = false;
    if (!r || !r.removed) { CONFIRM.msg = err || "Evani.App refused that, without saying why. Nothing was removed."; CONFIRM.bad = true; paintRow(id); return; }
    CONFIRM.id = "";
    M.items = M.items.filter(x => x.id !== id);
    CF.say(r.words || ("“" + it.name + "” was removed from My items."));
    draw();
    CF.mineRead();
  }
  // An own item's block is named by the item (the library's names hold none of these).
  const blockName0 = CF.block;
  if (typeof blockName0 === "function") CF.block = function (key) {
    const b = blockName0.apply(this, arguments);
    if (b && /^own-/.test(b.asset)) { const it = M.items.find(x => Object.values(x.refs || {}).some(r => r && r.block === b.key)); if (it) b.name = it.name; }
    return b;
  };
  function draw() {
    const sh = CF.shell;
    if (!sh || !sh.mineBtn) return;
    sh.mineBtn.hidden = !on(); sh.mineListBtn.hidden = !on();
    sh.mineListBtn.textContent = "My items" + (M.items.length ? " (" + M.items.length + ")" : "");
    if (!listBox) return;
    listBox.hidden = !M.list;
    if (!M.list) return;
    const rows = M.items.map(rowOf);
    listBox.replaceChildren(
      el("div", { class: "cf-panel-h" }, el("b", { text: "My items" }), el("span", { class: "pill", text: "unofficial" }), el("span", { class: "sp" }),
        el("button", { type: "button", class: "quiet", "data-cf-mine-hide": "", text: "Close" })),
      el("p", { class: "small", text: M.broken || M.note }),
      rows.length ? el("ul", { class: "cf-list" }, ...rows) : el("p", { class: "small", text: "No items of your own yet. “+ Add your own item” makes one." }));
  }

  CF.parts.push({
    mount(sh) {
      if (!sh.panels) { sh.panels = el("div", { class: "cf-panels", "data-cf": "panels" }); sh.note.after(sh.panels); }
      sh.mineBtn = el("button", { type: "button", "data-cf-mine": "add", hidden: true, title: "An item of your own: a name, an art style and your own reference picture. My items show in every project, stay on this computer and aren't shared.", text: "+ Add your own item" });
      sh.mineListBtn = el("button", { type: "button", "data-cf-mine": "list", hidden: true, title: "Your own items (unofficial): on this computer only", text: "My items" });
      const add = sh.tools.querySelector('[data-cf-cmd="draft.add"],[data-cf-cmd="column.add"]');
      if (add) add.after(sh.mineBtn, sh.mineListBtn); else sh.tools.append(sh.mineBtn, sh.mineListBtn);
      listBox = el("section", { class: "cf-panel", "data-cf": "minelist", hidden: true, "aria-label": "My items" });
      sh.panels.after(listBox);
      sh.mineBtn.addEventListener("click", () => (M.open ? closePanel() : openPanel()));
      sh.mineListBtn.addEventListener("click", () => { M.list = !M.list; if (M.list && !M.read) CF.mineRead(); draw(); });
      listBox.addEventListener("click", e => {
        if (e.target.closest("[data-cf-mine-hide]")) { M.list = false; CONFIRM.id = ""; draw(); return; }
        const del = e.target.closest("[data-cf-mine-del]"), yes = e.target.closest("[data-cf-mine-yes]"), no = e.target.closest("[data-cf-mine-no]");
        if (del && !CONFIRM.busy) { Object.assign(CONFIRM, { id: del.getAttribute("data-cf-mine-del"), msg: "", bad: false }); paintRow(); const b = listBox.querySelector("[data-cf-mine-no]"); if (b) b.focus(); }
        else if (yes) return removeIt(yes.getAttribute("data-cf-mine-yes"));
        else if (no && !CONFIRM.busy) { Object.assign(CONFIRM, { id: "", msg: "", bad: false }); paintRow(); }
        // 1.5.207: "In the Workshop", Create draft, and its description box's Create draft and Cancel.
        const goB = e.target.closest("[data-cf-mine-go]");
        if (goB) { const it = M.items.find(x => x.id === goB.getAttribute("data-cf-mine-go")); if (it) CF.mineGo(CF.mineActions(it).go); return; }
        const dr = e.target.closest("[data-cf-mine-draft]"), wgo = e.target.closest("[data-cf-mine-words-go]"), wno = e.target.closest("[data-cf-mine-words-no]");
        if (dr && !dr.disabled && !WORDS.busy) {
          const it = M.items.find(x => x.id === dr.getAttribute("data-cf-mine-draft"));
          if (it) { const go = () => CF.mineCreateDraft(it); return typeof CF.press === "function" ? CF.press(dr, null, go) : go(); }
        } else if (wgo && !wgo.disabled && !WORDS.busy) {
          const it = M.items.find(x => x.id === wgo.getAttribute("data-cf-mine-words-go"));
          if (it) return CF.mineCreateDraft(it, WORDS.text.replace(/\s+/g, " ").trim());
        } else if (wno && !WORDS.busy) { Object.assign(WORDS, { id: "", text: "", msg: "", bad: false }); paintRow(); }
      });
      listBox.addEventListener("input", e => {
        const t = e.target.closest && e.target.closest("[data-cf-mine-words]");
        if (!t) return;
        WORDS.text = t.value; WORDS.msg = ""; WORDS.bad = false;
        const n = WORDS.text.trim().length, go = listBox.querySelector("[data-cf-mine-words-go]"), said = listBox.querySelector("[data-cf-mine-words-n]");
        if (go) go.disabled = !(n >= PMIN && n <= PMAX) || WORDS.busy;
        if (said) { said.textContent = countWords(n); said.classList.remove("bad"); }
      });
      listBox.addEventListener("keydown", e => {
        if (e.key !== "Escape") return;
        if (CONFIRM.id && !CONFIRM.busy) { CONFIRM.id = ""; paintRow(); }
        else if (WORDS.id && !WORDS.busy) { Object.assign(WORDS, { id: "", text: "", msg: "", bad: false }); paintRow(); }
      });
      draw();
      CF.mineRead();
    },
    // 1.5.207: the board's state changed (a column, a draft, a send): the rows' buttons follow it, unless he is typing in
    // the description box.
    paint() { if (!(WORDS.id && listBox && listBox.contains(document.activeElement))) draw(); }
  });
})();
