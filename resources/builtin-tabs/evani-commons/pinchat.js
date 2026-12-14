"use strict";
/* Pin to chat (Chris 2026-11-13: "Just underneath the chat and cross button ... a pin to chat button, where it pins it to the orchestrated
   chat, the column. So I click that and that pins it to the orchestrated column so I can specifically target it.").
   Every Workshop card has a small pin icon under its Chat link and ✕. The owner's click pins the column to this project's orchestrator chat
   in Evani.App (a removable chip showing the column and its name); a click on a pinned one unpins it. Several columns can be pinned at once.
   - Host: Evani.App's evani.chat.pin({ column, title, ... }) / unpin({ column }) / pins() and the "chat" event (kind "pins", sent when the
     owner removes a chip in the chat). The manifest declares abilities.chat. Pin state lives in Evani.App (kept per project, across
     reloads and restarts); the tab only mirrors pins(): nothing shows as pinned unless Evani.App says it is.
   - The extra fields (item, style, category, threadKey, author, reviewer) tell the orchestrator which column and which helpers the owner
     means; an Evani.App that doesn't take them yet ignores them (docs/EVANI_COMMONS.md "Pin to chat").
   - A removed column is unpinned in the owner's own Remove click (restore.js trashCol); pins of columns no longer on the board are tidied
     on the owner's next pin click.
   - Without the call (an older Evani.App, or one whose copy of this tab doesn't declare the ability yet): the click says "Evani.App needs
     an update to pin this", and nothing shows as pinned.
   - Pinning is side-effect free for the column: it never starts, stops, wakes, queues or archives a helper, and changes no round, score,
     send or board order. */
