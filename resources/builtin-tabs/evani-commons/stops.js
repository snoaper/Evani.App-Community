/* v1.3.2: money and stops.
   1. Money. The helpers run on the owner's subscription (the Claude bundle, or an OpenAI subscription account), which costs no cash, so the tab shows
      "no money limit" and has no dollar field. The dollar cap is asked for ONLY when a column or the reviewer uses an Evani credit model (an account
      or model that spends Evani credit). The host still keeps a dollar budget in the manifest (usd, at most 500) and counts every helper's usage
      against it, subscription or not; the tab declares the largest value it allows, and says so in the banner if even that is reached.
   2. Stops. Every stop has a reason, a time and the one thing to press. The banner at the top says it; each affected column says
      "Stopped: <reason>". Reasons: money, time, turns, helpers (the helper count), update (a tab update ended the run), allow (Allow off),
      unanswered (Evani.App's "allow more" card got no Yes; it counts as No after 15 minutes). The reason is kept in the tab's storage (LOOP.stop),
      so it is still there after a reload, and it clears when the owner's next Go opens a run.
   3. v1.3.3, Evani.App 9374b332 and later (each used only when the host's answer carries it; the older handling stays as the fallback):
      - used.usd is real money only (credit models, paid keys); subscription use comes as used.equivalentUsd, shown and never capped;
      - accounts.list gives kind "credit" (and credit: true) for an account that spends money;
      - -32008 says which limit in error.data { reason, used, limit, hit } ("declined" = the owner's own Not now, hit = the limit he was asked about);
      - the "allow more" card has no timeout (the call waits; abilities().agents.asking is true meanwhile); -32002 "the run ended" when the run
        ended while it was open;
      - a tab update that asks for nothing more keeps the owner's Yes and his open run (abilities().run.open stays true). */
const TAB_VERSION = "1.5.20";
const CREDIT_RE = /evani[ _-]?(cloud|credits?)|\bcredits?\b/i;
const MONEY_CAP_DEFAULT = 20;

/* ---- Evani credit models: the only thing that needs a money cap ---- */
function isCreditAcct(name) {
  if (!name) return false;
  const a = ACCTS && ACCTS.accounts.find(x => x.name === name);
  if (a) return a.credit === true || (!!a.kind && a.kind !== "claude" && a.kind !== "openai") || CREDIT_RE.test(a.name) || (a.models || []).some(m => CREDIT_RE.test(m));
  return CREDIT_RE.test(name);
}
const isCreditModel = n => CREDIT_RE.test(String(n || ""));
function creditInUse() {
  const st = S && S.settings; if (!st) return false;
  return isCreditAcct(st.wAcc) || isCreditAcct(st.revAcc) || isCreditModel(st.revAgent) || isCreditModel(st.defAgent) || (S.cols || []).some(k => isCreditModel(k.agent));
}
const moneyCap = () => (creditInUse() ? Math.max(1, +S.settings.cap || MONEY_CAP_DEFAULT) : null);
const usd = n => "$" + (+n || 0).toFixed(2).replace(/\.00$/, "");
/* v1.3.3: the numbers that count now. Inside an open run (the owner's Go) Evani.App books every start, wake and dollar to the run, not to the
   older Yes (the grant): the run's own budget and use come first when the host reports them; otherwise the grant's (the old way). */
