"use strict";
/* Evani.commons (v1.5.58): the hold on automatic sends. Loaded after autogo.js, before as4.js; the same scope.
   docs/ASSET_STUDIO_GUIDE.md 2.6, docs/EVANI_COMMONS.md section 5.

   The owner (Chris, 2026-11-12): "the server does not need to score my submissions because I use trusted models, so we should retract
   everything, fix the server and the trusted models and then resubmit." Evani.App's project withdraws the stuck and refused server
   records and fixes the server (a review by a trusted model skips only the scoring; everything sent still waits for his approval on
   the website). The tab's side, all of it a plain state on the column and in the header, never a prompt:

   1. PAUSED until the server is ready. Evani.App says so in commons.status().send { ready, why, since?, server? } (its contract,
      2026-11-12: ready = signed in and the live server answers with the trusted-review fix). ready false, or an Evani.App without the
      field, holds every automatic send before its packer starts and before a packed one is handed over: the column says "Paused:
      waiting for the server update". The tab asks again every SH_EVERY_WAIT; the first "ready" lets everything go on by itself.
      Nothing is asked, nothing is lost: a held send keeps its record and its package.
   2. (v1.5.108) NO TEST SEND FIRST. Until 1.5.107, after the server turned ready the first send went alone as a test and every other
      qualifying round waited ("Test send first") until it showed as awaiting approval on the website, which could take hours. The
      owner, 2026-11-21: "if you beat the website, yours automatically gets submitted, and it's not about asking". Every qualifying
      round now goes as soon as the server is ready; a send still marked as waiting for the test is let go on the next scan. The
      "ready" moment is still recorded (CM.resend.armedAt), only so the backlog pass runs once per moment (autogo.js srSince).
   3. WITHDRAWN means not received. A submission the owner took back (the server's state "withdrawn", its view withdrawn true, reason
      "Withdrawn by the owner: ...") no longer counts as sent, or as refused: its column says so, and its round, or a better later
      one, is sent again through the same path (the live scan for columns on the board, the backlog pass for the rest, which runs
      once more for each withdrawal it hasn't looked at). Evani.App and the server take the same package again after a withdrawal,
      so no flag is needed.
   Never: an upload outside Evani.App's own autoShare, a skipped pack check, an approval, a deleted record, package or picture. */

const SH_PASS = 1; // raise it to mark a new "ready" moment for everyone (the backlog pass runs again)
let SH_EVERY_WAIT = 60000, SH_EVERY_OK = 5 * 60000; // how often the server's readiness is asked (a test shortens these)
const SH = { ready: null, known: false, why: "", since: "", server: null, signedIn: null, at: 0, busy: null };
const SH_WAIT = { server: 1, test: 1 }; // "test": a mark left by 1.5.107 and older, cleared on the next scan
const SH_GATED = { queued: 1, packed: 1, later: 1, "needs-click": 1 };
let SH_DIRTY = false;

/* ---------- 1. is the server ready? ---------- */
const shReady = () => SH.ready === true;
// The words after "Paused: ".
function shPauseWhy() {
  if (!SH.known) return "waiting for the server update (this Evani.App doesn't report the server's state yet; that comes with its own update)";
  const t = String(SH.why || "").replace(/[.\s]+$/, "");
  if (SH.server && SH.server.trusted_hold === false) return "waiting for the server update" + (t ? " (" + t + ")" : "");
  return t || "waiting for the server update";
}
function shTake(st) {
  const s = st && st.send;
  SH.signedIn = st && typeof st.signedIn === "boolean" ? st.signedIn : null;
  if (!s || typeof s !== "object" || typeof s.ready !== "boolean") { SH.ready = false; SH.known = false; SH.why = ""; SH.since = ""; SH.server = null; return; }
  SH.ready = s.ready; SH.known = true; SH.why = clip(String(s.why || ""), 200); SH.since = s.ready ? clip(String(s.since || ""), 40) : "";
  SH.server = s.server && typeof s.server === "object" ? { trusted_hold: s.server.trusted_hold === true ? true : s.server.trusted_hold === false ? false : null } : null;
}
// Asks Evani.App (at most every SH_EVERY_WAIT while paused, SH_EVERY_OK once ready). An answer that doesn't come keeps the last one.
async function shRead(force) {
  if (SH.busy) return SH.busy;
  if (!force && SH.at && Date.now() - SH.at < (SH.ready ? SH_EVERY_OK : SH_EVERY_WAIT)) return SH.ready === true;
  const run = (async () => {
    const was = SH.ready, wasWhy = shPauseWhy();
    try {
      const C = EV() && EV().commons;
      if (!C || typeof C.status !== "function") shTake(null);
      else { const st = await within(C.status(), 20000, null); if (st) shTake(st); else if (SH.ready == null) shTake(null); }
    } catch (e) { if (SH.ready == null) shTake(null); }
    SH.at = Date.now();
    if (was !== SH.ready || wasWhy !== shPauseWhy()) { try { S.cols.forEach(paint); shPaint(); if (typeof paintAutoSet === "function") paintAutoSet(); } catch (e) { /* drawn with the next paint */ } }
    // the server just turned ready: the scan lets the held sends go, and the backlog pass looks at the older rounds (once per server update)
    if (was === false && SH.ready === true && VIEW) setTimeout(() => { try { autoScan(); if (typeof srBacklog === "function") srBacklog(); } catch (e) { /* the clock does it */ } }, 1500);
    return SH.ready === true;
  })();
  SH.busy = run;
  try { return await run; } finally { if (SH.busy === run) SH.busy = null; }
}

