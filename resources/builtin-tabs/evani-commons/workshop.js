"use strict";
/* Evani.commons 1.5.53: the Workshop, the Reviewer panel and the Tree in the Evani design (the owner's two reference pictures, 2026-11-12:
   "Workshop" and "Tree"). Loaded last (after as4.js); the same scope as as1.js-as4.js. Styles: workshop.css.

   VIEW ONLY. Nothing here starts, wakes, stops or restarts a helper, opens a round, scores, packs, sends or writes the board:
   - every number, state and picture is read from the tab's own records (S.cols, LOOP, S.queue, CM, the send records, BLK) through the
     functions the rest of the tab uses (loopPill, rvRefSrc / refFor with the locked picture, rvOursSrc, scoreHtml, cvStatus, xtInfo ...);
   - every button is the tab's own: the column's Go / Stop / Run again button is moved into its card, and the few actions a card offers
     besides (Remind, Retry, Send review now ...) press the column's real button, which exists only while that action is valid;
   - a column's whole old body (reference box, steps, round history, building blocks, notes, Evani.commons box) and its launch choices stay
     in the page as they were, folded under Details / Settings / History / Publishing (or all shown in the "Full columns" layout).
   Drawing: each card is built once and then only its changed parts are written (no flicker, no lost scroll or focus). Pictures load
   lazily, as small thumbnails made once on this computer (the full picture opens on a click, in the lightbox); a picture slot is keyed
   by its column, round and picture, so it never shows another round's or column's image, and a late answer for an old key is dropped.
   A part that fails to draw keeps its last good state, marked as such, and the rest of the page goes on. */

const WS_VER = "1.5.65", WS_KEY = "workshop";
const WS = { q: "", style: "", layout: "grid", rvOpen: true, rvW: 0, open: {}, noteOpen: {}, reqOpen: {}, revSel: null, revPin: false, xshow: "all", xstat: "all", xtab: "details", xselOpen: true };
const WS_LAYOUTS = [["grid", "Cards", "Columns side by side as compact cards"], ["list", "List", "One wide card per row"], ["full", "Full columns", "Every column shown in full, with all its sections open (as before)"]];
const WS_TOGS = [["all", "Details", "Everything in this column: its reference, steps, rounds, building blocks, notes and publishing"], ["cfg", "Settings", "The column's asset, style, goal, loop, scoring and model"], ["hist", "History", "Every round with its pictures and the reviewer's feedback"], ["pub", "Publishing", "Evani.commons: pack and share, the versions on Evani.app, adopt"]];
const wsSet = (el, html) => { if (el && el._h !== html) { el._h = html; el.innerHTML = html; } };
const wsHide = (el, on) => { if (el && el.hidden !== !!on) el.hidden = !!on; };
const wsTog = (el, cls, on) => { if (el && el.classList.contains(cls) !== !!on) el.classList.toggle(cls, !!on); };
const wsNarrow = () => !!(window.matchMedia && matchMedia("(max-width: 999px)").matches);
function wsErr(where, e) { try { console.warn("workshop " + where + ": " + ((e && e.message) || e)); } catch (x) { /* fine */ } }

/* ---------- the saved view choices (their own storage key; never the board) ---------- */
function wsSave() { try { const E = window.evani; if (E && E.storage) E.storage.set(WS_KEY, { v: 1, layout: WS.layout, rvOpen: WS.rvOpen, rvW: WS.rvW }).catch(() => {}); } catch (e) { /* this page keeps it */ } }
function wsLoad() {
  try {
    const E = window.evani; if (!E || !E.storage) return;
    E.storage.get(WS_KEY).then(v => {
      if (!v || v.v !== 1) return;
      if (WS_LAYOUTS.some(x => x[0] === v.layout)) WS.layout = v.layout;
      if (typeof v.rvOpen === "boolean") WS.rvOpen = v.rvOpen;
      if (+v.rvW >= 260 && +v.rvW <= 900) WS.rvW = +v.rvW;
      wsLayoutApply(); wsRvApply();
    }).catch(() => {});
  } catch (e) { /* the defaults */ }
}

/* ---------- pictures: lazy, small, never stale ---------- */
const WS_TH = new Map(); // "<w>|<src>" -> Promise<thumb data url | src | null>
const WS_THR = new Map(); // "<w>|<src>" -> the finished thumbnail, for drawing it at once when a slot is built again
const WS_IT = new Map(); // a slot id -> its finished thumbnail (drawn at once when its html is built again)
const WS_GET = new Map(); // a slot id -> { get: () => [src, why], w, tries }
function wsThumb(src, w) {
  const key = w + "|" + src;
  if (WS_TH.has(key)) return WS_TH.get(key);
  const p = new Promise(res => {
    const im = new Image(); im.decoding = "async";
    im.onload = () => {
      try {
        const nw = im.naturalWidth || w, nh = im.naturalHeight || w, sc = Math.min(1, w / nw);
        if (sc > 0.9) { WS_THR.set(key, src); return res(src); } // small enough as it is
        const cv = document.createElement("canvas"); cv.width = Math.max(1, Math.round(nw * sc)); cv.height = Math.max(1, Math.round(nh * sc));
        cv.getContext("2d").drawImage(im, 0, 0, cv.width, cv.height);
        const u = cv.toDataURL("image/jpeg", 0.86); WS_THR.set(key, u); if (WS_THR.size > 500) WS_THR.delete(WS_THR.keys().next().value); res(u);
      } catch (e) { res(src); } // a picture the canvas may not read: shown as it is
    };
    im.onerror = () => { WS_TH.delete(key); res(null); };
    im.src = src;
  });
  WS_TH.set(key, p);
  if (WS_TH.size > 500) WS_TH.delete(WS_TH.keys().next().value);
  return p;
}
let WS_IO = null; const WS_SEEN = new Set();
function wsObserve(el) {
  if (!el || WS_SEEN.has(el)) return;
  if (!WS_IO) {
    if (!("IntersectionObserver" in window)) { wsVisible(el); return; }
    WS_IO = new IntersectionObserver(es => es.forEach(x => { if (x.isIntersecting) { WS_IO.unobserve(x.target); WS_SEEN.delete(x.target); wsVisible(x.target); } }), { rootMargin: "300px" });
  }
  WS_SEEN.add(el); WS_IO.observe(el);
}
function wsSweep() { WS_SEEN.forEach(el => { if (!el.isConnected) { WS_SEEN.delete(el); if (WS_IO) WS_IO.unobserve(el); } }); }
// A slot that came into view: read its picture (only now: no read for what is never looked at) and draw its thumbnail.
function wsVisible(el) {
  if (!el.isConnected) return;
  if (el._wsSrc) { wsFill(el, el._wsSrc, el._wsW || 480); return; }
  const id = el.getAttribute("data-wsk"), G = id && WS_GET.get(id); if (!G) return;
  let r = null; try { r = G.get(); } catch (e) { r = null; }
  const src = r && r[0];
  if (src) {
    wsThumb(src, G.w).then(t => {
      if (!t) { document.querySelectorAll('.wswant[data-wsk="' + CSS.escape(id) + '"]').forEach(s => { s.classList.add("wsnone"); s.title = "Couldn't load the picture"; }); return; }
      WS_IT.set(id, t); if (WS_IT.size > 800) WS_IT.delete(WS_IT.keys().next().value);
      document.querySelectorAll('.wswant[data-wsk="' + CSS.escape(id) + '"]').forEach(s => { const im = new Image(); im.alt = ""; im.decoding = "async"; im.src = t; s.replaceWith(im); });
    });
  } else if (r && r[1] === "loading" && (G.tries = (G.tries || 0) + 1) < 40) setTimeout(() => { if (el.isConnected) wsVisible(el); }, 1500);
  else el.classList.add("wsnone");
}
function wsWantHtml(id, w, get, initial) {
  const t = WS_IT.get(id); if (t) return '<img alt="" decoding="async" src="' + esc(t) + '">';
  WS_GET.set(id, { get, w });
  return '<span class="wswant" data-wsk="' + esc(id) + '">' + esc(initial || "") + "</span>";
}
function wsScan(root) { if (!root) return; root.querySelectorAll(".wswant[data-wsk]:not(.wsnone)").forEach(wsObserve); wsSweep(); }
// A labelled picture slot (Target / Latest result): rebuilt only when its key changes, so it never shows another round's image.
function wsSlot(el, s) {
  if (!el || el._k === s.key) return; el._k = s.key;
  const lab = '<div class="rvlab" title="' + esc(s.label) + '">' + esc(s.label) + "</div>";
  if (s.src) {
    el.innerHTML = lab + '<div class="pic rvp wsload" data-wsimg><span class="wsph">loading…</span></div>';
    const pic = el.querySelector("[data-wsimg]"); pic._wsSrc = s.src; pic._wsW = s.w || 480; pic._wsAlt = s.label; pic._wsKey = s.key; pic._wsPick = s.pick || "";
    const done = WS_THR.get(pic._wsW + "|" + s.src);
    if (done) wsPut(pic, done, s.src); else wsObserve(pic); // a thumbnail made before is drawn at once (a redrawn column doesn't flash "loading")
  } else {
    const why = s.why || "", pend = why === "pending" || why === "none-yet";
    const note = why === "loading" ? 'loading<span class="dots"></span>' : why === "failed" ? "Couldn't load<br>" + (typeof retryBtn === "function" ? retryBtn(s.retry) : "") : why === "none-yet" ? esc(s.note || "No result yet") : why === "pending" ? "Pending first release" : 'no picture<br><span class="small">' + esc(why) + "</span>";
    el.innerHTML = lab + '<div class="pic none rvp rvnone' + (why === "failed" ? " pfail" : "") + (pend ? " rvpend" : "") + '">' + note + "</div>";
  }
  wsTallFit(el.closest(".pics.rvpics")); // v1.5.59: the pair's frame follows the pictures it now holds
}
// Draw a slot's thumbnail; an answer for a slot that has since moved to another picture is dropped.
function wsFill(pic, src, w) {
  const key = pic._wsKey;
  wsThumb(src, w).then(t => {
    if (!pic.isConnected || pic._wsKey !== key) return;
    if (!t) { pic.classList.remove("wsload"); pic.classList.add("pfail", "none", "rvnone"); pic.innerHTML = "Couldn't load"; return; }
    wsPut(pic, t, src);
  });
}
function wsPut(pic, t, src) {
  const im = new Image(); im.alt = pic._wsAlt || ""; im.decoding = "async"; im.dataset.full = src; // the lightbox (hd.js) opens the full picture
  if (pic._wsPick) im.dataset.pick = pic._wsPick; // v1.5.115: and swaps in the original from disk when it lands after the viewer opened (as3.js picPickSrc)
  im.addEventListener("load", () => { pic.classList.remove("wsload"); wsTallFit(pic.closest(".pics.rvpics")); }, { once: true });
  im.src = t; pic.replaceChildren(im);
  wsTallFit(pic.closest(".pics.rvpics")); // the slot's old picture is gone: back to the default frame until the new one has loaded
}

