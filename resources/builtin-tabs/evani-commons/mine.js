"use strict";
/* Evani.commons (v1.5.12): "My items (unofficial)", the owner's own items next to the Official catalogue.
   Shares one scope with as1.js-as4.js; loaded after host.js and before as4.js (boot calls mineBoot).

   - "+ Add your own item" (header) opens a small panel: a name, an art style and a reference picture (the owner's own file,
     chosen, dropped or pasted; or one ChatGPT makes through the tab's picture path, images.generate). "Add to My items" saves it
     through Evani.App (evani.commons.mineAdd): once for the whole PC, in Evani.App's own folder, so it shows in every project.
     Evani.App also puts its reference into this project (.evani/commons/mine/...), where the author and reviewer read it.
   - A My item column has type "Mine" (the Type list's "My items (unofficial)"), category "mine", the item's name, and the asset key
     "mine:<id>". It runs exactly like an Official column: Go, the author's rounds, its own independent reviewer, the same goal.
   - "Make new reference" on a My item column opens a panel to choose, drop or paste a new picture, or have ChatGPT make one; the old picture
     is kept as a backup (Evani.App's evani.commons.mineReplace; the tab's store keeps its own backup too). Never sent to a server.
   - Every column says its tier (Official, or My item · unofficial). My items stay on this computer: Pack round and Share are off
     for them, the tab's commons_packaged action refuses them, and Evani.App refuses to share them (its own check, -32012).
   - Without the bridge (an older Evani.App, or the plain custom tab) the button stays hidden and nothing changes. */
