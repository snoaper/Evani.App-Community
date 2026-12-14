"use strict";
/* Evani.commons (v1.5.52): one state per send, taken from the server, with retries and a Retry button. Loaded after
   lockref.js and packsend.js, before as4.js; the same scope. docs/ASSET_STUDIO_GUIDE.md ("Sends to Evani.commons: one state per item").

   Why (2026-11-12, the owner: "please fix these" / "This should be a standard process so it should not fail though"): 34 of the tab's 35
   automatic sends were saved as "failed" and only one reached the approvals page. The 5 Whys (.evani/tmp/commons-pipeline/):
   - Evani.App answers a send the server can't take YET ("Evani.app can't take it yet: ... no engine pack for engine commit ... Nothing is
     lost; try again later (it is sent again by itself, no click needed)") with { problems }. autosend.js clipped each problem to 160
     characters BEFORE looking for "try again later", so the wait was filed as a final failure that "isn't tried again by itself".
   - The server re-checks such a send by itself once it has that engine commit (Evani.App platform/server/src/commons.ts addEngineCommits),
     and three of them were waiting in its queue while the tab still said failed: after its first answer the tab never asked again.
   - A failure was shown only in that column's box, and most of those columns were no longer on the board.
   Now:
   1. One state per send, from the server's own record when there is one (CM.sent + the submissions list): packing, packed, sending,
      sent (in the server's queue), server checking, awaiting Evani.app approval, live, refused (the server's reason), waiting for the server
      (its own gap: it re-checks by itself), failed and trying again (reason, next try), failed (reason, Retry). The column shows that one
      line first; the read "commons_status" and the gear's list show every send, columns on the board or not.
   2. The server is the source of truth: the tab reads its submissions every SS_REFRESH_BUSY while a send is unsettled (else every
      SS_REFRESH_IDLE, and on every "commons" event) and folds each one into its send record (by submission id, content hash, round, or
      the first one after the send). A "failed" send the server holds after all becomes "sent".
   3. A failure that passes by itself is tried again: SS_RETRY_WAITS (3 tries over about 2 minutes, with backoff); Evani.App's own "next
      try in N min" is waited for without using a try. The server's own gap (no engine pack yet) is not sent again: the tab follows the
      server, which re-checks it. After the tries: "failed" with the reason, and a Retry button (also for any other failure).
   4. Evani.App's newer answers (contract sent 2026-11-12: { waiting, retry_after_ms, why, submission }, { already, submission }, the
      view's content_hash / round / again, commons.submission { id }, status().approvals_url) are used when present; an older Evani.App
      works as before, with the fixes above.
   Never: an upload without Evani.App's own auto-send rules, an approval (the owner approves on Evani.app), a deleted record.

   v1.5.54 (2026-11-12, the owner: "why does Evani.commons still show this: ! Auto-send of round 3 ... no engine pack for engine commit
   dd39fcef058d ... It …"). The server builds only the engine commits on its list plus the ones Evani.App's checker vouched for, and that
   checker vouches only when it runs (Evani.App platform/server/src/commons.ts engineKnown, platform/scripts/commons-worker-test.mjs
   vouchEngines): a round made on the day's engine waits until then. docs/ASSET_STUDIO_GUIDE.md ("Sends to Evani.commons"). Now:
   5. The FULL answer is kept (Evani.App's problems, not autosend.js's 160-character cut), and an older record cut at "It …" is shown
      with the server's own last sentence.
   6. "Waiting for the server" names its next step (the checker adds that engine version, then the server checks it again by itself),
      says so plainly after SS_GAP_STILL_MS, and has a Retry button (the same package may be sent again: the server never marks an
      engine-gap package as checked).
   7. A failure that a later share went past (an automatic or a by-hand Share of the same item, any round, that reached the server after
      it) is no longer the column's line: the line is that later send's state, and the failure stays in the record.
   8. The server's submissions are matched to a send by their version id (the package hash's first 12 characters) too. */

let SS_RETRY_WAITS = [20000, 40000, 60000]; // a test shortens these
const SS_GAP_MAX = 2; // Evani.App's "tried a moment ago" waits that don't use a try
let SS_REFRESH_BUSY = 2 * 60000, SS_REFRESH_IDLE = 10 * 60000;
const SS_TICK = 10000, SS_FOLLOW_DAYS = 14;
let SS_GAP_STILL_MS = 6 * 3600000; // after this long, "waiting for the server" says the checker hasn't added the engine version yet (a test shortens it)
/* v1.5.58: a send the server can't build yet (its engine version isn't vouched) is sent again by itself, hours apart (Evani.App asked: not
   faster than every few hours); Evani.App's own { waiting, retry_after_ms } is waited for, at most SS_WAIT_MAX times in a row. */
let SS_ENGINE_WAITS = [6 * 3600000, 12 * 3600000, 12 * 3600000, 12 * 3600000, 12 * 3600000, 12 * 3600000], SS_ENGINE_MIN = 2 * 3600000; // a test shortens these
const SS_WAIT_MAX = 12;
let SS_HOST = null; // { server, approvals_url } from Evani.App's commons.status()
const SS = { at: 0, err: "", busy: false, next: 0, n: 0 };