function agentUse() {
  const g = ABIL && ABIL.agents, r = ABIL && ABIL.run;
  if (r && r.open && r.budget && r.budget.agents && r.used) return { budget: r.budget.agents, used: r.used, until: +r.until || null, left: null, allowed: true, run: true };
  if (!g) return null;
  return { budget: g.budget || {}, used: g.used || {}, until: +g.until || null, left: g.left || null, allowed: (g.granted != null ? !!g.granted : !!g.allowed) || !!(r && r.open), run: false };
}
// Evani.App's card ("allow more", or an account) is up: from 9374b332 it stays open until the owner answers, and the calls wait for it.
const cardOpen = () => !!(ABIL && ((ABIL.agents && ABIL.agents.asking) || (ABIL.images && ABIL.images.asking)));
// What subscription use would have cost at API prices (Evani.App 9374b332+): shown, never charged, never capped.
const equivText = u => (u && +u.equivalentUsd > 0 ? ", about " + usd(u.equivalentUsd) + " at API prices, not charged" : "");
/* -32008's error.data (Evani.App 9374b332+): which limit stopped it. "declined" is the owner's own Not now; hit = the limit he was asked to lift. */
const LIMIT_CODE = { usd: "money", turns: "turns", agents: "helpers", time: "time", images: "images" };
function limitData(e) {
  const d = e && e.data; if (!d || typeof d.reason !== "string") return null;
  const o = { reason: d.reason }; ["used", "limit"].forEach(f => { if (Number.isFinite(+d[f])) o[f] = +d[f]; }); if (typeof d.hit === "string") o.hit = d.hit;
  return o;
}
const limitCode = d => (d ? LIMIT_CODE[d.reason === "declined" ? d.hit : d.reason] || null : null);
// -32002 from 9374b332: the run ended while Evani.App's card was open (not a No), or another Go replaced the run meanwhile (try again at once).
const runEndedErr = e => !!e && e.code === -32002 && /run ended/i.test(String(e.message || ""));
const runReplacedErr = e => !!e && e.code === -32002 && /replaced this run/i.test(String(e.message || ""));
function paintCap() {
  const lab = $("#capLab"); if (!lab || !VIEW) return;
  const on = agentsOn() && creditInUse();
  lab.hidden = !on;
  if (on) { const i = $("#cap"); if (i && document.activeElement !== i) i.value = moneyCap(); }
}

/* ---- the reasons ---- */
const STOP_TEXT = {
  money: { title: "Money limit reached", short: "the money limit was used up" },
  time: { title: "Time limit reached", short: "the time limit ran out" },
  turns: { title: "Turn limit reached", short: "the turn limit was used up" },
  helpers: { title: "Helper limit reached", short: "over the helper budget (every allowed helper was started)" },
  update: { title: "The tab was updated", short: "the tab was updated and Evani.App ended the run" },
  allow: { title: "Allow is off", short: "Allow is off for this tab" },
  images: { title: "Picture limit reached", short: "the picture limit was used up" },
  ended: { title: "The run ended", short: "Evani.App's run ended while its card was open" },
  unanswered: { title: "The \"allow more\" card was not answered", short: "over the helper budget: Evani.App asked to allow more and the card got no Yes" }
};
const PRESS_GO = "Press Go all (or Run again on a column). Evani.App then opens a fresh run.";
function stopDetail(s) {
  const A = agentUse() || {}, b = A.budget || {}, u = A.used || {}, d = s.data || null; // d: Evani.App's own figures for this stop (9374b332+)
  const num = (f, dflt) => (d && d[f] != null ? d[f] : dflt);
  const card = !s.card ? "" : s.said === "no" ? " Evani.App asked you to allow more and you answered Not now."
    : " Evani.App then asked you to allow more and nobody answered Yes (an unanswered card counts as No after 15 minutes).";
  switch (s.code) {
    case "money": return d ? "The money limit is reached: " + usd(num("used", u.usd)) + " of " + usd(num("limit", b.usd)) + " spent on Evani credit or paid keys (your Claude and ChatGPT plans never count)." + card
      : creditInUse()
        ? "The Evani credit allowance is used up: " + usd(u.usd) + " of the " + usd(moneyCap()) + " cap." + card
        : "Evani.App counted " + usd(u.usd) + " of its " + usd(b.usd) + " dollar ceiling although the helpers run on your subscription (no cash was spent)." + card;
    case "time": { const m = num("limit", b.minutes); return "The run's time (" + (m ? (m >= 120 ? Math.round(m / 60) + " h" : m + " min") : "set by Evani.App") + ") is over." + card; }
    case "turns": return "The helpers used " + num("used", u.turns || 0) + " of " + num("limit", b.turns || "?") + " turns." + card;
    case "helpers": return "Evani.App started " + num("used", u.agents || 0) + " of " + num("limit", b.agents || "?") + " allowed helpers." + card;
    case "images": return "Evani.App made " + num("used", "?") + " of " + num("limit", "?") + " allowed pictures." + card;
    case "update": return "The tab was updated" + (s.detail ? " (" + s.detail + ")" : "") + " and Evani.App ended the run (it keeps a run only when an update asks for nothing more). The helpers and every round are kept.";
    case "allow": return "Evani.App will not let this tab start or wake helpers: its Allow is off, was answered No, or must be switched on again after an update.";
    case "ended": return "Evani.App's run ended while its card was still open (Turn off, another Go, or a change to the tab), so nothing more was started. Nothing was lost; the rounds are kept.";
    default: return (s.said === "no" ? "You answered Not now on Evani.App's card to allow more helpers." : "Evani.App asked you to allow more helpers and the card got no Yes (an unanswered card counts as No after 15 minutes).") + " Nothing was lost; the rounds are kept.";
  }
}
function stopPress(s) {
  if (s.code === "allow" || s.code === "update") return "Switch Allow on for the Evani.commons tab (if it is off), then press Go all.";
  if (s.code === "money" && creditInUse()) return "Raise the money cap above, then press Go all.";
  if (s.code === "unanswered") return "Press Go all and answer Yes when Evani.App's card appears.";
  return "Press Go all (or Run again on a column). Evani.App opens a fresh run.";
}
const stopShort = () => ((LOOP.stop && STOP_TEXT[LOOP.stop.code]) || STOP_TEXT.unanswered).short;
function whenText(at) {
  const d = new Date(at), p = n => (n < 10 ? "0" : "") + n;
  return p(d.getHours()) + ":" + p(d.getMinutes()) + " on " + d.getDate() + " " + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()];
}

