"use strict";
/* Evani.commons (v1.5.48): Evani.app's LOCKED reference is the one a column scores against. Loaded after colview.js, before as4.js;
   the same scope. docs/ASSET_STUDIO_GUIDE.md ("The locked reference") and docs/EVANI_COMMONS.md section 5.

   Why (2026-11-11: Office buildings r2, Townhouses r5, Jagged rock formations r6, Rock piles r5, Dynamic sky dome r5 refused by their packers,
   "made against a different reference"): once an item is on Evani.app, its reference picture there is locked (the item card's reference_sha256;
   the Official items were seeded from the catalogue's proc-refs/<asset>.jpg). The tab kept scoring every round against its own stored picture
   (refs.<look>), a different picture for most of these items, and learnt of the lock only when a packer's export refused the round. Now:
   1. The locked picture is found in the project by its hash (the catalogue file, the tab's own copies, or .evani/commons/locked/, where
      `cargo xtask commons locked-ref` puts it from the project's history or, read-only, from Evani.app's public API), and refFor(k) answers it:
      authors, reviewers and packers all use it. A locked item whose picture isn't in the project yet gets one note for its author and reviewer
      (the tab's own inbox) with that command; the tab picks the file up on its next look.
   2. A round scored before (against the tab's own picture) keeps that picture in its packer's brief, so its export still refuses honestly.
   3. Make new reference on a locked item says plainly that it changes only this tab's picture: columns keep scoring against Evani.app's, and
      replacing the website's picture needs the owner's card on Evani.app.
   4. A send refused for its reference queues a RE-SCORE of that round against the locked picture, through the column's OWN reviewer (the
      noise check's path: k.noise, kind "lockref", answered with submit_rescore; the tab starts or wakes the reviewer as for any request). A
      passing score from a trusted reviewer (autosend.js TRUSTED_REVIEWERS) is queued as a send again (queueSend): auto-send carries on as usual.
      A column no longer on the board is listed, never restored. The packer posts the refusal and stops: no card, no question to the owner.
   State: its own storage key "lockref" { v: 1, pics, missing, rescore }, written by the visible copy, read by every copy. */

const LR_KEY = "lockref", LR_LOOK_EVERY = 5 * 60000, LR_EXTS = ["jpg", "png", "webp"];
let LR = { v: 1, pics: {}, missing: {}, rescore: {} };
const LR_LOOKED = {}; // item -> when this copy last looked for its locked picture (memory only)
const lrHex = s => { const x = String(s || "").toLowerCase(); return /^[0-9a-f]{64}$/.test(x) ? x : ""; };
// Evani.app's locked hash for the column's item (the Check Evani.app read keeps it in CM.pub), or "".
function lockedHashOf(k) { try { if (!k || !sendKind(k)) return ""; const P = CM.pub && CM.pub[itemKeyOf(k)]; return lrHex(P && P.ref); } catch (e) { return ""; } }
const lrDir = k => ".evani/commons/locked/" + libKey(k) + "/" + canonStyle(k.style);
const lrCmd = (k, sha) => "cargo xtask commons locked-ref --asset " + libKey(k) + " --style " + canonStyle(k.style) + " --sha256 " + sha;
async function lrLoad() {
  try { const v = await window.evani.storage.get(LR_KEY); if (v && v.v === 1) LR = { v: 1, pics: v.pics || {}, missing: v.missing || {}, rescore: v.rescore || {} }; } catch (e) { /* the copy in memory is used */ }
  return LR;
}
async function lrSave() {
  // read, merge, write: another copy's records are kept; this copy's own win
  let cur0 = null; try { cur0 = await window.evani.storage.get(LR_KEY); } catch (e) { cur0 = null; }
  const c = cur0 && cur0.v === 1 ? cur0 : {};
  LR = { v: 1, pics: Object.assign({}, c.pics, LR.pics), missing: Object.assign({}, c.missing, LR.missing), rescore: Object.assign({}, c.rescore, LR.rescore) };
  try { await window.evani.storage.set(LR_KEY, LR); } catch (e) { /* written at the next change */ }
}
// The locked picture in the project for k's item, when this copy has found it: { sha, path, at, from } or null.
function lockedPicOf(k) { const sha = lockedHashOf(k), p = sha && LR.pics[itemKeyOf(k)]; return p && p.sha === sha && p.path ? p : null; }

