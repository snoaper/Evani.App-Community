/* Evani.commons 1.5.143: Build your own scene (the owner, 2026-11-24, typed in Evani.Dev's chat and relayed: "I don't
   think the scenes work it not build on scene actually i think its build your own scene and then when you click it you
   can describe your scene to AI and then it builds it and then you can adapt it with AI in the window and that a
   Community scene").
   - One "Build your own scene" button in the header's views, between Workshop and Tree. It opens the scene window: a 3D
     view and a chat beside it.
   - The owner describes the scene; Evani.App saves it at once as his community scene and starts its AI helper (the
     project's own Claude helper type), which composes it from Evani.commons blocks. Each follow-up changes the SAME
     scene. After each answer Evani.App builds the 3D view (Evani.Dev's `scene compose`) and the window shows it (a page
     Evani.App serves itself; the tab may frame only that).
   - Blocks the scene still needs are listed as the engine says, leaves first, with a button the owner presses: "Build in
     the Tree" (the Tree's own run, his click, Hold all respected) or "Add as your own item" (My items). Nothing here
     starts anything by itself, and nothing missing is ever drawn as a stand-in.
   - Community scenes (his, one list for the PC, still there after a reload) open in the window; Rename renames one.
     Upload shows plainly that uploading scenes for approval comes next (nothing is ever sent from here).
   - The Evani scenes are read-only examples, listed, never changed.
   1.5.146 (docs/evani-commons.md 5.25):
   - Pictures in the chat (the owner, relayed: "I should be able to upload images to this box to describe my scene"):
     attach, paste or drop up to 4 PNG, JPEG or WebP pictures with a message; they go to the AI helper with his words,
     show in the chat and are kept on this PC (never sent). The first is the scene's Reference picture.
   - Every scene shows its picture pair (Bible REPO-44): his Reference picture and the Latest result (a picture Evani.App
     takes of each build).
   - Every art style (the owner, relayed: "why can i only select Photoreal in the build your own scene I should also be
     able to add custom"): the list is read each time it is drawn (the engine's styles when it answers, else the tab's own
     list), and "Add custom…" makes a style of his own: a name, its look in words and pictures.
   - Each placed block has Remove (Evani.Dev's `scene edit` in place; the view is composed again).
   1.5.150 (docs/evani-commons.md 5.28; the owner, relayed: "I need to be ever select the model"):
   - A Model list and an Effort list beside Style, for the scene's AI helper: the same choices as a column's model list
     (the helper types and OpenAI models switched on in Settings; evani.commons.sceneModels), today's Opus at high as the
     default. Each scene keeps its own pick (sceneModel on a change; sent with each message); the next message uses it.
     A pick that can't run right now is said under the lists, and in the chat when sent: never swapped for another model.
   Every change is ONE call to Evani.App (evani.commons.sceneChat / sceneRename / sceneShow / sceneEdit / styleAdd / sceneModel);
   this file keeps nothing but the last reading. Without the bridge the button stays hidden. */