/* ---------- reading a failure ---------- */
const SS_SERVER_GAP_RE = /no engine pack for engine commit|can.t take it yet/i;
const SS_GAP_RE = /tried a moment ago[^]*?(\d+)\s*min/i;
const SS_TRANSIENT_RE = /being sent right now|isn.t answering|can.t reach|service unavailable|bad gateway|gateway time-?out|\b50[234]\b|network|fetch failed|failed to fetch|timed? ?out|ECONN|ENOTFOUND|EAI_AGAIN|socket hang up|server is busy|\bbusy\b|was cut off|pausing to restart|try again later|tried a moment ago/i;
const SS_LOCAL_RE = /^(packing|its packer|not shared|the round's own record|this Evani\.App can't send)/i;
// What a failed send's words mean: "server-wait" (the server's own gap: it re-checks by itself), "gap" (Evani.App's wait between two
// tries; minutes), "transient" (tried again), or "final" (a packing failure or a refusal that won't pass by itself).
function ssKind(why) {
  const w = String(why || "");
  if (SS_LOCAL_RE.test(w)) return { kind: "final" };
  // v1.5.58: "can't take it yet" because the server can't be REACHED (or is busy) is tried again like any outage; only its own gap (an engine version it can't build yet) waits for the server
  if (/can.t take it yet/i.test(w) && !/no engine pack for engine commit/i.test(w) && /can.t reach|50[234]|busy|network|timed? ?out/i.test(w)) return { kind: "transient" };
  if (SS_SERVER_GAP_RE.test(w)) return { kind: "server-wait" };
  const g = SS_GAP_RE.exec(w); if (g) return { kind: "gap", ms: Math.min(60, Math.max(1, +g[1])) * 60000 + 5000 };
  if (SS_TRANSIENT_RE.test(w)) return { kind: "transient" };
  return { kind: "final" };
}
const ssHex = h => String(h || "").toLowerCase().replace(/^sha256:/, "");
const ssT = v => { const t = typeof v === "number" ? v : Date.parse(v || ""); return isFinite(t) ? t : 0; };
const ssEngineGap = s => !!s && String(s.state) === "refused" && (s.again === true || SS_SERVER_GAP_RE.test(String(s.reason || "")));
// v1.5.54: an older record cut at "It …" (autosend.js clipped each problem to 160 characters) ends with the server's own sentence again
// (Evani.App platform/server/src/commons.ts, the engine-gap refusal).
const SS_GAP_CUT_RE = /(no engine pack for engine commit [0-9a-f]{7,40}, so it can.t build this version yet\.)\s*(?:It(?: can(?: be)?)?)?\s*…\s*$/i;
const ssFullWhy = w => { const t = String(w == null ? "" : w); return SS_GAP_CUT_RE.test(t) ? t.replace(SS_GAP_CUT_RE, "$1 It can be sent again once the server has that commit.") : t; };
const ssGapCommit = w => ((/no engine pack for engine commit ([0-9a-f]{7,40})/i.exec(String(w || "")) || [])[1] || "");
const ssWhyText = s => ssFullWhy(String(s == null ? "" : s)).replace(/[.\s]+$/, "");
// The next step of a send waiting for the server's own gap: what has to happen, and what the owner can do.
function ssGapStep(e, why, now) {
  const c = ssGapCommit(why) || ssGapCommit(e && e.why) || ssGapCommit(e && e.serverReason), v = c ? "engine version " + c : "that engine version";
  const since = (e && (e.serverAt || e.endAt || e.shareAt || e.at)) || 0, t = now || Date.now();
  if (since && t - since > SS_GAP_STILL_MS) return "still waiting after " + Math.max(1, Math.round((t - since) / 3600000)) + " h: Evani.App's checker hasn't added " + v + " to the server yet (it adds new versions only when it runs). Press Retry to send it again";
  const auto = e && e.state === "failed" && e.retry && e.retry.at ? ", and the tab sends it again by itself at " + utcHM(e.retry.at) : "";
  return "next: the server checks it again by itself once Evani.App's checker has added " + v + "; no click is needed" + auto + ". Retry sends it again now";
}
// The server's word for a state, as the column's labels say it.
const ssOfServer = st => (st === "accepted" ? "live" : st === "held" ? "held" : st === "checking" ? "checking" : "sent");
// v1.5.54: a failed send that a later share of the same item went past (see 7 above): that later send, or null.
function ssLaterOf(e) {
  if (!e || !e.item) return null;
  if (!(e.state === "failed" || (e.state === "sent" && /^(refused|error)$/.test(String(e.serverState || ""))))) return null;
  const t0 = e.endAt || e.serverAt || e.shareAt || e.at || 0;
  const other = ssSends().map(x => x.e).filter(x => x !== e && x.item === e.item && x.state === "sent" && !/^(refused|error|withdrawn)$/.test(String(x.serverState || "")) && !x.serverGone && (x.sentAt || 0) > t0).sort((a, b) => (b.sentAt || 0) - (a.sentAt || 0))[0];
  if (other) return { state: ssOfServer(String(other.serverState || "")), round: other.round, submission: other.submission || "", at: other.sentAt };
  const s = CM.subs && CM.subs[e.item], made = s ? s.created || s.at || 0 : 0;
  if (s && s.id && String(s.id) !== String(e.submission || "") && made > t0 && s.state && !s.withdrawn && !/^(refused|error|withdrawn)$/.test(String(s.state))) return { state: ssOfServer(String(s.state)), round: null, submission: String(s.id), at: made };
  return null;
}