/* ---------- 3. withdrawn: not received ---------- */
const SH_GONE_RE = /^Withdrawn by the owner/i;
const shGoneSub = s => !!s && (s.withdrawn === true || /^withdrawn$/i.test(String(s.state || s.status || "")) || SH_GONE_RE.test(String(s.reason || "")));
// A send record whose own submission the owner took back.
const shGone = e => !!e && (e.serverGone === true || /^withdrawn$/i.test(String(e.serverState || "")) || SH_GONE_RE.test(String(e.serverReason || "")));
// ...and that is still that send (sent, or failed because the server turned it away for now): open again. A record sent again is a
// new send (queueSend makes a new record; sendstate.js ssGoAgain and a fresh hand-over clear the mark).
const shGoneSent = e => !!e && (e.state === "sent" || e.state === "failed") && shGone(e);
// The withdrawn submissions still open (their ids): the backlog pass keeps the ones it has looked at (autogo.js srBacklog).
const shGoneId = e => String(e.submission || "") || e.item + "/r" + e.round;
const shGoneIds = () => Object.keys(CM.sent || {}).map(x => CM.sent[x]).filter(shGoneSent).map(shGoneId).sort();
// The backlog pass: the sends whose submission was withdrawn are open again (autosend.js catchupAction's reopen set).
function shWithdrawnSends(subs) {
  return new Set(Object.keys(CM.sent || {}).filter(x => { const e = CM.sent[x]; if (!e || (e.state !== "sent" && e.state !== "failed")) return false; if (shGone(e)) return true; const id = e.submission; return !!id && (subs || []).some(s => s && String(s.id) === String(id) && shGoneSub(s)); }));
}
// A withdrawn send no longer holds its item's place: a round of the same or a lower score may be sent again.
const takenForSH = takenFor;
takenFor = function (item, exceptKey) {
  if (!Object.keys(CM.sent || {}).some(x => CM.sent[x] && CM.sent[x].item === item && shGoneSent(CM.sent[x]))) return takenForSH(item, exceptKey);
  return Object.keys(CM.sent || {}).filter(x => x !== exceptKey && CM.sent[x] && CM.sent[x].item === item && TAKEN[CM.sent[x].state] && (CM.sent[x].state !== "card" || cardFresh(CM.sent[x])) && !shGoneSent(CM.sent[x])).map(x => CM.sent[x]).sort((a, b) => (b.score || 0) - (a.score || 0))[0] || null;
};
// A round sent again after a withdrawal says so on its record, and keeps the withdrawn submissions' ids: the same package may go
// again (the same hash), and the server's withdrawn record must never be read as this new send's (sendstate.js ssMatch).
const shAgainIds = (e, id) => [].concat((e && e.again && e.again.ids) || [], id ? [String(id)] : []).filter((x, i, a) => a.indexOf(x) === i).slice(-8);
const queueSendSH = queueSend;
queueSend = function (k, r, d, via) {
  const was = CM.sent[d.key], gone = shGoneSent(was), sub = gone ? clip(String(was.submission || ""), 60) : "", ids = shAgainIds(was, sub);
  queueSendSH(k, r, d, via);
  const e = CM.sent[d.key]; if (!e) return;
  if (gone) e.again = { withdrawn: sub || "?", at: Date.now(), ids };
  else if (was && was.again) e.again = Object.assign({}, was.again, { ids });
};

/* ---------- 2. the "ready" moment (no test send first since v1.5.108) ---------- */
// Marked: this "ready" moment is recorded. A pause the tab saw after it marks the next one.
const shArmed = () => { const R = CM.resend; return !!(R && R.pass === SH_PASS && !((R.pausedAt || 0) > (R.armedAt || 0))); };
// Which moment this is (the backlog pass runs once for each: autogo.js srSince).
const shArmKey = () => { const R = CM.resend; return R && R.pass === SH_PASS ? String(R.armedAt || 0) : ""; };
// Called after the record was read (never before: a fresh copy must not mark a new moment over the stored one).
function shArm() {
  if (!shReady() || CM_LOAD_ERR || shArmed()) return;
  CM.resend = { pass: SH_PASS, since: SH.since || "", phase: "rest", armedAt: Date.now(), at: Date.now() };
  SH_DIRTY = true;
}
// The tab sees sending paused for the server (signed in, the server or this Evani.App not ready): kept in the record, so the next
// "ready" is a new moment, whichever copy or start of the app sees the server turn ready.
function shPauseSeen() {
  const R = CM.resend;
  if (CM_LOAD_ERR || !R || R.pass !== SH_PASS || SH.ready !== false || SH.signedIn === false) return;
  if ((R.pausedAt || 0) > (R.armedAt || 0)) return; // already kept
  R.pausedAt = Date.now(); R.at = Date.now(); SH_DIRTY = true;
}