/* ---------- 1. finding the locked picture in the project (by its hash; files.read is read-only) ---------- */
async function lrHashOf(path) {
  const E = window.evani; if (!E || !E.files || typeof E.files.read !== "function") return "";
  try { const r = await E.files.read(path, "base64"), bin = atob(String((r && r.base64) || "")), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u.length ? sha256Hex(u) : ""; } catch (e) { return ""; }
}
function lrCandidates(k, sha) {
  const out = LR_EXTS.map(x => lrDir(k) + "/locked-" + sha.slice(0, 12) + "." + x);
  const st = typeof storedRef === "function" ? storedRef(k) : null, look = REFS[k.style] || REFS[canonStyle(k.style)];
  [st].concat((look && look.backups && look.backups[assetKey(k)]) || []).forEach(e => { if (e && e.sha256 === sha) { if (e.safe_path) out.push(e.safe_path); if (e.path) out.push(e.path); } });
  if (k.t === "Procedure") out.push("apps/material-view/assets/proc-refs/" + assetKey(k) + ".jpg"); // the catalogue's picture the Official items were seeded from
  const b = D && D.refs && D.refs[assetKey(k)]; if (b && b.path) out.push(b.path);
  return out.map(p => (typeof projectRel === "function" ? projectRel(p) || p : p)).filter((p, i, a) => p && a.indexOf(p) === i);
}
async function lrFind(k, sha) { for (const p of lrCandidates(k, sha)) { if ((await lrHashOf(p)) === sha) return p; } return ""; }
// The visible copy: for each library column of a locked item, find its picture (again every LR_LOOK_EVERY while it is missing).
async function lrResolve() {
  let changed = false;
  const seen = new Set();
  for (const k of S.cols) {
    const sha = lockedHashOf(k); if (!sha) continue;
    const item = itemKeyOf(k); if (seen.has(item)) continue; seen.add(item);
    const have = LR.pics[item]; if (have && have.sha === sha && have.path) continue;
    if (Date.now() - (LR_LOOKED[item] || 0) < LR_LOOK_EVERY) continue;
    LR_LOOKED[item] = Date.now();
    const path = await lrFind(k, sha);
    if (path) {
      LR.pics[item] = { sha, path, at: Date.now() }; delete LR.missing[item]; changed = true;
      S.cols.filter(c => itemKeyOf(c) === item).forEach(c => { alog(c.id, "author", "Evani.app's locked reference for " + c.n + " (" + sha.slice(0, 12) + ") is in the project: " + path + ". Rounds from now are scored against it."); paint(c); });
    } else if (!LR.missing[item] || LR.missing[item].sha !== sha) {
      LR.missing[item] = { sha, at: Date.now(), noted: [] }; changed = true;
    }
    const M = LR.missing[item];
    if (!path && M && typeof inboxAdd === "function") { // one note per column for its author and reviewer: the tab's own inbox, pasted into its next message
      for (const c of S.cols.filter(x => itemKeyOf(x) === item && !(M.noted || []).includes(x.id))) {
        try { await inboxAdd(c, "Evani.app has locked this item's reference picture (SHA-256 " + sha.slice(0, 12) + "), and it isn't in the project yet. Before anything else run, from the project folder: " + lrCmd(c, sha) + " (read-only: it copies the locked picture into " + lrDir(c) + "/ from the project's history or Evani.app's public API, checked by its hash; it never uploads or replaces anything). The tab then scores this column against that picture. Never make, upload or replace a reference picture yourself.", "Evani.commons (locked reference)", "both"); M.noted = (M.noted || []).concat([c.id]); changed = true; } catch (e) { /* tried again on the next look */ }
      }
    }
  }
  if (changed) await lrSave();
  return changed;
}