const MINE_TYPE = "Mine", MINE_CAT = "mine", MINE_LABEL = "My items (unofficial)", MINE_STAY = "My items stay on this computer and aren't shared";
const MINE_MAX_BYTES = 20 * 1024 * 1024;
let MINE = { items: [], loaded: false, err: "" };
const mineOn = () => { const E = EV(); return !!(E && E.commons && typeof E.commons.mine === "function" && typeof E.commons.mineAdd === "function" && hasAb("commons")); };
const isMine = k => !!k && k.t === MINE_TYPE;
// The names a column can pick: every item in the list, plus the names this board's My item columns hold (a column never loses its item
// while the list is still loading or can't be read).
function mineNames() {
  const out = MINE.items.map(i => i.name);
  S.cols.forEach(k => { if (isMine(k) && k.n && !out.some(n => n.toLowerCase() === String(k.n).toLowerCase())) out.push(k.n); });
  return out;
}
function mineCats() { return [[MINE_CAT, "All my items"]]; } // one category: the Type already says My items (unofficial)
function mineCat(c) { return c === MINE_CAT ? { id: MINE_CAT, name: "My items", items: mineNames() } : null; }
function mineItemOf(k) {
  if (!k) return null;
  const want = String(k.n || "").toLowerCase();
  return MINE.items.find(i => i.id === k.mine && i.name.toLowerCase() === want) || MINE.items.find(i => i.name.toLowerCase() === want) || null;
}
function mineIdOf(k) { const it = mineItemOf(k); return it ? it.id : (k && k.mine) || slug(k && k.n || "item") || "item"; }
// The Type list's third choice: shown once there is an item (or on a column that already is one).
function mineTypeOpt(k) { return isMine(k) || (MINE.items.length && mineOn()) ? '<option value="Mine">' + esc(MINE_LABEL) + "</option>" : ""; }
// The item's own reference for the column's style (Evani.App's record): what refFor answers when the tab's store has none.
function mineRef(k) {
  const it = mineItemOf(k), r = it && it.refs && it.refs[k.style];
  if (!r) return null;
  return { path: r.path, source_path: r.path, generator: r.generator, source_model: r.generator, prompt: r.prompt || "", sha256: r.sha256, bytes: r.bytes, width: r.width, height: r.height, mime: r.mime, at: r.at, created_at: new Date(r.at || Date.now()).toISOString(), stored_by: "mine", asset_key: "mine:" + it.id, mine: true };
}
// A reference prompt for an item of your own (a studio still of the whole object, like an Official object's).
function minePrompt(k) {
  const lead = canonStyle(k.style) === "photoreal" ? "Studio photo of " + k.n : stylePromptWord(k.style) + " render of " + k.n;
  return lead + ", whole object in frame, three-quarter view, neutral grey backdrop, soft key light, no text. " + stylePromptWord(k.style) + " reference for a 3D asset.";
}
// Every column's tier, under its title.
function tierHtml(k) {
  return isMine(k) ? '<span class="tier mine" title="' + esc(MINE_STAY) + '">My item · unofficial</span><span class="small tiernote" title="' + esc(MINE_STAY) + '">stays on this computer</span>'
    : '<span class="tier off" title="An item of the library\'s Official catalogue">Official</span>';
}
// The column's Evani.commons box for a My item: Pack round and Share are off, with the reason.
function mineCommonsBox(k) {
  const best = typeof cmBest === "function" ? cmBest(k) : null;
  return '<div class="commons minecm" data-commons="' + k.id + '"><div class="cmh"><b>Evani.commons</b><span class="small">' + esc(MINE_LABEL) + "</span></div>" +
    '<div class="cmrow"><button data-cm-pack disabled title="' + esc(MINE_STAY) + '">Pack round' + (best ? " " + best.n : "") + '</button><button class="pri" data-cm-share disabled title="' + esc(MINE_STAY) + '">Share to Evani.app</button></div>' +
    '<div class="small minestay" data-cm-why>' + esc(MINE_STAY) + ".</div></div>";
}
// The author's brief: what is different about an item of the owner's own.
function mineBriefLines(k) {
  if (!isMine(k)) return [];
  return ["", "THIS IS ONE OF THE OWNER'S OWN ITEMS (My items, unofficial)",
    "- \"" + k.n + "\" is not in the library's catalogue: the owner added it with their own reference picture. Make it as a new asset of its own with the library's recipes (its own file or folder, named for " + mineIdOf(k) + "), committed on your column's branch only.",
    "- It stays on this computer: never fold it into the shared library, and never pack, share, upload or publish it (Evani.App refuses that anyway).",
    "- Everything else is as for any column: the same rounds, the same independent reviewer, the same goal."];
}
async function mineLoad() {
  if (!mineOn()) { MINE.loaded = false; return MINE; }
  try {
    const r = await EV().commons.mine(), items = r && Array.isArray(r.items) ? r.items.filter(i => i && typeof i.id === "string" && typeof i.name === "string") : [];
    const before = MINE.items.map(i => i.id + ":" + i.name + ":" + Object.keys(i.refs || {}).join(",")).join("|"), after = items.map(i => i.id + ":" + i.name + ":" + Object.keys(i.refs || {}).join(",")).join("|");
    MINE = { items, loaded: true, err: r && r.broken ? String(r.broken) : "" };
    if (before !== after) { CAT_GEN++; if (VIEW && BOOTED) renderCols(); }
  } catch (e) { MINE.err = clip((e && e.message) || e, 200); }
  mineBtnPaint();
  return MINE;
}
// Stored like any reference the tab keeps (add-only: an existing one for this asset and look is never replaced here, unless the
// owner's Make new reference passes opts.replace: the old entry then goes to backups).
async function mineStore(k, r, opts) {
  if (!refsOn() || !r) return null;
  const now = r.at || Date.now();
  try { return await storeRef(assetInfo(k), { path: r.path, source_path: r.path, source_model: r.generator, generator: r.generator, prompt: r.prompt || "", sha256: r.sha256, bytes: r.bytes, width: r.width, height: r.height, mime: r.mime, at: now, created_at: new Date(now).toISOString(), stored_by: "mine", column: k.id }, opts); }
  catch (e) { return null; }
}
// Puts the item's reference into this project (Evani.App copies it; it needs the owner's click). true when it is here now.
async function mineBringHere(k) {
  const it = mineItemOf(k), r = it && it.refs && it.refs[k.style];
  if (!r || r.here || !mineOn() || typeof EV().commons.mineUse !== "function") return !!(r && r.here);
  try {
    const u = await EV().commons.mineUse({ id: it.id, style: k.style });
    r.here = true;
    if (typeof picForget === "function") picForget(r.path); // an earlier read (before the copy) is not held against it
    await mineStore(k, Object.assign({}, r, u || {}));
    k.refNote = ""; return true;
  } catch (e) {
    k.refNote = e && e.code === RPC_CLICK ? "Press Go on this column to bring your picture into this project." : "Your picture couldn't be put in this project: " + clip((e && e.message) || e, 160);
    return false;
  }
}
/* Go on a My item column in a project that doesn't have its picture yet: the picture comes first (inside the same click), then Go
   carries on. Answers true when it took over this Go. */