/* Which limit did Evani.App's -32008 mean? The abilities snapshot says. Nothing found: the card itself was not answered. */
function limitHit() {
  const g = agentUse(); if (!g || !g.budget) return null;
  const b = g.budget, u = g.used || {};
  const left = g.left && g.left.minutes != null ? g.left.minutes : g.until ? Math.round((g.until - Date.now()) / 60000) : null;
  if (b.usd != null && +b.usd > 0 && (+u.usd || 0) >= +b.usd) return "money"; // no usd in the budget (9374b332+): no money cap
  if (b.turns && (+u.turns || 0) >= +b.turns) return "turns";
  if (b.agents && (+u.agents || 0) >= +b.agents) return "helpers";
  if (g.until && left != null && left <= 0) return "time";
  return null;
}
/* noteStop: the first reason wins, except that a vague "unanswered" is made exact once the snapshot shows the limit. */
function noteStop(code, extra) {
  if (!LOOP) return;
  const cur = LOOP.stop;
  if (cur && cur.code !== "unanswered" && !(code === "update" && cur.code === "allow")) return;
  if (cur && cur.code === "unanswered" && code === "unanswered") return;
  LOOP.stop = Object.assign({ code, at: cur && cur.at ? cur.at : Date.now() }, extra || {});
  saveLoop(); paintBanner();
}
function clearStop() { if (LOOP && (LOOP.stop || LOOP.runVer !== TAB_VERSION)) { LOOP.stop = null; LOOP.runVer = TAB_VERSION; saveLoop(); } paintBanner(); }
/* -32008 from Evani.App: it asked the owner to allow more and got no Yes. From 9374b332 its error.data names the limit (and "declined" says the
   owner answered Not now); an older Evani.App says nothing, and the abilities snapshot is read instead. */