/* ---------- 2. the scoring target: refFor answers the locked picture ---------- */
let LR_PACK = null; // the round a packer's brief is being written for (packBrief, below)
// A round scored against the locked picture: re-scored against it, or posted after the tab found it (its review went out naming it).
// A send's own record (roundSnap) keeps no posting time: the board's round (same number and score) gives it.
function lrPostedAt(r) {
  if (+r.postedAt) return +r.postedAt;
  const k = LR_PACK_COL && colById(LR_PACK_COL.id), lr = k && itemKeyOf(k) === itemKeyOf(LR_PACK_COL) ? (k.rounds || []).find(x => x && x.n === r.n && Number(x.score) === Number(r.score)) : null;
  return lr ? +lr.postedAt || 0 : 0;
}
let LR_PACK_COL = null;
const lrRoundOnLocked = (r, P) => !!(r && P && (r.lockedRef === P.sha || (P.at && lrPostedAt(r) > P.at)));
const refFor0 = refFor;
refFor = function (k) {
  const base = refFor0(k);
  if (!k || !sendKind(k)) return base;
  const P = lockedPicOf(k);
  if (!P || (base && base.sha256 === P.sha && (!base.path || base.path === P.path))) return base;
  if (LR_PACK && !lrRoundOnLocked(LR_PACK, P)) return base; // an older round keeps the picture it was scored against: its export refuses honestly
  return Object.assign({}, base || {}, { path: P.path, source_path: P.path, sha256: P.sha, img: null, safe_path: null, safe_sha256: null, locked: true, generator: "Evani.app's locked reference", source_model: (base && (base.source_model || base.generator)) || "", tab_path: base ? base.path : null });
};

/* ---------- 3. Make new reference on a locked item ---------- */
const LR_NEWREF_NOTE = "This item's reference is locked on Evani.app. A new picture here changes only this tab's own picture: columns keep scoring against Evani.app's locked one, so their rounds can still be sent. Replacing the website's picture needs your card on Evani.app.";
const newRefClick0 = newRefClick;
newRefClick = async function (k) {
  const locked = !!lockedHashOf(k);
  if (locked) { k.refNote = LR_NEWREF_NOTE; paint(k); }
  await newRefClick0(k);
  const kk = colById(k.id) || k;
  if (locked && kk.refNote && kk.refNote !== LR_NEWREF_NOTE) { kk.refNote = kk.refNote.replace(/[.\s]*$/, ". ") + LR_NEWREF_NOTE; paint(kk); }
};

/* ---------- 4. the packer's brief: a reference mismatch is not the owner's decision ---------- */
const packBrief0 = packBrief;
packBrief = function (k, r, views) {
  LR_PACK = r; LR_PACK_COL = k;
  let s;
  try { s = packBrief0(k, r, views); } finally { LR_PACK = null; LR_PACK_COL = null; }
  const sha = lockedHashOf(k); if (!sha) return s;
  const line = "   --locked-sha256 is Evani.app's locked reference for this item: keep it exactly. If the export refuses with \"made against a different reference\", that is NOT a decision for the owner: never ask the owner, never raise a card or an approval (no ask_user), never drop or change the hash, never pass another picture as --reference, never make, upload or replace a reference. Do just this: run " + lrCmd(k, sha) + " once (read-only: it puts Evani.app's locked picture into the project by its hash; it uploads nothing), then post the refusal with commons_packaged { column: " + k.id + ", round: " + r.n + ", problems: [\"<the refusal line, word for word>\", \"re-score against Evani.app's locked reference queued by the tab\"] } and end your turn. The tab re-scores the round against the locked picture with the column's own reviewer and sends it again by itself if it passes.";
  return /\n   --locked-sha256 is Evani\.app's locked reference[^\n]*/.test(s) ? s.replace(/\n   --locked-sha256 is Evani\.app's locked reference[^\n]*/, () => "\n" + line) : s;
};