/* ---------- the one state ---------- */
const SS_LABEL = {
  queued: "Queued to pack", packing: "Packing", packed: "Packed, sending", sending: "Sending", later: "Waiting (daily limit)",
  click: "Needs your click", sent: "Sent: in the server's queue", checking: "Server checking", held: "Awaiting Evani.app approval",
  live: "Live on Evani.app", refused: "Refused by the server", "server-wait": "Waiting for the server", retrying: "Failed, trying again",
  failed: "Failed",
  paused: "Paused", "test-wait": "Waiting for the test send", waiting: "Waiting to send again", withdrawn: "Withdrawn from the server" // v1.5.58
};
const SS_CLS = { sent: "ok", checking: "ok", held: "ok", live: "ok", refused: "warn", "server-wait": "act", retrying: "warn", failed: "warn", click: "warn", later: "warn", paused: "act", "test-wait": "act", waiting: "act", withdrawn: "act" };
// The send's one state, from its record and (when it has one) the server's record of it. Pure: the tests call it.
function ssStateOf(e, now) {
  const t = now || Date.now();
  if (!e) return null;
  const sv = e.serverState ? String(e.serverState) : "", why = ssWhyText(e.serverReason || "");
  // v1.5.58 (sendhold.js): held before its packer or its hand-over: paused until the server is ready (v1.5.108: never behind a test send)
  if (e.wait === "server" && /^(queued|packed|later|needs-click)$/.test(String(e.state)) && typeof shPauseWhy === "function")
    return { state: "paused", why: shPauseWhy() + "; it goes by itself when the server is ready (nothing to press)" };
  // v1.5.58: the owner took this submission back: it never counts as received; its round is sent again by itself
  if ((e.state === "sent" || e.state === "failed") && typeof shGone === "function" && shGone(e)) return { state: "withdrawn", why: "taken back on your word" + (e.submission ? " (submission " + e.submission + ")" : "") + "; the round is sent again by itself through the fixed path", retry: false };
  if (e.state === "sent" || (e.state === "failed" && sv && sv !== "refused" && sv !== "error")) {
    if (sv === "accepted") return { state: "live", why: "" };
    if (sv === "held") return { state: "held", why: "approve it on your Evani.app approvals page" };
    if (sv === "checking") return { state: "checking", why: "the server renders and scores it" };
    if (sv === "refused" && (e.serverAgain || SS_SERVER_GAP_RE.test(why))) return { state: "server-wait", why, step: ssGapStep(e, why, t), retry: true };
    if (sv === "refused") return { state: "refused", why: why || "the server gave no reason", retry: false };
    if (sv === "error") return { state: "failed", why: why || "the server's check stopped with an error", retry: true };
    return { state: "sent", why: e.submission ? "submission " + e.submission : "" };
  }
  if (e.state === "failed") {
    const ss = e.ss || ssKind(e.why);
    if (e.retry && e.retry.at && ss.kind === "server-wait") return { state: "server-wait", why: ssWhyText(e.why), step: ssGapStep(e, e.why, t), retry: true, next: e.retry.at }; // v1.5.58: its next automatic try is in the step
    if (e.retry && e.retry.at && ss.kind === "wait") return { state: "waiting", why: ssWhyText(e.why), next: e.retry.at, retry: true }; // v1.5.58: Evani.App's own wait: not a failure
    if (e.retry && e.retry.at) return { state: "retrying", why: ssWhyText(e.why), next: e.retry.at, n: e.retry.n, of: SS_RETRY_WAITS.length, wait: e.retry.gap ? "gap" : "" };
    if (ss.kind === "server-wait") return { state: "server-wait", why: ssWhyText(e.why), step: ssGapStep(e, e.why, t), retry: true };
    return { state: "failed", why: ssWhyText(e.why), retry: true, tried: e.ssTries || 0 };
  }
  if (e.state === "queued") return { state: "queued", why: ssWhyText(e.why) };
  if (e.state === "packing") return { state: "packing", why: ssWhyText(e.why) };
  if (e.state === "packed") return { state: "packed", why: ssWhyText(e.why) };
  if (e.state === "sharing") return { state: "sending", why: ssWhyText(e.why) };
  if (e.state === "later") return { state: "later", why: ssWhyText(e.why) };
  if (e.state === "needs-click" || e.state === "card") return { state: "click", why: ssWhyText(e.why) };
  return null; // "skip": not a send
}
const ssSends = () => Object.keys(CM.sent || {}).map(key => ({ key, e: CM.sent[key] })).filter(x => x.e && x.e.item && x.e.state !== "skip");
// The newest send of the column's item (the one its line is about).
const ssSendOf = k => { const L = typeof sentFor === "function" ? sentFor(k).filter(e => e.state !== "skip") : []; return L[0] || null; };
const ssKeyOf = e => Object.keys(CM.sent || {}).find(x => CM.sent[x] === e) || "";
function ssLineText(e, now) {
  const v = ssStateOf(e, now); if (!v) return null;
  let t = SS_LABEL[v.state] || v.state;
  const parts = [];
  if (v.why) parts.push(v.why);
  if (v.step) parts.push(v.step);
  if (v.state === "retrying") parts.push((v.wait === "gap" ? "Evani.App's next try is at " : "next try ") + utcHM(v.next).replace(" UTC", ":" + new Date(v.next).toISOString().slice(17, 19) + " UTC") + (v.wait === "gap" ? "" : " (try " + v.n + " of " + v.of + ")"));
  if (v.state === "waiting") parts.push("it is sent again by itself at " + utcHM(v.next) + "; nothing to press");
  if (v.state === "held") { const a = ssApprovalsUrl(); if (a) parts.push(a); }
  // v1.5.58: notes that belong to the send whatever its state's own words are (the column's line shows them beside the state's name too)
  const notes = [];
  if (e.again && e.again.withdrawn && /^(queued|packing|packed|sending|sent|checking|held|paused|test-wait)$/.test(v.state)) notes.push("sent again after the earlier one was withdrawn");
  if (e.report && v.state === "failed") notes.push(e.report.filed ? "an error report was filed" + (e.report.id ? " (" + e.report.id + ")" : "") : "no error report could be filed (" + (e.report.why || "?") + ")");
  parts.push(...notes);
  if (e.rule && typeof SR_RULE_WORDS === "object" && SR_RULE_WORDS[e.rule] && /^(queued|packing|packed|sending|sent|checking|held)$/.test(v.state)) parts.push("sent because " + SR_RULE_WORDS[e.rule]); // v1.5.58: which half of the send rule
  return { v, text: t + (parts.length ? ": " + parts.join(" · ") : ""), notes };
}
function ssApprovalsUrl() {
  const h = SS_HOST || {};
  if (h.approvals_url) return String(h.approvals_url);
  const s = String(h.server || ""); return /^https?:\/\//.test(s) ? s.replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1/account/commons" : "";
}