function budgetStop(e) {
  const d = limitData(e), extra = { card: true };
  if (d) { extra.data = d; if (d.reason === "declined") extra.said = "no"; }
  noteStop(limitCode(d) || limitHit() || "unanswered", extra);
}
function afterAbilities() { // called by refreshAbilities
  const s = LOOP && LOOP.stop;
  if (s && s.code === "unanswered" && s.card) { const c = limitHit(); if (c) { s.code = c; saveLoop(); S.cols.forEach(paint); paintRev(); } }
  checkMoney(); paintBanner(); paintCap();
}
/* The tab's own money cap, for Evani credit models only. The usage Evani.App reports is the sum for the run, so with credit and subscription
   helpers mixed it can only be higher than the credit spend: the column stops early, never late. */
let moneyBusy = false;
async function checkMoney() { // from 9374b332 used.usd is credit and paid-key spend only, so this is exact there
  const cap = moneyCap(), g = agentUse(); if (cap == null || !g || !g.used || moneyBusy) return;
  if ((+g.used.usd || 0) < cap) return;
  moneyBusy = true;
  try {
    const live = S.cols.filter(k => loopCol(k) && (k.st === "running" || k.st === "queued"));
    if (!live.length && LOOP.stop) return;
    noteStop("money", {});
    for (const k of live) await stopColumn(k, "budget");
  } finally { moneyBusy = false; }
}

/* A tab update ends Evani.App's run (the guide: "a change to the tab ends it"). The run's version is stored when Go opens it; a different
   version at the next start means the run was ended by the update. The columns that were live wait for Go. */
function checkUpdateStop() {
  if (!LOOP) return;
  /* v1.3.3: an unattended run is never held for a click after an update. If Evani.App kept the run (an update that doesn't widen the tab's
     abilities), it simply carries on; if it ended it, the first refused start pauses the run and the banner offers the one Go. */
  if (autoOn()) { if (LOOP.runVer && LOOP.runVer !== TAB_VERSION) { alog(0, "", "The tab was updated (v" + LOOP.runVer + " → v" + TAB_VERSION + "): the run carries on."); LOOP.runVer = TAB_VERSION; saveLoop(); } return; }
  /* Evani.App 9374b332+: an update that asks for nothing more keeps the owner's open run. A run his Go opened in an older version (before the
     unattended run existed) is his consent for the whole run: it carries on here to Max rounds with no further click. */
  const R = ABIL && ABIL.run;
  if (R && R.open && LOOP.runVer && LOOP.runVer !== TAB_VERSION) {
    const was = LOOP.runVer; LOOP.runVer = TAB_VERSION;
    const live = S.cols.filter(k => loopCol(k) && (k.st === "running" || k.st === "queued"));
    if (live.length) { alog(0, "", "The tab was updated (v" + was + " → v" + TAB_VERSION + ") and Evani.App kept your run open: no new Go needed."); autoArm("owner"); }
    else saveLoop();
    return;
  }
  /* a run opened by a tab older than 1.3.2 never stored its version: live columns with no open run (Evani.App's grant is gone) on the first start
     of 1.3.2 mean the update ended it */
  const g = ABIL && ABIL.agents, never = LOOP.runVer === undefined && !!g && (g.granted != null ? g.granted : g.allowed) === false;
  if (!never && (!LOOP.runVer || LOOP.runVer === TAB_VERSION)) return;
  const was = LOOP.runVer || "earlier"; LOOP.runVer = null;
  const live = S.cols.filter(k => { const L = lcIf(k); return loopCol(k) && ((L && (L.id && liveSt(L.state))) || k.st === "running" || k.st === "queued"); });
  if (!live.length) { saveLoop(); return; }
  noteStop("update", { detail: (was === "earlier" ? "an earlier version" : "v" + was) + " → v" + TAB_VERSION });
  live.forEach(k => { const L = lc(k); if (L.block) return; L.block = "click"; L.pending = "resume"; L.why = "Stopped: " + STOP_TEXT.update.short + ". Switch Allow on if it is off, then click Go."; });
}