/* v1.5.59: a tall picture is shown whole (the owner, 2026-11-12: "the chimp image is oversized for the box ... make the box bigger, but keeping
   the top in line with all the others so that it's just the bottom that moves down. And the same in the review side as well").
   The default frame stays 4:3 (height 0.75 x width) and fills it as before. When a slot's picture is taller than that (a standing figure),
   both frames of that pair (Target and Latest result; Target and Round N result in the Reviewer panel) take the taller picture's shape
   (--wsar, the same width) and show both pictures whole (no crop, no stretch); a wider picture is never shrunk or changed.
   In the Cards and Full columns strip the cards share their rows (1.5.55), so a taller pair would push every card's lower rows down. A tall
   card therefore adds no height to the shared rows: its pair hangs below the pictures row by the extra height (a negative bottom margin,
   workshop.css), its lower parts are drawn that much lower (--wsx), and its own box is that much longer at the bottom. Its top, and every
   other card, stay exactly where they were. */
const WS_FRAME = 0.75; // the default frame: height / width
function wsPicNeed(pics) {
  let need = 0;
  pics.querySelectorAll(".rvslot .pic img").forEach(im => { if (im.naturalWidth && im.naturalHeight) need = Math.max(need, im.naturalHeight / im.naturalWidth); });
  return need;
}
function wsTallFit(pics) {
  if (!pics || !pics.isConnected) return;
  const need = wsPicNeed(pics), tall = need > WS_FRAME * 1.01; // a picture within 1 % of the frame fits it
  const ar = tall ? "1000 / " + Math.round(need * 1000) : "", g = tall ? String(Math.round(need * 1000) / 1000 - WS_FRAME) : "";
  wsTog(pics, "wstall", tall);
  if (pics.style.getPropertyValue("--wsar") !== ar) { if (ar) { pics.style.setProperty("--wsar", ar); pics.style.setProperty("--wsg", g); } else { pics.style.removeProperty("--wsar"); pics.style.removeProperty("--wsg"); } }
  if (pics.classList.contains("wsc-pics")) wsGrow(pics);
}
// A Workshop card whose pair is tall: in the shared-row strip, its lower rows are drawn lower by the extra height (--wsx on the column).
function wsGrow(pics) {
  const col = pics.closest(".col"), card = pics.closest(".wscard"); if (!col || !card) return;
  let dx = 0;
  if (pics.classList.contains("wstall") && /^subgrid/.test(getComputedStyle(card).gridTemplateRows)) {
    const f = pics.querySelector(".rvslot .pic"), w = f ? f.getBoundingClientRect().width : 0, g = +pics.style.getPropertyValue("--wsg") || 0;
    dx = Math.max(0, Math.round(w * g * 100) / 100);
  }
  const v = dx ? dx + "px" : "";
  wsTog(col, "wsgrow", !!dx);
  if (col.style.getPropertyValue("--wsx") !== v) { if (v) col.style.setProperty("--wsx", v); else col.style.removeProperty("--wsx"); }
  const strip = col.parentElement; if (!strip) return;
  let mx = 0; strip.querySelectorAll(":scope > .col.wsgrow").forEach(c => { mx = Math.max(mx, parseFloat(c.style.getPropertyValue("--wsx")) || 0); });
  const sv = mx ? mx + "px" : "";
  if (strip.style.getPropertyValue("--wsxmax") !== sv) { if (sv) strip.style.setProperty("--wsxmax", sv); else strip.style.removeProperty("--wsxmax"); } // room below the strip for the longest card
  if (!WS_PRO && "ResizeObserver" in window) WS_PRO = new ResizeObserver(es => es.forEach(x => { try { wsGrow(x.target); } catch (e) { /* the next draw */ } }));
  if (WS_PRO && !pics._wsRo) { pics._wsRo = true; WS_PRO.observe(pics); } // a new width or layout: the extra height follows
}
let WS_PRO = null;

/* ---------- one column's states (read only) ---------- */
// The latest round that has a result picture (or is loading one): { r, src, why, retry }, else { why: "none-yet", note }.
function wsLatest(k) {
  const rs = k.rounds || [];
  for (let i = rs.length - 1; i >= 0; i--) {
    const r = rs[i]; if (!r || !r.capture && !r.picKey) continue;
    const s = rvOursSrc(r);
    if (s[0]) return { r, src: s[0] };
    if (s[1] === "loading" || s[1] === "failed") return { r, why: s[1], retry: s[2] };
  }
  return { r: null, why: "none-yet", note: rs.length ? "Round " + rs.length + " is being made" : "No round yet" };
}
function wsAuthorState(k) {
  const L = loopCol(k) ? lcIf(k) : null, n = (k.rounds || []).length, cur = n ? k.rounds[n - 1] : null;
  const mins = cur && cur.openedAt && cur.steps == null ? Math.max(0, Math.round((Date.now() - cur.openedAt) / 60000)) : null;
  if (L) {
    if (starts.has(k.id) || startPending(L)) return { t: "starting", cls: "wait" };
    if (L.block === "click") return { t: "waiting for Go", cls: "warn" };
    if (L.block === "pause") return { t: "paused with the run", cls: "warn" };
    if (L.block === "budget") return { t: "stopped: " + stopShort(), cls: "bad" };
    if (L.slot) return { t: waitText(k) || "waiting for a free place", cls: "wait" };
    if (L.busy) return { t: L.stuck ? "Evani.App stayed busy" : "Evani.App busy, trying again", cls: "warn" };
    if (workerBusy(L)) return { t: (k.phase === "getref" ? "making the reference picture" : "working on round " + n) + (mins != null ? " · " + mins + " min" : ""), cls: "act" };
  }
  if (k.st === "queued") return { t: "round " + n + " with the reviewer", cls: "" };
  if (k.st === "running") return { t: k.phase === "getref" ? "making the reference picture" : L && feedbackDue(k, L) ? "review back: sends soon" : "working on round " + n, cls: "act" };
  if (k.st === "done" || k.final === "ok") return { t: "finished: goal reached", cls: "ok" };
  if (k.st === "max" || k.final === "max") return { t: "finished: max rounds", cls: "warn" };
  if (k.st === "failed" || k.final === "failed") return { t: "stopped: failed", cls: "bad" };
  if (k.st === "budget" || k.final === "budget") return { t: "stopped: " + stopShort(), cls: "bad" };
  if (k.st === "stopped" || k.final === "stopped") return { t: "stopped", cls: "" };
  return { t: k.rounds && k.rounds.length ? "idle" : "not started", cls: "" };
}
/* The reviewer side of a column, in the words of the Reviewer panel: one source for the panel and the card.
   key: reviewing | queued | blocked | failed | complete | returned | waiting | none. round: the round it is about. */
function wsRevState(k) {
  if (!k) return null;
  const R = revIf(k), L = loopCol(k) ? lcIf(k) : null, loop = loopCol(k), n = (k.rounds || []).length;
  const q = S.queue.find(x => x.col === k.id), sc = catLastScored(k);
  const on = R && R.on && R.on.col === k.id ? R.on.round : null, rnd = on || (q ? q.round : sc ? sc.n : n || null);
  if (loop && typeof autoWaiting === "function" && autoWaiting(k, "reviewer")) { const F = LOOP.retry && LOOP.retry[pickKey("reviewer", k)]; return { key: "failed", label: "Failed · tries again" + (F ? " (" + F.tries + " of " + AUTO_TRIES + ")" : ""), cls: "bad", round: rnd }; }
  if (k.st === "failed") return { key: "failed", label: "Failed", cls: "bad", round: rnd, why: ((LOOP.stats || {})[k.id] || {}).stop ? LOOP.stats[k.id].stop.why : "" };
  if (R && R.block === "budget") return { key: "blocked", label: "Blocked: " + stopShort(), cls: "bad", round: rnd, why: R.why || "" };
  if (k.st === "queued") {
    if (R && R.block === "click") return { key: "blocked", label: "Blocked: waiting for Go", cls: "warn", round: rnd };
    if (R && R.block === "pause") return { key: "blocked", label: "Blocked: paused with the run", cls: "warn", round: rnd };
    if (R && (R.block === "attn" || R.attn)) return { key: "blocked", label: "Blocked: needs a look", cls: "warn", round: rnd, why: R.attn || "" };
    if (R && R.busy) return { key: "blocked", label: R.stuck ? "Blocked: Evani.App stayed busy" : "Blocked: Evani.App busy, trying again", cls: "warn", round: rnd };
    if (R && R.on && R.on.col === k.id && (busySt(R.state) || startPending(R))) return { key: "reviewing", label: "Reviewing", cls: "act", round: on };
    if (R && R.slot) return { key: "queued", label: "Queued · " + (waitText(k) || "waiting for a free place").replace(/^Waiting for a free place/, "waiting for a place"), cls: "wait", round: rnd };
    if (!loop && q && k.phase === "review") return { key: "reviewing", label: "Reviewing", cls: "act", round: rnd };
    return { key: "queued", label: "Queued", cls: "wait", round: rnd };
  }
  if (sc) {
    const fin = !!k.final;
    if (L && L.fbSent >= sc.n) return { key: "returned", label: "Feedback returned" + (fin ? " (final)" : ""), cls: "ok", round: sc.n };
    if (L && L.id && feedbackDue(k, L)) return { key: "complete", label: L.hold ? "Review complete · held for your note" : "Review complete · sending", cls: L.hold ? "warn" : "ok", round: sc.n, due: !L.hold }; // reviewed, its feedback still to go back: in the queue
    return { key: "reviewed", label: loop ? "Review complete" : "Review sent", cls: "ok", round: sc.n }; // nothing left to do for this review
  }
  if (n) return { key: "waiting", label: "Waiting for round " + n, cls: "", round: n };
  return { key: "none", label: "No review yet", cls: "", round: null };
}
const WS_RANK = { reviewing: 0, queued: 1, blocked: 2, failed: 3, complete: 4 }; // the review queue, in this order; "returned" and "reviewed" are listed under Recently reviewed
function wsPubState(k) { // what the column's Evani.commons box says, in one line: { html } or null
  if (!k || !sendKind(k)) return null;
  const P = CM.pub && CM.pub[itemKeyOf(k)], pub = P && P.published, out = [];
  if (P && P.err) out.push('<span class="wst warn" title="' + esc(String(P.err)) + '">Evani.app: couldn\'t check (last answer kept)</span>');
  else if (pub) out.push('<span class="wst ok">Live on Evani.app' + (pub.server_score != null ? " · " + EvaniScore100.stars(Number(pub.server_score)) : "") + "</span>");
  else if (P) out.push('<span class="wst">Not on Evani.app yet</span>');
  let e = null, s = null;
  if (typeof ssSendOf === "function" && typeof ssStateOf === "function") { e = ssSendOf(k); s = e ? ssStateOf(e) : null; } // the send-state machine (sendstate.js), when this copy has it
  if (s && typeof SS_LABEL === "object") {
    const cls = (typeof SS_CLS === "object" && SS_CLS[s.state]) || "";
    out.push('<span class="wst ' + (cls === "act" ? "wait" : cls) + '" title="' + esc(s.why || "") + '">Round ' + esc(e.round) + ": " + esc(SS_LABEL[s.state] || s.state) + "</span>");
  } else {
    e = typeof sentFor === "function" ? sentFor(k).filter(x => x.state !== "skip")[0] : null;
    const pk = CM.pkgs && CM.pkgs[k.id];
    const SL = { queued: ["Queued to pack", "wait"], packing: ["Packing", "wait"], packed: ["Packed, sending", "wait"], sharing: ["Sending", "wait"], sending: ["Sending", "wait"], sent: ["Sent: in the server's queue", "ok"], failed: ["Send failed", "warn"], later: ["Waiting to send", "warn"], card: ["Needs your click", "warn"], "needs-click": ["Needs your click", "warn"] };
    const PL = { packing: ["Packing", "wait"], ready: ["Packed, not uploaded", ""], card: ["Share card open", "warn"], sent: ["Sent: in the server's queue", "ok"], problems: ["Problems found", "warn"], failed: ["Packing failed", "warn"] };
    const x = e ? SL[e.state] : pk ? PL[pk.state] : null;
    if (x) out.push('<span class="wst ' + x[1] + '" title="' + esc((e && e.why) || (pk && pk.why) || "") + '">Round ' + esc(e ? e.round : pk.round) + ": " + x[0] + "</span>");
  }
  return out.length ? { html: '<span class="lbl">Evani.app</span>' + out.join("") } : null;
}
// The one line a card leads with when something needs a look: the column's own words (its "not started", warning or final line).
function wsNote(k, d) {
  const body = d.querySelector("[data-body]"); if (!body) return null;
  const pick = sel => body.querySelector(sel);
  const el = pick(".gowhy") || pick(".final.bad") || pick(".tl .step.bad") || pick(".tl .step.warn") || pick(".final");
  if (el) {
    const t = el.textContent.replace(/\s+/g, " ").replace(/^[!■▶✓‖↻]\s*/, "").trim();
    const cls = el.classList.contains("bad") || el.classList.contains("gowhy") && /fail/i.test(t) ? "bad" : el.classList.contains("ok") ? "" : "warn";
    return { t, cls: el.classList.contains("final") && el.classList.contains("ok") ? "" : cls };
  }
  const L = loopCol(k) ? lcIf(k) : null;
  if (L && L.note && (k.st === "running" || k.st === "queued")) return { t: L.note, cls: "" };
  return null;
}

