"use strict";
/* Evani.commons (v1.5.12): send better official rounds to Evani.app automatically. Loaded after commons.js; the same scope.
   docs/EVANI_COMMONS.md section 5 ("Auto-send") and docs/ASSET_STUDIO_GUIDE.md ("Trusted reviewers").

   The owner's rule (Chris, 2026-11-07): when an official-catalogue asset's round gets an independent score from a TRUSTED reviewer model
   that is higher than the best version actually on Evani.app for that asset and look (nothing published counts as lower), the tab sends it:
   the existing Pack round flow (a packer helper, cargo xtask commons export, commons_packaged), then Evani.App's share without a click
   (evani.commons.autoShare: no Share card; it still goes into the owner's approval queue on the website). There is no other upload path.
   v1.5.88: the server no longer scores anything: only a CERTIFIED round is sent (trusted-models.js, certify.js, trustsend.js), and every
   send waits for the owner's approval on the website.
   - Only TRUSTED_REVIEWERS count. Any other model, an unknown one or the author's own score never sends; the box says why.
   - Each round is sent at most once: CM.sent, keyed by asset@look/c<column>r<round>, whatever the outcome. A failed send shows its error and
     is never tried again by itself (Pack and Share still work by hand). Equal or lower scores are not sent, and the box says why.
   - On for everyone, always (v1.5.108; the owner, 2026-11-21: "if you beat the website, yours automatically gets submitted, and it's
     not about asking. This is one of the things that people sign up to when they install Evani.app."). There is no switch: the gear's
     checkbox, the "Ask before sending" switch and S.settings.autoSend are gone (an old saved autoSend: false is ignored).
   - Catch-up (commons_catchup, once): the best trusted round per asset and look on the board and in saved board backups, sent the same way.
   v1.5.16 (the 7 catch-up sends that vanished, Rivers stuck at "packing"):
   - A send never needs its board column: queueSend always keeps the round's own record (snap: asset, look, column, round, score, reviewer,
     review time, picture), and the packer and the share work from it. Its package is kept on the send itself (e.pkg).
   - The record is durable (commons.js cmLoad/cmSave): a refused read never empties it, a save merges and never drops a send.
   - Every waiting state says why; packing has a time limit (PACK_LIMIT) and a finished packer that posted nothing fails the send with
     the reason, so nothing sits at "packing" for ever.
   - Only a strictly higher trusted score sends again: a later round of the same asset and look with an equal or lower score than one
     already on its way or sent is not sent.
   - commons_catchup { reset_after_fix: true } re-runs the catch-up after a fix: dry run unless dry_run is false; it re-queues only rounds
     the server never received (no repeats of anything the tab sent or the server lists).
   v1.5.17 (nothing had reached the server: every send FAILED):
   - "3 of this tab's helpers are already working" is a wait, never a failure: the send stays queued and its packer starts when a helper
     place frees (backoff BUSY_BACKOFF; at most PACKERS_AT_ONCE packers at once). Its box says "waiting for a free helper place".
   - Only package files are shared: the tab looks at the package folder before it shares and when it is posted, and refuses build output
     (target/, ...) with a plain reason; one fresh pack is tried (the exporter replaces a dirty folder), then it stays failed.
   - A packer that names its package in its last words without posting it (Rivers round 8) has it taken through the same checks.
   - Sends are keyed by asset, look, round and score (sendKeyOf), never by column number: the migration renumbered the columns.
   v1.5.21 (the re-run's list was wrong: failed rounds read "already sent", stale "queued"/"on its way" sends never went again):
   - commons_catchup { reset_after_fix: true } sends again every round the server doesn't have: FAILED records, and in-flight records
     (queued, packing, packed, sharing, later) left for STALE_AFTER with no live packer and nothing on the server (staleInFlight); a fresh
     one or one with a live packer stays "on its way". A stale older round of the same asset is superseded by the one re-queued.
   - serverHas: only a submission or version the server accepted or still holds counts as received; refused, rejected or failed ones
     don't (SERVER_NO), and a sent record whose own submission was refused is sent again. A version matches by package hash, or by
     score and reviewer only when it names the same round. */

/* ---------- the trusted models: the one list is trusted-models.js (v1.5.88; certify.js reads it) ---------- */
// TRUSTED_REVIEWERS: the list as { family, name, min: [major, minor] } for older callers; the same entries as trusted-models.js.
const TRUSTED_REVIEWERS = Object.freeze(TM_LIST().map(t => Object.freeze({ family: t.family, name: t.name, provider: t.provider, min: tmVer(t.min) })));
const TRUSTED_WORDS = tmWords(TM_LIST());
const cmpVer = tmCmp;
// A reviewer model on the list (certify.js tmTrustOf, worded for the reviewer): { ok, family, version, name, provider, why }.
function trustOf(model) {
  const t = tmTrustOf(model);
  return t.ok ? t : Object.assign({}, t, { why: /^no model/.test(t.why) ? "no reviewer model recorded" : "reviewer " + t.why });
}
// v1.5.36: a round's overall number for ranking: its categories total out of 100, or a classic (legacy) round's stars x 20.
const sendPts = r => (r && r.cat && r.cat.total != null && isFinite(+r.cat.total) ? +r.cat.total : r && r.score != null ? r.score * 20 : -1);
/* v1.5.113 (Evani.Dev column 85 "Sun and moon discs · Voxel", tree run x8pcwp3, 2026-11-22: 3.5 of 3.5 by Claude Opus 5.5, not counted):
   the model a round's reviewer ran on, for every trust gate. It was r.reviewer.model, the words the reviewer typed in submit_review
   (reviewer_model): Evani.App takes a name without a version there ("opus-xhigh", "Opus": it can't contradict its record), and
   tmTrustOf can't count a name without its version, so an Opus 5.5 review read "its version is unknown" and nothing counted it (tree run,
   best score, auto-send, Share), although the tab's own record of the helper (r.reviewerRec: Evani.App's exact id, or the helper type it
   started) said claude-opus-5-5. Now: that record first (trustsend.js trReviewerOf, the same one certOf certifies with); a round with
   none falls back to the typed words, a helper type's name read through Evani.App's helper list (amFromSpec: "opus-xhigh" -> "Opus 5.5
   xhigh"). Nothing recorded at all: "" (untrusted, never trusted). Sending still needs certOf's own record. */
function reviewerModelOf(r) {
  if (!r) return "";
  try { const V = typeof trReviewerOf === "function" ? trReviewerOf(r) : null; if (V && V.model) return String(V.model); } catch (e) { /* the typed words below */ }
  const typed = r.reviewer && typeof r.reviewer.model === "string" ? r.reviewer.model.trim() : "";
  if (!typed) return "";
  let m = "";
  try { m = typeof amFromSpec === "function" ? amFromSpec(typed, typeof amWorkers === "function" ? amWorkers() : [], typeof WORKER_LABEL === "object" ? WORKER_LABEL : {}) : ""; } catch (e) { m = ""; }
  return m || typed;
}
const reviewerTrust = r => trustOf(reviewerModelOf(r));
const trustedRound = r => !!(r && r.score != null && r.reviewer && r.reviewer.model && !r.self && reviewerTrust(r).ok);
// The column's best TRUSTED independent round (the latest of equal bests), and why there is none.
function trustedBest(k) {
  let best = null, untrusted = null, self = false, own = null;
  (k.rounds || []).forEach(r => {
    if (!r || r.score == null) return;
    if (r.strat) return; // v1.5.27: a plateau-trial round is never auto-sent (plateau.js); Chris decides after the test
    if (r.cat && !r.cat.became && !(typeof srGoalMet === "function" && srGoalMet(k, r))) return; // v1.5.29: a categories round counts only once the closer check made it the best version; its score is its stars (total / 20, nearest half). v1.5.58: or once it reaches the column's goal (the send rule, sendrule.js)
    if (!(r.reviewer && r.reviewer.model) || r.self) { self = true; return; }
    if (!reviewerTrust(r).ok) { untrusted = r; return; }
    if (typeof certOf === "function") { const c = certOf(k, r); if (!c.certified && !c.refOnly) { own = own || { r, c }; return; } } // v1.5.88: only a CERTIFIED round (trusted author and reviewer, the item's reference) is ever a candidate (trustsend.js); one scored against another picture than the lock goes on to be re-scored against it (lockref.js), never uploaded as it is
    if (!best || sendPts(r) > sendPts(best) || (sendPts(r) === sendPts(best) && (r.n || 0) >= (best.n || 0))) best = r; // equal bests: the latest round; v1.5.36: ranked by the total /100 (a classic round: its stars x 20)
  });
  const why = best ? "" : own ? "not sent: own version (not certified): " + own.c.why : untrusted ? "not sent: " + reviewerTrust(untrusted).why : self ? "not sent: only the author's own score, never an independent one" : "no independently scored round yet";
  return { best, why };
}

/* ---------- the record ---------- */
// v1.5.108: sending a qualifying round is always on (no switch, no ask); kept as a function for the callers that still ask it.
const sendOn = () => true;
/* v1.5.17: a send is keyed by asset, look, round and score: "<asset>@<look>/r<round>s<score>", never by board column. The migration to
   Evani.commons renumbered the old columns (8 -> 30, 10 -> 31, 11 -> 32, 12 -> 33, 13 -> 34, ...), so column keys no longer matched and
   the same round had two records (the old send under c13r2, the migration's "skip" under c34r2). The score is part of the key because two
   columns of one asset (an old one and a new one) each have a round 1: the same round number with another score is another round.
   cmRekey folds every older key into this one (commons.js runs it on each read and save), keeping one record per round with the others'
   tries in prev, so the no-repeat rule holds across renumbering. */
