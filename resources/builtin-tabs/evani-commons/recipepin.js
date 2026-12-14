/* Evani.commons 1.5.182 (recipepin.js, a page file after pinchat.js: the view files hold no calls or clocks): Pin to chat on every block card, for a game recipe (the owner, 2026-11-28: "on the block itself,
   I'd like like a little maybe pin to chat button, and it pins like its unique identifier. into the chat. And I can do
   this for as many as I want. Don't limit it."; Evani.App's Bible TOOL-42).
   - Where: every block card the page draws with xtCard (the Tree's cards and the Catalogue list beside it) and btCard
     (the inline bracket): the same pin icon and "Pin to chat" label as the Workshop cards (pinchat.js). Its tooltip:
     "Pin to chat: use this block in the game". My items (on this PC only) and items with no block id get none.
   - What: the owner's click calls evani.chat.pin({ block: "asset@style", name, kind, category }); a click on a pinned
     one unpins it. Evani.App keeps the pins with this project's orchestrator chat (one "Game recipe · N blocks" pill
     above the message box) and is the one source of truth: the page shows pinned only what evani.chat.pins() says.
     There is no limit. The Tree's header counts them.
   - A pin is data, never an instruction: it never changes a block, its version, its scores or its column, and it
     starts, queues and sends nothing. Without the call (an older Evani.App) the click says Evani.App needs an update. */