/* ---------- the column card ---------- */
const WS_PX = [["[data-remind]", "Remind", "Wakes this column's author with a reminder"], ["[data-busyretry]", null, "Asks Evani.App again now"], ["[data-refretry]", null, "Asks for one new reference picture"], ["[data-cont]", null, ""], ["[data-contrev]", null, ""], ["[data-sendnow]", "Send review now", "Sends the review and your notes to the author now"]];
/* A long note shows its first lines (the cards keep one shared row for it, so a long one doesn't push the rest of its card out of line
   with the others); "more" opens the whole of it in place, "less" folds it again. Its full words are also in its tooltip. */
let WS_RO = null;
function wsNoteFit(note) {
  const nt = note && note.querySelector(".wsc-nt"), mb = note && note.querySelector("[data-ws-more]"); if (!nt || !mb) return;
  wsHide(mb, !(note.classList.contains("open") || nt.scrollHeight > nt.clientHeight + 1));
}
function wsNoteWatch(note) {
  const nt = note && note.querySelector(".wsc-nt"); if (!nt || !("ResizeObserver" in window)) return;
  if (!WS_RO) WS_RO = new ResizeObserver(es => es.forEach(x => { try { wsNoteFit(x.target.closest(".wsc-note")); } catch (e) { /* the next draw */ } }));
  WS_RO.observe(nt); // shown, hidden, a new width or a new layout: the "more" button follows
}
function wsNoteState(note, on) {
  if (!note) return;
  wsTog(note, "open", !!on);
  const mb = note.querySelector("[data-ws-more]");
  if (mb) { const t = on ? "less" : "more"; if (mb.textContent !== t) mb.textContent = t; mb.setAttribute("aria-expanded", String(!!on)); mb.title = on ? "Show only the first lines of this note" : "Show the whole note"; }
  wsNoteFit(note);
}
function wsBuild(d, k) {
  const root = document.createElement("div"); root.className = "wscard";
  root.innerHTML = '<div class="wsc-head"><div class="wsc-id"><span class="wsc-name" data-w="name"></span><span class="wsc-sub" data-w="sub"></span></div></div>' +
    '<div class="wsc-state" data-w="state"></div>' +
    '<div class="pics rvpics wsc-pics" data-w="pics"><div class="rvslot" data-w="tgt"></div><div class="rvslot" data-w="res"></div></div>' +
    '<div class="wsc-prog" data-w="prog"></div><dl class="wsc-who" data-w="who"></dl>' +
    '<div class="wsc-note" data-w="note" role="status" hidden><span class="wsc-nt" data-w="nt"></span><button type="button" class="wsc-more" data-ws-more aria-expanded="false" hidden>more</button></div><div class="wsc-pub" data-w="pub" hidden></div>' +
    '<div class="wsc-req" data-w="req" aria-label="Blocks this column needs first" hidden></div>' +
    '<div class="wsc-acts"><span class="wsc-btns"><span class="wsc-go" data-w="go"></span><span class="wsc-px" data-w="px"></span></span><span class="wsc-tree" data-w="tree"></span></div>' +
    '<div class="wsc-togs" data-w="togs" role="group" aria-label="Show more of this column">' + WS_TOGS.map(x => '<button type="button" data-ws-tog="' + x[0] + '" aria-expanded="false" title="' + esc(x[2]) + '">' + x[1] + "</button>").join("") + "</div>";
  d.insertBefore(root, d.firstChild);
  const el = {}; root.querySelectorAll("[data-w]").forEach(e => { el[e.getAttribute("data-w")] = e; });
  wsNoteWatch(el.note);
  const title = d.querySelector(".hd .title"); if (title) root.querySelector(".wsc-head").appendChild(title); // its Chat and ✕ (paint keeps them right)
  if (typeof pcMount === "function") pcMount(root, k); // v1.5.73: Pin to chat, under the Chat link and ✕ (pinchat.js)
  const go = d.querySelector("[data-go]"); if (go) el.go.appendChild(go); // the column's own Go / Stop / Run again
  root.addEventListener("click", e => {
    const kk = colById(k.id) || k;
    const tg = e.target.closest("[data-ws-tog]");
    if (tg) { const w = tg.getAttribute("data-ws-tog"), o = wsOpen(kk); o[w] = !o[w]; WS.open[kk.id] = o; wsCardPaint(kk); return; }
    if (e.target.closest("[data-ws-more]")) { WS.noteOpen[kk.id] = !WS.noteOpen[kk.id]; wsNoteState(el.note, WS.noteOpen[kk.id]); return; } // a long note: the whole of it, or its first lines again
    const rq = e.target.closest("[data-ws-req]"); // v1.5.60: a missing block's own small button: opens that block, starts nothing
    if (rq) { wsReqGo(kk, rq.getAttribute("data-ws-req")); return; }
    if (e.target.closest("[data-ws-reqmore]")) { WS.reqOpen[kk.id] = !WS.reqOpen[kk.id]; wsCardPaint(kk); return; }
    const px = e.target.closest("[data-ws-px]");
    if (px) { const sel = WS_PX[+px.getAttribute("data-ws-px")][0], real = d.querySelector("[data-body] " + sel); if (real && !real.disabled) real.click(); wsCardPaint(kk); return; }
    if (e.target.closest("[data-ws-tree]") && typeof openTreeExplorer === "function") { openTreeExplorer(kk.id); wsViewMark("tree"); }
  });
  return { root, el, d };
}
/* v1.5.60: the blocks a column needs before Go can start it (blocks.js blocksUnmet), each on its own line with one small button. The row
   is its own shared row (empty on a card with nothing missing); a long list shows its first WS_REQ_MAX lines and "more" (the same
   affordance as a long note). */