const sendKeyOf = (item, n, score) => String(item) + "/r" + n + "s" + Number(score).toFixed(1);
const sendKey = (k, r) => sendKeyOf(itemKeyOf(k), r.n, r.score);
const AS_PEND = { queued: 1, packing: 1, packed: 1, sharing: 1, later: 1 };
const LIMIT_RE = /\b429\b|too many|per day|daily|rate.?limit|limit (reached|hit)|try again (later|tomorrow)/i, LIMIT_WAIT = 24 * 3600 * 1000, LIMIT_TRIES = 3;
// v1.5.17: the asset's sends, whatever column number they were made under.
const sentFor = k => Object.keys(CM.sent || {}).map(x => CM.sent[x]).filter(e => e && e.item === itemKeyOf(k)).sort((a, b) => (b.at || 0) - (a.at || 0));
const SEND_RANK = { sent: 7, card: 6, sharing: 5, packed: 5, later: 5, "needs-click": 5, packing: 4, queued: 4, failed: 3, skip: 1 };
function cmRekey(c) {
  const T = c && c.sent; if (!T || typeof T !== "object") return 0;
  let n = 0;
  Object.keys(T).forEach(key => {
    const e = T[key];
    if (!e || typeof e !== "object" || !e.item || e.round == null || e.score == null || !isFinite(+e.score)) return;
    const nk = sendKeyOf(e.item, e.round, e.score); if (nk === key) return;
    n++; delete T[key];
    const w = T[nk];
    if (!w) { e.keys = [].concat(e.keys || [], [key]).filter((x, i, a) => a.indexOf(x) === i).slice(-6); T[nk] = e; return; } // the same object moves (a send in use stays the same)
    const ra = SEND_RANK[w.state] || 2, rb = SEND_RANK[e.state] || 2, win = w; // the object at the new key stays (a send in use keeps writing to it)
    let lose = e;
    if (rb > ra || (rb === ra && (e.at || 0) > (w.at || 0))) { lose = Object.assign({}, w); Object.keys(w).forEach(f => { delete w[f]; }); Object.assign(w, e); } // the older key's record is the further one: its contents win
    ["snap", "pkg", "folder", "hash", "bytes", "submission", "serverState"].forEach(f => { if (win[f] == null && lose[f] != null) win[f] = lose[f]; });
    const prev = [].concat(win.prev || [], lose.prev || []);
    if ((lose.state !== "skip" || lose.via !== "migration") && lose.at !== win.at) prev.push({ state: lose.state, why: clip(String(lose.why || ""), 200), at: lose.at || null });
    const seen = new Set(); win.prev = prev.filter(p => { const id = p.state + "|" + p.at; if (seen.has(id) || (p.state === win.state && p.at === win.at)) return false; seen.add(id); return true; }).slice(-6);
    if (!win.prev.length) delete win.prev;
    win.keys = [].concat(win.keys || [], lose.keys || [], [key]).filter((x, i, a) => x !== nk && a.indexOf(x) === i).slice(-6);
    T[nk] = win;
  });
  return n;
}
// A column snapshot for a round sent from a saved board (its column is no longer on the board): only what the packer's brief reads.
function colSnap(k, r) { return { id: k.id, t: k.t, c: k.c, n: k.n, style: k.style, agent: k.agent || "default", wt: k.wt || "", rounds: [roundSnap(r, k)] }; }
const SHA_RE = /^[0-9a-f]{7,40}$/;
function roundSnap(r, k) { const ra = reviewAgentOf(r, k); return { n: r.n, ...(ra ? { reviewerId: ra } : {}), ...(SHA_RE.test(String(r.commit || "")) ? { commit: String(r.commit) } : {}), score: r.score, reviewer: { model: String(r.reviewer.model).slice(0, 60), account: String(r.reviewer.account || "").slice(0, 60) }, reviewedAt: r.reviewedAt || null, capture: String(r.capture || "").slice(0, 300), worker: String(r.worker || "").slice(0, 60), summary: clip(r.summary || "", 600), fromFeed: !!r.fromFeed, ...(r.cat && r.cat.total != null && r.cat.scores ? { cat: catSnap(r.cat) } : {}) }; }
// v1.5.36: a categories round's scores, reasons and total travel with the send (the packer writes them into commons.json score.categories).
function catSnap(c) { const notes = {}; Object.keys(c.notes || {}).forEach(id => { notes[id] = clip(String(c.notes[id] || ""), 240); }); return { scores: Object.assign({}, c.scores), notes, total: c.total, became: !!c.became }; }
// v1.5.16: the send's own saved record first (frozen when it was queued); the board's column only for records older than 1.5.16.
const entryCol = e => (e.snap ? e.snap : null) || (() => { const k = colById(e.col); return k && itemKeyOf(k) === e.item ? k : null; })();
const entryRound = (k, e) => k && (k.rounds || []).find(r => r && r.n === e.round) || null;
const PACK_LIMIT = 45 * 60000, PACKER_CHECK = 2 * 60000, PACK_CHECKED = {};
/* v1.5.17: Evani.App refuses a start while the tab's helpers fill their places ("3 of this tab's helpers are already working (its limit
   at a time). Start this one when one has finished."): on 2026-11-07 that failed 7 catch-up sends at once. Now such a refusal keeps the
   send queued and it tries again after BUSY_BACKOFF (no limit on waits: it is never marked failed for it). At most PACKERS_AT_ONCE packers
   work at once (the rest wait their turn without asking Evani.App), so a catch-up never fills every helper place itself. */
const PACKERS_AT_ONCE = 2, BUSY_BACKOFF = [30000, 60000, 2 * 60000, 3 * 60000, 5 * 60000];
/* v1.5.24 (7 catch-up sends sat at "queued: waiting to start its packer" for an hour while the columns held all 3 helper places):
   - A packer takes the next free helper place ahead of new column rounds. While a send waits for its packer, the column loop keeps one
     place for it (packerHold, read by authorSlotFree in as2.js): a new author round doesn't start into a place a reviewer or author just
     freed; reviews still go first (they finish a round that is already running), and no running helper is ever stopped or interrupted.
   - Packers count as working helpers on both sides (Evani.App counts them too): the column loop never starts into a packer's place, and a
     packer starts only when the tab's own count has a place (no start call that Evani.App would refuse as busy). When Evani.App's run allows
     more helpers at once than the owner's "At once" (the columns' limit), packers may use that extra place at once (packerLimit).
   - The scan runs on its own clock (AUTO_TICK) in the visible tab and Evani.App's background copy: a catch-up queued from an agent's action
     (the hidden copy) used to wait for an event the background copy never gets. A scan stuck on an answer that never came is let go after
     SCAN_STUCK; a let-go scan never starts a packer or a share afterwards (AS_GEN), so nothing starts twice. */
const packingNow = self => Math.min(PACKERS_AT_ONCE * 4, Object.keys(CM.sent || {}).filter(x => x !== self && CM.sent[x] && CM.sent[x].state === "packing").length);
const packerWaiting = () => Object.keys(CM.sent || {}).some(x => CM.sent[x] && CM.sent[x].state === "queued" && CM.sent[x].wait !== "run" && CM.sent[x].wait !== "server" && CM.sent[x].wait !== "test"); // v1.5.58: a send held by sendhold.js (paused, or waiting for the test send) keeps no helper place
// Helper places held for packers, for the column loop: those packing now, plus one for a send waiting to start its packer.
function packerHold() { try { const p = Math.min(packingNow(), PACKERS_AT_ONCE); return p + (p < PACKERS_AT_ONCE && packerWaiting() ? 1 : 0); } catch (e) { return 0; } }
const packerLimit = () => { const h = typeof hostPar === "function" ? hostPar() : 0, p = typeof PAR === "function" ? PAR() : 3; return Math.max(p, h || 0); };
// The tab's own count (column authors, reviewers, packers) has no place for a packer now: why, else "".
function tabPlaceBusy(self) {
  if (typeof workingNow !== "function") return "";
  const cols = workingNow(), revs = typeof reviewsWaiting === "function" ? reviewsWaiting() : 0, pk = packingNow(self), lim = packerLimit();
  if (cols + pk + revs < lim) return "";
  return "queued: waiting for a free helper place (" + (cols + pk) + " of " + lim + " helpers are working" + (revs ? "; " + revs + " review" + (revs > 1 ? "s" : "") + " of running rounds go first" : "") + "); its packer takes the next free place, ahead of new column rounds";
}
const within = (p, ms, v) => Promise.race([Promise.resolve(p).catch(() => v), new Promise(r => setTimeout(() => r(v), ms))]);
const AUTO_TICK = 30000, SCAN_STUCK = 3 * 60000;
/* v1.5.24: "card" is the owner's own Share: Share to Evani.app opened Evani.App's Share card, and only his click on that card uploads. The tab
   can't see the click; it hears of it from the server (a submission event or the submissions list). A card with nothing on the server after
   CARD_WAIT was not used (closed, or never clicked): it no longer holds the round's place, and auto-send sends the round itself. */
const CARD_WAIT = 30 * 60000;
const cardFresh = e => !!e && e.state === "card" && Date.now() - (e.cardAt || e.at || 0) < CARD_WAIT;
const BUSY_RE = /already working|limit at a time|at a time\)|still working|wasn.t woken|no free (place|slot|helper)|helpers? (is|are) busy|too many (helpers|agents|workers)|usage is unavailable|usage limit|out of usage|try again (in a|later)/i;
function startBusy(err) {
  if (!err) return false;
  const c = err.code, d = err.data || {}, why = String(d.reason || "");
  if (d.retryable === true) return true; // Evani.App b4b07f85: every busy answer says it can be tried again
  if (c === RPC_BUSY || c === -32005) return true; // Evani.App busy, or its call limit
  if (/^(parallel|busy|helper-busy|agents-busy|slots|usage)$/i.test(why)) return true;
  return BUSY_RE.test(String(err.message || err));
}
function placesBusy(self) {
  const n = Object.keys(CM.sent || {}).filter(x => x !== self && CM.sent[x] && CM.sent[x].state === "packing").length;
  return n >= PACKERS_AT_ONCE ? "queued: waiting for a free helper place (" + n + " packers are working, at most " + PACKERS_AT_ONCE + " at once); it starts when one finishes" : "";
}
const utcHM = t => new Date(t || Date.now()).toISOString().slice(11, 16) + " UTC";
// A send that took the round's place (on its way or sent): a later round needs a strictly higher score. A failed one never reached the server.
const TAKEN = { queued: 1, packing: 1, packed: 1, sharing: 1, later: 1, "needs-click": 1, card: 1, sent: 1 };
function takenFor(item, exceptKey) { return Object.keys(CM.sent || {}).filter(x => x !== exceptKey && CM.sent[x] && CM.sent[x].item === item && TAKEN[CM.sent[x].state] && (CM.sent[x].state !== "card" || cardFresh(CM.sent[x]))).map(x => CM.sent[x]).sort((a, b) => (b.score || 0) - (a.score || 0))[0] || null; }