/* ---------- 5. the re-score queue ---------- */
const LR_REF_RE = /different reference|locked reference|scored against/i;
const LR_OTHER_RE = /triangle|preflight|Cargo\.(toml|lock)|unsafe|budget|build\.rs|lock file|onto|merge-base|not in the catalogue|no commit|branch/i;
const LR_ENDED_RE = /packer[^:]*(ended|is (stopped|done|idle|finished|failed|error))[^:]*(without posting|posted no package)|nothing was packed|export refused/i;
// Was this failed send refused for its reference? Its own words first; a packer that ended without posting is taken as one when its round's
// picture isn't the locked one and nothing names another cause.
function lrRefused(e, sha) {
  const P = CM.pkgs && CM.pkgs[e.col], words = [e.why || ""].concat((e.prev || []).map(p => p && p.why || ""), P && P.round === e.round ? [].concat(P.why || "", P.problems || []) : []).join(" | ");
  if (LR_REF_RE.test(words)) return true;
  if (!LR_ENDED_RE.test(words) || LR_OTHER_RE.test(words)) return false;
  const k = entryCol(e), st = k && typeof storedRef === "function" ? storedRef(k) : null;
  return !(st && st.sha256 === sha);
}
async function lrQueue() {
  let changed = false, board = false;
  for (const key of Object.keys(CM.sent || {})) {
    const e = CM.sent[key]; if (!e || e.state !== "failed" || !e.item) continue;
    const P = CM.pub && CM.pub[e.item], sha = lrHex(P && P.ref); if (!sha) continue;
    const was = LR.rescore[key]; if (was && was.sha === sha && was.state !== "waiting") continue;
    if (!lrRefused(e, sha)) continue;
    const rec = { item: e.item, col: e.col, round: e.round, score: e.score, sha, at: (was && was.at) || Date.now() };
    const k = colById(e.col), r = k && itemKeyOf(k) === e.item ? (k.rounds || []).find(x => x && x.n === e.round) : null;
    if (!k || itemKeyOf(k) !== e.item) { LR.rescore[key] = Object.assign(rec, { state: "removed", why: "column #" + e.col + " (" + e.item + ") isn't on the board: the tab doesn't restore removed columns, so round " + e.round + " isn't re-scored (restore_columns brings it back stopped; its re-score is then queued by itself)" }); changed = true; continue; }
    if (!r || !r.capture) { LR.rescore[key] = Object.assign(rec, { state: "removed", why: "column #" + k.id + " has no round " + e.round + " with a picture to re-score" }); changed = true; continue; }
    if (k.noise && !k.noise.done) { const w = "waits: column #" + k.id + " has another check under way"; if (!was || was.why !== w) { LR.rescore[key] = Object.assign(rec, { state: "waiting", why: w }); changed = true; } continue; }
    if (k.st === "running" || k.st === "queued") { const w = "waits: a re-score runs while column #" + k.id + " is stopped (it is " + k.st + " now)"; if (!was || was.why !== w) { LR.rescore[key] = Object.assign(rec, { state: "waiting", why: w }); changed = true; } continue; }
    k.noise = { kind: "lockref", round: r.n, times: 1, got: [], at: Date.now(), by: "locked reference", sha, key };
    LR.rescore[key] = Object.assign(rec, { state: "queued", why: "re-score of round " + r.n + " against Evani.app's locked reference queued with column #" + k.id + "'s own reviewer (it goes at the next open run)" });
    alog(k.id, "reviewer", "Round " + r.n + " was refused for its reference (Evani.app locked another picture): re-score against the locked reference queued with this column's own reviewer.");
    changed = board = true; paint(k);
  }
  if (board) await save();
  if (changed) await lrSave();
}
// A finished re-score: a trusted, passing score is sent again (auto-send's own queue); anything else says why.
async function lrApply() {
  let changed = false, board = false, sent = false;
  for (const k of S.cols) {
    const N = k.noise; if (!N || N.kind !== "lockref" || !N.done || N.applied) continue;
    const g = (N.got || [])[0], r = (k.rounds || [])[N.round - 1], rec = LR.rescore[N.key] || { item: itemKeyOf(k), col: k.id, round: N.round, sha: N.sha, at: N.at };
    N.applied = Date.now(); board = true; changed = true;
    if (!g || !r) { LR.rescore[N.key] = Object.assign(rec, { state: "failed", why: "the re-score came back empty" }); continue; }
    const t = trustOf(g.model), what = "re-scored " + g.score.toFixed(1) + " against the locked reference by " + (g.model || "?");
    rec.rescore = { score: g.score, model: g.model, account: g.account, at: g.at };
    if (!t.ok) { LR.rescore[N.key] = Object.assign(rec, { state: "not sent", why: what + "; not sent: " + t.why }); continue; }
    const P = CM.pub[itemKeyOf(k)] || {}, pub = P.published, gate = cmGate(g.score, true, pub ? (pub.server_score == null ? 0 : pub.server_score) : null, null, null, null, typeof srGoalOf === "function" ? srGoalOf(k) : null); // v1.5.58: the one send rule, with the column's goal
    if (!gate.likely) { LR.rescore[N.key] = Object.assign(rec, { state: "not sent", why: what + "; not sent: " + gate.reason }); continue; }
    const r2 = Object.assign({}, r, { score: g.score, reviewer: { model: g.model, account: g.account || "" }, reviewedAt: g.at || Date.now(), summary: g.summary || r.summary || "", lockedRef: N.sha });
    delete r2.cat; // a classic 0-5 re-score: the earlier categories belong to the old picture
    const nk = sendKeyOf(itemKeyOf(k), r.n, g.score), cur = CM.sent[nk];
    if (cur && cur.state !== "failed" && cur.state !== "skip") { LR.rescore[N.key] = Object.assign(rec, { state: "not sent", why: what + "; round " + r.n + " at that score is already " + cur.state }); continue; }
    queueSend(k, r2, { key: nk, published: pub ? pub.server_score : null }, "rescore");
    const ns = CM.sent[nk]; if (ns && ns.snap && ns.snap.rounds && ns.snap.rounds[0]) ns.snap.rounds[0].lockedRef = N.sha;
    LR.rescore[N.key] = Object.assign(rec, { state: "sent again", why: what + "; queued for auto-send (" + gate.reason.replace(/^likely to pass: /, "") + ")", key: nk });
    alog(k.id, "reviewer", "Round " + r.n + " " + what + ": queued for auto-send again.");
    sent = true; paint(k);
  }
  if (sent) await cmSave();
  if (board) await save();
  if (changed) await lrSave();
}
/* ---------- 6. v1.5.51: pack again once, with the fixed share tool ---------- */
/* 2026-11-12 (Townhouses r5 "No version yet", and Shorelines r10, Oak r10, Caves r12, Cube r6, Office r2, Sun and moon r1 ...): their exports
   said the locked picture "isn't in this project's history", yet every one of those pictures is in it. The main folder's share tool had been
   built in a leftover, empty worktree folder and searched there (cargo xtask: find_locked now asks git for the checkout's top folder, and a
   program whose build folder is gone uses the checkout it runs in). Those refusals said nothing true about the rounds, and a column no longer
   on the board can't be re-scored, so the sends stayed failed for good. Now every send refused for its reference is packed again ONCE: the
   export compares the round's picture with the locked one itself; the same picture packs and auto-send sends it as usual (a trusted score that
   passes the share rule only), another picture refuses with "a different picture" and goes on to the re-score (5) as before. The send packs from
   its own saved record, so its column needn't be on the board. Marked on the send (e.lrRepack), so it happens once.
   Which refusals: the lookup's own words ("isn't in this project's history"), or a packer that ended without posting and only said the round
   was scored against another reference, without the export's comparison ("a different picture", "mean difference", "another shape"): those
   packers ran the same share tool (Scree slopes, Rock piles, Medium rocks, NPC bodies ...). A refusal that names the comparison goes straight
   to the re-score (5). */