const WS_REQ_MAX = 3;
function wsReqHtml(k, U) {
  const open = !!WS.reqOpen[k.id], shown = open ? U : U.slice(0, WS_REQ_MAX);
  return '<div class="wsc-rqh">Needs ' + (U.length === 1 ? "this block" : "these blocks") + " first</div>" +
    '<ul class="wsc-rql" aria-label="Missing blocks">' + shown.map(x => '<li><span class="wsc-rqn" title="' + esc(x.name + " · " + x.reason + (x.why ? " · why it is needed: " + x.why : "")) + '">' + esc(x.name) + "</span>" +
      '<button type="button" class="lk" data-ws-req="' + esc(x.block) + '" title="' + esc(x.col ? "Opens column " + x.col.id + " (" + x.name + "). It does not start it." : "No column for " + x.name + " yet: opens it in the Tree, where Work on this asset adds one. It does not start anything.") + '">Go to required block</button></li>').join("") + "</ul>" +
    (U.length > WS_REQ_MAX ? '<button type="button" class="wsc-more" data-ws-reqmore aria-expanded="' + open + '" title="' + (open ? "Show only the first blocks" : "Show every missing block") + '">' + (open ? "less" : (U.length - WS_REQ_MAX) + " more") + "</button>" : "");
}
// A missing block's button: its column (shown in the Workshop with its Details open), or, with no column yet, the block selected in the Tree. Never starts, queues or adds anything.
function wsReqGo(k, bid) {
  const n = BLK && BLK.nodes[bid]; if (!n) return;
  const col = blockColsOf(bid, k.style)[0];
  if (col) { WS.open[col.id] = Object.assign({}, wsOpen(col), { all: true }); wsShowCol(col.id, { jump: true }); return; }
  if (typeof openTreeExplorer !== "function" || typeof xtSetRoot !== "function") return;
  openTreeExplorer(k.id);
  const key = n.t && n.kind !== "planned" ? n.t + "|" + n.c + "|" + n.n : "b:" + bid /* a mix keeps its block key (tree.js xtKey) */, it =typeof xtFind === "function" ? xtFind(key) : null;
  if (it && it.kind && typeof xtPaintTabs === "function") { XT.kind = it.kind; xtPaintTabs(); }
  xtSetRoot(key); wsViewMark("tree");
}
function wsOpen(k) {
  if (WS.open[k.id]) return WS.open[k.id];
  return { cfg: k.st === "idle" && !(k.rounds || []).length }; // a new column opens on its settings: pick its asset, style, goal and model, then Go
}
function wsCardPaint(k) {
  if (!VIEW || REST) return;
  const d = colEl(k); if (!d) return;
  let c = d._ws; if (!c || !d.contains(c.root)) c = d._ws = wsBuild(d, k);
  const el = c.el;
  try {
    wsSet(el.name, esc(k.n || "(no asset picked)"));
    el.name.title = k.n || "";
    const subT = "Column " + k.id + " · " + styleName(k.style) + " · " + catName(k);
    wsSet(el.sub, esc(subT)); if (el.sub.title !== subT) el.sub.title = subT; // the title and this line show two lines at most (the card rows line up); the whole words are in their tooltips
    if (typeof pcPaint === "function") pcPaint(c, k);
    const pe = d.querySelector("[data-p]"), pill = pe ? '<span class="' + esc(pe.className) + '">' + esc(pe.textContent) + "</span>" : "";
    const locked = typeof lockedPicOf === "function" && lockedPicOf(k);
    const held = typeof lockFrameLine === "function" ? lockFrameLine(k) : ""; // v1.5.81 (lockframe.js): Evani.app locked a picture of another framing
    wsSet(el.state, pill + (typeof tierHtml === "function" ? tierHtml(k) : "") + (locked ? '<span class="pill done" title="Scored against the picture locked on Evani.app">Locked target</span>' : "") + (held ? '<span class="pill max" data-lockframe title="' + esc(held) + '">Website target is another kind</span>' : ""));
    // Target (the locked picture when the item has one, else the stored reference) and the latest result
    const ref = rvRefSrc(k);
    wsSlot(el.tgt, { key: "t|" + k.id + "|" + k.style + "|" + k.n + "|" + (ref[0] || "") + "|" + (ref[1] || ""), label: locked ? "Target (locked)" : "Target", src: ref[0], why: ref[1], retry: ref[2], w: 480, pick: "t:" + k.id });
    const lt = wsLatest(k);
    wsSlot(el.res, { key: "r|" + k.id + "|" + (lt.r ? lt.r.n + "|" + (lt.r.postedAt || "") : "-") + "|" + (lt.src || "") + "|" + (lt.why || "") + "|" + (lt.note || ""), label: lt.r ? "Latest result · round " + lt.r.n : "Latest result", src: lt.src, why: lt.why, retry: lt.retry, note: lt.note, w: 480, pick: lt.r ? "o:" + k.id + ":" + lt.r.n : "" });
    el.pics.setAttribute("data-round", String(lt.r ? lt.r.n : 0));
    if (lt.r && lt.r.score != null) el.pics.setAttribute("data-score", String(lt.r.score)); else el.pics.removeAttribute("data-score");
    // progress (v1.5.122: the run's own cap, as1.js roundShownOf / capShownOf: "3 of 4" before round 4 starts, "4 of 4" while it is made)
    const n = roundShownOf(k), mx = capShownOf(k), last = catLastScored(k), passes = (k.rounds || []).filter(r => r && r.score != null).length;
    wsSet(el.prog, '<div class="wsc-pl"><b>Round ' + n + " of " + mx + '</b><span class="wsc-sc">' + (last ? scoreHtml(last, last.score) + " <small>round " + last.n + "</small>" + (typeof targetScoreNote === "function" ? targetScoreNote(k, last) : "") : "<small>no score yet</small>") + "</span></div>" +
      '<div class="wsc-bar" role="progressbar" aria-label="Round ' + n + " of " + mx + '" aria-valuemin="0" aria-valuemax="' + mx + '" aria-valuenow="' + Math.min(n, mx) + '"><i style="width:' + Math.round(Math.min(1, n / mx) * 100) + '%"></i></div>' +
      '<div class="wsc-pl small"><span>Goal ' + esc(goalTxt(k)) + "</span><span>" + passes + " review pass" + (passes === 1 ? "" : "es") + "</span></div>");
    // author and reviewer
    const A = wsAuthorState(k), V = wsRevState(k);
    wsSet(el.who, '<div><dt><i class="' + A.cls + '"></i>Author</dt><dd>' + esc(workerLabel(agentName(k))) + '<br><span class="wst ' + A.cls + '">' + esc(A.t) + "</span></dd></div>" +
      '<div><dt><i class="' + (V.cls === "act" ? "act" : V.cls) + '"></i>Reviewer</dt><dd><span class="wst ' + V.cls + '">' + esc(V.label) + "</span></dd></div>");
    // the line that needs a look
    const N = wsNote(k, d);
    wsHide(el.note, !N);
    if (N) {
      const was = el.nt._h; wsSet(el.nt, esc(clip(N.t, 260))); wsTog(el.note, "warn", N.cls === "warn"); wsTog(el.note, "bad", N.cls === "bad"); if (el.note.title !== N.t) el.note.title = N.t;
      if (was !== el.nt._h || el.note.classList.contains("open") !== !!WS.noteOpen[k.id]) wsNoteState(el.note, WS.noteOpen[k.id]);
    }
    const P = wsPubState(k); wsHide(el.pub, !P); if (P) wsSet(el.pub, P.html);
    // v1.5.60: blocks still missing: listed above the buttons, and no Go (it would only wait); the Tree link stays where it is
    const U = typeof blocksUnmet === "function" ? blocksUnmet(k) : [], goBtn = el.go.querySelector("[data-go]");
    wsHide(el.req, !U.length); if (U.length) wsSet(el.req, wsReqHtml(k, U));
    if (goBtn) wsHide(goBtn, !!U.length);
    // the column's other valid actions (each presses the column's real button) and its tree
    const body = d.querySelector("[data-body]"), px = [];
    WS_PX.forEach((x, i) => { const b = body && body.querySelector(x[0]); if (b && !b.disabled && !(x[0] === "[data-busyretry]" && b.closest("[hidden]"))) px.push('<button type="button" data-ws-px="' + i + '" title="' + esc(x[2] || b.title || "") + '">' + esc(x[1] || b.textContent.trim() || "Go on") + "</button>"); });
    wsSet(el.px, px.join(""));
    wsSet(el.tree, '<button type="button" class="lk" data-ws-tree title="Open this asset in the building-block tree">Tree</button>'); // its own place on the right of the row, beside however many buttons there are
    // the folded sections
    const o = wsOpen(k), full = WS.layout === "full";
    wsTog(d, "ws-full", full);
    [["all", "ws-o-all"], ["cfg", "ws-o-cfg"], ["hist", "ws-o-hist"], ["pub", "ws-o-pub"]].forEach(x => wsTog(d, x[1], !!o[x[0]]));
    el.togs.querySelectorAll("[data-ws-tog]").forEach(b => {
      const w = b.getAttribute("data-ws-tog"), on = full || !!o[w];
      const none = w === "hist" ? !n : w === "pub" ? !(body && body.querySelector(".commons")) : false;
      if (b.getAttribute("aria-expanded") !== String(on)) b.setAttribute("aria-expanded", String(on));
      if (b.disabled !== (full || none)) b.disabled = full || none;
    });
    wsTog(c.root, "wsstale", false); const st = c.root.querySelector(".wsstalenote"); if (st) st.remove();
  } catch (e) {
    wsErr("card " + k.id, e);
    if (!c.root.classList.contains("wsstale")) { c.root.classList.add("wsstale"); const s = document.createElement("div"); s.className = "wsc-note warn wsstalenote"; s.textContent = "This card couldn't update (" + clip((e && e.message) || e, 90) + "): it shows its last good state. The column itself is unchanged; open Details for all of it."; c.root.appendChild(s); }
  }
}