/* ---------- the decision (one rule, live and catch-up) ---------- */
// Returns { state: "off" | "skip" | "send" | "done", why, key?, round?, score?, model? }. Reads the site through the Check Evani.app path.
// opts.rerun (the catch-up's re-run after a fix): a record that never reached the server doesn't count as done, and doesn't block.
async function autoDecide(k, opts) {
  const O = opts || {};
  if (k && k.t === "Mine") return { state: "skip", why: "not sent: My items stay on this computer and are never shared" }; // v1.5.13
  if (!k || !sendKind(k)) return { state: "skip", why: k && k.t === "Mechanic" ? "not sent yet: a mechanic is code with no reference picture, and the engine's packer can't pack it yet" : "not sent: only models, scenes, behaviours, materials and mixes go to Evani.app" }; // v1.5.107 (sendkind.js)
  const T = trustedBest(k);
  if (!T.best) return { state: "skip", why: T.why };
  const r = T.best, key = sendKey(k, r), base = { key, round: r.n, score: r.score, model: r.reviewer.model }, item = itemKeyOf(k);
  if (CM.sent[key] && (!O.rerun || (CM.sent[key].state === "sent" && !(O.reopen && O.reopen.has(key))))) return Object.assign({ state: "done", why: "" }, base);
  const tk = O.rerun ? null : takenFor(item, key); // v1.5.16: only a strictly higher score sends again
  if (tk && !(r.score > (tk.score || 0))) return Object.assign({ state: "skip", why: "not sent: round " + tk.round + " of " + item + " (" + Number(tk.score).toFixed(1) + ") is already " + (tk.state === "sent" ? "sent" : "on its way") + "; only a higher score sends again" }, base);
  if (!validAsset(k.t, k.c, k.n)) return Object.assign({ state: "skip", why: "not sent: " + k.n + " isn't in the official catalogue (user and community assets are never sent)" }, base);
  if (!commonsOn()) return Object.assign({ state: "skip", why: "not sent: sending needs Evani.App's built-in Evani.commons tab" }, base);
  let P = CM.pub[item];
  if (!P || Date.now() - (P.at || 0) > PUB_EVERY || (!P.full && !P.err) || (P.err && Date.now() - (P.at || 0) > 60000)) { await within(cmFetch(k, true, true), 45000); P = CM.pub[item]; } // v1.5.24: an answer that never comes doesn't hold the scan // an answer that was an error is asked again after a minute
  if (!P) return Object.assign({ state: "skip", why: "not sent: Evani.app couldn't be checked" }, base);
  if (P.err) return Object.assign({ state: "skip", why: typeof cmDown === "function" && cmDown(P.err) ? "not sent yet: Evani.app isn't answering right now (" + clip(P.err, 80) + "); the next check tries again" : "not sent: Evani.app answered \"" + P.err + "\"" }, base); // v1.5.39: a busy server said plainly ("not in Evani.commons" is no longer an error: P.missing, area "")
  if (!cmSendArea(P)) return Object.assign({ state: "skip", why: cmAreaWords(item, P) }, base); // v1.5.118: Official, Community, or a first version (commons.js cmSendArea)
  const pub = P.published, g = cmGate(r.score, true, pub ? (pub.server_score == null ? 0 : pub.server_score) : null, P.floor);
  if (!g.likely) return Object.assign({ state: "skip", why: "not sent: " + g.reason }, base);
  return Object.assign({ state: "send", why: g.reason.replace(/^likely to pass: /, ""), published: pub ? pub.server_score : null }, base);
}
// v1.5.16: every send keeps the round's own record (snap), board column or not; a re-queue keeps the earlier tries in prev.
function queueSend(k, r, d, via) {
  const was = CM.sent[d.key], prev = was ? [].concat(was.prev || [], was.state === "skip" && was.via === "migration" ? [] : [{ state: was.state, why: clip(String(was.why || ""), 200), at: was.at || null }]).slice(-4) : undefined;
  const snap = colSnap(k, r);
  // v1.5.17: a round re-queued after the columns were renumbered keeps the column it was made in (its branch and its packer's post name
  // that number) and what its first record knew (commit, picture, author); a commit given with this send still wins.
  const os = was && was.snap, or = os && (os.rounds || [])[0];
  if (or && or.n === r.n && Number(or.score) === Number(r.score) && was.item === itemKeyOf(k)) {
    snap.id = os.id; snap.agent = os.agent || snap.agent; snap.wt = os.wt || snap.wt;
    const nr = snap.rounds[0]; ["commit", "capture", "worker", "reviewedAt"].forEach(f => { if (!nr[f] && or[f]) nr[f] = or[f]; });
  }
  const refused = sendRefusedOf(was); // v1.5.123: the packages this round already had turned down travel with every new record of it
  CM.sent[d.key] = { state: "queued", why: "queued: waiting to start its packer", item: itemKeyOf(k), col: snap.id, round: r.n, score: r.score, model: r.reviewer.model, account: r.reviewer.account || "", published: d.published == null ? null : d.published, via, at: Date.now(), snap, ...(was && was.keys ? { keys: was.keys } : {}), ...(prev && prev.length ? { prev } : {}), ...(refused.length ? { refused } : {}) };
}
/* v1.5.123 (Evani.Dev, 2026-11-22: Pebbles · Photoreal #71 round 3, the same package rocks-pebbles@photoreal-f7a6c393608a made by its
   packer four times, 08:03, 08:44, 15:01 and 19:32; Evani.App's own record shows no upload of it). The 5 Whys: every brief was a new
   record's first try (no "try 2"), started just after the tab opened. Why? The backlog pass (autogo.js srBacklog, once per "server
   ready" moment, and a busy answer at start-up makes a new moment) re-queued the round. Why? Its send had failed with "Evani.App found
   problems: ..." (Evani.App turned it down before uploading), and the backlog re-queues every failure its short list of final words
   (SR_FINAL_RE) doesn't name; queueSend then made a fresh record, so the refusal was kept only as a clipped line in prev.
   Now a refusal is kept with the package it was about: e.refused [{ hash, sig, why, at }] (the package's content hash and the packer
   brief's fingerprint), carried by queueSend to every later record of the same round, and:
   - the backlog never re-queues a turned-down send (autogo.js srFinalFail): it is listed as needing a fix, with its reason;
   - any other route that queues it again (a re-run after a fix, a card not used) never starts a packer with the very brief whose package
     was turned down, and never sends a package whose hash was turned down: the send fails at once with the earlier reason;
   - the owner's own Retry (sendstate.js ssRetry) still packs and sends it (his click). */
const sendSig = s => { let h = 5381; s = String(s || ""); for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(16) + ":" + s.length; };
const SEND_REFUSED_RE = /^(Evani\.App found problems|preflight \(not sent\)|packing failed)/i, SS_GAP_WORDS = /no engine pack for engine commit|can.t take it yet/i;
// The refusal a send ended with that the same package can't pass by trying again: its words, else "".
function sendRefusal(e) {
  if (!e) return "";
  if ((e.state === "sent" || e.state === "failed") && /^refused$/i.test(String(e.serverState || "")) && !e.serverAgain && !SS_GAP_WORDS.test(String(e.serverReason || ""))) return "the server refused it: " + String(e.serverReason || "no reason given");
  if (e.state !== "failed" || !SEND_REFUSED_RE.test(String(e.why || "")) || (e.retry && e.retry.at)) return "";
  if (e.ss && e.ss.kind && e.ss.kind !== "final") return "";
  if (!e.ss && typeof ssKind === "function" && ssKind(e.why).kind !== "final") return "";
  return String(e.why || "");
}
// Every package of this round that was turned down (an older record's refusal, read from its words, included).
function sendRefusedOf(e) {
  if (!e) return [];
  const out = Array.isArray(e.refused) ? e.refused.filter(x => x && typeof x === "object").slice(-4) : [];
  const why = sendRefusal(e), h = String(e.hash || (e.pkg && e.pkg.hash) || "");
  if (why && !out.some(x => x.why === clip(why, 600) && (x.hash || "") === h)) out.push({ hash: h, sig: String(e.packSig || ""), why: clip(why, 600), at: e.endAt || e.serverAt || Date.now() });
  return out.slice(-4);
}
// Keep a fresh refusal on its record (sendstate.js calls it once a failure is read, cmPackaged for a preflight refusal, ssFold for the server's).
function sendNoteRefused(e, hash) {
  if (!e) return false;
  if (hash && !e.hash && !(e.pkg && e.pkg.hash)) e.hash = String(hash);
  const before = JSON.stringify(e.refused || []);
  const R = sendRefusedOf(e); if (R.length) e.refused = R;
  return JSON.stringify(e.refused || []) !== before;
}
// The earlier refusal this package (by hash) or this brief (by fingerprint) already met, else null. The owner's Retry is never stopped.
function sendSameRefused(e, o) {
  if (!e || e.ownerGo || !Array.isArray(e.refused)) return null;
  // a brief counts only when it made a package that was turned down (an export that refused makes no package: a fixed exporter may pass)
  return e.refused.find(x => x && x.hash && ((o.hash && x.hash === o.hash) || (o.sig && x.sig && x.sig === o.sig))) || null;
}
function sendStopSame(e, x, what) {
  e.state = "failed"; e.endAt = Date.now();
  e.why = "not " + what + " again: round " + e.round + "'s " + (what === "packed" ? "brief" : "package") + " is the one that was turned down before (" + clip(String(x.why || "").replace(/[.\s]+$/, ""), 400) + "); the same round only makes the same package, so it isn't packed or sent again by itself. Retry sends it again";
  e.ss = { kind: "final" }; e.ssAt = e.endAt; // read once, here: never an automatic try (sendstate.js)
}