(function () {
  "use strict";
  // The new view (view/tree.js) adds CF later: read it when needed.
  const cf = () => window.CF || {};
  const say = t => { const C = cf(); if (typeof C.say === "function") C.say(t); else if (typeof note === "function") note(t); };
  const RP = { pins: new Set(), busy: new Set(), known: false, boot: false };
  const BLOCK_RE = /^[a-z0-9][a-z0-9-]{1,60}@[a-z0-9][a-z0-9-]{1,30}$/;
  const TIP_OFF = "Pin to chat: use this block in the game", TIP_ON = "Pinned to chat: in the game recipe. Click to unpin", NEEDS = "Evani.App needs an update to pin blocks";
  const host = () => { const E = window.evani; return !!(E && E.chat && typeof E.chat.pin === "function" && typeof E.chat.unpin === "function"); };
  const escA = s => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<g transform="rotate(40 12 12)"><path class="pc-head" d="M9 3h6M10 3v6l-3 4h10l-3-4V3"/><path d="M12 13v8"/></g></svg>';
  // The block's kind as the library names it (a scene or behaviour item is a model there).
  function kindOf(it) {
    const k = typeof xtCardKind === "function" ? xtCardKind(it) : "";
    return k === "planned" ? "mix" : k === "material" ? "material" : k === "mechanic" ? "mechanic" : k === "my item" ? "" : "model"; // the library's kinds: model, material, mix, mechanic
  }
  function keyOf(it, style) {
    if (!it || it.t === "Mine" || typeof cf().blockKeyOf !== "function") return "";
    const k = cf().blockKeyOf(it, style);
    return BLOCK_RE.test(k) ? k : "";
  }
  const meta = new Map(); // block id -> { name, kind, category } for the click
  function button(it, style) {
    const k = keyOf(it, style);
    if (!k) return "";
    meta.set(k, { name: String(it.name || it.n || "").slice(0, 120), kind: kindOf(it), category: String(it.cat || (typeof catName === "function" && it.t ? catName(it) : "") || "").slice(0, 120) });
    const on = RP.pins.has(k), tip = !host() ? NEEDS : on ? TIP_ON : TIP_OFF;
    return '<button type="button" class="rp-pin' + (on ? " on" : "") + '" data-rp-pin="' + escA(k) + '" aria-pressed="' + on + '" title="' + escA(tip) + '" aria-label="' + escA(tip) + '">' + SVG + "</button>";
  }
  // The pin goes in the card's first row, after its name and kind.
  const put = (h, b) => { if (!b || typeof h !== "string") return h; const i = h.indexOf('<div class="btn1">'); if (i < 0) return h; const j = h.indexOf("</div>", i); return j < 0 ? h : h.slice(0, j) + b + h.slice(j); };
  if (typeof xtCard === "function") {
    const xc0 = xtCard;
    xtCard = function (it, style) { const h = xc0.apply(this, arguments); try { return put(h, button(it, style)); } catch (e) { return h; } };
  }
  if (typeof btCard === "function" && typeof xtNodeItem === "function") {
    const bc0 = btCard;
    btCard = function (id, style) { const h = bc0.apply(this, arguments); try { return put(h, button(xtNodeItem(id), style)); } catch (e) { return h; } };
  }

  function paint() {
    document.querySelectorAll("[data-rp-pin]").forEach(b => {
      const k = b.getAttribute("data-rp-pin"), on = RP.pins.has(k), tip = !host() ? NEEDS : on ? TIP_ON : TIP_OFF;
      b.classList.toggle("on", on); b.classList.toggle("busy", RP.busy.has(k));
      if (b.getAttribute("aria-pressed") !== String(on)) b.setAttribute("aria-pressed", String(on));
      if (b.title !== tip) { b.title = tip; b.setAttribute("aria-label", tip); }
    });
    // The counter: in the Tree's header.
    const head = document.querySelector("#xtOverlay .xthead");
    if (head) {
      let c = head.querySelector("[data-rp-count]");
      if (!c) { c = document.createElement("span"); c.className = "rp-count small"; c.setAttribute("data-rp-count", ""); c.setAttribute("aria-live", "polite"); const t = head.querySelector(".xttitle"); if (t && t.nextSibling) head.insertBefore(c, t.nextSibling); else head.appendChild(c); }
      const n = RP.pins.size, words = n ? "📌 " + n + " pinned to chat" : "";
      if (c.textContent !== words) c.textContent = words;
      c.title = n ? n + " block" + (n === 1 ? " is" : "s are") + " pinned to this project's chat as the game recipe" : "";
    }
  }
  async function load() {
    const E = window.evani;
    if (!(E && E.chat && typeof E.chat.pins === "function")) { RP.pins = new Set(); RP.known = false; paint(); return; }
    try {
      const r = await E.chat.pins();
      RP.pins = new Set((r && Array.isArray(r.blocks) ? r.blocks : []).map(p => String(p && p.block)).filter(k => BLOCK_RE.test(k)));
      RP.known = true;
    } catch (e) { RP.pins = new Set(); RP.known = false; }
    paint();
  }
  window.RP_PINS = () => Array.from(RP.pins); // for the tests
  async function click(k) {
    if (!host()) { say(NEEDS + "."); return; }
    if (RP.busy.has(k)) return;
    const on = RP.pins.has(k), E = window.evani, m = meta.get(k) || {};
    RP.busy.add(k); paint();
    try {
      if (on) await E.chat.unpin({ block: k });
      else await E.chat.pin({ block: k, name: m.name || undefined, kind: m.kind || undefined, category: m.category || undefined });
      if (on) RP.pins.delete(k); else RP.pins.add(k);
    } catch (e) {
      const why = e && e.code === -32007 ? "Press the pin again: it needs your click." : e && e.code === -32601 ? NEEDS + "." : (on ? "Couldn't unpin: " : "Couldn't pin: ") + String((e && e.message) || e).slice(0, 200);
      say(why);
    }
    RP.busy.delete(k);
    await load(); // what Evani.App really holds
  }
  // The pin's own click: never the card's (it would select the card or open its menu).
  document.addEventListener("click", e => {
    const b = e.target && e.target.closest && e.target.closest("[data-rp-pin]");
    if (!b) return;
    e.preventDefault(); e.stopPropagation();
    click(b.getAttribute("data-rp-pin"));
  }, true);
  document.addEventListener("keydown", e => {
    if ((e.key === "Enter" || e.key === " ") && e.target && e.target.closest && e.target.closest("[data-rp-pin]")) e.stopPropagation();
  }, true);
  // Cards are drawn again often: their pins follow the state after each paint.
  if (typeof MutationObserver === "function") {
    let queued = false;
    new MutationObserver(() => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; paint(); }); }).observe(document.body, { childList: true, subtree: true });
  }
  const st = document.createElement("style");
  st.textContent = ".btcard .btn1 .rp-pin{margin-left:auto;flex:none;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:1px solid transparent;border-radius:6px;background:none;color:var(--mut,#8a8f98);cursor:pointer;opacity:.75}" +
    ".btcard .btn1 .rp-pin:hover,.btcard .btn1 .rp-pin:focus-visible{opacity:1;border-color:var(--acc,#6aa0ff);outline:none}" +
    ".btcard .btn1 .rp-pin.on{opacity:1;color:var(--acc,#6aa0ff)}.btcard .btn1 .rp-pin.on .pc-head{fill:currentColor}.btcard .btn1 .rp-pin.busy{opacity:.4}" +
    ".rp-count{margin-left:10px;white-space:nowrap}";
  document.head.appendChild(st);
  function boot() {
    if (RP.boot) return; RP.boot = true;
    const E = window.evani; if (!E) return;
    if (typeof E.on === "function") {
      E.on("chat", p => { if (!p || p.kind === "pins" || !p.kind) load(); }); // removed or cleared in the chat
      E.on("visibility", () => load());
    }
    load(); setInterval(load, 60000);
  }
  if (window.evani && !/[?&]mode=action/.test(location.search)) Promise.resolve(window.evani.ready).then(boot, boot);
})();