/* ---------- the header: counts, style chips, search, status tabs, layout ---------- */
function wsCounts() {
  const n = { all: S.cols.length };
  S.cols.forEach(k => { const s = typeof cvStatus === "function" ? cvStatus(k) : "idle"; n[s] = (n[s] || 0) + 1; });
  return n;
}
function wsHeaderPaint() {
  if (!VIEW) return;
  const h1 = document.querySelector("header .wstabname"); if (h1) wsHide(h1, !h1.textContent.trim() || /^Evani\.commons$/i.test(h1.textContent.trim()));
  const ver = $("#wsVer"); if (ver) wsSet(ver, "v" + esc(WS_VER));
  const assets = (typeof PROC !== "undefined" ? PROC.reduce((a, c) => a + c.items.length, 0) : 0) + (typeof MAT !== "undefined" ? MAT.reduce((a, c) => a + c.subs.reduce((b, s) => b + s.items.length, 0), 0) : 0);
  const n = wsCounts(), act = S.cols.map(wsRevState).filter(s => s && WS_RANK[s.key] != null).length; // the same count as the Review queue
  wsSet($("#wsCount"), "<b>" + assets.toLocaleString("en-GB") + "</b> assets · <b>" + n.all + "</b> column" + (n.all === 1 ? "" : "s") + " · <b>" + (n.working || 0) + "</b> working · <b>" + act + "</b> in the review queue");
  const mb = $("#modeBadge"); if (mb && mb.title !== mb.textContent) mb.title = mb.textContent;
  wsSet($("#wsColN"), "(" + n.all + ")");
  // style chips: one per style the columns use
  const styles = []; S.cols.forEach(k => { const s = canonStyle(k.style); if (!styles.includes(s)) styles.push(s); });
  if (WS.style && !styles.includes(WS.style)) WS.style = "";
  wsSet($("#wsStyles"), styles.length > 1 ? ['<button type="button" data-ws-style=""' + (WS.style ? "" : ' class="on" aria-pressed="true"') + ">All styles</button>"].concat(styles.map(s => '<button type="button" data-ws-style="' + esc(s) + '"' + (WS.style === s ? ' class="on" aria-pressed="true"' : ' aria-pressed="false"') + ">" + esc(styleName(s)) + "</button>")).join("") : "");
  // status tabs: the Status filter (colview.js) as one-click tabs
  const show = typeof CV === "object" && CV.show, one = show && (show.length === 1 || (show.length === 2 && show.includes("stopped") && show.includes("byyou")));
  const tabs = [["", "All", n.all], ["working", "Working", n.working], ["waiting", "Queued", n.waiting], ["stopped", "Stopped", (n.stopped || 0) + (n.byyou || 0)], ["max", "Max rounds", n.max], ["done", "Reached goal", n.done], ["idle", "Not started", n.idle]];
  wsSet($("#wsTabs"), tabs.filter(t => !t[0] || t[2]).map(t => { const on = t[0] ? one && show.includes(t[0]) : !show; return '<button type="button" data-ws-st="' + t[0] + '"' + (on ? ' class="on" aria-pressed="true"' : ' aria-pressed="false"') + ">" + t[1] + ' <span class="n">(' + (t[2] || 0) + ")</span></button>"; }).join(""));
  const rb = $("#wsRvBtnN"), rr = $("#wsRvRailN"); if (rb) wsSet(rb, act ? "(" + act + ")" : ""); if (rr) wsSet(rr, act ? "(" + act + ")" : "");
}
function wsMatch(k) {
  if (WS.style && canonStyle(k.style) !== WS.style) return false;
  const w = WS.q.toLowerCase().split(/\s+/).filter(Boolean); if (!w.length) return true;
  const h = (k.n + " " + catName(k) + " " + styleName(k.style) + " column " + k.id + " #" + k.id + " " + (k.t || "")).toLowerCase();
  return w.every(x => h.includes(x));
}
function wsFilter() {
  if (!VIEW || REST) return;
  const wrap = $("#cols"); if (!wrap) return;
  let shown = 0, any = 0;
  S.cols.forEach(k => { const d = colEl(k); if (!d) return; any++; const on = wsMatch(k); wsTog(d, "wshide", !on); if (on && !d.classList.contains("cvhide")) shown++; });
  const nm = $("#wsNoMatch"), want = any > 0 && shown === 0 && (WS.q || WS.style) && !(typeof CV === "object" && CV.show);
  wsHide(nm, !want);
  if (want) wsSet(nm, "No column matches" + (WS.q ? " “" + esc(WS.q) + "”" : "") + (WS.style ? " in " + esc(styleName(WS.style)) : "") + '. <button type="button" data-ws-clear>Show every column</button>');
}
function wsLayoutApply() {
  const wrap = $("#cols"); if (!wrap) return;
  wsTog(wrap, "wslist", WS.layout === "list");
  document.querySelectorAll("#cvBar .wslay [data-ws-lay]").forEach(b => { const on = b.getAttribute("data-ws-lay") === WS.layout; wsTog(b, "on", on); b.setAttribute("aria-pressed", String(on)); });
  if (typeof S === "object" && S && S.cols && VIEW && !REST) S.cols.forEach(wsCardPaint);
  if (typeof topScrollSync === "function") topScrollSync();
}
function wsLayoutBoot() {
  const bar = $("#cvBar"); if (!bar || bar.querySelector(".wslay")) return;
  const g = document.createElement("span"); g.className = "wslay"; g.setAttribute("role", "group"); g.setAttribute("aria-label", "Layout");
  const ico = { grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>', list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/></svg>', full: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="5" height="18" rx="1.2"/><rect x="10" y="3" width="5" height="18" rx="1.2"/><rect x="17" y="3" width="4" height="18" rx="1.2"/></svg>' };
  g.innerHTML = WS_LAYOUTS.map(x => '<button type="button" data-ws-lay="' + x[0] + '" aria-label="' + esc(x[1]) + '" title="' + esc(x[1] + ": " + x[2]) + '">' + ico[x[0]] + "</button>").join("");
  bar.appendChild(g);
  g.addEventListener("click", e => { const b = e.target.closest("[data-ws-lay]"); if (!b) return; WS.layout = b.getAttribute("data-ws-lay"); wsLayoutApply(); wsSave(); });
  wsLayoutApply();
}

/* ---------- the Reviewer panel (right; a drawer on narrow windows) ---------- */
function wsRvApply() {
  const m = $("#wsMain"); if (!m) return;
  wsTog(m, "wsrv-shut", !WS.rvOpen && !wsNarrow());
  if (WS.rvW) m.style.setProperty("--rv-w", WS.rvW + "px"); else m.style.removeProperty("--rv-w");
  const b = $("#wsRvBtn"); if (b) b.setAttribute("aria-expanded", String(wsNarrow() ? document.documentElement.classList.contains("wsrv-open") : WS.rvOpen));
  if (typeof topScrollSync === "function") topScrollSync();
}
function wsDrawer(on) {
  wsTog(document.documentElement, "wsrv-open", !!on);
  const b = $("#wsRvBtn"); if (b) b.setAttribute("aria-expanded", String(!!on));
  if (on) { wsRevPaint(); const x = $("#wsRvX"); if (x) x.focus(); } else if (b && wsNarrow()) b.focus();
}
function wsRvBoot() {
  const x = $("#wsRvX"), o = $("#wsRvOpen"), b = $("#wsRvBtn"), sc = $("#wsScrim"), g = $("#wsRvGrip");
  if (x) x.onclick = () => { if (wsNarrow()) { wsDrawer(false); return; } WS.rvOpen = false; wsRvApply(); wsSave(); const r = $("#wsRvOpen"); if (r) r.focus(); };
  if (o) o.onclick = () => { WS.rvOpen = true; wsRvApply(); wsSave(); wsRevPaint(); };
  if (b) b.onclick = () => { if (wsNarrow()) wsDrawer(!document.documentElement.classList.contains("wsrv-open")); else { WS.rvOpen = true; wsRvApply(); wsSave(); const p = $("#wsRev"); if (p && p.scrollIntoView) p.scrollIntoView({ block: "nearest" }); } };
  if (sc) sc.onclick = () => wsDrawer(false);
  document.addEventListener("keydown", e => { if (e.key === "Escape" && document.documentElement.classList.contains("wsrv-open") && !document.getElementById("xtOverlay") && !document.getElementById("asLightbox")) wsDrawer(false); });
  if (g) {
    let drag = null;
    const set = w => { WS.rvW = Math.round(Math.max(280, Math.min(Math.min(900, innerWidth * 0.5), w))); wsRvApply(); };
    g.addEventListener("pointerdown", e => { if (wsNarrow()) return; const a = $("#wsRev"); drag = { x: e.clientX, w: a ? a.getBoundingClientRect().width : 360 }; try { g.setPointerCapture(e.pointerId); } catch (x2) { /* fine */ } e.preventDefault(); });
    g.addEventListener("pointermove", e => { if (drag) set(drag.w + (drag.x - e.clientX)); });
    const end = () => { if (drag) { drag = null; wsSave(); } };
    g.addEventListener("pointerup", end); g.addEventListener("pointercancel", end);
    g.addEventListener("keydown", e => { if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return; e.preventDefault(); const a = $("#wsRev"); set((a ? a.getBoundingClientRect().width : 360) + (e.key === "ArrowLeft" ? 24 : -24)); wsSave(); });
  }
  let rt = 0; window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => { if (!wsNarrow()) wsDrawer(false); wsRvApply(); }, 120); });
  wsRvApply();
  const box = $("#wsRv");
  if (box) box.addEventListener("click", e => {
    const row = e.target.closest("[data-ws-rq]"); if (row) { WS.revSel = +row.getAttribute("data-ws-rq"); WS.revPin = true; wsRevPaint(); return; }
    const sh = e.target.closest("[data-ws-show]"); if (sh) { if (wsNarrow()) wsDrawer(false); wsShowCol(+sh.getAttribute("data-ws-show"), { jump: true }); return; }
    const ch = e.target.closest("[data-ws-revchat]"); if (ch && typeof openHelperThread === "function") { openHelperThread(ch.getAttribute("data-ws-revchat")); return; }
    const rp = e.target.closest("[data-ws-rpx]"); if (rp) { const [id, sel] = rp.getAttribute("data-ws-rpx").split("|"), real = id === "rev" ? document.querySelector('#revLoop [data-revgo="' + sel + '"]') : document.querySelector("#col" + id + " [data-body] " + sel); if (real && !real.disabled) real.click(); wsRevPaint(); return; }
    const pb = e.target.closest("[data-ws-pub]"); if (pb) { const k = colById(+pb.getAttribute("data-ws-pub")); if (k) { WS.open[k.id] = Object.assign({}, wsOpen(k), { pub: true }); wsShowCol(k.id); if (wsNarrow()) wsDrawer(false); } }
  });
}
function wsCatLine(r) {
  if (!r || !r.cat || !r.cat.scores || typeof CATS === "undefined") return "";
  return '<div class="wscats">' + CATS.filter(c => r.cat.scores[c.id] != null).map(c => "<span>" + esc(c.name.split(" ")[0]) + " <b>" + esc(r.cat.scores[c.id]) + "</b>/20</span>").join("") + "</div>";
}
function wsRevBox(box) { // the panel's fixed parts, made once; each is written only when its own content changes
  if (box._p && box.contains(box._p.q)) return box._p;
  box.innerHTML = '<div data-ws-qsec></div><div class="wscur" data-ws-cur hidden><h3 data-ws-curt></h3><div class="wscurh" data-ws-curh></div><div data-ws-curst></div>' +
    '<div class="pics rvpics" data-ws-curpics><div class="rvslot" data-ws-ct></div><div class="rvslot" data-ws-cr></div></div><div class="wscurb" data-ws-curb></div></div><div data-ws-back></div>';
  const g = s => box.querySelector(s);
  box._p = { q: g("[data-ws-qsec]"), cur: g("[data-ws-cur]"), t: g("[data-ws-curt]"), h: g("[data-ws-curh]"), st: g("[data-ws-curst]"), pics: g("[data-ws-curpics]"), ct: g("[data-ws-ct]"), cr: g("[data-ws-cr]"), b: g("[data-ws-curb]"), back: g("[data-ws-back]") };
  return box._p;
}
function wsMorph(el, html) { if (!el || el._h === html) return; el._h = html; if (el.firstElementChild && typeof morph === "function") morph(el, html); else el.innerHTML = html; } // patched in place: drawn thumbnails and the list's scroll stay
function wsRevPaint() {
  if (!VIEW || REST) return;
  const box = $("#wsRv"); if (!box) return;
  try {
    const P = wsRevBox(box);
    const all = S.cols.map(k => ({ k, s: wsRevState(k) })).filter(x => x.s);
    const order = typeof reviewOrder === "function" ? reviewOrder().map(c => c.id) : [];
    const pos = id => { const i = order.indexOf(id); return i < 0 ? 999 : i; };
    const q = all.filter(x => WS_RANK[x.s.key] != null).sort((a, b) => WS_RANK[a.s.key] - WS_RANK[b.s.key] || pos(a.k.id) - pos(b.k.id) || a.k.id - b.k.id);
    const back = all.filter(x => x.s.key === "returned" || x.s.key === "reviewed").sort((a, b) => ((catLastScored(b.k) || {}).reviewedAt || 0) - ((catLastScored(a.k) || {}).reviewedAt || 0)).slice(0, 6);
    if (!(WS.revPin && colById(WS.revSel))) { const f = q.find(x => x.s.key === "reviewing") || q[0] || back[0]; WS.revSel = f ? f.k.id : null; WS.revPin = false; }
    const row = x => {
      const lt = wsLatest(x.k), dot = x.s.cls === "act" ? "act" : x.s.cls;
      return '<li><button type="button" data-ws-rq="' + x.k.id + '" aria-selected="' + (x.k.id === WS.revSel) + '"><span class="dot ' + dot + '"></span><span class="th">' +
        (lt.r ? wsWantHtml("rq|" + x.k.id + "|" + lt.r.n + "|" + (lt.r.postedAt || ""), 160, () => rvOursSrc(lt.r), "") : "") + '</span><span class="t"><b>Column ' + x.k.id + " · " + esc(x.k.n) + "</b><span>" + (x.s.round ? "Round " + x.s.round + " of " + Math.max(x.s.round, capShownOf(x.k)) + " · " : "") + esc(x.s.label) + "</span></span></button></li>";
    };
    wsMorph(P.q, '<h3>Review queue <span class="small">' + q.length + "</span></h3>" + (q.length ? '<ul class="wsq" role="listbox" aria-label="Review queue">' + q.map(row).join("") + "</ul>" : '<div class="wsqempty">Nothing waiting for a review' + (back.length ? "; the latest reviews are below." : ". Each column's own reviewer scores its rounds as they come in.") + "</div>"));
    wsMorph(P.back, back.length ? '<h3>Recently reviewed <span class="small">' + back.length + '</span></h3><ul class="wsq wsback" aria-label="Recently reviewed">' + back.map(row).join("") + "</ul>" : "");
    const k = colById(WS.revSel);
    wsHide(P.cur, !k);
    if (k) {
      const s = wsRevState(k), rn = s.round || (k.rounds || []).length, r = rn ? (k.rounds || [])[rn - 1] : null, R = revIf(k), L = loopCol(k) ? lcIf(k) : null;
      wsSet(P.t, s.key === "reviewing" ? "Currently reviewing" : s.key === "queued" || s.key === "blocked" ? "Next for review" : "Latest review");
      wsSet(P.h, "<b>Column " + k.id + " · " + esc(k.n) + '</b><span class="wsrnd">Round ' + (rn || 0) + " of " + Math.max(rn || 0, capShownOf(k)) + "</span>");
      wsSet(P.st, '<span class="wst ' + s.cls + '">' + esc(s.label) + "</span>" + (s.why ? ' <span class="small">' + esc(clip(s.why, 200)) + "</span>" : ""));
      P.cur.setAttribute("data-wscur", String(k.id));
      P.pics.setAttribute("data-round", String(rn || 0)); if (r && r.score != null) P.pics.setAttribute("data-score", String(r.score)); else P.pics.removeAttribute("data-score");
      const ref = rvRefSrc(k), o = r ? rvOursSrc(r) : [null, "none-yet"];
      wsSlot(P.ct, { key: "ct|" + k.id + "|" + (ref[0] || "") + "|" + (ref[1] || ""), label: typeof lockedPicOf === "function" && lockedPicOf(k) ? "Target (locked)" : "Target", src: ref[0], why: ref[1], retry: ref[2], w: 520, pick: "t:" + k.id });
      wsSlot(P.cr, { key: "cr|" + k.id + "|" + rn + "|" + (r && r.postedAt || "") + "|" + (o[0] || "") + "|" + (o[1] || ""), label: "Round " + (rn || 0) + " result", src: o[0], why: o[0] ? "" : o[1] === "none sent" || o[1] === "not loaded" || o[1] === "none-yet" ? "none-yet" : o[1], retry: o[2], note: "Not posted yet", w: 520, pick: r ? "o:" + k.id + ":" + r.n : "" });
      let h = "";
      if (r && r.score != null) {
        const rv = r.reviewer || {};
        h += '<div class="wsscore"><span class="big">' + scoreHtml(r, r.score) + '</span><span class="small">round ' + r.n + " · by " + esc(rv.model || "?") + (rv.account ? " · " + esc(rv.account) : "") + "</span></div>" + wsCatLine(r);
        const wrong = (r.wrong || []).slice(0, 6), fix = fixListFor(r).slice(0, 6);
        h += '<div class="wsfb"><h4>Feedback</h4>' + (r.summary ? "<div>" + esc(r.summary) + "</div>" : "") + (wrong.length ? '<ul aria-label="What is wrong">' + wrong.map(x => '<li class="fix">' + esc(x) + "</li>").join("") + "</ul>" : "") + (fix.length ? '<div class="small"><b>Fix list for round ' + (r.n + 1) + "</b></div><ul>" + fix.map(x => "<li>" + esc(x) + "</li>").join("") + "</ul>" : "") + "</div>";
      } else {
        const prev = catLastScored(k);
        h += '<div class="wsscore"><span class="small">Round ' + (rn || 0) + " has no score yet" + (prev ? "; round " + prev.n + " scored " + esc(scoreText(prev, prev.score)) : "") + ".</span></div>";
      }
      // what happens next, and the actions that are valid now (each the tab's own button)
      const acts = []; let next = "";
      if (s.key === "complete" && L && L.id && !L.hold && L.fbDue) next = 'The review goes back to the author in <b data-wscount="' + k.id + '"></b> s, with your notes.';
      else if (s.key === "complete" && L && L.hold) next = "Held: add your notes in the column's History, then send.";
      else if (s.key === "returned") next = "✓ Sent to the author" + (k.final ? " (final)" : "") + ". Notes you add now go with the next review.";
      else if (s.key === "reviewing") next = "The column's own reviewer is scoring round " + rn + " against the target.";
      else if (s.key === "queued") next = "Waiting for the column's reviewer" + (R && R.slot ? ": " + esc(waitText(k) || "a free place") : "") + ".";
      else if (s.key === "blocked" && R && R.block === "click") next = "Press Go all at the top once: every column carries on.";
      const real = sel => document.querySelector("#col" + k.id + " [data-body] " + sel), rg = document.querySelector('#revLoop [data-revgo="' + k.id + '"]');
      if (real("[data-sendnow]")) acts.push('<button type="button" class="pri wsret" data-ws-rpx="' + k.id + '|[data-sendnow]">Send the review to the author now</button>');
      if (real("[data-hold]")) acts.push('<button type="button" data-ws-rpx="' + k.id + '|[data-hold]">Hold for my note</button>');
      if (rg) acts.push('<button type="button" data-ws-rpx="rev|' + k.id + '">' + esc(rg.textContent.trim() || "Ask again") + "</button>");
      if (R && R.id && typeof threadsOpen === "function" && threadsOpen()) acts.push('<button type="button" data-ws-revchat="' + esc(R.id) + '">Reviewer chat</button>');
      acts.push('<button type="button" data-ws-show="' + k.id + '">Show column ' + k.id + "</button>");
      if (sendKind(k)) acts.push('<button type="button" data-ws-pub="' + k.id + '">Publishing</button>');
      h += '<div class="wsnext"><h4>Next</h4>' + (next ? '<div class="wsdel' + (s.key === "returned" ? " ok" : "") + '">' + next + "</div>" : "") + '<div class="row2">' + acts.join("") + "</div></div>";
      wsSet(P.b, h);
    }
    wsCountTick(); wsScan(box);
    box.classList.remove("wsstale");
  } catch (e) { wsErr("reviewer panel", e); box.classList.add("wsstale"); }
}
// The countdowns ("goes back in N s") tick without a redraw.
function wsCountTick() { document.querySelectorAll("[data-wscount]").forEach(b => { const k = colById(+b.getAttribute("data-wscount")), L = k && lcIf(k); if (L && L.fbDue) { const t = String(secsLeft(L)); if (b.textContent !== t) b.textContent = t; } }); }