/* ---------- the view's scan: decide each column, then move each queued send on one step ---------- */
let AS_RUN = null, AS_AGAIN = false, AS_AT = 0, AS_GEN = 0, AS_LETGO = 0;
function autoScan() {
  if (typeof allHeld === "function" && allHeld()) return; // v1.5.125: Hold all: no auto-send, no packer for one
  if (!VIEW) return Promise.resolve();
  if (AS_RUN && Date.now() - AS_AT > SCAN_STUCK) { AS_RUN = null; AS_LETGO++; } // v1.5.24: stuck on an answer that never came: let go (it never starts anything afterwards)
  if (AS_RUN) { AS_AGAIN = true; return AS_RUN; }
  const gen = ++AS_GEN; AS_AT = Date.now();
  const run = (async () => { try { let n = 0; do { AS_AGAIN = false; AS_AT = Date.now(); await autoScanOnce(gen); } while (AS_AGAIN && AS_GEN === gen && ++n < 4); } catch (e) { /* shown per column */ } finally { if (AS_RUN === run) AS_RUN = null; } })();
  AS_RUN = run;
  return run;
}
// v1.5.24: a send is due a scan (the clock scans every AUTO_TICK while one is; otherwise every 4th tick)
const sendsDue = () => Object.keys(CM.sent || {}).some(x => { const e = CM.sent[x]; return e && (AS_PEND[e.state] || e.state === "needs-click" || e.state === "card"); });
async function autoScanOnce(gen) {
  await syncState(); await cmLoad(); // the newest board (a review the hidden copy just posted) and record
  const before = JSON.stringify([CM.auto, CM.sent, CM.pkgs, CM.pub]);
  for (const k of S.cols) {
    if (!sendKind(k)) continue;
    const d = await autoDecide(k);
    if (d.state === "send") { const r = (k.rounds || []).find(x => x.n === d.round); if (r) queueSend(k, r, d, "live"); }
    const w = CM.auto[k.id], keep = { state: d.state === "send" ? "done" : d.state, why: d.why || "", key: d.key || "" };
    if (!w || w.state !== keep.state || w.why !== keep.why || w.key !== keep.key) CM.auto[k.id] = Object.assign({ at: Date.now() }, keep);
  }
  for (const key of Object.keys(CM.sent)) { if (gen != null && gen !== AS_GEN) return; await autoAdvance(key, gen); }
  if (gen != null && gen !== AS_GEN) return; // let go: a newer scan saves
  if (JSON.stringify([CM.auto, CM.sent, CM.pkgs, CM.pub]) !== before) { await cmSave(); S.cols.forEach(paint); paintAutoSet(); }
}
async function runOpen() { try { const a = await within(EV().abilities(), 20000, null); return !!(a && a.run && a.run.open); } catch (e) { return false; } }
const stale = gen => gen != null && gen !== AS_GEN; // v1.5.24: a let-go scan starts nothing
async function autoAdvance(key, gen) {
  const e = CM.sent[key]; if (!e) return;
  if (e.state === "card") return cardCheck(key, e, gen); // v1.5.24
  if (!AS_PEND[e.state] && e.state !== "needs-click") return;
  const k = entryCol(e), r = entryRound(k, e);
  if (!k || !r) { e.state = "failed"; e.why = "the round's own record is missing (a send queued before 1.5.16 whose column was removed): re-run the catch-up with reset_after_fix to queue it again from the saved rounds"; e.endAt = Date.now(); return; }
  const live = colById(k.id), onBoard = !!(live && itemKeyOf(live) === e.item); // the board column's box mirrors the send only for that same asset
  if (e.state === "queued") {
    if (e.retryAt && Date.now() < e.retryAt) return; // v1.5.17: waiting for a free helper place (its next try is in e.why)
    // v1.5.58: no run is open: the tab opens one itself where Evani.App offers that without a click (autogo.js srOpenRun); else the send goes with the next open run. Never a prompt.
    if (!(await runOpen()) && !(typeof srOpenRun === "function" && (await srOpenRun()))) { const w = typeof srRunWaitWhy === "function" ? srRunWaitWhy() : "queued: waiting for an open run (Go, or an agent's resume) to start its packer"; if (e.wait !== "run" || e.why !== w) { e.wait = "run"; e.why = w; } if (!e.waitAt) e.waitAt = Date.now(); return; }
    const busy = placesBusy(key) || tabPlaceBusy(key); // v1.5.24: the tab's own count of working helpers too (columns, reviewers, packers)
    if (busy) { if (e.wait !== "helper" || e.why !== busy) { e.wait = "helper"; e.why = busy; } if (!e.waitAt) e.waitAt = Date.now(); return; }
    if (stale(gen)) return;
    // v1.5.123: the very brief whose package was turned down is never sent to a packer again by itself (it makes the same package)
    let brief = null; try { brief = packBrief(k, r, await packViews(k, r)); } catch (x) { brief = null; } // a brief that can't be made fails below, as before
    const sig = brief == null ? "" : sendSig(brief), same = sendSameRefused(e, { sig });
    if (same) { sendStopSame(e, same, "packed"); if (onBoard) CM.pkgs[k.id] = { round: r.n, state: "failed", why: e.why, at: Date.now() }; await cmSave(); return; }
    e.packSig = sig;
    delete e.wait; delete e.waitAt; delete e.retryAt; e.state = "packing"; e.packAt = Date.now(); delete e.pkg; delete e.packer; e.packTries = (e.packTries || 0) + 1; e.why = "packing: starting its packer " + utcHM(e.packAt);
    if (onBoard) CM.pkgs[k.id] = { round: r.n, score: r.score, state: "packing", auto: true, at: Date.now() };
    await cmSave(); // recorded before the start: a reload never starts a second packer for it
    try {
      // v1.5.17: each try has its own title: Evani.App gives a start with a title it has seen to that same helper, which (Rivers round 8)
      // answered "the same brief I already finished" and posted nothing.
      const st = await cmStart("pack", k, "Evani.commons: pack #" + k.id + " " + k.n + " · " + styleName(k.style) + " round " + r.n + " (auto-send" + (e.packTries > 1 ? ", try " + e.packTries : "") + ")", brief != null ? brief : packBrief(k, r, await packViews(k, r)));
      e.packer = String((st && st.agentId) || ""); e.why = "packing: its packer " + (e.packer ? "(" + e.packer + ") " : "") + "started " + utcHM(e.packAt) + "; waiting for it to post the package (time limit " + Math.round(PACK_LIMIT / 60000) + " min)";
    } catch (err) {
      if (onBoard && CM.pkgs[k.id] && CM.pkgs[k.id].auto && CM.pkgs[k.id].round === r.n) delete CM.pkgs[k.id];
      if (startBusy(err)) { // v1.5.17: no free helper place is a wait, never a failure: it goes again later, with backoff
        e.state = "queued"; delete e.packAt; e.packTries = Math.max(0, (e.packTries || 1) - 1); e.busyTries = (e.busyTries || 0) + 1; e.wait = "helper";
        const hint = err && err.data && +err.data.retryAfterMs > 0 ? Math.min(+err.data.retryAfterMs, 10 * 60000) : 0; // Evani.App's own hint, when it gives one
        e.retryAt = Date.now() + Math.max(hint, BUSY_BACKOFF[Math.min(e.busyTries - 1, BUSY_BACKOFF.length - 1)]);
        e.why = "queued: waiting for a free helper place (" + clip(String((err && err.message) || "Evani.App's helpers are busy").replace(/[.\s]+$/, ""), 140) + "); it tries again " + utcHM(e.retryAt) + " (wait " + e.busyTries + ")";
        return;
      }
      if (err && err.code === RPC_CLICK) { // v1.5.58: Evani.App wants a run first: a wait, never "press Pack" (the send goes with the next open run)
        e.state = "queued"; delete e.packAt; e.packTries = Math.max(0, (e.packTries || 1) - 1); e.wait = "run"; e.retryAt = Date.now() + 5 * 60000;
        e.why = "queued: Evani.App starts its packer only inside a run; it goes by itself with the next open run (Go, or an agent's resume)";
        return;
      }
      e.state = "failed"; e.endAt = Date.now(); e.why = "its packer couldn't start: " + whyFailed(err); if (onBoard) CM.pkgs[k.id] = { round: r.n, state: "failed", why: e.why, at: Date.now() };
    }
    return;
  }
  if (e.state === "packing") {
    const P = e.pkg || (onBoard && CM.pkgs[k.id] && CM.pkgs[k.id].round === r.n ? CM.pkgs[k.id] : null);
    if (P && P.state === "ready") { e.state = "packed"; e.folder = P.folder; e.hash = P.hash; e.bytes = P.bytes; e.why = "packed: sending it"; }
    else if (P && P.state === "failed") { e.state = "failed"; e.endAt = Date.now(); e.why = "packing failed: " + (P.why || (P.problems || []).join("; ") || "?"); }
    else if (Date.now() - (e.packAt || e.at || 0) > PACK_LIMIT) { e.state = "failed"; e.endAt = Date.now(); e.why = "packing timed out: its packer" + (e.packer ? " (" + e.packer + ")" : "") + " started " + utcHM(e.packAt) + " and posted no package or problem in " + Math.round(PACK_LIMIT / 60000) + " min"; }
    else if (e.packer && EV().agents && typeof EV().agents.status === "function" && Date.now() - (PACK_CHECKED[key] || 0) > PACKER_CHECK) {
      PACK_CHECKED[key] = Date.now(); // in memory only: a check never changes the record (so it never hides another copy's package in a merge)
      try {
        const a = await EV().agents.status(e.packer), s = String((a && a.state) || "");
        if (/^(stopped|failed|error|ended|done|idle|finished)$/.test(s) && Date.now() - (e.packAt || 0) > 60000) {
          let se = null; try { const st = await cmGet(); se = st && st.sent && st.sent[key]; } catch (err) { se = null; }
          if (se && se.pkg && se.at === e.at) e.pkg = se.pkg; // it posted in another copy just now
          else if (a && a.result && a.result.text && (await cmPkgFromText(e, a.result.text)) && e.pkg) { /* v1.5.17: it named its package without posting it: taken */ }
          else if (se || !CM_LOAD_ERR) { e.state = "failed"; e.endAt = Date.now(); e.why = "its packer (" + e.packer + ") is " + s + " and posted no package" + (a && a.result && a.result.text ? ": " + clip(String(a.result.text), 160) : ""); }
        }
      } catch (err) { /* the next check tries again; the time limit still holds */ }
    }
    if (e.state !== "packed") return;
  }
  if (e.state === "later") { if (Date.now() < (e.nextAt || 0)) return; e.state = "packed"; }
  if (e.state === "packed" || e.state === "needs-click") {
    const C = EV() && EV().commons;
    if (!C || typeof C.autoShare !== "function") { if (e.state !== "needs-click") { e.state = "needs-click"; e.why = "this Evani.App can't send without your click yet: press Share to Evani.app to send round " + r.n; } return; }
    if (typeof shHold === "function" && shHold(key, e)) return; // v1.5.58 (sendhold.js): paused until the server is ready; it goes by itself afterwards (v1.5.108: no test send first)
    const junk = await pkgJunk(e.folder || (e.pkg && e.pkg.folder) || ""); // v1.5.17: only package files are ever shared
    if (junk.length) {
      if ((e.repacks || 0) < 1) { e.repacks = (e.repacks || 0) + 1; e.state = "queued"; delete e.pkg; delete e.folder; delete e.hash; delete e.packer; e.why = "queued: not shared, " + junkWhy(junk) + "; it is packed again, clean"; }
      else { e.state = "failed"; e.endAt = Date.now(); e.why = "not shared: " + junkWhy(junk) + " (it was packed again and still had it)"; }
      return;
    }
    if (stale(gen)) return;
    // v1.5.123: a package (by its content hash) that was turned down for this round is never sent again by itself
    const sameP = sendSameRefused(e, { hash: String(e.hash || (e.pkg && e.pkg.hash) || "") });
    if (sameP) { sendStopSame(e, sameP, "sent"); return; }
    delete e.ownerGo; // the owner's Retry has been used: this is its send
    e.state = "sharing"; e.shareAt = Date.now(); e.tries = (e.tries || 0) + 1; e.why = "sending: handed to Evani.App " + utcHM(e.shareAt) + " (try " + e.tries + ")";
    await cmSave(); // recorded before the call: a reload never sends it twice
    try {
      const ra = reviewAgentOf(r) || (onBoard ? reviewAgentOf((live.rounds || []).find(x => x && x.n === r.n), live) : ""); // v1.5.49: the reviewer helper that scored this round, for Evani.App's signed review record (it reads the model itself)
      const args = { folder: e.folder, asset: libKey(k), style: canonStyle(k.style), column: k.id, round: r.n, score: r.score, reviewer_model: e.model, reviewer_account: e.account, ...(ra ? { review_agent: ra } : {}) };
      const extra = typeof srShareExtra === "function" ? srShareExtra(e) : {}; // v1.5.58: the goal, the round's total /100 and which half of the send rule (an Evani.App that refuses them as unknown is asked without)
      let out;
      try { out = await C.autoShare(Object.assign({}, args, extra)); } catch (err) { if (!(err && err.code === -32602 && Object.keys(extra).length)) throw err; out = await C.autoShare(args); }
      const probs = out && Array.isArray(out.problems) && !(out.waiting === true && out.submission) ? out.problems : []; // v1.5.58: a waiting answer that has a submission is followed on the server (sendstate.js), whatever older words came with it
      const ptxt = probs.slice(0, 4).map(x => clip(typeof x === "string" ? x : (x && (x.message || x.reason)) || JSON.stringify(x), 160)).join("; ");
      // v1.5.58: Evani.App's { waiting: true, retry_after_ms, why, wait } is read first (a waiting answer without a submission also carries
      // the older "problems" words for older tabs): a wait, sent again by itself after that time (sendstate.js ssOnFailed), never a failure.
      if (out && out.waiting === true && !out.submission) { e.state = "failed"; e.endAt = Date.now(); e.why = "Evani.App: " + clip(String(out.why || ptxt || "the server can't take it yet").replace(/[.\s]+$/, ""), 1200); e.waitAns = { wait: clip(String(out.wait || ""), 20), ms: +out.retry_after_ms > 0 ? Math.min(+out.retry_after_ms, 7 * 86400000) : 0 }; }
      else if (probs.length && LIMIT_RE.test(ptxt) && e.tries < LIMIT_TRIES) { e.state = "later"; e.nextAt = Date.now() + LIMIT_WAIT; e.why = "Evani.app's daily limit: \"" + ptxt + "\"; it is tried once more " + new Date(e.nextAt).toISOString().slice(0, 16).replace("T", " ") + " (try " + (e.tries + 1) + " of " + LIMIT_TRIES + ")"; }
      else if (probs.length) { e.state = "failed"; e.endAt = Date.now(); e.why = "Evani.App found problems: " + ptxt; }
      else if (out && (out.submitted === true || out.ok === true || out.submission || out.id)) { e.state = "sent"; e.sentAt = Date.now(); e.submission = clip(String((out.submission && (out.submission.id || out.submission)) || out.id || ""), 60); e.serverState = clip(String((out.submission && out.submission.state) || ""), 30); e.why = "received by the server" + (e.submission ? " as " + e.submission : "") + (e.serverState ? " (" + e.serverState + ")" : "") + "; held for the owner's approval"; if (onBoard && CM.pkgs[k.id]) CM.pkgs[k.id].state = "sent"; }
      else { e.state = "failed"; e.endAt = Date.now(); e.why = "Evani.App gave no answer it could read"; }
    } catch (err) { e.state = "failed"; e.endAt = Date.now(); e.why = err && err.code === RPC_CLICK ? "Evani.App asked for a click on an automatic send, which it shouldn't; Retry sends it again" : whyFailed(err); }
    return;
  }
  if (e.state === "sharing" && Date.now() - (e.shareAt || 0) > 10 * 60000) { e.state = "failed"; e.endAt = Date.now(); e.why = "the send was cut off (the tab closed while sending)"; } // v1.5.58: sendstate.js tries a cut-off send again by itself, so no "press Share"
}