const LR_LOOKUP_RE = /isn.t in this project.s history/i, LR_COMPARED_RE = /a different picture|mean difference|another shape/i;
function lrLookupSuspect(e) {
  const words = [e.why || ""].concat((e.prev || []).map(p => (p && p.why) || "")).join(" | ");
  if (LR_COMPARED_RE.test(e.why || "")) return false;
  return LR_LOOKUP_RE.test(words) || (/^its packer ended without posting/i.test(e.why || "") && LR_REF_RE.test(e.why || ""));
}
async function lrRepack() {
  let changed = false;
  for (const key of Object.keys(CM.sent || {})) {
    const e = CM.sent[key]; if (!e || e.state !== "failed" || !e.item || e.lrRepack) continue;
    const P = CM.pub && CM.pub[e.item], sha = lrHex(P && P.ref); if (!sha) continue;
    if (!lrRefused(e, sha) || !lrLookupSuspect(e)) continue;
    const k = entryCol(e), r = entryRound(k, e);
    if (!k || !r || !r.reviewer || !r.reviewer.model || !(typeof reviewerTrust === "function" ? reviewerTrust(r) : trustOf(r.reviewer.model)).ok) continue; // v1.5.113: the tab's record of the reviewer first // only a trusted round is ever sent (2.4)
    if (typeof takenFor === "function" && takenFor(e.item, key)) continue; // another round of this item is on its way or sent
    const pub = P.published, gate = typeof srFor === "function" ? { likely: srFor(k, r, pub || null).send } : cmGate(r.score, true, pub ? (pub.server_score == null ? 0 : pub.server_score) : null, P.floor); // v1.5.58: the one send rule
    if (!gate.likely) continue;
    queueSend(k, r, { key, published: pub ? pub.server_score : null }, "repack");
    const ns = CM.sent[key]; ns.lrRepack = Date.now();
    ns.why = "queued: packed again once with the fixed share tool (its earlier refusal, \"the locked picture isn't in this project's history\", came from a share tool that looked in the wrong folder); the export now compares the round's picture with Evani.app's locked one itself";
    changed = true;
  }
  if (changed) { await cmSave(); S.cols.forEach(paint); }
  return changed;
}
async function lrTick() { if (!VIEW) return; try { await lrLoad(); await lrResolve(); await lrRepack(); await lrQueue(); await lrApply(); } catch (e) { /* the next scan tries again */ } }