function mineBeforeGo(k) {
  if (!isMine(k) || !mineOn()) return false;
  const it = mineItemOf(k), r = it && it.refs && it.refs[k.style], st = storedRef(k);
  if (!r || r.here || (st && st.path !== r.path)) return false;
  mineBringHere(k).then(async ok => { await syncState(); const kk = colById(k.id) || k; if (ok) { kk.refNote = ""; begin(kk); } paint(kk); paintRev(); save(); });
  return true;
}
// A column was set to a My item (Type, item or style picked): it takes the item's own style when that one has the picture, and the
// picture is put in this project (the pick is the owner's click).
function minePicked(k) {
  if (!isMine(k)) return;
  const it = mineItemOf(k); if (!it) return;
  k.mine = it.id;
  if (!(it.refs && it.refs[k.style]) && it.refs && it.refs[it.style]) { k.style = it.style; setTimeout(renderCols, 0); }
  mineBringHere(k).then(() => { paint(k); save(); });
}

/* ---------- the "Add your own item" panel ---------- */
const MP = { data: "", from: "", prompt: "", src: "", busy: false };
function mineBtnPaint() { const b = $("#mineBtn"); if (b) b.hidden = !mineOn(); }
function mineMsg(t, bad) { const m = $("#minePanel [data-mine-msg]"); if (m) { m.textContent = t || ""; m.classList.toggle("bad", !!bad); } }
function minePanelHtml() {
  const styles = STYLES.map(x => '<option value="' + esc(x[0]) + '"' + (x[0] === "photoreal" ? " selected" : "") + ">" + esc(x[1]) + "</option>").join("");
  return '<div class="mineadd" role="group" aria-label="Add your own item">' +
    '<div class="mhd"><b>Add your own item</b><span class="tier mine">' + esc(MINE_LABEL) + '</span><span class="small mwhy">Your items show in every project and run through the same rounds, reviewer and goal as Official items. ' + esc(MINE_STAY) + ".</span></div>" +
    '<div class="mbody"><div class="mfields">' +
    '<label>Name <input data-mine-name maxlength="60" placeholder="e.g. Garden gate" autocomplete="off"></label>' +
    '<label>Style <select data-mine-style aria-label="Art style">' + styles + "</select></label></div>" +
    '<div class="mdrop" data-mine-drop tabindex="0" aria-label="Reference picture: drop or paste a picture here">' +
    '<div class="mprev" data-mine-prev><span class="small">No picture yet</span></div>' +
    '<div class="mhow"><b>Reference picture</b><span class="small">Drop or paste a picture here (PNG, JPEG or WebP, up to 20 MB), or</span>' +
    '<div class="mbtns"><button data-mine-file>Choose a picture…</button><button data-mine-gpt title="Makes one picture with OpenAI (ChatGPT image) from the name and style">Have ChatGPT make one</button></div>' +
    '<span class="small" data-mine-src></span></div>' +
    '<input type="file" accept="image/png,image/jpeg,image/webp" data-mine-input hidden></div></div>' +
    '<div class="mfoot"><button class="pri" data-mine-add disabled>Add to My items</button><button data-mine-cancel>Cancel</button><span class="small" data-mine-msg aria-live="polite"></span></div></div>';
}
function mineReady() {
  const p = $("#minePanel"), b = p && p.querySelector("[data-mine-add]"); if (!b) return;
  const name = p.querySelector("[data-mine-name]").value.trim();
  b.disabled = MP.busy || !name || !(MP.data || MP.from);
}
function minePreview(url, words) {
  const p = $("#minePanel"); if (!p) return;
  p.querySelector("[data-mine-prev]").innerHTML = url ? '<img alt="Your reference picture" src="' + esc(url) + '">' : '<span class="small">No picture yet</span>';
  p.querySelector("[data-mine-src]").textContent = words || "";
  mineReady();
}
// Why a chosen file can't be a reference picture, or "".
function mineFileProblem(f) {
  if (!/^image\/(png|jpeg|webp)$/.test(f.type || "")) return "That file isn't a PNG, JPEG or WebP picture.";
  return f.size > MINE_MAX_BYTES ? "A picture can be up to 20 MB." : "";
}
function mineTakeFile(f) {
  if (!f) return;
  const why = mineFileProblem(f); if (why) { mineMsg(why, true); return; }
  const rd = new FileReader();
  rd.onload = () => { MP.data = String(rd.result || ""); MP.from = ""; MP.prompt = ""; MP.src = "upload"; minePreview(MP.data, "Your own picture: " + clip(f.name || "picture", 60) + " (" + kb(f.size) + ")"); mineMsg(""); };
  rd.onerror = () => mineMsg("That picture couldn't be read.", true);
  rd.readAsDataURL(f);
}
async function mineGpt() {
  const p = $("#minePanel"), name = p.querySelector("[data-mine-name]").value.trim(), style = p.querySelector("[data-mine-style]").value;
  if (!name) { mineMsg("Give your item a name first: ChatGPT makes the picture from it.", true); return; }
  if (!imagesOn()) { mineMsg("Pictures aren't available to this tab here; choose a picture of your own instead.", true); return; }
  const prompt = minePrompt({ t: MINE_TYPE, c: MINE_CAT, n: name, style });
  MP.busy = true; mineReady(); mineMsg("ChatGPT is making the picture…");
  try {
    const r = await EV().images.generate({ prompt, style }); // inside the owner's click (Evani.App may show its card first); v1.5.117: with the style's official picture (TOOL-38)
    const path = String((r && r.path) || "");
    if (!path) throw new Error("no picture came back");
    let url = "";
    try { const f = await EV().files.read(path, "base64"); url = "data:" + ((f && f.mime) || "image/png") + ";base64," + String((f && f.base64) || ""); } catch (e) { url = ""; }
    MP.data = ""; MP.from = path; MP.prompt = prompt; MP.src = "chatgpt";
    minePreview(url, "Made by OpenAI (ChatGPT image): " + path);
    mineMsg("Check the picture, then press Add to My items.");
  } catch (e) {
    mineMsg(e && (e.code === RPC_CLICK || e.code === RPC_NOT_ALLOWED) ? "Evani.App needs your click and its Allow for a picture: press Have ChatGPT make one again." : e && e.code === RPC_BUDGET ? "The picture budget is used up; choose a picture of your own instead." : "ChatGPT made no picture: " + clip((e && e.message) || e, 160), true);
  } finally { MP.busy = false; mineReady(); }
}
async function mineAddClick() {
  const p = $("#minePanel"), name = p.querySelector("[data-mine-name]").value.replace(/\s+/g, " ").trim(), style = p.querySelector("[data-mine-style]").value;
  if (!name || !(MP.data || MP.from) || MP.busy) return;
  if (MINE.items.some(i => i.name.toLowerCase() === name.toLowerCase())) { mineMsg("You already have an item called “" + name + "”. Pick another name.", true); return; }
  MP.busy = true; mineReady(); mineMsg("Saving your item…");
  try {
    const r = await EV().commons.mineAdd(MP.data ? { name, style, picture: MP.data } : { name, style, from: MP.from, prompt: MP.prompt }); // inside the owner's click
    const it = r && r.item; if (!it || !it.id) throw new Error("Evani.App gave no item back");
    MINE.items = MINE.items.filter(i => i.id !== it.id).concat([it]).sort((a, b) => a.name.localeCompare(b.name)); CAT_GEN++;
    await syncState();
    const k = newCol(MINE_TYPE, MINE_CAT, it.name, it.style); k.mine = it.id; k.mode = "live";
    await mineStore(k, r.ref || it.refs[it.style]);
    renderCols(); await save();
    const w = $("#cols"); if (w) w.scrollLeft = w.scrollWidth;
    mineClose();
    note("Added “" + it.name + "” to My items (column #" + k.id + "). It shows in every project; press Go to start it. " + MINE_STAY + ".");
  } catch (e) {
    mineMsg(e && e.code === RPC_CLICK ? "Press Add to My items again: saving needs your click." : clip((e && e.message) || e, 220), true);
  } finally { MP.busy = false; mineReady(); }
}
function mineClose() { const p = $("#minePanel"); if (p) { p.hidden = true; p.innerHTML = ""; } MP.data = MP.from = MP.prompt = MP.src = ""; }
function mineOpen() {
  const p = $("#minePanel"); if (!p) return;
  if (!p.hidden) { mineClose(); return; }
  p.innerHTML = minePanelHtml(); p.hidden = false;
  const q = s => p.querySelector(s), inp = q("[data-mine-input]"), drop = q("[data-mine-drop]");
  q("[data-mine-name]").oninput = () => { mineReady(); mineMsg(""); };
  q("[data-mine-file]").onclick = () => inp.click();
  inp.onchange = () => { mineTakeFile(inp.files && inp.files[0]); inp.value = ""; };
  q("[data-mine-gpt]").onclick = () => mineGpt();
  q("[data-mine-add]").onclick = () => mineAddClick();
  q("[data-mine-cancel]").onclick = () => mineClose();
  drop.ondragover = e => { e.preventDefault(); drop.classList.add("over"); };
  drop.ondragleave = () => drop.classList.remove("over");
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove("over"); mineTakeFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]); };
  p.onpaste = e => { const f = Array.from((e.clipboardData && e.clipboardData.files) || []).find(x => /^image\//.test(x.type)); if (f) { e.preventDefault(); mineTakeFile(f); } };
  q("[data-mine-name]").focus();
}

/* ---------- "Make new reference" on a My item: a new picture, the old one kept as a backup ----------
   The button opens a small panel in the column's reference box: choose, drop or paste a picture, or have ChatGPT make one (the
   owner's own ChatGPT request, the only thing that leaves this computer). "Use as new reference" saves it through Evani.App
   (evani.commons.mineReplace, a real click): Evani.App keeps the old picture in the item's backups, and the tab's store moves it to its
   own backups like an Official column's. The picture is never sent anywhere else. */
const MNR = { col: 0, data: "", from: "", prompt: "", url: "", words: "", msg: "", bad: false, busy: false };
function mineNewRefReset() { Object.assign(MNR, { col: 0, data: "", from: "", prompt: "", url: "", words: "", msg: "", bad: false, busy: false }); }
const mineNewRefOn = () => { const E = EV(); return mineOn() && typeof E.commons.mineReplace === "function"; };
function mineCanNewRef(k) { return mineNewRefOn() && !!mineItemOf(k) && !(k.st === "running" || k.st === "queued") && !colBusy(k); }
function mineNewRefBtn(k) {
  const can = mineCanNewRef(k);
  return '<button class="lk" data-newref' + (can && !MNR.busy ? "" : " disabled") + ' title="' + esc(can ? "Change this item's reference picture: choose, drop or paste one, or have ChatGPT make one. The current one is kept as a backup." : mineNewRefOn() ? "Stop the column first: the reference can't change while it runs." : "Changing a My item's picture needs a newer Evani.App.") + '">' + (MNR.col === k.id ? "Close" : "Make new reference") + "</button>";
}
function mineNewRefBox(k) {
  if (MNR.col !== k.id || !isMine(k)) return "";
  const gpt = imagesOn();
  return '<div class="minenew" data-minenew tabindex="-1" aria-label="New reference picture for ' + esc(k.n) + '"><div class="small"><b>New reference picture</b> · the current one is kept as a backup. ' + esc(MINE_STAY) + ".</div>" +
    '<div class="mnprev" data-mn-prev>' + (MNR.url ? '<img alt="The new reference picture" src="' + esc(MNR.url) + '">' : '<span class="small">No new picture yet. Drop or paste one here.</span>') + "</div>" +
    '<div class="mnbtns"><button data-mn-file>Choose a picture…</button><button data-mn-gpt' + (gpt && !MNR.busy ? "" : " disabled") + ' title="' + esc(gpt ? "Makes one picture with OpenAI (ChatGPT image) from the name and style" : "Pictures aren't available to this tab here") + '">Have ChatGPT make one</button></div>' +
    (MNR.words ? '<div class="small mnsrc">' + esc(MNR.words) + "</div>" : "") +
    '<div class="mnbtns"><button class="pri" data-mn-save' + ((MNR.data || MNR.from) && !MNR.busy ? "" : " disabled") + '>Use as new reference</button><button data-mn-cancel' + (MNR.busy ? " disabled" : "") + ">Cancel</button></div>" +
    (MNR.msg ? '<div class="small mnmsg' + (MNR.bad ? " bad" : "") + '" aria-live="polite">' + esc(MNR.msg) + "</div>" : "") +
    '<input type="file" accept="image/png,image/jpeg,image/webp" data-mn-input hidden></div>';
}
const mnPaint = () => { const k = colById(MNR.col); if (k) paint(k); };
function mnSay(t, bad) { MNR.msg = t || ""; MNR.bad = !!bad; mnPaint(); }
function mnTakeFile(f) {
  if (!f || MNR.busy) return;
  const why = mineFileProblem(f); if (why) { mnSay(why, true); return; }
  const rd = new FileReader();
  rd.onload = () => { MNR.data = String(rd.result || ""); MNR.from = ""; MNR.prompt = ""; MNR.url = MNR.data; MNR.words = "Your own picture: " + clip(f.name || "picture", 60) + " (" + kb(f.size) + ")"; mnSay(""); };
  rd.onerror = () => mnSay("That picture couldn't be read.", true);
  rd.readAsDataURL(f);
}
async function mnGpt(k) {
  if (!imagesOn() || MNR.busy) return;
  const prompt = minePrompt(k);
  MNR.busy = true; mnSay("ChatGPT is making the picture…");
  try {
    const r = await EV().images.generate({ prompt, style: k.style }); // inside the owner's click (Evani.App may show its card first); v1.5.117 (TOOL-38)
    const path = String((r && r.path) || ""); if (!path) throw new Error("no picture came back");
    let url = ""; try { const f = await EV().files.read(path, "base64"); url = "data:" + ((f && f.mime) || "image/png") + ";base64," + String((f && f.base64) || ""); } catch (e) { url = ""; }
    MNR.data = ""; MNR.from = path; MNR.prompt = prompt; MNR.url = url; MNR.words = "Made by OpenAI (ChatGPT image): " + path;
    MNR.busy = false; mnSay("Check the picture, then press Use as new reference.");
  } catch (e) {
    MNR.busy = false;
    mnSay(e && (e.code === RPC_CLICK || e.code === RPC_NOT_ALLOWED) ? "Evani.App needs your click and its Allow for a picture: press Have ChatGPT make one again." : e && e.code === RPC_BUDGET ? "The picture budget is used up; choose a picture of your own instead." : "ChatGPT made no picture: " + clip((e && e.message) || e, 160) + ". The current reference is unchanged.", true);
  }
}
async function mnSave(k) {
  const it = mineItemOf(k); if (!it || MNR.busy || !(MNR.data || MNR.from)) return;
  const old = refFor(k), was = old ? { path: old.path, source_model: old.source_model || old.generator || "", stored_by: old.stored_by || "" } : null;
  MNR.busy = true; mnSay("Saving the new picture…");
  try {
    const r = await EV().commons.mineReplace(MNR.data ? { id: it.id, style: k.style, picture: MNR.data } : { id: it.id, style: k.style, from: MNR.from, prompt: MNR.prompt }); // inside the owner's click
    if (!r || !r.item || !r.ref) throw new Error("Evani.App gave no picture back");
    MINE.items = MINE.items.map(i => i.id === r.item.id ? r.item : i);
    await mineStore(k, r.ref, { replace: true, was });
    await syncState(); k = colById(k.id) || k;
    k.refNote = "New reference saved: " + r.ref.path + ". The old one is kept as a backup." + (r.ref.here ? "" : " It isn't in this project yet: press Go to bring it in.");
    mineNewRefReset(); await save(); paint(k);
  } catch (e) {
    MNR.busy = false;
    mnSay(e && e.code === RPC_CLICK ? "Press Use as new reference again: saving needs your click." : clip((e && e.message) || e, 220) + " The current reference is unchanged.", true);
  }
}
// The reference box was drawn: wire the button and the panel (called from wireRefBox).
function mineWireNewRef(body, k) {
  if (!isMine(k)) return;
  const btn = body.querySelector("[data-newref]");
  if (btn) btn.onclick = () => { if (!mineCanNewRef(k)) return; const was = MNR.col === k.id; mineNewRefReset(); if (!was) MNR.col = k.id; paint(colById(k.id) || k); setTimeout(() => { const p = document.querySelector("#col" + k.id + " [data-minenew]"); if (p) p.focus(); }, 0); };
  const p = body.querySelector("[data-minenew]"); if (!p) return;
  const q = s => p.querySelector(s), inp = q("[data-mn-input]");
  q("[data-mn-file]").onclick = () => inp.click();
  inp.onchange = () => { mnTakeFile(inp.files && inp.files[0]); inp.value = ""; };
  q("[data-mn-gpt]").onclick = () => mnGpt(colById(k.id) || k);
  q("[data-mn-save]").onclick = () => mnSave(colById(k.id) || k);
  q("[data-mn-cancel]").onclick = () => { mineNewRefReset(); paint(colById(k.id) || k); };
  p.ondragover = e => { e.preventDefault(); p.classList.add("over"); };
  p.ondragleave = () => p.classList.remove("over");
  p.ondrop = e => { e.preventDefault(); p.classList.remove("over"); mnTakeFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]); };
}
function mineBoot() {
  document.addEventListener("paste", e => { if (!MNR.col) return; const f = Array.from((e.clipboardData && e.clipboardData.files) || []).find(x => /^image\//.test(x.type)); if (f) { e.preventDefault(); mnTakeFile(f); } });
  const b = $("#mineBtn");
  if (b) b.onclick = () => mineOpen();
  mineBtnPaint();
  mineLoad().then(() => S.cols.forEach(paint));
  setInterval(() => { if (!REST) mineLoad(); }, 60000); // an item added in another project shows here within a minute
  if (window.evani && window.evani.on) window.evani.on("visibility", e => { if (!(e && e.visible === false)) mineLoad(); });
}