/* v1.5.24: a round the owner shared with the Share card ("card"). Only his click on the card uploads, and the tab hears of it from the
   server. Received: it is "sent". Within CARD_WAIT: it waits, saying so. After it with nothing on the server (the server's own list is read
   first): the card wasn't used, so auto-send sends the round itself, from the package the card showed when it is still there. */
function cardSent(e, s, how) {
  e.state = "sent"; e.sentAt = Date.parse(s.updated_at || 0) || s.at || Date.now(); e.submission = clip(String(s.id || ""), 60); e.serverState = clip(String(s.state || s.status || ""), 30);
  e.why = "received by the server" + (e.submission ? " as " + e.submission : "") + (e.serverState ? " (" + e.serverState + ")" : "") + " " + how + "; held for the owner's approval";
  const P = CM.pkgs && CM.pkgs[e.col]; if (P && P.state === "card" && P.round === e.round) P.state = "sent";
}
async function cardCheck(key, e, gen) {
  const at = e.cardAt || e.at || 0, S0 = CM.subs && CM.subs[e.item];
  if (S0 && !SERVER_NO.test(String(S0.state || "")) && (S0.at || 0) >= at - 60000) { cardSent(e, S0, "after your click on the Share card"); return; }
  if (Date.now() - at < CARD_WAIT) { const w = "the Share card is open (shown " + utcHM(at) + "): only your click on it uploads; nothing has reached the server yet"; if (e.why !== w) e.why = w; return; }
  const C = EV() && EV().commons;
  if (!C || typeof C.autoShare !== "function") { const w = "the Share card shown " + utcHM(at) + " wasn't used: nothing reached the server. Press Pack, then Share to Evani.app, to send it"; if (e.why !== w) e.why = w; return; }
  let subs = null; // the server's own list first: a click whose event this copy missed
  try { const r = typeof C.submissions === "function" ? await within(cmCall(() => C.submissions()), 30000, null) : []; subs = Array.isArray(r) ? r : (r && Array.isArray(r.submissions) ? r.submissions : null); } catch (err) { subs = null; }
  if (subs === null) return; // couldn't check: the next scan tries again
  const [asset, style] = String(e.item).split("@");
  const P0 = CM.pkgs && CM.pkgs[e.col], hashes = [e.hash, e.pkg && e.pkg.hash, P0 && P0.round === e.round && P0.hash].filter(Boolean).map(String);
  const s = subs.find(x => { if (!x || String(x.asset) !== asset || String(x.style) !== style || SERVER_NO.test(String(x.state || x.status || ""))) return false; const t = Date.parse(x.updated_at || x.created_at || ""); return (x.content_hash && hashes.includes(String(x.content_hash))) || (isFinite(t) && t >= at - 60000); }); // its package, or one dated after the card
  if (s) { cardSent(e, s, "after your click on the Share card"); return; }
  if (stale(gen)) return;
  const P = CM.pkgs && CM.pkgs[e.col], pk = P && P.state === "card" && P.round === e.round && P.folder ? P : null;
  e.prev = [].concat(e.prev || [], [{ state: "card", why: "the Share card shown " + utcHM(at) + " wasn't used: nothing reached the server", at: e.at || null }]).slice(-4);
  ["pkg", "packer", "retryAt", "wait", "waitAt", "packAt", "shareAt", "cardAt", "endAt", "repacks"].forEach(f => { delete e[f]; });
  e.at = Date.now(); e.via = e.via || "card";
  if (pk) { e.state = "packed"; e.folder = pk.folder; e.hash = pk.hash; e.bytes = pk.bytes; e.why = "packed: the Share card shown " + utcHM(at) + " wasn't used (nothing reached the server in " + Math.round(CARD_WAIT / 60000) + " min), so auto-send sends this package itself"; }
  else { e.state = "queued"; delete e.folder; delete e.hash; e.why = "queued: the Share card shown " + utcHM(at) + " wasn't used (nothing reached the server in " + Math.round(CARD_WAIT / 60000) + " min), so auto-send packs and sends round " + e.round + " itself"; }
}