/* ---------- the hold itself: only while the server isn't ready ---------- */
function shSet(e, w) {
  if (e.state === "failed") return w; // a due automatic try just waits; its own line stays
  const txt = e.state + ": paused, " + shPauseWhy() + "; it goes by itself when the server is ready";
  if (e.wait !== w || e.why !== txt) {
    if (!SH_WAIT[e.wait]) { e.whyWas = clip(String(e.why || ""), 300); e.holdAt = Date.now(); }
    e.wait = w; e.why = txt;
  }
  return w;
}
function shClear(e) {
  if (!e || !SH_WAIT[e.wait]) return;
  delete e.wait; delete e.holdAt;
  if (e.whyWas != null) { e.why = e.whyWas; delete e.whyWas; }
}
// "" = this send may go on now; else why it waits ("server"). Sets the record's own words either way. Asked before a packer starts
// and before a packed round is handed to Evani.App (autoAdvance below; autosend.js asks once more right before the share).
function shHold(key, e) {
  if (!e) return "";
  if (!shReady()) return shSet(e, "server");
  shClear(e); // ready: it goes now (an older "waiting for the test send" mark is cleared too)
  return "";
}
const autoAdvanceSH = autoAdvance;
autoAdvance = async function (key, gen) {
  const e = CM.sent[key];
  if (e && (SH_GATED[e.state] || (e.state === "failed" && typeof ssRetryDue === "function" && ssRetryDue(e))) && shHold(key, e)) return;
  return autoAdvanceSH(key, gen);
};
// Every scan: the server's readiness first, then (the record read) the "ready" moment is marked; a change is saved.
const autoScanOnceSH = autoScanOnce;
autoScanOnce = async function (gen) {
  await shRead(false);
  if (shReady()) { await cmLoad(); shArm(); }
  else if (SH.ready === false) { await cmLoad(); shPauseSeen(); }
  await autoScanOnceSH(gen);
  if (SH_DIRTY && (gen == null || gen === AS_GEN)) { SH_DIRTY = false; await cmSave(); S.cols.forEach(paint); shPaint(); if (typeof paintAutoSet === "function") paintAutoSet(); }
};
// A held send needs no run and no helper place: autogo.js sendsNeedRun and autosend.js packerWaiting leave it out, so the run may end
// and the columns keep every place while it waits.

/* ---------- shown: the header's state, the gear, the read ---------- */
// One plain line for the header and the gear: "" when sends simply go.
function shStateLine() {
  if (!commonsOn()) return ""; // a copy without the commons bridge sends nothing anyway
  if (SH.ready == null) return "";
  return shReady() ? "" : "Paused: " + shPauseWhy();
}
function shPaint() {
  const el = document.getElementById("sendHold"); if (!el) return;
  const t = shStateLine();
  el.hidden = !t; el.textContent = t ? "Sending paused" : "";
  el.title = t ? t + ". Nothing to press: it goes on by itself." : "";
  el.setAttribute("data-hold", t ? "server" : "");
}
function shRead0() {
  return { ready: shReady(), paused: SH.ready != null && !shReady(), why: shReady() ? "" : shPauseWhy(), since: SH.since || null, asked_at: SH.at ? new Date(SH.at).toISOString() : null,
    words: shStateLine() || "Sends go straight away" };
}
if (typeof ssRead === "function") { const ssReadSH = ssRead; ssRead = function () { return Object.assign(ssReadSH(), { sending: shRead0() }); }; }
const autoSetHtmlSH = autoSetHtml;
autoSetHtml = function () {
  const t = shStateLine(); if (!t) return autoSetHtmlSH();
  return autoSetHtmlSH().replace(/(<label class="chk"><input type="checkbox" data-backlog)/, '<div class="small act" data-send-hold>' + esc(t) + ". Nothing to press: it goes on by itself.</div>$1");
};
const autoBootSH = autoBoot;
autoBoot = function () {
  const r = autoBootSH.apply(this, arguments);
  shRead(true).then(() => { shPaint(); }); // the tab's own first scan (autosend.js autoBoot) asks the readiness first too: no second scan here
  if (VIEW) setInterval(() => { shRead(false).then(ok => { shPaint(); if (ok && Object.keys(CM.sent || {}).some(x => CM.sent[x] && SH_WAIT[CM.sent[x].wait])) autoScan(); }); }, 30000);
  return r;
};