/* ---------- the re-score request (the column's own reviewer) ---------- */
const noiseRequest0 = noiseRequest;
noiseRequest = function (k) {
  const N = k.noise; if (!N || N.kind !== "lockref") return noiseRequest0(k);
  const r = k.rounds[N.round - 1], P = lockedPicOf(k), abs = p => (projectRel(p) ? absPath(projectRel(p)) : p);
  const where = P ? abs(P.path) : abs(lrDir(k) + "/locked-" + N.sha.slice(0, 12) + ".jpg");
  return ["RE-SCORE AGAINST EVANI.APP'S LOCKED REFERENCE (column " + k.id + ", " + k.n + " · " + styleName(k.style) + ", round " + N.round + "): this round was scored against this tab's own reference picture, but Evani.app has locked another picture for this item (SHA-256 " + N.sha.slice(0, 12) + "), and only a score against the locked picture can be sent.",
    "Score round " + N.round + "'s capture against the LOCKED reference below, from scratch, as you score any round: open both pictures and judge them now; don't reuse your earlier score.",
    "Locked reference: " + where + "." + (P ? "" : " If that file isn't there, first run from the project folder: " + lrCmd(k, N.sha) + " (read-only: it copies Evani.app's locked picture into the project by its hash; it never uploads or replaces anything), and score against the path it prints."),
    "Capture: " + (r && r.capture ? abs(r.capture) : "(none)") + ".",
    "Post with submit_rescore { column: " + k.id + ", round: " + N.round + ", score (0-5 in half stars), summary: one line, reviewer_model, reviewer_account }, then end your turn. This changes nothing in the column: never call submit_review for it, and never make, upload or replace a reference picture."].join("\n");
};
const noiseSummary0 = noiseSummary;
noiseSummary = function (k) { return k && k.noise && k.noise.kind === "lockref" ? null : noiseSummary0(k); };

/* ---------- what the column shows ---------- */
function lrLines(k) {
  if (!k || !sendKind(k)) return [];
  const sha = lockedHashOf(k); if (!sha) return [];
  const item = itemKeyOf(k), P = lockedPicOf(k), out = [];
  out.push(P ? "Scored against Evani.app's locked reference (" + sha.slice(0, 12) + ", " + P.path + ")." : "Evani.app has locked another reference picture (" + sha.slice(0, 12) + "); it isn't in this project yet, so the column's helpers are asked to fetch it (read-only) before the next round.");
  Object.keys(LR.rescore).map(x => LR.rescore[x]).filter(x => x && x.item === item && x.col === k.id).sort((a, b) => (a.round || 0) - (b.round || 0)).forEach(x => out.push("Round " + x.round + ": " + x.why + "."));
  return out;
}
const trialHtml0 = trialHtml;
trialHtml = function (k) {
  const L = lrLines(k);
  return trialHtml0(k) + (L.length ? '<div class="step ' + (lockedPicOf(k) ? "ok" : "warn") + ' lockrefst" data-lockref>🔒 <span><b>Locked reference</b> ' + L.map(esc).join(" ") + "</span></div>" : "");
};

/* ---------- every copy reads the record with the board; the visible copy's scan does the work ---------- */
const syncState0 = syncState;
syncState = async function () { const r = await syncState0.apply(this, arguments); await lrLoad(); return r; };
const autoScanOnce0 = autoScanOnce;
autoScanOnce = async function (gen) { await autoScanOnce0(gen); if (gen == null || gen === AS_GEN) await lrTick(); };