(function () {
  "use strict";
  const CF = window.CF, el = CF && CF.el;
  if (!CF) return;
  const C = () => (window.evani && window.evani.commons) || null;
  const on = () => { const c = C(); return !!(c && typeof c.scenes === "function" && typeof c.sceneChat === "function" && typeof c.sceneOpen === "function"); };
  const has = fn => { const c = C(); return !!(c && typeof c[fn] === "function"); };
  const UPLOAD_LATER = "Uploading scenes for approval comes next";
  const UPLOAD_WHY = "Your scene stays on this computer for now. Sending a community scene to Evani.app, where it waits for approval, is the next step; nothing is ever sent by itself.";
  const TIMES = ["dawn", "morning", "noon", "afternoon", "dusk", "night"];
  const PIC_TYPES = /^image\/(png|jpeg|webp)$/, PIC_MAX = 5 * 1024 * 1024, PICS_PER_MESSAGE = 4, STYLE_PICS = 8, CUSTOM = "__custom";
  const SC = { scenes: [], note: "", groups: { evani: "Evani scenes", community: "Community scenes" }, broken: "", read: false, busy: false, open: "", cur: null, renaming: false, style: "photoreal",
    pics: [], engineStyles: null, custom: [], stylesRead: false, addingStyle: false, stylePics: [], styleBusy: false,
    models: null, modelsFor: null, pick: "" };
  CF.scenesState = SC;
  const slug = s => String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const KEY = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
  const SHA = /^[0-9a-f]{64}$/;

  // The Tree's blocks (blockdata.js): names, and an Evani scene's direct parts as block keys.
  const B = () => window.ASBLOCKS || { nodes: {}, needs: {}, roles: {} };
  function nameOf(key) {
    const n = B().nodes[key];
    if (n && n.name) return n.name;
    for (const id of Object.keys(B().nodes)) if (keyOfNeed(id) === key && B().nodes[id].name) return B().nodes[id].name;
    return String(key || "").replace(/^mine:/, "").split("-").filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  }
  function keyOfNeed(need) {
    const b = String(need || "");
    if (/^planned:/.test(b)) return "mix-" + slug(b.slice(8));
    if (/^material:/.test(b)) { const n = B().nodes[b]; return n && n.name ? "material-" + slug(n.name) : ""; }
    return b;
  }
  const partsOf = key => Array.from(new Set((B().needs[key] || []).map(x => keyOfNeed(x && x.block)).filter(k => k && k !== key && KEY.test(k))));
  function evaniScenes() {
    const roles = B().roles || {}, out = [];
    for (const key of Object.keys(roles)) if (roles[key] === "scene" && KEY.test(key)) out.push({ key, name: nameOf(key), blocks: partsOf(key) });
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  // ---- Art styles: read each time they are drawn (1.5.146; the window used to copy the header's list once, before it
  // was filled, and so offered Photoreal alone). 1.5.175 (the owner, 2026-11-28: "the master list is
  // [the Styles page] make sure all locations match"): the Styles page's own list first, its names in its order
  // (EVANI_STYLES, evani-styles.js), under the keys the engine and the blocks use; then any style the engine or the header
  // offers that the list doesn't know (never a second name for one it knows); then the owner's own styles. ----
  function catalogueStyles() {
    const out = new Map(), known = id => typeof evaniStyleOf === "function" && !!evaniStyleOf(id);
    try { if (typeof EVANI_STYLES !== "undefined") for (const s of EVANI_STYLES.styles) out.set(s.key, s.name); } catch (e) { /* the list is not loaded */ }
    if (!out.size) out.set("photoreal", "Cinematic Realism");
    if (SC.engineStyles && SC.engineStyles.length) for (const s of SC.engineStyles) if (!out.has(s.id) && !known(s.id)) out.set(s.id, s.name);
    const sel = CF.shell && CF.shell.style;
    if (sel) for (const o of Array.from(sel.options || sel.querySelectorAll("option"))) { const v = o.value || o.getAttribute("value"); if (v && !out.has(v) && !known(v)) out.set(v, o.textContent); }
    return Array.from(out);
  }
  const styles = () => catalogueStyles().concat(SC.custom.map(c => [c.id, c.name + " (your style)"]));
  const styleName = id => {
    const c = SC.custom.find(x => x.id === id);
    if (c) return c.name;
    const master = typeof evaniStyleOf === "function" ? evaniStyleOf(id) : null;
    if (master) return master.name;
    return (styles().find(x => x[0] === id) || [id, String(id || "").replace(/^custom-/, "").replace(/(^|-)([a-z])/g, (m, a, ch) => (a ? " " : "") + ch.toUpperCase())])[1];
  };
  async function readStyles() {
    if (!has("sceneStyles")) return;
    try {
      const r = await C().sceneStyles();
      SC.engineStyles = r && Array.isArray(r.styles) ? r.styles.filter(s => s && typeof s.id === "string") : null;
      SC.custom = r && Array.isArray(r.custom) ? r.custom.filter(s => s && typeof s.id === "string") : [];
    } catch (e) { /* the tab's own list stands */ }
    SC.stylesRead = true;
    draw();
  }
  // ---- The AI helper's model and effort (1.5.150): the column lists' choices, today's default, the scene's own pick ----
  async function readModels() {
    if (!has("sceneModels")) return;
    const id = SC.open || "";
    try {
      const r = await C().sceneModels(id ? { id } : {});
      if ((SC.open || "") !== id) return;
      SC.models = r && Array.isArray(r.choices) ? r : null;
      SC.modelsFor = id;
    } catch (e) { SC.models = null; }
    draw();
  }
  const choices = () => (SC.models && SC.models.choices) || [];
  // What the lists stand on: the open scene's pick, else what he picked for a new one, else today's default.
  function pickNow() {
    const s = SC.cur && SC.cur.scene, list = choices();
    const want = s ? ((s.ai && s.ai.pick) || (SC.models && SC.models.default) || "") : (SC.pick || (SC.models && SC.models.default) || "");
    return list.some(c => c.pick === want) || (s && s.ai) ? want : ((list[0] && list[0].pick) || "");
  }
  const modelsOf = () => Array.from(new Set(choices().map(c => c.model)));
  // His change of either list: the choice for that model and effort (the same effort when the new model has it).
  async function setPick(model, effort) {
    const list = choices().filter(c => c.model === model);
    const c = list.find(x => x.effort === effort) || list.find(x => x.effort === "high") || list[0];
    if (!c) return;
    const s = SC.cur && SC.cur.scene;
    if (!s) { SC.pick = c.pick; paintModels(); return; }
    const a = await call("sceneModel", { id: s.id, ai: c.pick });
    if (a && a.scene) { SC.cur = Object.assign({}, SC.cur, { scene: a.scene }); say(""); }
    await readModels();
  }

  // 1.5.144 (Bible REPO-44): a block's pictures are kept per art style ("<asset>@<style>"): the scene's own style, else
  // the header's. Small pairs here (a list row, a block chip).
  const styleNow = () => (CF.shell && CF.shell.style && CF.shell.style.value) || "photoreal";
  const pics = (key, own, style) => (typeof CF.pics === "function" ? CF.pics(key && key.indexOf("@") < 0 ? key + "@" + (style || styleNow()) : key, Object.assign({ size: "s" }, own || {})) : null);
  // A picture of the scenes' own store (his pictures, each build's latest result), as the pair reads it.
  const sceneSrc = sha => (SHA.test(String(sha || "")) && has("scenePicture") ? { key: "sp:" + sha, get: () => C().scenePicture({ sha256: sha }).then(a => (a && a.dataUrl) || null, () => null) } : null);
  const pairOf = (s, size) => pics(null, { size: size || "s", title: s.name, reference: sceneSrc(s.reference), latest: sceneSrc(s.build && s.build.shot),
    none: "No reference yet: add a picture in the chat", noneLatest: (s.build && s.build.shot_words) || "No result yet" });
  // Small chat pictures: read once each, kept as addresses.
  const PICS = new Map();
  function picUrl(sha) {
    if (PICS.has(sha)) return PICS.get(sha);
    const p = has("scenePicture") ? C().scenePicture({ sha256: sha }).then(a => (a && a.dataUrl) || null, () => null) : Promise.resolve(null);
    PICS.set(sha, p);
    return p;
  }
  function thumb(sha, alt) {
    const im = el("img", { alt: alt || "Your picture", decoding: "async", "data-cf-sw-pic": sha });
    picUrl(sha).then(u => { if (u) { im.setAttribute("src", u); im.setAttribute("data-full", u); } else im.replaceWith(el("span", { class: "small", text: "(picture not on this computer)" })); });
    return im;
  }

  // ---- Reads ----
  CF.scenesRead = async function () {
    if (!on()) return SC;
    try {
      const r = await window.evani.commons.scenes();
      SC.scenes = (r && Array.isArray(r.scenes)) ? r.scenes : [];
      SC.note = (r && r.note) || "";
      if (r && r.groups) SC.groups = r.groups;
      SC.broken = (r && r.broken) || "";
    } catch (e) { SC.broken = "Your scenes could not be read (" + String((e && e.message) || e).slice(0, 120) + ")"; }
    SC.read = true;
    draw();
    return SC;
  };
  // The open scene and its 3D view's address.
  async function readOpen() {
    const id = SC.open;
    if (!id) { SC.cur = null; draw(); return; }
    try {
      const r = await window.evani.commons.sceneOpen({ id });
      if (SC.open === id) SC.cur = r && r.scene ? r : null;
    } catch (e) { say(String((e && e.message) || e).slice(0, 200), true); }
    draw();
  }
  CF.sceneOpenRead = readOpen;
  function say(t, bad) { const m = CF.shell && CF.shell.scenesMsg; if (m) { m.textContent = t || ""; m.classList.toggle("bad", !!bad); m.hidden = !t; } }
  async function call(fn, args) {
    const c = window.evani.commons;
    if (typeof c[fn] !== "function") { say("This Evani.App can't do that yet: Restart & update brings it", true); return null; }
    try { return await c[fn](args); }
    catch (e) { say(String((e && e.message) || e).slice(0, 240) || "Evani.App refused that, without saying why", true); return null; }
  }

  // ---- Pictures the owner gives (chosen, pasted or dropped): read here as data: addresses, sent with his click ----
  function takeFiles(list, into, max, done) {
    const files = Array.from(list || []).filter(f => f && typeof f === "object");
    if (!files.length) return;
    if (typeof FileReader !== "function") { say("This window can't read pictures", true); return; }
    for (const f of files) {
      if (into.length >= max) { say("Up to " + max + " pictures at a time.", true); break; }
      if (!PIC_TYPES.test(f.type || "")) { say("A picture must be a PNG, JPEG or WebP.", true); continue; }
      if (f.size > PIC_MAX) { say("A picture can be up to 5 MB: pick a smaller one, or a smaller copy of it.", true); continue; }
      const slot = { name: String(f.name || "picture").slice(0, 120), dataUrl: "" };
      into.push(slot);
      const rd = new FileReader();
      rd.onload = () => { slot.dataUrl = String(rd.result || ""); done(); };
      rd.onerror = () => { into.splice(into.indexOf(slot), 1); say("That picture could not be read.", true); done(); };
      rd.readAsDataURL(f);
    }
    done();
  }
  const pastedFiles = e => Array.from((e.clipboardData && e.clipboardData.items) || []).filter(i => PIC_TYPES.test(i.type || "")).map(i => i.getAsFile()).filter(Boolean);
  // The pictures picked but not sent yet, each with × (a click handled below, by its list and place).
  function picRow(list, which) {
    return list.map((p, i) => el("span", { class: "cf-sw-pend", "data-cf-sw-pend": which + ":" + i },
      p.dataUrl ? el("img", { alt: p.name, src: p.dataUrl }) : el("span", { class: "small", text: "reading…" }),
      el("button", { type: "button", class: "quiet", "data-cf-sw-unpend": which + ":" + i, title: "Take this picture out", "aria-label": "Remove " + p.name, text: "×" })));
  }

  // ---- The owner's clicks ----
  async function send() {
    const box = parts && parts.text;
    const text = box ? box.value.trim() : "";
    const ready = SC.pics.filter(p => p.dataUrl);
    if (SC.busy) return;
    if (SC.pics.length !== ready.length) { say("A picture is still being read: send again in a moment.", true); return; }
    if (!text && !ready.length) { say("Describe the scene first", true); return; }
    SC.busy = true; say(""); paintForm();
    const args = SC.open ? { id: SC.open, text } : { text, style: chosenStyle() };
    const ai = pickNow();
    if (ai && choices().some(c => c.pick === ai)) args.ai = ai;
    if (ready.length) args.pictures = ready.map(p => ({ dataUrl: p.dataUrl, name: p.name }));
    const a = await call("sceneChat", args);
    SC.busy = false;
    if (a && a.scene) {
      box.value = ""; SC.pics = [];
      const fresh = SC.open !== a.scene.id;
      SC.open = a.scene.id; SC.cur = { scene: a.scene, view: SC.cur && SC.cur.scene && SC.cur.scene.id === a.scene.id ? SC.cur.view : null, building: false };
      if (fresh) SC.pick = "";
      await CF.scenesRead();
      await readOpen();
      readModels();
    } else paintForm();
  }
  function chosenStyle() { const v = parts && parts.style.value; return v && v !== CUSTOM ? v : SC.style; }
  async function rename() {
    const v = parts.renameInput.value.trim();
    if (!v || !SC.open) return;
    const a = await call("sceneRename", { id: SC.open, name: v });
    if (!a || !a.scene) return;
    SC.renaming = false; say("");
    await CF.scenesRead(); await readOpen();
  }
  async function buildAgain() {
    if (!SC.open) return;
    const a = await call("sceneShow", { id: SC.open });
    if (a) await readOpen();
  }
  // The time of day (Evani.Dev's light op: dawn … night; absent is noon). An engine without it refuses, in its words.
  async function setTime(time) {
    if (!SC.open || TIMES.indexOf(time) < 0) return;
    const a = await call("sceneEdit", { id: SC.open, op: { op: "light", time } });
    if (a && a.scene) { say(""); await readOpen(); }
  }
  async function removePart(ref) {
    if (!SC.open || !ref) return;
    const a = await call("sceneEdit", { id: SC.open, op: { op: "remove", ref } });
    if (a && a.scene) { say(""); await CF.scenesRead(); await readOpen(); }
  }
  // A block the scene still needs: the Tree's own run (his click; Hold all is respected there), or one of My items.
  async function startMissing(m) {
    const st = (SC.cur && SC.cur.scene && SC.cur.scene.style) || "photoreal";
    if (m.state === "unknown") {
      if (typeof CF.mineOpen === "function") { CF.mineOpen(m.name); say("“" + m.name + "” isn't in the library: add it as your own item (a name, a style and your own picture)."); }
      else say("“" + m.name + "” isn't in the library yet: “+ Add your own item” adds it.", false);
      return;
    }
    // Leaves first (the engine's order): the first block of its tree that still has no version.
    const first = (m.order && m.order.length ? m.order[0] : m.block);
    const a = await call("cmd", { type: "tree", block: first + "@" + st });
    if (a) say((a.words || (a.ok ? "Started in the Tree" : "The Tree refused that, without saying why")), a.ok !== true);
  }
  async function addStyle() {
    const name = parts.styleName.value.trim(), look = parts.styleLook.value.trim();
    if (!name) { say("Give your style a name.", true); return; }
    if (SC.stylePics.some(p => !p.dataUrl)) { say("A picture is still being read: try again in a moment.", true); return; }
    SC.styleBusy = true; paintStyleForm();
    const a = await call("styleAdd", { name, look, pictures: SC.stylePics.map(p => ({ dataUrl: p.dataUrl, name: p.name })) });
    SC.styleBusy = false;
    if (a && a.style) {
      SC.custom = SC.custom.filter(x => x.id !== a.style.id).concat([a.style]);
      SC.style = a.style.id; SC.addingStyle = false; SC.stylePics = [];
      parts.styleName.value = ""; parts.styleLook.value = "";
      say("Your style “" + a.style.name + "” is saved on this computer. Blocks not built in it yet are listed as missing, never swapped for another style's.");
      readStyles();
    }
    draw();
  }
  function newScene() { SC.open = ""; SC.cur = null; SC.renaming = false; SC.pics = []; SC.pick = ""; say(""); draw(); readModels(); if (parts) parts.text.focus(); }
  function openScene(id) { SC.open = id; SC.renaming = false; SC.pics = []; say(""); SC.cur = null; draw(); readOpen(); readModels(); }

  // ---- The scene window: built once, filled on each draw (so what is typed, and the 3D view, are never lost) ----
  let parts = null;
  function makeWindow() {
    const title = el("b", { "data-cf-sw-name": "" });
    const renameBtn = el("button", { type: "button", class: "quiet", "data-cf-sw-rename": "", text: "Rename" });
    const renameInput = el("input", { "data-cf-sw-rename-input": "", maxlength: "60", "aria-label": "Scene name", autocomplete: "off" });
    const renameRow = el("div", { class: "cf-fields", "data-cf-sw-renamerow": "", hidden: true }, el("label", {}, "Name", renameInput),
      el("button", { type: "button", class: "pri", "data-cf-sw-rename-save": "", text: "Save name" }), el("button", { type: "button", "data-cf-sw-rename-cancel": "", text: "Cancel" }));
    const upload = el("button", { type: "button", "data-cf-sw-upload": "", disabled: true, title: UPLOAD_WHY, text: "Upload for approval" });
    const fresh = el("button", { type: "button", "data-cf-sw-new": "", text: "New scene" });
    const pair = el("div", { class: "cf-sw-pair", "data-cf-sw-pair": "" });
    const view = el("div", { class: "cf-sw-view", "data-cf-sw-view": "" });
    const empty = el("div", { class: "cf-sw-empty", "data-cf-sw-empty": "" });
    view.append(empty);
    const state = el("div", { class: "cf-sw-state", "data-cf-sw-state": "", "aria-live": "polite" });
    const time = el("select", { "data-cf-sw-time": "", "aria-label": "Time of day", title: "The light in your scene" }, ...TIMES.map(t => el("option", { value: t, text: t.charAt(0).toUpperCase() + t.slice(1) })));
    const timeLab = el("label", { class: "cf-sw-stylelab cf-sw-timelab" }, "Time", time);
    time.addEventListener("change", () => setTime(time.value));
    const problems = el("ul", { class: "cf-sw-probs", "data-cf-sw-problems": "", hidden: true });
    // 1.5.178: what a failed build printed (the Ocean Voyage scene's "its output is above", with nothing above).
    const outPre = el("pre", { class: "cf-sw-outpre", "data-cf-sw-output-text": "" });
    const output = el("details", { class: "cf-sw-out", "data-cf-sw-output": "", hidden: true }, el("summary", { text: "Details: what the build printed" }), outPre);
    const log = el("ul", { class: "cf-sw-log", "data-cf-sw-log": "", "aria-label": "Chat with the AI helper", "aria-live": "polite" });
    const text = el("textarea", { "data-cf-sw-text": "", rows: "3", maxlength: "4000", "aria-label": "Describe your scene", placeholder: "Describe the place, or paste or drop pictures of it: e.g. a small stone harbour at dusk, fishing boats, a lighthouse on the point" });
    const file = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp", multiple: true, hidden: true, "data-cf-sw-file": "" });
    const attach = el("button", { type: "button", class: "quiet", "data-cf-sw-attach": "", title: "Add pictures that show what you want (PNG, JPEG or WebP, up to 4, 5 MB each). You can also paste or drop them here.", text: "Add pictures" });
    const pend = el("div", { class: "cf-sw-pends", "data-cf-sw-pending": "", hidden: true });
    const style = el("select", { "data-cf-sw-style": "", "aria-label": "Art style" });
    const styleLab = el("label", { class: "cf-sw-stylelab" }, "Style", style);
    const sendBtn = el("button", { type: "button", class: "pri", "data-cf-sw-send": "", text: "Send" });
    // The AI helper's model and effort (1.5.150), as a column picks them.
    const model = el("select", { "data-cf-sw-model": "", "aria-label": "AI helper's model", title: "The model the AI helper builds and changes this scene with" });
    const modelLab = el("label", { class: "cf-sw-stylelab", "data-cf-sw-modellab": "" }, "Model", model);
    const effort = el("select", { "data-cf-sw-effort": "", "aria-label": "AI helper's effort", title: "How hard the AI helper thinks: higher is slower and more careful" });
    const effortLab = el("label", { class: "cf-sw-stylelab", "data-cf-sw-effortlab": "" }, "Effort", effort);
    const modelNote = el("p", { class: "small cf-sw-modelnote", "data-cf-sw-model-note": "", hidden: true });
    model.addEventListener("change", () => setPick(model.value, effort.value));
    effort.addEventListener("change", () => setPick(model.value, effort.value));
    // His own style: a name, its look in words, and pictures (the same picking as the chat box).
    const styleName = el("input", { "data-cf-sw-style-name": "", maxlength: "60", "aria-label": "Style name", autocomplete: "off", placeholder: "e.g. Misty watercolour" });
    const styleLook = el("textarea", { "data-cf-sw-style-look": "", rows: "2", maxlength: "1000", "aria-label": "How the style looks", placeholder: "How it looks: colours, light, brushwork, what it reminds you of" });
    const styleFile = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp", multiple: true, hidden: true, "data-cf-sw-style-file": "" });
    const stylePend = el("div", { class: "cf-sw-pends", "data-cf-sw-style-pending": "", hidden: true });
    const styleAdd = el("button", { type: "button", class: "pri", "data-cf-sw-style-add": "", text: "Add style" });
    const styleBox = el("div", { class: "cf-sw-custom", "data-cf-sw-custom": "", hidden: true },
      el("b", { text: "Your own art style" }),
      el("p", { class: "small", text: "Saved on this computer for your scenes, never sent. Blocks not built in it yet show as missing, to be built as community blocks; nothing is swapped for another style." }),
      el("label", {}, "Name", styleName), el("label", {}, "Look", styleLook), stylePend, styleFile,
      el("div", { class: "row" }, el("button", { type: "button", class: "quiet", "data-cf-sw-style-attach": "", text: "Add pictures" }), el("span", { class: "sp" }),
        el("button", { type: "button", "data-cf-sw-style-cancel": "", text: "Cancel" }), styleAdd));
    const form = el("div", { class: "cf-sw-form", "data-cf-sw-form": "" }, text, pend, file, el("div", { class: "row" }, attach, styleLab, modelLab, effortLab, el("span", { class: "sp" }), sendBtn), modelNote, styleBox);
    const chat = el("div", { class: "cf-sw-chat" }, log, form);
    const missing = el("div", { class: "cf-sw-miss", "data-cf-sw-missing": "", hidden: true });
    const blocks = el("div", { class: "cf-sw-blocks", "data-cf-sw-blocks": "", hidden: true });
    const note = el("p", { class: "small", "data-cf-sw-note": "" });
    const box = el("section", { class: "cf-sw", "data-cf": "scenewin", "aria-label": "Your scene" },
      el("div", { class: "cf-sw-h" }, title, renameBtn, el("span", { class: "pill", text: "Community scene" }), el("span", { class: "sp" }), upload, fresh),
      renameRow, note, pair,
      el("div", { class: "cf-sw-grid" }, el("div", { class: "cf-sw-left" }, view, state, problems, output), chat),
      missing, blocks);
    text.addEventListener("keydown", e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } });
    const takeChat = l => takeFiles(l, SC.pics, PICS_PER_MESSAGE, paintPending);
    const takeStyle = l => takeFiles(l, SC.stylePics, STYLE_PICS, paintStyleForm);
    attach.addEventListener("click", () => { if (typeof file.click === "function") file.click(); });
    file.addEventListener("change", () => { takeChat(file.files); file.value = ""; });
    form.addEventListener("paste", e => { if (styleBox.contains && styleBox.contains(e.target)) return; const f = pastedFiles(e); if (f.length) { e.preventDefault(); takeChat(f); } });
    form.addEventListener("dragover", e => e.preventDefault());
    form.addEventListener("drop", e => { e.preventDefault(); const f = e.dataTransfer && e.dataTransfer.files; if (styleBox.contains && styleBox.contains(e.target)) takeStyle(f); else takeChat(f); });
    styleFile.addEventListener("change", () => { takeStyle(styleFile.files); styleFile.value = ""; });
    styleBox.addEventListener("paste", e => { const f = pastedFiles(e); if (f.length) { e.preventDefault(); takeStyle(f); } });
    style.addEventListener("change", () => {
      if (style.value === CUSTOM) { SC.addingStyle = true; style.value = SC.style; draw(); styleName.focus(); return; }
      SC.style = style.value;
    });
    return { time, timeLab, box, title, renameBtn, renameRow, renameInput, upload, fresh, pair, pairSig: "", view, empty, frame: null, frameSrc: "", state, problems, output, outPre, log, text, file, attach, pend, style, styleSig: "", styleLab, sendBtn,
      styleBox, styleName, styleLook, styleFile, stylePend, styleAdd, missing, blocks, note, model, modelLab, effort, effortLab, modelNote, modelSig: "" };
  }
  function paintForm() {
    if (!parts) return;
    parts.sendBtn.disabled = SC.busy;
    parts.sendBtn.textContent = SC.busy ? "Sending…" : "Send";
  }
  function paintPending() {
    if (!parts) return;
    parts.pend.hidden = !SC.pics.length;
    parts.pend.replaceChildren(...picRow(SC.pics, "chat"));
  }
  function paintStyleForm() {
    if (!parts) return;
    parts.styleBox.hidden = !SC.addingStyle;
    parts.stylePend.hidden = !SC.stylePics.length;
    parts.stylePend.replaceChildren(...picRow(SC.stylePics, "style"));
    parts.styleAdd.disabled = SC.styleBusy;
    parts.styleAdd.textContent = SC.styleBusy ? "Saving…" : "Add style";
  }
  // The style list, filled again only when it changed (what is picked stays picked).
  function paintStyles() {
    const list = styles(), sig = JSON.stringify(list);
    if (list.every(x => x[0] !== SC.style)) SC.style = "photoreal";
    if (parts.styleSig !== sig) {
      parts.styleSig = sig;
      parts.style.replaceChildren(...list.map(x => el("option", { value: x[0], text: x[1] })), el("option", { value: CUSTOM, "data-cf-sw-style-custom": "", text: "Add custom…" }));
    }
    if (parts.style.value !== SC.style) parts.style.value = SC.style;
  }
  // The Model and Effort lists, filled again only when the choices changed (what is picked stays picked). A kept pick
  // that Settings no longer lists stays shown as it is ("switched off"), never quietly moved to another.
  function paintModels() {
    const p = parts, list = choices(), shown = list.length > 0;
    const pick = pickNow(), cur = list.find(c => c.pick === pick) || null;
    const s = SC.cur && SC.cur.scene, kept = s && s.ai && !cur ? s.ai : null;
    p.modelLab.hidden = !shown && !kept; p.effortLab.hidden = !shown && !kept;
    const names = modelsOf().concat(kept ? [kept.label] : []);
    const sig = JSON.stringify([names, kept && kept.pick]);
    if (p.modelSig !== sig) {
      p.modelSig = sig;
      p.model.replaceChildren(...names.map(n => el("option", { value: n, text: n })));
    }
    const m = cur ? cur.model : kept ? kept.label : (names[0] || "");
    if (p.model.value !== m) p.model.value = m;
    const efforts = kept ? [] : list.filter(c => c.model === m);
    const esig = efforts.map(c => c.pick).join("|") + "#" + (kept ? kept.pick : "");
    if (p.effort.getAttribute("data-sig") !== esig) {
      p.effort.setAttribute("data-sig", esig);
      p.effort.replaceChildren(...(efforts.length ? efforts.map(c => el("option", { value: c.effort, text: c.effort || "default" })) : [el("option", { value: "", text: kept ? "switched off" : "default" })]));
    }
    const e = cur ? cur.effort : "";
    if (p.effort.value !== e) p.effort.value = e;
    p.effort.disabled = efforts.length < 2;
    const def = SC.models && SC.models.default, defC = list.find(c => c.pick === def);
    p.model.title = "The model the AI helper builds and changes this scene with" + (defC ? " (" + defC.label + " unless you pick another)" : "");
    // Said plainly when the pick can't run right now (it is never swapped for another).
    const why = SC.models && SC.modelsFor === (SC.open || "") && (s || !SC.pick || SC.pick === def) ? SC.models.problem || "" : "";
    const label = cur ? cur.label : kept ? kept.label : "";
    p.modelNote.hidden = !why;
    p.modelNote.textContent = why ? (label ? label + " can't run right now: " : "") + why + ". Pick another model, or send once it can run: it is never swapped for another." : "";
  }
  const WHO = { you: "You", helper: "AI helper", app: "Evani.App" };
  const MISS_WORDS = { unknown: "not in the library", "own-no-version": "your own item, no version yet", staged: "planned in the Tree, not started", "no-style-version": "not built in this style yet: build it as a community block", "no-version": "in the Tree, no version yet", mechanic: "a mechanic: scenes can't place it yet", asked: "a new library block, asked for from the engine side (Evani.Dev): it is placed by itself as soon as it is in the library" };
  // 1.5.178 (src/shared/commonsScenes.ts SCENE_NOT_DRAWN): blocks the engine places but doesn't draw in a scene yet.
  const NOT_DRAWN = { "water-oceans": "placed, but the engine doesn't draw the sea in a scene yet: an engine fix in Evani.Dev is on its way" };
  // 1.5.178 (src/shared/commonsScenes.ts mechanicWords): why an existing mechanic can't be placed yet, in plain words.
  function mechWords(id) {
    const name = id ? id.charAt(0).toUpperCase() + id.slice(1).replace(/-/g, " ") + " mechanic" : "mechanic";
    return "The " + name + " already exists in Evani.commons and will be reused, not copied. The scene builder can place blocks only, so it can't add a mechanic or wire it to the yacht yet: that needs an engine change in Evani.Dev.";
  }
  const PART_WORDS = { ready: "ready", "no-version": "drawn by the library's own generator (no version on this computer yet)", missing: "missing: left out of the 3D view" };
  function paintWindow() {
    const p = parts, cur = SC.cur, s = cur && cur.scene;
    p.title.textContent = s ? s.name : "Your new scene";
    p.title.title = s ? s.name : "";
    p.renameBtn.hidden = !s;
    p.renameRow.hidden = !(s && SC.renaming);
    p.fresh.hidden = !s;
    p.styleLab.hidden = !!s;
    paintStyles();
    paintModels();
    paintStyleForm();
    paintPending();
    p.note.textContent = s ? styleName(s.style) + " · " + (s.blocks.length) + " block" + (s.blocks.length === 1 ? "" : "s") + " · Saved on this computer as your community scene: never certified, never sent by itself." + " " + UPLOAD_LATER + "." : "Describe the scene you want, in words or pictures. An AI helper builds it from Evani.commons blocks and shows it here; keep chatting to change it. It saves by itself as your community scene.";
    // The scene's two pictures (REPO-44): drawn again only when either changed.
    const b = s && s.build;
    const sig = s ? [s.id, s.reference || "", (b && b.shot) || "", (b && b.shot_words) || ""].join("|") : "";
    if (p.pairSig !== sig) { p.pairSig = sig; p.pair.replaceChildren(...(s ? [pairOf(s, "m")].filter(Boolean) : [])); }
    p.pair.hidden = !s;
    // The chat
    const lines = s ? s.chat || [] : [];
    const rows = lines.map(l => el("li", { class: l.who, "data-cf-sw-line": l.who }, el("span", { class: "who", text: WHO[l.who] || l.who }),
      l.text ? el("span", { class: "words", text: l.text }) : null,
      l.pictures && l.pictures.length ? el("span", { class: "cf-sw-pics" }, ...l.pictures.map(sha => thumb(sha, "Your picture"))) : null));
    if (s && s.asked) rows.push(el("li", { class: "app", "data-cf-sw-working": "", text: "The AI helper is working on it…" }));
    if (!rows.length) rows.push(el("li", { class: "app", text: "No messages yet: describe your scene below, or add pictures of it." }));
    const atEnd = p.log.scrollHeight - p.log.scrollTop - p.log.clientHeight < 40;
    p.log.replaceChildren(...rows);
    if (atEnd) p.log.scrollTop = p.log.scrollHeight;
    paintForm();
    // The 3D view: one frame, its address changed only when the build changes (so it never reloads on a redraw). It
    // stays up while a change is composed.
    const url = cur && cur.view && b && (b.state === "ready" || b.state === "building") ? cur.view + (cur.view.indexOf("?") < 0 ? "?mode=free&" : "&") + "b=" + (b.state === "ready" ? b.at : (p.frameSrc.split("b=")[1] || b.at)) : "";
    if (url) {
      if (!p.frame) {
        p.frame = el("iframe", { "data-cf-sw-frame": "", sandbox: "allow-scripts", referrerpolicy: "no-referrer", allow: "fullscreen; gamepad", title: "3D view of your scene" });
        p.view.append(p.frame);
      }
      if (p.frameSrc !== url) { p.frameSrc = url; p.frame.src = url; }
      p.frame.title = "3D view of " + s.name;
      p.empty.hidden = true;
    } else {
      if (p.frame) { p.frame.remove(); p.frame = null; p.frameSrc = ""; }
      p.empty.hidden = false;
      p.empty.textContent = !s ? "Describe your scene in the chat and the AI builds it here from Evani.commons blocks."
        : b && b.state === "building" ? "Building the 3D view…"
        : b && (b.state === "failed" || b.state === "waiting" || b.state === "empty") ? b.words
        : s.asked ? "The AI helper is composing your scene…"
        : "Nothing built yet.";
    }
    const quick = b && b.state === "ready" && b.rebuilt === false ? " (updated in place" + (typeof b.seconds === "number" ? ", " + (Math.round(b.seconds * 10) / 10) + " s" : "") + ")" : "";
    p.state.replaceChildren(...(s ? [
      // Said once: when the view itself shows the words (nothing placed yet, waiting, failed), the line under it is short.
      el("span", { text: b ? (b.state === "ready" ? "3D view: " + b.words + quick : b.state === "building" ? "Building the 3D view…"
        : !url && b.state === "failed" ? "The 3D view couldn’t be built" : !url && (b.state === "empty" || b.state === "waiting") ? "No 3D view yet" : b.words) : "No 3D view yet" }),
      b && b.state === "ready" ? el("span", { class: "small", text: "Drag to look around; W A S D or the arrow keys fly." }) : null,
      el("span", { class: "sp" }),
      p.timeLab,
      el("button", { type: "button", "data-cf-sw-build": "", disabled: !!(b && b.state === "building"), text: b ? "Build again" : "Build the 3D view" })
    ].filter(Boolean) : []));
    p.time.value = (b && b.light) || "noon";
    p.time.disabled = !!(s && s.asked) || !!(b && b.state === "building");
    const probs = (b && b.problems) || [];
    p.problems.hidden = !probs.length;
    p.problems.replaceChildren(...probs.map(t => el("li", { text: t })));
    const said = (b && b.state === "failed" && b.output) || "";
    p.output.hidden = !said;
    if (p.outPre.textContent !== said) p.outPre.textContent = said;
    // What it still needs, as the engine says: each with the blocks to build first, leaves first.
    const miss = (b && b.missing) || [];
    const gen = (b && b.no_version) || [];
    p.missing.hidden = !miss.length && !gen.length;
    p.missing.replaceChildren(...[
      miss.length ? el("h3", { text: "Blocks it still needs (" + miss.length + ")" }) : null,
      miss.length ? el("p", { class: "small", text: "Left out of the 3D view until each has a version: nothing stands in for them. A part with no block at all is started by itself as your own item when the AI helper answers; a part whose new library block was asked for waits on it instead." }) : null,
      miss.length ? el("ul", { class: "cf-list" }, ...miss.map((m, i) => el("li", { class: "cf-sw-mi", "data-cf-sw-miss": m.block },
        el("b", { text: m.name }), el("span", { class: "small", text: " · " + (m.state === "mechanic" ? "" : (m.started || MISS_WORDS[m.state] || MISS_WORDS["no-version"]) + (m.why ? " · " + m.why : "")) }),
        m.state === "mechanic" ? el("span", { class: "small cf-sw-mech", "data-cf-sw-mechanic": m.mechanic || "", text: mechWords(m.mechanic) }) : null,
        m.order && m.order.length > 1 ? el("span", { class: "small cf-sw-order", "data-cf-sw-order": "", text: "Build in this order: " + m.order.map(k => (k === m.block ? m.name : nameOf(k))).join(" → ") }) : null,
        m.state === "own-no-version" || m.state === "mechanic" || m.state === "asked" || m.started ? null : el("button", { type: "button", "data-cf-sw-start": String(i), text: m.state === "unknown" ? "Add as your own item" : "Build in the Tree" })))) : null,
      gen.length ? el("p", { class: "small", "data-cf-sw-generator": "", text: "Drawn from the library's own defaults, with no version on this computer yet: " + gen.map(g => g.name).join(", ") + "." }) : null
    ].filter(Boolean));
    // What it is made of: each placement, as the engine checked it, with Remove (an edit in place).
    const placed = (b && b.parts) || [];
    const keys = s ? s.blocks : [];
    p.blocks.hidden = !placed.length && !keys.length;
    const busy = !!(s && s.asked) || !!(b && b.state === "building");
    p.blocks.replaceChildren(...(placed.length ? [
      el("h3", { text: "Made of " + placed.length + " placed block" + (placed.length === 1 ? "" : "s") }),
      el("ul", { class: "cf-list cf-sw-parts", "data-cf": "sceneparts" }, ...placed.map(x => el("li", { "data-cf-sw-part": x.ref, "data-cf-block": x.block },
        x.block.indexOf("mine:") === 0 ? null : pics(x.block, { title: x.name }, s.style),
        el("span", { class: "cf-sw-pt" }, el("b", { text: x.name }), el("span", { class: "small", "data-cf-sw-partstate": "", text: " · " + x.ref + " · " + (NOT_DRAWN[x.block] || PART_WORDS[x.state] || x.state) })),
        el("button", { type: "button", class: "quiet", "data-cf-sw-remove": x.ref, disabled: busy, title: busy ? "Wait for the AI helper or the build to finish" : "Take it out of the scene", text: "Remove" }))))
    ] : keys.length ? [
      el("h3", { text: "Made of " + keys.length + " block" + (keys.length === 1 ? "" : "s") }),
      el("ul", { class: "cf-list cf-chips", "data-cf": "sceneblocks" }, ...keys.map(k => el("li", { "data-cf-block": k }, pics(k, { title: nameOf(k) }, s.style), el("span", { text: nameOf(k) }))))
    ] : []));
  }

  // ---- The lists ----
  function card(s) {
    const n = s.blocks.length, here = s.id === SC.open;
    return el("li", { class: "cf-sc" + (here ? " on" : ""), "data-cf-scene": s.key, "data-cf-source": "community" },
      pairOf(s, "s"),
      el("div", { class: "cf-sc-t" }, el("b", { text: s.name, title: s.name }), el("span", { class: "pill", text: "Community scene" })),
      el("span", { class: "small", text: styleName(s.style) + " · " + n + " block" + (n === 1 ? "" : "s") + (s.asked ? " · the AI helper is working" : "") }),
      el("span", { class: "cf-sc-a" }, el("button", { type: "button", "data-cf-scene-open": s.id, disabled: here, text: here ? "Open now" : "Open" })));
  }
  function evaniCard(s) {
    const n = s.blocks.length;
    return el("li", { class: "cf-sc", "data-cf-scene": s.key, "data-cf-source": "evani" },
      pics(s.key, { title: s.name }),
      el("div", { class: "cf-sc-t" }, el("b", { text: s.name, title: s.name }), el("span", { class: "pill done", text: "Evani scene" })),
      el("span", { class: "small", text: n + " block" + (n === 1 ? "" : "s") + " · read-only example" }));
  }
  function draw() {
    const sh = CF.shell;
    if (!sh || !sh.scenesView) return;
    sh.scenesView.hidden = !on();
    if (!sh.scenesBody) return;
    if (!parts) { parts = makeWindow(); }
    paintWindow();
    const own = SC.scenes, ev = evaniScenes();
    const kids = [
      parts.box,
      el("h3", { text: SC.groups.community + " (" + own.length + ")" }),
      el("p", { class: "small cf-scnote", text: SC.broken || SC.note || "Your scenes are saved on this computer and show in every project." }),
      own.length ? el("ul", { class: "cf-scl", "data-cf": "community" }, ...own.map(card)) : el("p", { class: "small", text: "No scenes of your own yet: describe one above." }),
      el("h3", { text: SC.groups.evani + " (" + ev.length + ")" }),
      el("p", { class: "small", text: "Evani's own scenes, as examples: they can't be changed here." }),
      ev.length ? el("ul", { class: "cf-scl", "data-cf": "evani" }, ...ev.map(evaniCard)) : el("p", { class: "small", text: "The Tree has no scenes to show yet." })
    ].filter(x => x !== null && x !== undefined);
    // Only what changed is put back: the window itself stays in place (its frame and what is typed).
    const now = Array.from(sh.scenesBody.children);
    if (now[0] !== parts.box) sh.scenesBody.replaceChildren(...kids);
    else { for (const n of now.slice(1)) n.remove(); sh.scenesBody.append(...kids.slice(1)); }
  }
  CF.scenesDraw = draw;

  CF.parts.push({
    mount(sh) {
      sh.scenesView = el("button", { type: "button", "data-cf-show": "scenes", "data-cf-scenes-open": "", hidden: true, text: "Build your own scene", title: "Describe a scene to an AI, in words or pictures: it builds it from Evani.commons blocks and shows it in 3D. Your community scene, saved on this computer." });
      sh.views.append(sh.scenesView);
      sh.scenesMsg = el("div", { class: "notice", role: "alert", hidden: true, "data-cf": "scenesmsg" });
      sh.scenesBody = el("div", { class: "cf-scbody", "data-cf": "scenes" });
      sh.scenesLane = el("section", { class: "lane cf-scenes", "aria-label": "Build your own scene", "data-cf-view": "scenes", hidden: true },
        el("h2", {}, el("span", { class: "wsh2t", text: "Build your own scene" })), sh.scenesMsg, sh.scenesBody);
      sh.workshop.after(sh.scenesLane);
      sh.scenesView.addEventListener("click", () => { if (!SC.read) CF.scenesRead(); if (!SC.stylesRead) readStyles(); readModels(); if (SC.open) readOpen(); else draw(); });
      // 1.5.200: a button that asks Evani.App for something looks pressed on the click and takes no second click until it
      // is done (view/state.js CF.press); the scene's own lines say what happened. Send keeps its own "Sending…" (SC.busy).
      const pressed = (b, key, label, run) => {
        if (!b || typeof CF.press !== "function") return run();
        return CF.press(b, "scene|" + key, async () => { await run(); return { ok: true }; }, { label, now: true });
      };
      sh.scenesLane.addEventListener("click", e => {
        const t = e.target;
        if (t.closest("[data-cf-sw-send]")) return send();
        if (t.closest("[data-cf-sw-new]")) return newScene();
        if (t.closest("[data-cf-sw-build]")) return pressed(t.closest("[data-cf-sw-build]"), "build|" + SC.open, "Building…", buildAgain);
        if (t.closest("[data-cf-sw-rename]")) { SC.renaming = !SC.renaming; if (SC.renaming && SC.cur) parts.renameInput.value = SC.cur.scene.name; draw(); if (SC.renaming) parts.renameInput.focus(); return; }
        if (t.closest("[data-cf-sw-rename-save]")) return pressed(t.closest("[data-cf-sw-rename-save]"), "rename|" + SC.open, "Saving…", rename);
        if (t.closest("[data-cf-sw-rename-cancel]")) { SC.renaming = false; draw(); return; }
        if (t.closest("[data-cf-sw-style-attach]")) { if (typeof parts.styleFile.click === "function") parts.styleFile.click(); return; }
        if (t.closest("[data-cf-sw-style-add]")) return pressed(t.closest("[data-cf-sw-style-add]"), "style", "Saving…", addStyle);
        if (t.closest("[data-cf-sw-style-cancel]")) { SC.addingStyle = false; SC.stylePics = []; draw(); return; }
        const un = t.closest("[data-cf-sw-unpend]");
        if (un) {
          const [which, at] = un.getAttribute("data-cf-sw-unpend").split(":");
          (which === "style" ? SC.stylePics : SC.pics).splice(Number(at), 1);
          if (which === "style") paintStyleForm(); else paintPending();
          return;
        }
        const rm = t.closest("[data-cf-sw-remove]");
        if (rm) return pressed(rm, "remove|" + SC.open + "|" + rm.getAttribute("data-cf-sw-remove"), "Removing…", () => removePart(rm.getAttribute("data-cf-sw-remove")));
        const st = t.closest("[data-cf-sw-start]");
        if (st) { const m = ((SC.cur && SC.cur.scene && SC.cur.scene.build && SC.cur.scene.build.missing) || [])[Number(st.getAttribute("data-cf-sw-start"))]; if (m) return pressed(st, "start|" + SC.open + "|" + (m.block || m.name || ""), "Starting…", () => startMissing(m)); return; }
        const op = t.closest("[data-cf-scene-open]");
        if (op) return openScene(op.getAttribute("data-cf-scene-open"));
      });
      sh.scenesLane.addEventListener("keydown", e => { if (e.key === "Enter" && e.target.closest && e.target.closest("[data-cf-sw-rename-input]")) { e.preventDefault(); rename(); } });
      // Evani.App's word that a scene changed (its helper answered, its 3D view was built): read again.
      if (window.evani && typeof window.evani.on === "function") window.evani.on("commons", ev => {
        if (!ev || ev.type !== "scene") return;
        CF.scenesRead();
        if (ev.id && ev.id === SC.open) readOpen();
      });
      draw();
      CF.scenesRead();
      readStyles();
      readModels();
    },
    // The flow's state says nothing about scenes, but the header's Style list is filled from it: the window's list is
    // drawn again only when that list changed (so nothing typed is lost).
    paint() { if (parts && parts.styleSig !== JSON.stringify(styles())) paintStyles(); }
  });
})();