/* ---- the banner ---- */
function paintBanner() {
  const el = $("#stopBan"); if (!el || !VIEW) return;
  paintSum();
  const p = LOOP && LOOP.pause;
  if (p && autoOn() && agentsOn()) { // v1.3.3: a paused unattended run. Only a run Evani.App ended needs the one Go.
    const go = autoNeedsGo(), lim = p.code === "budget" ? limitCode(p.data) || limitHit() : null;
    el.hidden = false;
    el.innerHTML = '<div class="sbh">‖ Paused at ' + esc(whenText(p.at)) + ": " + (go ? "Evani.App ended the run" : lim ? esc(STOP_TEXT[lim].title) + ": Evani.App is asking you to allow more" : p.code === "budget" ? "Evani.App is asking you to allow more" : "waiting for Evani.App") + "</div>" +
      '<div class="sbb">' + esc(go ? "Nothing was lost: every round and helper is kept. Evani.App needs one Go to open a new run (" + clip(p.why, 140) + "). The tab also tries again by itself every " + secsTxt(AUTO_PAUSE_EVERY) + "."
        : (lim ? stopDetail({ code: lim, data: limitCode(p.data) ? p.data : null }) + " " : "") + "Answer Yes on Evani.App's card to carry on; the tab tries again by itself every " + secsTxt(AUTO_PAUSE_EVERY) + ". The run is paused, not stopped: nothing was lost.") + "</div>" +
      (go ? '<div class="sba"><b>To carry on:</b> press Go once: every column carries on to its max rounds. <button class="pri" id="sbGo">Go</button></div>' : "");
    const b = $("#sbGo"); if (b) b.onclick = () => goResume();
    return;
  }
  if (autoOn() && agentsOn() && cardOpen()) { // 9374b332+: Evani.App's card stays open and the starts wait for it: no Go, nothing to retry
    const lim = limitHit();
    el.hidden = false;
    el.innerHTML = '<div class="sbh">‖ Waiting for you: Evani.App asks you to allow more' + (lim ? " (" + esc(STOP_TEXT[lim].title.toLowerCase()) + ")" : "") + "</div>" +
      '<div class="sbb">Its card stays open until you answer. Say Yes and the waiting helpers start at once; every column then carries on by itself. Nothing was lost.</div>';
    return;
  }
  const s = LOOP && LOOP.stop;
  if (!s && agentsOn() && needsGoNow()) { // v1.3.3: Evani.App needs a click before helpers start: ONE Go here, never one per column
    el.hidden = false;
    el.innerHTML = '<div class="sbh">Waiting for Go</div><div class="sbb">Evani.App needs your click before it starts or wakes the helpers (a new run). Every round and helper is kept.</div>' +
      '<div class="sba"><b>To carry on:</b> press Go once: every live column carries on to its max rounds with no more clicks. <button class="pri" id="sbGo">Go</button></div>';
    const g = $("#sbGo"); if (g) g.onclick = () => goResume(true);
    return;
  }
  if (!s || !agentsOn()) { el.hidden = true; el.innerHTML = ""; return; } // v1.3.3: no stale Go left behind a hidden banner
  const t = STOP_TEXT[s.code] || STOP_TEXT.unanswered;
  el.hidden = false;
  el.innerHTML = '<div class="sbh">■ Stopped at ' + esc(whenText(s.at)) + ": " + esc(t.title) + "</div>" +
    '<div class="sbb">' + esc(stopDetail(s)) + "</div>" +
    '<div class="sba"><b>To resume:</b> ' + esc(stopPress(s)) + ' <button class="pri" id="sbGo">Go all</button></div>';
  const b = $("#sbGo"); if (b) b.onclick = () => goResume(true); // v1.3.3: carries on the live and limit-stopped columns; never starts an idle one
}