const PC = { pins: new Set(), known: false, busy: new Set(), msg: {}, bootOk: false };
const pcHost = () => { const E = window.evani; return !!(E && E.chat && typeof E.chat.pin === "function" && typeof E.chat.unpin === "function"); };
const PC_TIP_OFF = "Pin to chat", PC_TIP_ON = "Pinned to chat: click to unpin", PC_NEEDS = "Evani.App needs an update to pin this";
// An original pushpin, tilted, in the tab's line weight (stroke 2, round caps); pinned fills its head.
const PC_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<g transform="rotate(40 12 12)"><path class="pc-head" d="M9 3h6M10 3v6l-3 4h10l-3-4V3"/><path d="M12 13v8"/></g></svg>';
const pcId = k => String(k.id);
// What Evani.App stores with the pin (its chip shows the title): "Column 79 · Volumetric-looking clouds · Photoreal".
function pcArgs(k) {
  const style = typeof styleName === "function" ? styleName(k.style) : k.style;
  const title = clip("Column " + k.id + " · " + (k.n || "(no asset picked)") + " · " + style, 120);
  const La = typeof loopCol === "function" && loopCol(k) && typeof lcIf === "function" ? lcIf(k) : null;
  const R = typeof revIf === "function" ? revIf(k) : null;
  // Evani.App's rules (its docs/evani-commons.md 5.10): plain text, at most 120 characters each, empty ones left out, threadKey exactly
  // "as-col<N>"; one bad field refuses the whole pin, so each is made to fit here.
  const a = { column: pcId(k), title };
  const put = (f, v) => { const s = clip(String(v == null ? "" : v).trim(), 120); if (s) a[f] = s; };
  put("item", k.n); put("style", style); put("category", typeof catName === "function" ? catName(k) : k.c);
  if (/^[0-9]{1,9}$/.test(pcId(k))) a.threadKey = "as-col" + pcId(k);
  if (La && La.id) put("author", La.id);
  if (R && R.id) put("reviewer", R.id);
  return a;
}
// Read Evani.App's pins (the one source of truth). A failure leaves nothing shown as pinned.
async function pcLoad() {
  const E = window.evani;
  if (!(E && E.chat && typeof E.chat.pins === "function")) { PC.pins = new Set(); PC.known = false; pcPaintAll(); return; }
  try {
    const r = await E.chat.pins();
    PC.pins = new Set((r && Array.isArray(r.pins) ? r.pins : []).map(p => String(p && p.column)).filter(Boolean)); PC.known = true;
  } catch (e) { PC.pins = new Set(); PC.known = false; }
  pcPaintAll();
}
// What went wrong, in a short message under the pin (absolutely placed: the card's rows don't move) and in the tab's notice line.
function pcSay(k, text) {
  PC.msg[k.id] = { text, bad: true, at: Date.now() };
  if (typeof note === "function") note(text);
  const c = typeof colEl === "function" ? colEl(k) : null; if (c && c._ws) pcPaint(c._ws, k);
  setTimeout(() => { const m = PC.msg[k.id]; if (m && Date.now() - m.at >= 5900) { delete PC.msg[k.id]; const d = colEl(k); if (d && d._ws) pcPaint(d._ws, k); } }, 6000);
}
const pcErrText = e => e && e.code === -32007 ? "Press the pin again: it needs your click." : e && e.code === -32001 ? PC_NEEDS + " (its copy of this tab can't pin yet)." : "Couldn't pin: " + clip(String((e && e.message) || e), 200);
async function pcClick(k) {
  if (!pcHost()) { pcSay(k, PC_NEEDS + ".", true); return; }
  const id = pcId(k); if (PC.busy.has(id)) return;
  const on = PC.pins.has(id), E = window.evani;
  PC.busy.add(id); pcPaintAll();
  try {
    // inside the owner's click: first the change he asked for, then pins of columns no longer on the board
    if (on) await E.chat.unpin({ column: id }); else await E.chat.pin(pcArgs(k));
    if (on) PC.pins.delete(id); else PC.pins.add(id);
    const gone = Array.from(PC.pins).filter(c => !S.cols.some(x => String(x.id) === c));
    for (const c of gone) { try { await E.chat.unpin({ column: c }); PC.pins.delete(c); } catch (e) { /* tidied on a later click */ } }
    delete PC.msg[k.id]; // done: the pin's own look says it (a message only when something is wrong)
  } catch (e) { pcSay(k, on ? pcErrText(e).replace("Couldn't pin", "Couldn't unpin") : pcErrText(e), true); }
  PC.busy.delete(id);
  await pcLoad(); // what Evani.App really holds
}
// The removed column leaves the chat too (called at the start of the owner's Remove click, restore.js trashCol).
function pcDropped(k) {
  const id = k && pcId(k); if (!id || !PC.pins.has(id) || !pcHost()) return;
  PC.pins.delete(id);
  window.evani.chat.unpin({ column: id }).then(() => pcLoad(), () => pcLoad());
}
// workshop.js wsBuild: the Chat link and ✕ get a column with the pin under them.
function pcMount(root, k) {
  const head = root.querySelector(".wsc-head"), title = head && head.querySelector(".title"); if (!title || head.querySelector(".wsc-ctl")) return;
  const ctl = document.createElement("div"); ctl.className = "wsc-ctl";
  head.insertBefore(ctl, title); ctl.appendChild(title);
  const b = document.createElement("button"); b.type = "button"; b.className = "wsc-pin"; b.setAttribute("data-ws-pin", ""); b.innerHTML = PC_SVG;
  const m = document.createElement("span"); m.className = "wsc-pinmsg"; m.setAttribute("role", "status"); m.hidden = true;
  const box = document.createElement("span"); box.className = "wsc-pinbox"; box.appendChild(b); box.appendChild(m); ctl.appendChild(box);
  b.addEventListener("click", e => { e.stopPropagation(); pcClick(colById(k.id) || k); });
}
// workshop.js wsCardPaint: the pin's state, tooltip and message.
function pcPaint(c, k) {
  const b = c && c.root && c.root.querySelector("[data-ws-pin]"); if (!b) return;
  const id = pcId(k), on = PC.pins.has(id), busy = PC.busy.has(id), host = pcHost();
  const tip = !host ? PC_NEEDS : on ? PC_TIP_ON : PC_TIP_OFF;
  if (b.title !== tip) { b.title = tip; b.setAttribute("aria-label", tip); }
  if (b.getAttribute("aria-pressed") !== String(on)) b.setAttribute("aria-pressed", String(on));
  b.classList.toggle("on", on); b.classList.toggle("busy", busy); b.classList.toggle("nohost", !host);
  const m = b.parentNode.querySelector(".wsc-pinmsg"), M = PC.msg[k.id];
  if (m) { m.hidden = !M; if (M) { if (m.textContent !== M.text) m.textContent = M.text; m.classList.toggle("bad", M.bad); } }
}
function pcPaintAll() {
  if (typeof S !== "object" || !S || !Array.isArray(S.cols) || typeof colEl !== "function") return;
  S.cols.forEach(k => { const d = colEl(k); if (d && d._ws) pcPaint(d._ws, k); });
}
function pcBoot() {
  if (PC.bootOk) return; PC.bootOk = true;
  const E = window.evani; if (!E) return;
  if (typeof E.on === "function") {
    E.on("chat", p => { if (!p || p.kind === "pins" || !p.kind) pcLoad(); }); // a chip removed (or added) in the chat
    E.on("visibility", () => pcLoad());
  }
  pcLoad(); setInterval(pcLoad, 60000);
}
if (window.evani && !/[?&]mode=action/.test(location.search)) Promise.resolve(window.evani.ready).then(pcBoot, pcBoot);