/* ---------- navigation ---------- */
function wsViewMark(v) { document.querySelectorAll("header .wsviews [data-ws-view]").forEach(b => { const on = b.getAttribute("data-ws-view") === v; wsTog(b, "on", on); if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); }); }
// Show a column in the Workshop: clears what hides it, scrolls to it and highlights it. Changes nothing in the column.
// o.jump (Work on this v1.5.65; View in Workshop, Show column, Go to required block v1.5.68): jump straight there, centred, and wait for a column drawn late (colJump, tree.js).
function wsShowCol(id, o) {
  const k = colById(id); if (!k) return false;
  if (typeof XT === "object" && XT.open && typeof closeTreeExplorer === "function") closeTreeExplorer();
  wsViewMark("workshop");
  if (!wsMatch(k)) { WS.q = ""; WS.style = ""; const qi = $("#wsQ"); if (qi) qi.value = ""; }
  if (typeof CV === "object" && CV.show && typeof colViewShows === "function" && !colViewShows(k) && typeof cvApply === "function") { CV.show = null; cvApply(true); }
  wsHeaderPaint(); wsFilter(); wsCardPaint(k);
  if (o && o.jump && typeof colJump === "function") { colJump(k.id); return true; }
  const el = colEl(k);
  if (el) { if (el.scrollIntoView) el.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" }); el.classList.add("bthl"); setTimeout(() => el.classList.remove("bthl"), 2400); }
  return true;
}
function wsHeaderBoot() {
  const qi = $("#wsQ"); let qt = 0;
  if (qi) qi.addEventListener("input", () => { clearTimeout(qt); qt = setTimeout(() => { WS.q = qi.value.trim(); wsFilter(); }, 120); });
  document.addEventListener("click", e => {
    const st = e.target.closest("#wsStyles [data-ws-style]"); if (st) { WS.style = st.getAttribute("data-ws-style"); wsHeaderPaint(); wsFilter(); return; }
    const tb = e.target.closest("#wsTabs [data-ws-st]");
    if (tb && typeof CV === "object" && typeof cvApply === "function") { const v = tb.getAttribute("data-ws-st"); CV.show = !v ? null : v === "stopped" ? ["stopped", "byyou"] : [v]; cvApply(true); wsHeaderPaint(); return; }
    if (e.target.closest("[data-ws-clear]")) { WS.q = ""; WS.style = ""; if (qi) qi.value = ""; wsHeaderPaint(); wsFilter(); return; }
    const vw = e.target.closest("[data-ws-view]");
    if (vw) { const v = vw.getAttribute("data-ws-view"); if (v === "tree" && typeof openTreeFromHeader === "function") { if (!(typeof XT === "object" && XT.open)) openTreeFromHeader(); wsViewMark("tree"); } else if (v === "workshop") { if (typeof XT === "object" && XT.open && typeof closeTreeExplorer === "function") closeTreeExplorer(); wsViewMark("workshop"); } }
  });
}

/* ---------- hooks into the tab's own drawing (each runs the original first, unchanged) ---------- */
const wsPaint0 = paint;
paint = function (k) { const r = wsPaint0.apply(this, arguments); try { if (k) wsCardPaint(colById(k.id) || k); } catch (e) { wsErr("paint", e); } return r; };
const wsRenderCols0 = renderCols;
renderCols = function () {
  const r = wsRenderCols0.apply(this, arguments);
  try { if (VIEW && !REST) { const em = document.querySelector("#cols > .empty"); if (em && /\+ Add item/.test(em.innerHTML)) em.innerHTML = "No designer columns yet. Press <b>Add column</b>, or <b>Work on this asset</b> in the tree."; S.cols.forEach(wsCardPaint); wsHeaderPaint(); wsFilter(); } } catch (e) { wsErr("renderCols", e); }
  return r;
};
const wsPaintRev0 = paintRev;
paintRev = function () { const r = wsPaintRev0.apply(this, arguments); try { wsRevPaint(); wsHeaderPaint(); } catch (e) { wsErr("paintRev", e); } return r; };
const wsColSort0 = colSort;
colSort = function () { const r = wsColSort0.apply(this, arguments); try { wsFilter(); } catch (e) { wsErr("colSort", e); } return r; };
if (typeof cvPaint === "function") { const wsCvPaint0 = cvPaint; cvPaint = function () { const r = wsCvPaint0.apply(this, arguments); try { wsHeaderPaint(); } catch (e) { wsErr("cvPaint", e); } return r; }; }

/* ---------- the Tree: Evani header, the selected-asset panel, kind and status filters, thumbnails ---------- */
function wsItemPseudo(it, style) { const st = canonStyle(style); return (typeof xtCols === "function" ? xtCols(it, st)[0] : null) || { id: -1, t: it.t, c: it.c, n: it.n, style: st, rounds: [] }; }
function wsItemThumb(it, style, w) {
  if (!it || it.planned || !it.t) return '<span class="wsnoimg" aria-hidden="true">' + esc(String((it && it.name) || "?").charAt(0)) + "</span>";
  const st = canonStyle(style), p = wsItemPseudo(it, st);
  let path = ""; try { const R = refFor(p); path = (R && (R.path || (R.img ? "img" + R.img.length : ""))) || ""; } catch (e) { path = ""; }
  if (!path) return '<span class="wsnoimg" aria-hidden="true">' + esc(String(it.name || "?").charAt(0)) + "</span>";
  return wsWantHtml("it|" + st + "|" + xtKey(it) + "|" + path, w, () => rvRefSrc(wsItemPseudo(it, st)), String(it.name || "?").charAt(0));
}
if (typeof xtCard === "function") {
  const wsXtCard0 = xtCard;
  xtCard = function (it, style, o) {
    const h = wsXtCard0.apply(this, arguments);
    try { const i = h.indexOf(">"); return i < 0 ? h : h.slice(0, i + 1) + '<div class="btthumb">' + wsItemThumb(it, style, o && o.root ? 160 : 120) + "</div>" + h.slice(i + 1); } catch (e) { wsErr("tree card", e); return h; }
  };
}
// The tree and the item list are patched in place (morph), never rebuilt: thumbnails, focus and scroll stay; a 5 s refresh that changed nothing writes nothing.
if (typeof xtRenderTree === "function") {
  xtRenderTree = function (T, it) {
    it = it || xtFind(XT.root); if (!it) return;
    const html = '<div class="xtstage"><div class="xtwrap" role="tree" aria-label="Building blocks of ' + esc(it.name) + '">' + xtNode(it, XT.style, null, null, [], 0) + "</div></div>";
    if (T._wsH !== html || !T.querySelector(".xtwrap")) { if (T.querySelector(".xtwrap")) morph(T, html); else T.innerHTML = html; T._wsH = html; }
    xtApplyZoom(); wsXtAfter(T);
  };
}
if (typeof xtPaintList === "function") {
  const wsXtList0 = xtPaintList;
  xtPaintList = function (keepScroll) {
    const o = $("#xtOverlay"); if (!o) return;
    const L = o.querySelector("[data-xt-list]"), y = L.scrollTop, words = XT.q.toLowerCase().split(/\s+/).filter(Boolean);
    let hits, sorted, shown;
    try {
      hits = xtItems().filter(x => x.kind === XT.kind && xtMatch(x, words));
      sorted = hits.filter(x => x.bid && blkKids(x.bid).length).concat(hits.filter(x => !(x.bid && blkKids(x.bid).length)));
      shown = sorted.slice(0, XT_LIST_MAX);
    } catch (e) { wsErr("tree list", e); return wsXtList0.apply(this, arguments); }
    const html = shown.length ? shown.map(x => '<div role="listitem">' + xtCard(x, XT.style, { list: true, sel: xtKey(x) === XT.root }) + "</div>").join("") : '<div class="small xtnone">Nothing matches' + (XT.q ? " “" + esc(XT.q) + "”" : "") + ".</div>";
    if (L._wsH !== html) { if (L.firstElementChild) morph(L, html); else L.innerHTML = html; L._wsH = html; }
    const cnt = sorted.length > shown.length ? "Showing " + shown.length + " of " + sorted.length + ": search to narrow it down" : sorted.length + " item" + (sorted.length === 1 ? "" : "s") + " in " + styleName(XT.style);
    const ce = o.querySelector("[data-xt-count]"); if (ce.textContent !== cnt) ce.textContent = cnt;
    if (keepScroll && L.scrollTop !== y) L.scrollTop = y;
    wsScan(L);
  };
}
if (typeof xtBuild === "function") {
  const wsXtBuild0 = xtBuild;
  xtBuild = function () {
    const had = !!$("#xtOverlay"), o = wsXtBuild0.apply(this, arguments);
    if (!had && o) try { wsXtDress(o); } catch (e) { wsErr("tree window", e); }
    return o;
  };
}
if (typeof xtPaintTree === "function") {
  const wsXtTree0 = xtPaintTree;
  xtPaintTree = function () { const r = wsXtTree0.apply(this, arguments); try { wsSelPaint(); wsXtFilter(); } catch (e) { wsErr("tree panel", e); } return r; };
}
if (typeof closeTreeExplorer === "function") {
  const wsXtClose0 = closeTreeExplorer;
  closeTreeExplorer = function () { const r = wsXtClose0.apply(this, arguments); wsViewMark("workshop"); return r; };
}
function wsXtDress(o) {
  const head = o.querySelector(".xthead"), title = head && head.querySelector(".xttitle");
  if (title) {
    const b = document.createElement("span"); b.className = "wsbrand2";
    b.innerHTML = '<span class="wslogo" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.9 2.9M15.5 15.5l2.9 2.9M5.6 18.4l2.9-2.9M15.5 8.5l2.9-2.9"/></svg></span><b>Evani.commons</b>' +
      '<nav class="wsviews" aria-label="Views"><button type="button" data-ws-xview="workshop">Workshop</button><button type="button" class="on" aria-current="page" data-ws-xview="tree">Tree</button></nav>';
    head.insertBefore(b, title);
    b.addEventListener("click", e => { const v = e.target.closest("[data-ws-xview]"); if (v && v.getAttribute("data-ws-xview") === "workshop") closeTreeExplorer(); });
  }
  const bar = o.querySelector(".xtbar"), zoom = bar && bar.querySelector(".xtzoom");
  if (bar) {
    const f = document.createElement("div"); f.className = "xtshow"; f.setAttribute("role", "group"); f.setAttribute("aria-label", "Show in the tree");
    bar.insertBefore(f, zoom || null);
    const sb = document.createElement("button"); sb.type = "button"; sb.className = "xtselbtn"; sb.setAttribute("data-ws-selbtn", ""); sb.textContent = "Details"; sb.title = "Show the selected asset's details and actions";
    bar.appendChild(sb);
    f.addEventListener("click", e => { const b = e.target.closest("[data-ws-xshow]"); if (b) { WS.xshow = b.getAttribute("data-ws-xshow"); wsXtFilter(); } });
    f.addEventListener("change", e => { if (e.target.matches("[data-ws-xstat]")) { WS.xstat = e.target.value; wsXtFilter(); } });
    sb.addEventListener("click", () => { if (window.matchMedia && matchMedia("(max-width: 1499px)").matches) o.classList.toggle("sel-open"); else { WS.xselOpen = true; wsTog(o, "xt-noside", false); xtFitSoon(); } wsSelPaint(); });
  }
  const body = o.querySelector(".xtbody");
  if (body) {
    const a = document.createElement("aside"); a.className = "xtsel"; a.setAttribute("aria-label", "Selected asset"); a.id = "xtSel";
    body.appendChild(a);
    a.addEventListener("click", wsSelClick);
  }
  wsTog(o, "xt-noside", !WS.xselOpen);
}
let wsFitT = 0;
function xtFitSoon() { clearTimeout(wsFitT); wsFitT = setTimeout(() => { if (typeof XT === "object" && XT.open && XT.z == null && typeof xtFitNow === "function") { xtFitNow(); if (typeof xtCenter === "function") xtCenter(); } }, 60); }
function wsXtAfter(T) { wsScan(T); }
// The Show filter (kinds that are in this tree) and the Status filter dim the cards that don't match; nothing is removed.
function wsXtFilter() {
  const o = $("#xtOverlay"); if (!o) return;
  const T = o.querySelector("[data-xt-tree]"), f = o.querySelector(".xtshow"); if (!T || !f) return;
  const cards = Array.from(T.querySelectorAll(".btcard")), kindOf = c => ["planned", "material", "landscape", "scene", "behaviour", "myitem", "asset"].find(x => c.classList.contains(x)) || "asset";
  const n = {}; cards.forEach(c => { const x = kindOf(c); n[x] = (n[x] || 0) + 1; });
  const NAMES = { landscape: "Landscapes", scene: "Scenes", asset: "Assets", behaviour: "Behaviours", material: "Materials", myitem: "My items", planned: "Mixes" };
  if (WS.xshow !== "all" && !n[WS.xshow]) WS.xshow = "all";
  const STAT = [["all", "Status: all"], ["done", "Done"], ["running", "Running"], ["stopped", "Stopped"], ["idle", "Not started"], ["planned", "Mixes"]];
  const html = "<span>Show:</span>" + ['<button type="button" data-ws-xshow="all"' + (WS.xshow === "all" ? ' class="on" aria-pressed="true"' : ' aria-pressed="false"') + ">All (" + cards.length + ")</button>"].concat(Object.keys(NAMES).filter(x => n[x]).map(x => '<button type="button" data-ws-xshow="' + x + '"' + (WS.xshow === x ? ' class="on" aria-pressed="true"' : ' aria-pressed="false"') + ">" + NAMES[x] + " (" + n[x] + ")</button>")).join("") +
    '<select data-ws-xstat aria-label="Status">' + STAT.map(x => '<option value="' + x[0] + '"' + (WS.xstat === x[0] ? " selected" : "") + ">" + x[1] + "</option>").join("") + "</select>";
  if (f._h !== html && !f.contains(document.activeElement)) { const first = !f._h; f._h = html; f.innerHTML = html; if (first) xtFitSoon(); } // the bar's first filters change the tree's room: fit again
  const stOf = c => c.classList.contains("st-done") ? "done" : c.classList.contains("st-running") || c.classList.contains("st-waiting") ? "running" : c.classList.contains("st-stopped") ? "stopped" : c.classList.contains("st-planned") || c.classList.contains("st-ready") ? "planned" : "idle";
  cards.forEach(c => wsTog(c, "xt-dim", (WS.xshow !== "all" && kindOf(c) !== WS.xshow) || (WS.xstat !== "all" && stOf(c) !== WS.xstat)));
}
function wsParents(bid) { if (!bid || typeof BLK !== "object" || !BLK) return []; const out = []; Object.keys(BLK.needs).forEach(p => { const e = BLK.needs[p].find(x => x.block === bid); if (e) out.push({ bid: p, e }); }); return out; }
// The selected asset (the item at the top of the tree): details, its blocks, what uses it, and the actions (each an existing flow).
function wsSelPaint() {
  const o = $("#xtOverlay"), a = o && o.querySelector("#xtSel"); if (!a) return;
  const it = xtFind(XT.root);
  if (!it) { wsSet(a, '<div class="xsh"><b>Selected asset</b><button type="button" class="x" data-ws-selx aria-label="Hide the selected-asset panel">✕</button></div><div class="small">Pick an item in the catalogue to see what it is built from.</div>'); return; }
  const I = xtInfo(it, XT.style), kind = xtCardKind(it), kids = it.bid ? blkKids(it.bid) : [], par = wsParents(it.bid);
  const can = !!(it.t && validAsset(it.t, it.c, it.n)), col = I.col, proc = sendKind(it); // every kind sent to Evani.app: a model, material or mix (v1.5.107, sendkind.js)
  const pillCls = it.planned && I.score == null ? "wait" : I.cls;
  const sc = I.score != null ? stars(I.score) + " trusted" : it.planned ? "Not put together yet (a mix)" : "No trusted score";
  const under = it.bid ? blkUnder(it.bid) : new Set(), done = Array.from(under).filter(b => blockReady(b, XT.style)).length;
  let desc = "";
  try { desc = refPrompt(wsItemPseudo(it, XT.style)); } catch (e) { desc = ""; } // a mix's is written from its note and links (blocks.js mixPrompt)
  const land = it.bid && BLK.landscapes[it.bid];
  const tab = WS.xtab, tabs = [["details", "Details"], ["deps", "Dependencies (" + kids.length + ")"], ["users", "Dependents (" + par.length + ")"]];
  let h = '<div class="xsh"><b>Selected asset</b><button type="button" class="x" data-ws-selx aria-label="Hide the selected-asset panel" title="Hide this panel">✕</button></div>' +
    '<div class="xsid"><div class="xsthumb">' + wsItemThumb(it, XT.style, 200) + '</div><div><div class="xskind">' + esc(kind) + '</div><div class="xsname">' + esc(it.name) + '</div><span class="pill ' + pillCls + '">' + esc(I.text) + "</span>" + (col ? ' <span class="small">column ' + col.id + "</span>" : "") + '<div class="small">' + sc + "</div></div></div>" +
    '<div class="xstabs" role="tablist">' + tabs.map(t => '<button type="button" role="tab" data-ws-xtab="' + t[0] + '" aria-selected="' + (tab === t[0]) + '">' + esc(t[1]) + "</button>").join("") + "</div>";
  if (tab === "deps") h += kids.length ? '<ul class="xslist">' + kids.map(x => { const c = xtNodeItem(x.block); return c ? '<li><button type="button" data-ws-root="' + esc(xtKey(c)) + '"><b>' + esc(c.name) + '</b><span class="u">' + esc(x.use) + (x.why ? " · " + esc(x.why) : "") + "</span></button></li>" : ""; }).join("") + "</ul>" : '<div class="small">No building blocks are listed for it.</div>';
  else if (tab === "users") h += par.length ? '<ul class="xslist">' + par.map(p => { const c = xtNodeItem(p.bid); return c ? '<li><button type="button" data-ws-root="' + esc(xtKey(c)) + '"><b>' + esc(c.name) + '</b><span class="u">uses it as ' + esc(p.e.use) + (p.e.why ? " · " + esc(p.e.why) : "") + "</span></button></li>" : ""; }).join("") + "</ul>" : '<div class="small">Nothing in the tree is built from it yet.</div>';
  else h += (desc ? '<div><div class="small"><b>' + (it.t === "Mechanic" ? "Spec (a code item: no reference picture)" : "Reference prompt") + '</b></div><div class="xsdesc' + (WS.xdesc ? " open" : "") + '" title="' + esc(desc) + '">' + esc(desc) + "</div>" + (desc.length > 220 ? '<button type="button" class="lk xsmore" data-ws-xdesc aria-expanded="' + !!WS.xdesc + '">' + (WS.xdesc ? "Show less" : "Show all") + "</button>" : "") + "</div>" : "") + (land && land.source ? '<div class="xsdesc small">Built from: ' + esc(land.source) + "</div>" : "") +
    "<dl><dt>Style</dt><dd>" + esc(styleName(typeof xtStyleOf === "function" ? xtStyleOf(it, XT.style) : XT.style)) + "</dd><dt>Type</dt><dd>" + esc(it.t === "Mechanic" ? "Mechanic (code) · " + catName(it) : it.planned ? "Mix" : it.t === "Material" ? "Material" + (it.sub ? " · " + it.sub : "") : catName(it)) + "</dd><dt>Status</dt><dd>" + esc(I.text) + "</dd><dt>Quality</dt><dd>" + (I.score != null ? EvaniScore100.stars(I.score) + " (best trusted round)" : "No trusted score") + "</dd>" +
    (under.size ? "<dt>Building blocks</dt><dd>" + under.size + " (" + done + " at the goal)</dd>" : "") + (col ? "<dt>Column</dt><dd>" + col.id + " · " + esc(xtInfo(it, XT.style).text) + "</dd>" : "") + "</dl>";
  const why = !can ? "This item can't have a column." : it.planned && typeof mixNote === "function" ? mixNote(it.bid, XT.style) : "";
  // v1.5.67: "Load in Evani.dev" (loadindev.js) after Work; "Browse versions" and "Adopt to project" were one flow (the same handler: the
  // column's Publishing and its versions list, where each version has its own Adopt) and are one button now.
  const ld = typeof ldButton === "function" ? ldButton(it, XT.style) : null;
  h += '<div class="xsacts">' +
    '<button type="button" class="pri" data-ws-xa="work"' + (can ? "" : " disabled") + ' title="' + esc(can ? (col ? "Opens column " + col.id + " (never a second column)" : "Adds a draft column in " + styleName(XT.style) + ": pick its models, effort, rounds and goal there. Nothing is queued or started until you confirm it") : why) + '">▶ Work on this asset</button>' +
    (ld ? ld.html : "") +
    '<button type="button" data-ws-xa="view"' + (col ? "" : " disabled") + ' title="' + esc(col ? "Shows column " + col.id + " in the Workshop" : "No column for it yet: Work on this asset adds one") + '">View in Workshop</button>' +
    '<button type="button" data-ws-xa="versions"' + (col && proc ? "" : " disabled") + ' title="' + esc(!proc ? "Only models, scenes, behaviours, materials and mixes have versions on Evani.app" : col ? "Opens column " + col.id + "'s versions on Evani.app: pick one and press Adopt to bring it into this project" : "Versions are listed in the item's column: Work on this asset adds one") + '">Browse versions</button>' +
    '<button type="button" class="lk" data-ws-xa="prompt"' + (it.t && it.t !== "Mechanic" ? "" : " disabled") + ">Edit reference prompt…</button>" +
    (why ? '<div class="why">' + esc(why) + "</div>" : "") +
    (ld && ld.why ? '<div class="why" data-ws-ldwhy>Load in Evani.dev: ' + esc(ld.why) + "</div>" : ld && ld.last ? '<div class="why" data-ws-ldlast>' + esc(ld.last.text) + "</div>" : "") + "</div>";
  wsSet(a, h); wsScan(a);
}
function wsSelClick(e) {
  const t = e.target.closest("[data-ws-xtab]"); if (t) { WS.xtab = t.getAttribute("data-ws-xtab"); wsSelPaint(); return; }
  if (e.target.closest("[data-ws-xdesc]")) { WS.xdesc = !WS.xdesc; wsSelPaint(); return; }
  const r = e.target.closest("[data-ws-root]"); if (r) { xtSetRoot(r.getAttribute("data-ws-root")); return; }
  if (e.target.closest("[data-ws-selx]")) { const o = $("#xtOverlay"); if (window.matchMedia && matchMedia("(max-width: 1499px)").matches) o.classList.remove("sel-open"); else { WS.xselOpen = false; wsTog(o, "xt-noside", true); xtFitSoon(); } return; }
  const b = e.target.closest("[data-ws-xa]"); if (!b || b.disabled) return;
  const it = xtFind(XT.root); if (!it) return;
  const w = b.getAttribute("data-ws-xa"), I = xtInfo(it, XT.style), col = I.col;
  if (w === "work") { const res = xtWork(it, XT.style); if (res) { wsViewMark("workshop"); const k = colById(res.column); if (k) { if (res.added) WS.open[k.id] = { cfg: true }; wsShowCol(k.id, { jump: true }); } } return; }
  if (w === "prompt" && typeof xtRpOpen === "function") { xtRpOpen(XT.root); return; }
  if (w === "load" && typeof ldClick === "function") { ldClick(it, XT.style); return; }
  if (!col) { if (w === "view" && typeof note === "function") note("It has no column in " + styleName(XT.style) + " yet: use Work on this asset to add one."); return; }
  if (w === "view") { wsShowCol(col.id, { jump: true }); return; }
  if (w === "versions") {
    WS.open[col.id] = Object.assign({}, wsOpen(col), { pub: true });
    wsShowCol(col.id);
    const btn = document.querySelector('#col' + col.id + ' [data-commons="' + col.id + '"] [data-cm-check]'); // the column's own "Check Evani.app" (it opens the versions list)
    if (btn && !btn.disabled) btn.click();
    if (typeof note === "function") note("Column " + col.id + ": the versions are under “Versions on Evani.app”; press Adopt on one to bring it into this project. Nothing is uploaded.");
  }
}

/* ---------- start ---------- */
function wsBoot() {
  wsLoad(); wsHeaderBoot(); wsRvBoot(); wsLayoutBoot();
  setInterval(() => { if (!VIEW || REST) return; try { wsCountTick(); } catch (e) { /* the next second */ } }, 1000);
  setInterval(() => { if (!VIEW || REST || !S || !S.cols) return; try { S.cols.forEach(wsCardPaint); wsRevPaint(); wsHeaderPaint(); } catch (e) { wsErr("refresh", e); } }, 2500); // a state that changed without a redraw still shows (writes only what changed)
  document.addEventListener("keydown", e => { if (e.key === "/" && !e.target.closest("input,textarea,select,[contenteditable]") && !document.getElementById("xtOverlay")) { const q = $("#wsQ"); if (q) { e.preventDefault(); q.focus(); } } });
}
wsBoot();