/* ---------- the box: what auto-send did for this column ---------- */
function autoLine(k) {
  const d = CM.auto[k.id], e = sentFor(k)[0];
  let cls = "", t = "";
  if (e) {
    const what = "round " + e.round + " (" + EvaniScore100.stars(Number(e.score)) + ", reviewed by " + esc(e.model) + ")";
    if (e.state === "sent") { cls = "ok"; t = "✓ Sent " + what + " to Evani.app automatically. It goes into the server's render, score and approval queue; each version is approved by hand before it goes live."; }
    else if (e.state === "failed") { cls = "warn"; t = "! Auto-send of " + what + " failed: " + esc(String(e.why || "?").replace(/[.\s]+$/, "")) + ". It isn't tried again by itself; Pack and Share still work by hand."; }
    else if (e.state === "later") { cls = "warn"; t = "Not sent yet: " + esc(e.why || "") + "."; }
    else if (e.state === "needs-click" || e.state === "card") { cls = "warn"; t = "Not sent yet: " + esc(String(e.why || "").replace(/[.\s]+$/, "")) + "."; }
    else { cls = "act"; t = "▶ Sending " + what + " automatically: " + esc(String(e.why || (e.state === "queued" ? "starting its packer" : e.state === "packing" ? "packing" : "sending")).replace(/[.\s]+$/, "")) + "…"; } // v1.5.16: every waiting state says why
  }
  if (d && d.state !== "done" && (!e || d.key !== sendKeyOf(e.item, e.round, e.score))) t = (t ? t + "<br>" : "") + "Auto-send: " + esc(d.why);
  else if (!e && !d) t = "Auto-send: on";
  return '<div class="small cmauto ' + cls + '" data-cm-auto>' + t + "</div>";
}
// Under Versions on Evani.app: the round the tab sent, until the site lists it.
function autoVersionRow(k) {
  const e = sentFor(k).find(x => x.state === "sent"); if (!e) return "";
  return '<div class="cmver" data-cm-sent><span>' + stars(e.score || 0) + ' <span class="pill">sent</span><br><span class="small">Round ' + e.round + " · sent automatically <span class=\"nw\">" + esc(new Date(e.sentAt || e.at).toISOString().slice(0, 10)) + "</span> · maker's review by " + esc(e.model) + " · waiting for the server's check and approval</span></span></div>";
}

/* ---------- the setting (the gear) ---------- */
function autoSetHtml() {
  const c = CM.catchup;
  return '<div class="cmset cmauto-set"><b>Evani.commons</b>' +
    '<div class="small">When a trusted reviewer (' + esc(TRUSTED_WORDS) + ') scores a round of an official asset at or above the goal of its column, or above the version on Evani.app (nothing published counts as lower), the tab packs it, checks it and sends it, with nothing to press. Each version waits for Evani.app approval on the website before it goes live. Each round is sent once.</div>' +
    (c ? '<div class="small" data-catchup>Catch-up <span class="nw">' + esc(new Date(c.at).toISOString().slice(0, 16).replace("T", " ")) + "</span>: " + c.items.filter(x => x.decision === "send").length + " to send, " + c.items.filter(x => x.decision !== "send").length + " skipped.</div>" : "") + "</div>";
}
function paintAutoSet() { const p = $("#setPanel"); if (!p || p.hidden) return; const old = p.querySelector(".cmauto-set"); if (old) { old.outerHTML = autoSetHtml(); autoSetWire(p); } }
function autoSetWire(p) { /* v1.5.108: nothing to wire here (no send switch); later files add their own controls */ }

/* ---------- the one-time catch-up (an agent's action; the view does the sending) ---------- */
// Boards saved by this tab: a plain state ({ cols }), a storage dump ({ state, ... }), with split parts (state.p.<ver>.<i>) put back together.
function boardsIn(obj) {
  const out = [];
  if (!obj || typeof obj !== "object") return out;
  if (Array.isArray(obj.cols)) out.push(obj);
  if (obj.state && typeof obj.state === "object" && Array.isArray(obj.state.cols)) out.push(obj.state);
  const vers = {};
  Object.keys(obj).forEach(key => { const m = /^state\.p\.([a-z0-9]+)\.(\d+)$/.exec(key); if (m) (vers[m[1]] = vers[m[1]] || [])[+m[2]] = obj[key]; });
  Object.keys(vers).forEach(v => { try { const st = JSON.parse(vers[v].map(x => typeof x === "string" ? x : JSON.stringify(x)).join("")); if (st && Array.isArray(st.cols)) out.push(st); } catch (e) { /* a part missing: skipped */ } });
  return out;
}
// Every scored round there is: the board's columns, the saved boards' columns, and review-feed entries no column holds any more.
function catchupRounds(boards) {
  const cols = new Map(), seen = new Set();
  const addCol = k => { if (!k || typeof k.id !== "number" || !k.t || !k.n) return; const have = cols.get(k.id); if (!have) { cols.set(k.id, { id: k.id, t: k.t, c: k.c, n: k.n, style: k.style, agent: k.agent || "default", wt: k.wt || "", rounds: [] }); } const C = cols.get(k.id); if (C.n !== k.n || C.style !== k.style) return; (k.rounds || []).forEach(r => { if (!r || r.score == null) return; const i = C.rounds.findIndex(x => x.n === r.n); const better = i < 0 || (!C.rounds[i].reviewedAt && r.reviewedAt); if (i < 0) C.rounds.push(r); else if (better) C.rounds[i] = r; }); };
  S.cols.forEach(addCol);
  boards.forEach(b => (b.cols || []).forEach(addCol));
  // feed entries: { col, asset, style, round, score, model, account, note }
  const feed = [].concat(S.feed || [], ...boards.map(b => b.feed || []));
  feed.forEach(f => {
    if (!f || f.score == null || typeof f.col !== "number" || !f.round || f.demo) return;
    const id = f.col + "/" + f.round + "/" + f.score + "/" + f.model; if (seen.has(id)) return; seen.add(id);
    let C = cols.get(f.col);
    if (!C) { const t = findItemByName(f.asset); if (!t) return; C = { id: f.col, t: t.t, c: t.c, n: f.asset, style: canonStyle(f.style || "photoreal"), agent: "default", wt: "", rounds: [] }; cols.set(f.col, C); }
    if (C.n !== f.asset) return;
    if (!C.rounds.some(r => r.n === f.round)) C.rounds.push({ n: f.round, score: f.score, reviewer: { model: f.model, account: f.account || "" }, summary: f.note || "", reviewedAt: null, fromFeed: true });
  });
  return [...cols.values()];
}
function findItemByName(n) { for (const c of PROC) { if ((c.items || []).includes(n)) return { t: "Procedure", c: c.id }; } return null; }
// v1.5.15: a real run needs an explicit dry_run of false ("false" or 0 too). Missing, true, "true", 1 or anything else only LISTS: it queues nothing, records nothing and never uses up the one-time run.
function catchupReal(a) { const v = a && a.dry_run; return v === false || v === 0 || (typeof v === "string" && /^(false|0|no)$/i.test(v.trim())); }
// v1.5.16: what shows the server already has a round: the tab's own "sent" record (Evani.App answered with a submission), or the server's
// own lists (your submissions, the item's versions) naming this round's package hash, its submission id, or its score and reviewer.
const IN_FLIGHT = { queued: 1, packing: 1, packed: 1, sharing: 1, later: 1 };
/* v1.5.21: a send "on its way" for longer than STALE_AFTER with no live packer and nothing on the server (the server checks come first) is
   stale: it was left behind by a closed view or a stopped packer (Rivers r11 "queued", Mountains r11 "on its way", nothing on the server).
   A re-run re-queues it. A packer that is still working keeps its send for up to LIVE_PACKER_MAX, after that it counts as stale too. */