/* ---------- the column's line: the one state first, then what auto-send did ---------- */
const ssAutoLine0 = autoLine;
autoLine = function (k) {
  const old = ssAutoLine0(k), e = ssSendOf(k), sup = ssLaterOf(e);
  if (sup) {
    const t = (SS_LABEL[sup.state] || sup.state) + ": a later share of this item" + (sup.round != null ? " (round " + sup.round + ")" : "") + (sup.submission ? ", submission " + sup.submission : "") + ", reached the server after round " + e.round + "'s automatic send failed, so that failure is behind it" + (sup.state === "held" && ssApprovalsUrl() ? " · " + ssApprovalsUrl() : "");
    return '<div class="small cmauto ' + (SS_CLS[sup.state] || "ok") + '" data-cm-auto data-ss="' + esc(sup.state) + '" data-ss-later="1"><b data-ss-label>Evani.commons: ' + esc(t) + "</b></div>";
  }
  const L = e ? ssLineText(e) : null;
  if (!L) return old;
  const inner = (/^<div[^>]*>([\s\S]*)<\/div>$/.exec(old) || [])[1] || "";
  const key = ssKeyOf(e), mine = !!({ retrying: 1, "server-wait": 1, checking: 1, held: 1, live: 1, refused: 1, paused: 1, "test-wait": 1, waiting: 1, withdrawn: 1, unpackable: 1 }[L.v.state] || (L.v.state === "failed" && e.state === "sent") || !inner);
  const btn = L.v.retry && key ? ' <button class="ssretry" data-ss-retry="' + esc(key) + '" title="Sends round ' + e.round + ' again now (packed again when its package is gone)">Retry</button>' : "";
  const cls = SS_CLS[L.v.state] || "act";
  // Mine: the whole line is the state and its reason. Otherwise the state's name, then what auto-send did (its own words, the detail).
  const label = mine ? L.text : (SS_LABEL[L.v.state] || L.v.state) + (L.notes && L.notes.length ? ": " + L.notes.join(" · ") : "");
  const detail = mine ? "" : "<br>" + inner.replace(/ It isn't tried again by itself; Pack and Share still work by hand\./, " Press Retry to send it again.");
  return '<div class="small cmauto ' + cls + '" data-cm-auto data-ss="' + esc(L.v.state) + '"><b data-ss-label>Evani.commons: ' + esc(label) + "</b>" + btn + detail + "</div>";
};
const commonsWire0 = commonsWire;
commonsWire = function (body, k) {
  commonsWire0(body, k);
  const box = body && body.querySelector('[data-commons="' + k.id + '"]'); if (!box) return;
  box.querySelectorAll("[data-ss-retry]").forEach(b => { b.onclick = () => ssRetry(b.getAttribute("data-ss-retry")); });
};

/* ---------- retries ---------- */
// After a send's step: a fresh failure is read once (ssKind) and, when it passes by itself, tried again.
function ssOnFailed(e) {
  if (!e || e.state !== "failed" || (e.ssAt && e.ssAt === e.endAt)) return false;
  e.ssAt = e.endAt || Date.now();
  const k = ssKind(e.why); e.ss = { kind: k.kind };
  // v1.5.58: Evani.App's own answer { waiting, retry_after_ms, wait } (autosend.js keeps it as e.waitAns), and the server's own gap read
  // from an older Evani.App's words: sent again by itself. "engine": hours apart, SS_ENGINE_WAITS.length tries; any other wait: after
  // the time Evani.App gave, SS_WAIT_MAX times in a row at most; after that the failure is read from its words as before.
  const wa = e.waitAns || null; delete e.waitAns;
  if ((wa && wa.wait === "engine") || (!wa && k.kind === "server-wait")) {
    e.ss = { kind: "server-wait" }; e.ssWaits = (e.ssWaits || 0) + 1;
    if (e.ssWaits <= SS_ENGINE_WAITS.length) e.retry = { n: e.ssWaits, at: Date.now() + (wa && wa.ms ? Math.max(wa.ms, SS_ENGINE_MIN) : SS_ENGINE_WAITS[e.ssWaits - 1]), gap: true, engine: true };
    else delete e.retry;
    return true;
  }
  if (wa) {
    e.ssWaits = (e.ssWaits || 0) + 1;
    if (e.ssWaits <= SS_WAIT_MAX) { e.ss = { kind: "wait", wait: wa.wait }; e.retry = { n: e.ssWaits, at: Date.now() + Math.max(wa.ms || 60000, 3000), gap: true }; return true; }
  }
  if (k.kind === "gap") {
    e.ssGaps = (e.ssGaps || 0) + 1;
    if (e.ssGaps <= SS_GAP_MAX) { e.retry = { n: e.ssTries || 0, at: Date.now() + k.ms, gap: true }; return true; }
    e.ss = { kind: "final" }; delete e.retry; return true;
  }
  if (k.kind !== "transient") { delete e.retry; return true; }
  const n = (e.ssTries || 0) + 1;
  if (n > SS_RETRY_WAITS.length) { e.ss = { kind: "final" }; delete e.retry; e.why = ssWhyText(e.why) + " (tried " + SS_RETRY_WAITS.length + " more times)"; if (typeof srReport === "function") srReport(e); return true; } // v1.5.58: a server that can't be reached files an error report (autogo.js)
  e.ssTries = n; e.retry = { n, at: Date.now() + SS_RETRY_WAITS[n - 1] };
  return true;
}
// Evani.App's newer answer { waiting, retry_after_ms }: a wait, never a failure (a "sent" with the server's refused-for-now record).
function ssRetryDue(e, now) { return !!(e && e.state === "failed" && e.retry && e.retry.at && (now || Date.now()) >= e.retry.at); }
function ssGoAgain(e, by) {
  const t = Date.now();
  e.prev = [].concat(e.prev || [], [{ state: e.state, why: clip(String(e.why || ""), 200), at: e.endAt || e.at || null }]).slice(-6);
  const pk = e.folder || (e.pkg && e.pkg.folder);
  // v1.5.58: its submission was withdrawn (sendhold.js): this try is a new send, never matched to that submission again
  if (typeof shGone === "function" && shGone(e) && e.submission) e.again = { withdrawn: clip(String(e.submission), 60), at: t, ids: shAgainIds(e, e.submission) };
  ["endAt", "retry", "ss", "ssAt", "shareAt", "packAt", "packer", "wait", "waitAt", "retryAt", "repacks", "serverState", "serverReason", "serverAgain", "serverAt", "serverGone", "submission"].forEach(f => { delete e[f]; });
  if (pk && by !== "repack") { e.state = "packed"; e.folder = pk; e.why = "packed: sending it again (" + by + ", " + utcHM(t) + ")"; }
  else { e.state = "queued"; delete e.pkg; delete e.folder; delete e.hash; e.why = "queued: packed and sent again (" + by + ", " + utcHM(t) + ")"; }
}
async function ssRetry(key) {
  await cmLoad();
  const e = CM.sent[key]; if (!e) return;
  const v = ssStateOf(e); if (!v || !v.retry) return;
  e.ssTries = 0; e.ssGaps = 0;
  ssGoAgain(e, "your Retry");
  e.ownerGo = Date.now(); // v1.5.123: his click packs and sends it even when this package was turned down before (autosend.js sendSameRefused)
  await cmSave(); S.cols.forEach(paint);
  autoScan();
}
const autoAdvance0 = autoAdvance;
autoAdvance = async function (key, gen) {
  const e = CM.sent[key];
  if (ssRetryDue(e)) { if (typeof stale === "function" && stale(gen)) return; ssGoAgain(e, e.retry.gap ? "Evani.App's wait is over" : "automatic try " + e.retry.n + " of " + SS_RETRY_WAITS.length); }
  // Evani.App's whole answer to the share (autosend.js keeps only its id and state): its reason, "again" and "waiting" are the server's word.
  const before = e ? e.state + "|" + (e.endAt || "") : ""; // only a failure made by this step is read (older records stay exactly as they are)
  const C = EV() && EV().commons, orig = C && C.autoShare; let got = null, wrapped = false;
  if (typeof orig === "function" && !orig.__ss) { try { const w = function () { return Promise.resolve(orig.apply(C, arguments)).then(r => { got = r || null; return r; }); }; w.__ss = true; C.autoShare = w; wrapped = C.autoShare === w; } catch (x) { wrapped = false; } }
  try { await autoAdvance0(key, gen); } finally { if (wrapped) { try { C.autoShare = orig; } catch (x) { /* a frozen bridge: nothing was replaced */ } } }
  const f = CM.sent[key];
  if (got) SS.next = Math.min(SS.next || Infinity, Date.now() + 1500); // handed over: the server's own record is read at once
  if (f && f.state === "sent") {
    if (got && f.serverGone) delete f.serverGone; // a fresh hand-over: the withdrawn submission was the earlier send's
    const s = got && got.submission && typeof got.submission === "object" ? got.submission : null;
    if (s) {
      if (s.id) f.submission = clip(String(s.id), 60);
      if (s.state) f.serverState = clip(String(s.state), 30);
      if (s.reason) f.serverReason = clip(String(s.reason), 300);
      if (s.again === true || got.waiting === true || ssEngineGap(s)) f.serverAgain = true;
      if (got.waiting === true) f.why = "Evani.App: " + clip(ssWhyText(got.why || s.reason || "the server can't take it yet"), 240) + (f.submission ? " (submission " + f.submission + ")" : "");
      if (got.already === true) f.why = "already on the server as " + (f.submission || "?") + "; its state is shown";
    }
    if (f.submission && !f.serverState) f.serverState = "queued";
  }
  if (f && f.state === "failed" && f.state + "|" + (f.endAt || "") !== before) {
    // v1.5.54: Evani.App's whole answer, not autosend.js's 160-character cut of each problem
    const probs = got && Array.isArray(got.problems) ? got.problems : [];
    if (probs.length && /^Evani\.App found problems: /.test(String(f.why || ""))) f.why = "Evani.App found problems: " + probs.slice(0, 4).map(x => clip(typeof x === "string" ? x : (x && (x.message || x.reason)) || JSON.stringify(x), 1200)).join("; ");
    ssOnFailed(f);
    if (typeof sendNoteRefused === "function") sendNoteRefused(f); // v1.5.123: a refusal is kept with its package (autosend.js)
  }
  if (f && f.state === "failed") delete f.ownerGo; // the owner's Retry covers one try only
};

/* ---------- the server's record: read, folded into each send ---------- */
async function ssHostRead() { try { const C = EV() && EV().commons; if (C && typeof C.status === "function") { const st = await C.status(); if (st) SS_HOST = { server: String(st.server || ""), approvals_url: String(st.approvals_url || "") }; } } catch (e) { /* older host */ } }
async function ssSubsRead() {
  const C = EV() && EV().commons; if (!C || typeof C.submissions !== "function") return null;
  const call = a => Promise.race([cmCall(() => (a ? C.submissions(a) : C.submissions())), new Promise((_, j) => setTimeout(() => j(new Error("no answer in 30 s")), 30000))]);
  let r;
  try { r = await call({ limit: 100 }); } catch (e) { if (!(e && e.code === -32602)) throw e; r = await call(null); }
  return Array.isArray(r) ? r : (r && Array.isArray(r.submissions) ? r.submissions : []);
}
const ssView = s => ({ id: clip(String(s.id || ""), 60), state: clip(String(s.state || s.status || ""), 30), reason: clip(String(s.reason || ""), 300), server_score: typeof s.server_score === "number" ? s.server_score : null, published_score: typeof s.published_score === "number" ? s.published_score : null, version_id: clip(String(s.version_id || ""), 40), at: ssT(s.updated_at) || Date.now(), ...(ssT(s.created_at) ? { created: ssT(s.created_at) } : {}), ...(ssEngineGap(s) ? { again: true } : {}), ...(s.content_hash ? { content_hash: clip(String(s.content_hash), 80) } : {}), ...(typeof s.round === "number" ? { round: s.round } : {}), ...(typeof shGoneSub === "function" && shGoneSub(s) ? { withdrawn: true } : {}) });
// Which server submission is this send's: its id, its package's hash, its round, else the first one made after it was handed over (and
// before the item's next send was). `used`: submissions already taken by another send of this fold.
function ssMatch(e, list, used, before) {
  const h = ssHex(e.hash || (e.pkg && e.pkg.hash));
  // v1.5.54: the server's version id is the package hash's first 12 characters (the package folder ends with it too): a submission with
  // another such id is another package's (a later share of the item), never this send's
  const h12 = h ? h.slice(0, 12) : ((/-([0-9a-f]{12})$/.exec(String(e.folder || (e.pkg && e.pkg.folder) || "")) || [])[1] || "");
  const not = (e.again && e.again.ids) || []; // v1.5.58: the withdrawn submissions this send replaces
  const mine = list.filter(s => s && String(s.asset) + "@" + String(s.style) === e.item && !not.includes(String(s.id)) && !(used && used.has(String(s.id)) && String(s.id) !== String(e.submission || "")) && !(h12 && /^[0-9a-f]{12}$/.test(String(s.version_id || "")) && String(s.version_id) !== h12 && String(s.id) !== String(e.submission || "")));
  if (!mine.length) return null;
  if (e.submission) { const s = mine.find(x => String(x.id) === String(e.submission)); if (s) return s; }
  if (h) { const s = mine.filter(x => x.content_hash && ssHex(x.content_hash) === h).sort((a, b) => ssT(b.created_at) - ssT(a.created_at))[0]; if (s) return s; }
  if (h12) { const s = mine.filter(x => String(x.version_id || "") === h12).sort((a, b) => ssT(b.created_at) - ssT(a.created_at))[0]; if (s) return s; }
  const r = mine.filter(x => typeof x.round === "number" && x.round === e.round && !x.content_hash).sort((a, b) => ssT(b.created_at) - ssT(a.created_at))[0]; if (r) return r;
  const from = (e.shareAt || e.ssAt || e.endAt || e.at || 0) - 60000, to = before || Infinity;
  if (!e.shareAt && e.state !== "sent" && !(e.tries > 0)) return null; // never handed to Evani.App: no submission can be its
  return mine.filter(x => { const c = ssT(x.created_at) || ssT(x.updated_at); return c >= from && c <= to; }).sort((a, b) => ssT(a.created_at) - ssT(b.created_at))[0] || null;
}
// Fold the server's list into the records (pure on its inputs; returns whether anything changed). Exposed for the tests.
function ssFold(list, now) {
  const t = now || Date.now(); let changed = false;
  const newest = {};
  list.forEach(s => { if (!s || !s.asset || !s.style) return; const key = s.asset + "@" + s.style; if (!newest[key] || ssT(s.updated_at) > ssT(newest[key].updated_at)) newest[key] = s; });
  Object.keys(newest).forEach(key => { const v = ssView(newest[key]), w = CM.subs[key]; if (!w || (w.at || 0) < v.at || w.state !== v.state || (w.id && w.id !== v.id && (w.at || 0) <= v.at)) { CM.subs[key] = Object.assign({}, w || {}, v); changed = true; } });
  const when = e => e.shareAt || e.sentAt || e.endAt || e.at || 0;
  const all = ssSends().map(x => x.e).sort((a, b) => when(a) - when(b)), used = new Set(all.map(e => String(e.submission || "")).filter(Boolean));
  for (const e of all) {
    if (!(e.state === "sent" || e.state === "failed" || e.state === "sharing")) continue;
    if (t - (e.sentAt || e.endAt || e.at || 0) > SS_FOLLOW_DAYS * 86400000 && e.serverState && /^(accepted|refused|held)$/.test(e.serverState)) continue;
    const next = all.find(x => x !== e && x.item === e.item && when(x) > when(e) && (x.shareAt || x.tries > 0));
    const s = ssMatch(e, list, used, next ? when(next) - 60000 : 0); if (!s) continue;
    used.add(String(s.id));
    const st = String(s.state || s.status || ""), reason = clip(String(s.reason || ""), 300), gone = typeof shGoneSub === "function" && shGoneSub(s), again = !gone && ssEngineGap(s);
    if (!!e.serverGone !== gone) { if (gone) e.serverGone = true; else delete e.serverGone; changed = true; } // v1.5.58: the owner withdrew it (sendhold.js): not received
    if (e.submission !== String(s.id) || e.serverState !== st || (e.serverReason || "") !== reason || !!e.serverAgain !== again) {
      e.submission = clip(String(s.id || ""), 60); e.serverState = clip(st, 30); e.serverReason = reason; e.serverAt = ssT(s.updated_at) || t;
      if (again) e.serverAgain = true; else delete e.serverAgain;
      if (typeof sendNoteRefused === "function") sendNoteRefused(e); // v1.5.123: the server's own refusal is kept with its package
      changed = true;
    }
    if (e.state === "failed" && st && st !== "error" && !gone && !(st === "refused" && !again)) {
      // the server has it after all (re-checked by itself, or an answer this copy never got): it is sent, and its state is the server's
      e.prev = [].concat(e.prev || [], [{ state: "failed", why: clip(String(e.why || ""), 200), at: e.endAt || null }]).slice(-6);
      e.state = "sent"; e.sentAt = ssT(s.created_at) || t; e.why = "received by the server as " + e.submission + " (" + st + "); the server's state is shown"; delete e.retry; delete e.ss; delete e.endAt;
      changed = true;
    }
  }
  return changed;
}
const ssUnsettled = () => ssSends().some(({ e }) => !ssLaterOf(e) && ((e.state === "failed" && (e.retry || (e.ss || ssKind(e.why)).kind === "server-wait")) || (e.state === "sent" && !/^(accepted|held|refused|error|withdrawn)$/.test(String(e.serverState || "")) && !e.serverGone && Date.now() - (e.sentAt || e.at || 0) < SS_FOLLOW_DAYS * 86400000) || (e.state === "sent" && ssEngineGap({ state: e.serverState, reason: e.serverReason, again: e.serverAgain }))));
async function ssRefresh(why) {
  if (SS.busy || !commonsOn()) return false;
  SS.busy = true; SS.n++;
  try {
    await cmLoad();
    let list;
    try { list = await ssSubsRead(); } catch (e) { SS.err = "Evani.app's list of your sends couldn't be read (" + clip((e && e.message) || e, 120) + "); the tab asks again in " + Math.round(SS_REFRESH_BUSY / 60000) + " min"; SS.at = Date.now(); return false; }
    SS.err = ""; SS.at = Date.now();
    if (!list) return false;
    // an older failure is read from its words each time (ssStateOf), never written over: a record changes only when the server says so
    const changed = ssFold(list);
    if (changed) { await cmSave(); S.cols.forEach(paint); if (typeof paintAutoSet === "function") paintAutoSet(); }
    return changed;
  } finally { SS.busy = false; SS.next = Date.now() + (ssUnsettled() ? SS_REFRESH_BUSY : SS_REFRESH_IDLE); }
}
async function ssTick() {
  if (!VIEW) return;
  try {
    if (ssSends().some(({ e }) => ssRetryDue(e))) autoScan();
    if (Date.now() >= SS.next) await ssRefresh("clock");
  } catch (e) { /* the next tick tries again */ }
}

/* ---------- every send, for the orchestrator (read "commons_status") and the gear's panel ---------- */
function ssRead() {
  const now = Date.now();
  const sends = ssSends().map(({ key, e }) => { const v = ssStateOf(e, now) || {}, sup = ssLaterOf(e); return { key, item: e.item, column: e.col, on_board: !!(colById(e.col) && itemKeyOf(colById(e.col)) === e.item), round: e.round, score: e.score, state: v.state || e.state, words: (ssLineText(e, now) || {}).text || "", reason: v.why || "", next_step: v.step || null, retry: !!v.retry, later_share: sup ? { state: sup.state, round: sup.round, submission: sup.submission || null } : null, next_try: v.next ? new Date(v.next).toISOString() : null, submission: e.submission || null, server_state: e.serverState || null, at: new Date(e.sentAt || e.endAt || e.at || now).toISOString() }; }).sort((a, b) => (a.at < b.at ? 1 : -1));
  const by = {}; sends.forEach(s => { by[s.state] = (by[s.state] || 0) + 1; });
  const cols = S.cols.filter(k => sendKind(k)).map(k => { const e = ssSendOf(k), sup = ssLaterOf(e), L = e && !sup ? ssLineText(e, now) : null; return { column: k.id, item: itemKeyOf(k), state: sup ? sup.state : L ? L.v.state : "none", words: sup ? "a later share" + (sup.submission ? " (" + sup.submission + ")" : "") + " reached the server after round " + e.round + "'s failed automatic send" : L ? L.text : "" }; });
  return { server: (SS_HOST && SS_HOST.server) || null, approvals_url: ssApprovalsUrl() || null, last_server_read: SS.at ? new Date(SS.at).toISOString() : null, server_read_error: SS.err || null, counts: by, columns: cols, sends: sends.slice(0, 80) };
}
function ssListHtml() {
  const R = ssRead(), rows = R.sends.slice(0, 40);
  let h = '<div class="small sslist" data-ss-list><b>Evani.commons sends</b> · ' + (R.server ? "server " + esc(R.server) : "server address not given by this Evani.App") + (R.last_server_read ? " · read " + esc(R.last_server_read.slice(11, 16)) + " UTC" : "") + (R.server_read_error ? '<br><span class="warn">' + esc(R.server_read_error) + "</span>" : "");
  if (!rows.length) return h + "<br>No sends yet.</div>";
  h += rows.map(s => "<br>" + esc(s.item) + " round " + s.round + (s.on_board ? "" : " (column #" + s.column + " not on the board)") + ": " + esc(s.words)).join("");
  return h + "</div>";
}
const autoSetHtml0 = autoSetHtml;
autoSetHtml = function () { const h = autoSetHtml0(); return /<\/div>$/.test(h) ? h.replace(/<\/div>$/, ssListHtml() + "</div>") : h + ssListHtml(); }; // inside .cmauto-set: paintAutoSet replaces it whole

/* ---------- boot ---------- */
(function ssRegister() {
  const E = window.evani; if (!E || typeof E.handleRead !== "function") return;
  // v1.5.91: the hidden copy that answers this read never ran autoBoot, so it never asked Evani.App whether sending is ready (sendhold.js):
  // "ready" was false and "this Evani.App doesn't report the server's state" whatever Evani.App said. The read asks it first.
  E.handleRead("commons_status", async () => { await syncState(); await cmLoad(); if (typeof shRead === "function") await shRead(true); if (!SS_HOST) await ssHostRead(); return plain(ssRead()); });
})();
const autoBoot0 = autoBoot;
autoBoot = function () {
  const r = autoBoot0.apply(this, arguments);
  ssHostRead();
  if (VIEW) {
    SS.next = Date.now() + 5000;
    setInterval(ssTick, SS_TICK);
    const E = window.evani;
    if (E && E.on) E.on("commons", ev => { if (ev && ev.type === "submission") SS.next = Math.min(SS.next, Date.now() + 1500); });
  }
  return r;
};