const STALE_AFTER = 60 * 60000, LIVE_PACKER_MAX = 3 * 3600000;
const lastTouch = e => Math.max(e.at || 0, e.packAt || 0, e.shareAt || 0, e.state === "later" ? e.nextAt || 0 : 0);
async function staleInFlight(e) {
  if (!e || !IN_FLIGHT[e.state]) return "";
  const age = Date.now() - lastTouch(e);
  if (age < STALE_AFTER) return "";
  let live = false;
  if (e.state === "packing" && e.packer && EV() && EV().agents && typeof EV().agents.status === "function") {
    try { const a = await EV().agents.status(e.packer), s = String((a && a.state) || ""); live = !!s && !/^(stopped|failed|error|ended|done|idle|finished)$/.test(s); } catch (err) { live = false; }
  }
  if (live && age < LIVE_PACKER_MAX) return "";
  return "no change for " + Math.round(age / 60000) + " min, no live packer and nothing on the server";
}
const SERVER_NO = /^(refused|rejected|failed|error|withdrawn|declined|cancel+ed|expired|invalid|denied)$/i;
// A "sent" record whose own submission the server lists as refused or rejected did not reach the catalogue.
const rejectedSends = subs => new Set(Object.keys(CM.sent || {}).filter(x => { const e = CM.sent[x], id = e && e.state === "sent" && e.submission; return id && (subs || []).some(s => s && String(s.id) === String(id) && SERVER_NO.test(String(s.state || s.status || ""))); }));
function serverHas(key, item, d, subs, reopen) {
  const e = CM.sent[key], hashes = [e && e.hash, e && e.pkg && e.pkg.hash].filter(Boolean), subId = e && e.submission;
  if (e && e.state === "sent" && !(reopen && reopen.has(key))) return "the tab sent it" + (subId ? " (submission " + subId + ")" : "") + " and the server received it";
  const [asset, style] = item.split("@");
  // v1.5.21: only a submission or version the server accepted or still holds (queued, rendering, scored, approved, published ...) counts;
  // a refused, rejected, failed or withdrawn one never reached the catalogue, so it never blocks a re-send. A version matches by its
  // package hash, or by score and reviewer only when it names this very round (the same score and reviewer can be another round).
  const s = (subs || []).find(x => x && !SERVER_NO.test(String(x.state || x.status || "")) && ((subId && String(x.id) === subId) || (String(x.asset) === asset && String(x.style) === style && x.content_hash && hashes.includes(String(x.content_hash)))));
  if (s) return "the server lists it among your submissions (" + String(s.id || "?") + ", " + String(s.state || "?") + ")";
  const P = CM.pub[item], v = P && (P.versions || []).find(x => x && !SERVER_NO.test(String(x.status || "")) && ((x.content_hash && hashes.includes(x.content_hash)) || (x.round != null && x.round === d.round && x.client_score === d.score && x.reviewer_model && x.reviewer_model === d.model)));
  if (v) return "the server lists it as version " + v.version_id + (v.status ? " (" + v.status + ")" : "");
  return "";
}
// v1.5.21: an older round's stale send of the same asset and look would otherwise wake up and send beside the one just re-queued.
async function supersedeStale(item, keepKey, round) {
  for (const x of Object.keys(CM.sent)) {
    const o = CM.sent[x];
    if (x === keepKey || !o || o.item !== item || !IN_FLIGHT[o.state] || !(await staleInFlight(o))) continue;
    o.prev = [].concat(o.prev || [], [{ state: o.state, why: clip(String(o.why || ""), 200), at: o.at || null }]).slice(-4);
    o.state = "skip"; o.endAt = Date.now(); o.why = "superseded: round " + round + " was re-queued by the catch-up re-run (this send had stalled)";
  }
}
async function catchupAction(a) {
  // v1.5.58: backlog: true (autogo.js srBacklog, or an agent): the older finished rounds that meet the send rule and never reached the server.
  // Like the re-run, but a send the server refused or the owner rejected is never opened again, and a failure that needs a fix is only listed.
  const BACKLOG = !!(a && (a.backlog === true || a.backlog === "true"));
  const REAL = catchupReal(a), RERUN = BACKLOG || !!(a && (a.reset_after_fix === true || a.reset_after_fix === "true"));
  // v1.5.16: commits { "<asset>@<look>": "<sha>" }: the commit a round is packed from (the round merged onto an engine base the server can build)
  const COMMITS = {}; if (a && a.commits && typeof a.commits === "object") Object.keys(a.commits).slice(0, 40).forEach(x => { const v = String(a.commits[x] || "").trim().toLowerCase(); if (/^[a-z0-9-]+@[a-z0-9-]+$/.test(x) && SHA_RE.test(v)) COMMITS[x] = v; });
  // v1.5.35: only: ["<asset>@<look>", ...] queues just those items (the rest are listed as "not in this run"), so a re-run after a fix
  // never re-sends an item that must wait (Canyons and Shorelines over the triangle budget, a round the server already rendered).
  const ONLY = Array.isArray(a && a.only) ? new Set(a.only.slice(0, 40).map(x => String(x || "").trim()).filter(x => /^[a-z0-9-]+@[a-z0-9-]+$/.test(x))) : null;
  if (!VIEW && !CATALOG_LIVE) { await refreshAbilities(); await loadLiveCatalog(); }
  await syncState(); await cmLoad();
  if (!ABIL) await refreshAbilities();
  if (CM_LOAD_ERR && REAL) return { ok: false, problem: "Nothing was queued: " + CM_LOAD_ERR + ". Call it again in a minute." }; // never queue against a record it couldn't read
  if (CM.catchup && CM.catchup.done && REAL && !RERUN) return { ok: true, already: "The catch-up ran once (" + new Date(CM.catchup.at).toISOString() + "); nothing is sent twice. After a fix, re-run it with reset_after_fix: true (a dry run first): it queues only rounds the server never received.", items: CM.catchup.items };
  const files = Array.isArray(a && a.backups) ? a.backups.slice(0, 8) : [];
  const boards = [], notes = [];
  for (const f of files) {
    const p = String(f || "").replace(/\\/g, "/").replace(/^\.\//, "");
    if (!/^\.evani\/[A-Za-z0-9._\/-]+\.json$/.test(p) || p.includes("..")) { notes.push(p + ": only .json files under .evani/ in the project"); continue; }
    if (!filesOn()) { notes.push(p + ": this copy can't read project files"); continue; }
    try { const t = await EV().files.read(p, "text"); boardsIn(JSON.parse(t.text)).forEach(b => boards.push(b)); } catch (e) { notes.push(p + ": couldn't read it (" + clip((e && e.message) || e, 120) + ")"); }
  }
  if (typeof globalCatchupCols === "function") { const gc = await globalCatchupCols(notes); if (gc.length) boards.unshift({ cols: gc }); } // v1.5.12: Evani.App's global store first (this project's rounds)
  let subs = null;
  if (RERUN) { try { const C = EV().commons, r = C && typeof C.submissions === "function" ? await cmCall(() => C.submissions()) : null; subs = Array.isArray(r) ? r : (r && Array.isArray(r.submissions) ? r.submissions : []); } catch (e) { subs = null; notes.push("your submissions on the server couldn't be read (" + clip((e && e.message) || e, 120) + ")"); } }
  if (RERUN && subs === null && REAL) return { ok: false, problem: "Nothing was queued: the server's list of your submissions couldn't be read, so the tab can't be sure what it already has. Call it again in a minute.", notes };
  // v1.5.58: the backlog reads what the server says of each send into its record first (sendstate.js ssFold: withdrawn, held, refused),
  // so a withdrawn one is known as such when it is queued again
  if (BACKLOG && REAL && subs && typeof ssFold === "function") { try { ssFold(subs); } catch (e) { /* the list itself is still used below */ } }
  const cols = catchupRounds(boards), byItem = new Map();
  cols.forEach(k => { if (!sendKind(k)) return; const T = trustedBest(k); const it = itemKeyOf(k); const cur0 = byItem.get(it); const sc = T.best ? T.best.score : -1, csc = cur0 && cur0.T.best ? cur0.T.best.score : -1; if (!cur0 || sc > csc || (sc === csc && T.best && cur0.T.best && (T.best.reviewedAt || 0) > (cur0.T.best.reviewedAt || 0))) byItem.set(it, { k, T }); });
  // v1.5.58: the backlog opens again only what the owner WITHDREW from the server (sendhold.js); a refusal or his rejection stays closed
  const items = [], reopen = RERUN && !BACKLOG ? rejectedSends(subs) : BACKLOG && typeof shWithdrawnSends === "function" ? shWithdrawnSends(subs) : new Set(), rejSet = new Set([...reopen].map(x => (CM.sent[x] || {}).submission).filter(Boolean));
  for (const [it, { k }] of byItem) {
    if (RERUN && (!ONLY || ONLY.has(it)) && CM.pub[it]) delete CM.pub[it]; // v1.5.47: a re-run after a fix reads the item afresh, so a refusal saved before the fix can't decide it
    const d = await autoDecide(k, RERUN ? { rerun: true, reopen } : null);
    const row = { item: it, column: k.id, round: d.round == null ? null : d.round, score: d.score == null ? null : d.score, reviewer_model: d.model || "", decision: d.state === "send" ? "send" : d.state === "done" ? "already sent" : "skip", reason: d.state === "done" ? "this round was sent before (" + ((CM.sent[d.key] || {}).state || "?") + ")" : d.why, published: CM.pub[it] && CM.pub[it].published && typeof CM.pub[it].published.server_score === "number" ? CM.pub[it].published.server_score : null, ...(d.rule ? { rule: d.rule } : {}) };
    if (RERUN && d.key) {
      const was = CM.sent[d.key];
      if (was) row.previous = was.state + (was.why ? ": " + clip(String(was.why), 160) : "");
      const has = d.state === "send" || d.state === "done" ? serverHas(d.key, it, d, subs, reopen) : "";
      const got = Object.keys(CM.sent).map(x => CM.sent[x]).filter(x => x && x.item === it && x.state === "sent" && x !== was && !(x.submission && rejSet.has(x.submission))).sort((x, y) => (y.score || 0) - (x.score || 0))[0];
      const stale = !has && d.state === "send" && was && IN_FLIGHT[was.state] ? await staleInFlight(was) : "";
      if (has) { row.decision = "already received"; row.reason = has + ": not sent again"; }
      else if (BACKLOG && d.state === "send" && was && was.state === "failed" && was.retry && was.retry.at) { row.decision = "on its way"; row.reason = "it is tried again by itself at " + utcHM(was.retry.at) + ": " + clip(String(was.why || ""), 160); } // its own next try is set (sendstate.js): the backlog never takes it over
      else if (BACKLOG && d.state === "send" && typeof srFinalFail === "function" && srFinalFail(was)) { row.decision = "needs a fix"; row.reason = "not sent again by itself (the same round can't pass by trying again): " + clip(String(was.why || ""), 200); }
      else if (d.state === "send" && was && IN_FLIGHT[was.state] && !stale) { row.decision = "on its way"; row.reason = "it is " + was.state + " now: " + clip(String(was.why || ""), 160); }
      else if (d.state === "send" && got && !(d.score > (got.score || 0))) { row.decision = "skip"; row.reason = "not sent: round " + got.round + " (" + Number(got.score).toFixed(1) + ") already reached the server; only a higher score sends again"; }
      else if (d.state === "send") { row.reason = (was ? "re-queued (" + (stale ? "stale " + was.state + ": " + stale : "it never reached the server") + "): " : "") + d.why; if (stale) row.stale = true; }
    }
    if (COMMITS[it] && row.round != null) row.commit = COMMITS[it];
    if (ONLY && !ONLY.has(it) && row.decision === "send") { row.decision = "skip"; row.reason = "not in this run (only: " + [...ONLY].join(", ") + ")"; }
    if (row.decision === "send" && REAL) { const r0 = k.rounds.find(x => x.n === d.round), r = COMMITS[it] ? Object.assign({}, r0, { commit: COMMITS[it] }) : r0; queueSend(k, r, d, BACKLOG ? "backlog" : RERUN ? "re-run" : "catch-up"); if (RERUN) await supersedeStale(it, d.key, d.round); }
    items.push(row);
  }
  items.sort((x, y) => x.item < y.item ? -1 : 1);
  if (REAL) {
    if (RERUN) { const c0 = CM.catchup || { done: true, at: Date.now(), items: [], notes: [] }; c0.done = true; c0.reruns = [].concat(c0.reruns || [], [{ at: Date.now(), items, notes }]).slice(-6); CM.catchup = c0; }
    else CM.catchup = { done: true, at: Date.now(), items, notes };
    // the packers start from the visible (or background) copy once a run is open: an agent's action may open one (no columns resume)
    let run = "";
    if (items.some(x => x.decision === "send")) {
      if (await runOpen()) run = "a run is open: the packers start now";
      else if (a && a.auto) run = typeof srOpenRun === "function" && (await srOpenRun()) ? "opened a run for the packers (no column resumes)" : "the sends start with the next open run"; // v1.5.58: the tab's own backlog pass never asks for a run from a timer unless Evani.App offers it
      else if (EV().run && typeof EV().run.start === "function") { try { await EV().run.start({}); run = "opened a run for the packers (no column resumes)"; } catch (e) { run = "no run could be opened (" + clip((e && e.message) || e, 120) + "): the sends wait for the owner's Go"; } }
    }
    const saved = await cmSave();
    if (!saved) return { ok: false, problem: "The queue couldn't be saved (" + clip(String((SAVE_ERR && SAVE_ERR.message) || "storage refused"), 120) + "); nothing will be sent from it. Call it again in a minute.", items, notes };
    return Object.assign({ ok: true, items, notes, run }, BACKLOG ? { backlog: true } : RERUN ? { rerun: true } : {});
  }
  return Object.assign({ ok: true, dry_run: true, items, notes, note: "List only: nothing was sent, queued or recorded. To send for real, call again with dry_run set to false" + (RERUN ? " (and reset_after_fix: true)." : " (once).") }, BACKLOG ? { backlog: true } : RERUN ? { rerun: true } : {});
}
const sendRow = x => { const e = CM.sent[x]; return { key: x, state: e.state, item: e.item, column: e.col, round: e.round, score: e.score, reviewer_model: e.model, why: e.why || "", via: e.via || "", submission: e.submission || "", server_state: e.serverState || "", package: (e.pkg && e.pkg.folder) || e.folder || "", queued_at: e.at ? new Date(e.at).toISOString() : "", own_record: !!e.snap, previous: (e.prev || []).map(p => p.state + (p.why ? ": " + p.why : "")) }; };
/* v1.5.24: Evani.App passes on at most 20 000 characters of a read, and the full list (every send with its earlier tries, the catch-up
   and its re-runs) had grown to 47 KB: the states of Clouds, Canyons, Oak and Shorelines were cut off. Now:
   - no arguments (view "summary"): every send in one short line (key, state, item, round, score, why), the ones still to do first, with a
     count per state; records the migration skipped are only counted. Always fits.
   - view "full": the full rows, a page at a time (offset, limit up to 25; next_offset says where the next page starts), and the catch-up's
     list with catchup: true (its latest run). Filters for both: state ("queued" or "queued,packing") and item (part of its name). */
const READ_MAX = 19000, SEND_ORDER = { packing: 0, sharing: 0, packed: 1, queued: 2, later: 3, "needs-click": 3, card: 3, failed: 4, sent: 5, skip: 6 };
const sendsSorted = keys => keys.slice().sort((a, b) => { const x = CM.sent[a], y = CM.sent[b], d = (SEND_ORDER[x.state] == null ? 5 : SEND_ORDER[x.state]) - (SEND_ORDER[y.state] == null ? 5 : SEND_ORDER[y.state]); return d || (y.at || 0) - (x.at || 0); });
const fits = o => JSON.stringify(o).length <= READ_MAX;
function catchupRead(args) {
  const A = args || {}, c = CM.catchup, full = A.view === "full";
  const states = String(A.state || "").split(",").map(s => s.trim()).filter(Boolean), part = String(A.item || "").trim().toLowerCase();
  let keys = Object.keys(CM.sent || {}).filter(x => CM.sent[x] && (!states.length || states.includes(CM.sent[x].state)) && (!part || String(CM.sent[x].item || "").toLowerCase().includes(part)));
  const counts = {}; keys.forEach(x => { const s = CM.sent[x].state; counts[s] = (counts[s] || 0) + 1; });
  keys = sendsSorted(keys);
  const base = Object.assign({ view: full ? "full" : "summary", total: keys.length, counts }, CM_LOAD_ERR ? { note: CM_LOAD_ERR } : {});
  if (!full) {
    const shown = keys.filter(x => states.length || CM.sent[x].state !== "skip" || CM.sent[x].via !== "migration");
    for (const w of [220, 140, 80, 0]) {
      const sends = shown.map(x => { const e = CM.sent[x]; return Object.assign({ key: x, state: e.state, item: e.item, round: e.round, score: e.score }, w ? { why: clip(String(e.why || ""), w) } : {}); });
      const out = Object.assign({}, base, { sends, help: "Each send's full record: view \"full\" (offset, limit up to 25, catchup: true for the catch-up list); state and item filter both views." + (shown.length < keys.length ? " " + (keys.length - shown.length) + " records the migration skipped are only counted (state \"skip\" lists them)." : "") }, c ? { catchup_at: new Date(c.at).toISOString(), catchup_runs: 1 + (c.reruns || []).length } : {});
      if (fits(out) || !w) return plain(out);
    }
  }
  const offset = Math.max(0, Math.floor(+A.offset || 0)), want = Math.max(1, Math.min(25, Math.floor(+A.limit || 10)));
  const cat = A.catchup && c ? (() => { const last = (c.reruns || []).slice(-1)[0]; return last ? { at: new Date(last.at).toISOString(), items: last.items, rerun: true } : { at: new Date(c.at).toISOString(), items: c.items }; })() : null;
  for (let n = want; n >= 1; n--) {
    const page = keys.slice(offset, offset + n), next = offset + page.length < keys.length ? offset + page.length : null;
    const out = Object.assign({}, base, { offset, limit: n, next_offset: next, sends: page.map(sendRow) }, cat ? { at: cat.at, items: cat.items } : {});
    if (fits(out) || n === 1) return plain(out);
  }
  return plain(base);
}

function autoRegister() {
  const E = window.evani; if (!E || typeof E.handleAction !== "function") return;
  E.handleAction("commons_catchup", async a => { if (typeof holdLoad === "function") await holdLoad(true); if (typeof allHeld === "function" && allHeld()) return { ok: false, held: true, why: holdLine() + " Lift it with hold_all { on: false } first." }; return catchupAction(a || {}); }); // v1.5.125: Hold all
  E.handleRead("commons_sends", async a => { await syncState(); await cmLoad(); return catchupRead(a || {}); });
}
let AUTO_TICKS = 0;
function autoBoot() {
  const E = window.evani;
  autoScan();
  if (E && E.on) E.on("changed", () => { autoScan(); });
  // v1.5.17: a helper's turn ended (its "result"): a place may be free, so a send waiting for one tries at once instead of after its backoff.
  // v1.5.24: any send waiting for its packer is looked at now, before the column loop hands the freed place to a new round.
  if (E && E.on) E.on("agent", ev => { if (!ev || ev.type !== "result") return; let n = 0; Object.keys(CM.sent || {}).forEach(x => { const e = CM.sent[x]; if (e && e.state === "queued") { if (e.wait === "helper" && e.retryAt) e.retryAt = 1; n++; } }); if (n) autoScan(); });
  if (E && E.on) E.on("commons", ev => { if (ev && ev.type === "submission") setTimeout(() => autoScan(), 500); }); // v1.5.24: a Share card's click reached the server
  // v1.5.24: the clock. Every AUTO_TICK while a send is on its way (the stored record is read first: an agent's catch-up queues them from the
  // hidden copy, and Evani.App's background copy gets no event for it), and every 4th tick in any case.
  setInterval(autoClock, AUTO_TICK);
  autoScan();
}
async function autoClock() { if (!VIEW) return; AUTO_TICKS++; if (!sendsDue() && AUTO_TICKS % 4) { await within(cmLoad(), 20000); if (!sendsDue()) return; } return autoScan(); }
autoRegister();
