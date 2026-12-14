"use strict";
/* Evani.commons (v1.5.52): the locked-reference check for EVERY column. Loaded after lockref.js and sendstate.js, before
   as4.js; the same scope. docs/ASSET_STUDIO_GUIDE.md ("The locked reference": the check).

   Why (2026-11-12): lockref.js (1.5.48) re-scores a round against Evani.app's locked reference only after its send has FAILED for its
   reference, and only while its column is on the board: of 18 queued re-scores, 17 waited for a column that was no longer there, and a
   column still on the board (Pebbles, #71) went on scoring rounds against its own picture with nothing to say so. The owner's answer:
   "Re-score them automatically" (flag, never delete). Now, on each auto-send scan of the visible tab:
   1. Every library column of a locked item (the item's reference_sha256 on Evani.app, CM.pub[item].ref) is checked: the picture it
      scores against now (refFor, which answers the locked picture once the tab has found it), and for each scored round the picture it
      was scored against (its own lockedRef after a re-score; the locked one when it was posted after the tab found it; else the column's
      own stored picture). A round whose picture isn't the locked one by its hash is a mismatch. (The packer still compares the pictures
      themselves: a re-encoded copy of the same picture packs; the hash check here only says which rounds need a look.)
   2. On a column on the board, its best trusted mismatched round is queued for a re-score with the column's OWN reviewer, through
      lockref.js's own path (k.noise kind "lockref", LR.rescore under the send key; lockref.js's lrApply sends a passing re-score again).
      One at a time per column, only while the column is stopped and has no other check under way; nothing is deleted or changed in the
      rounds themselves.
   3. Sends of columns no longer on the board are listed (lockref.js re-queues them; the board is never changed here).
   4. The read "commons_lockcheck" gives the whole list; each column's Locked reference line names its mismatched rounds. */

const LA = { at: 0, report: null };
const laShort = s => String(s || "").slice(0, 12);
// The picture a round was scored against, by hash, and how the tab knows it.
function laAgainst(k, r, locked) {
  if (r && r.lockedRef) return { sha: String(r.lockedRef), how: "re-scored against the locked picture" };
  const P = typeof lockedPicOf === "function" ? lockedPicOf(k) : null, st = typeof storedRef === "function" ? storedRef(k) : null;
  if (P && P.at && +r.postedAt > P.at) return { sha: locked, how: "posted after the tab found the locked picture (" + P.path + ")" };
  if (st && st.sha256) return { sha: String(st.sha256), how: "the column's own reference picture" + (st.path ? " (" + st.path + ")" : "") };
  // No picture of the tab's own: the column scores against the catalogue's (data.js D.refs). lockref.js found the locked picture by its
  // hash; when that is the column's own catalogue picture (not a fetched copy under .evani/commons/locked/), they are one picture.
  if (P && P.path && !/^\.evani\/commons\/locked\//.test(P.path)) return { sha: locked, how: "the column's own picture is the locked one (" + P.path + ")" };
  return { sha: "", how: "no record of its picture" };
}
// The check (pure on the tab's records; the tests call it). Returns { items: [...], mismatched: n, queued: n, ok: n }.
function laCheck() {
  const out = [], seen = new Set();
  let mismatched = 0, ok = 0, queued = 0;
  const lrOf = key => (typeof LR === "object" && LR && LR.rescore && LR.rescore[key]) || null;
  for (const k of S.cols) {
    if (!k || !sendKind(k)) continue;
    const item = itemKeyOf(k), locked = typeof lockedHashOf === "function" ? lockedHashOf(k) : "";
    if (!locked) continue;
    seen.add(item);
    const now = typeof refFor === "function" ? refFor(k) : null, nowSha = now && now.sha256 ? String(now.sha256) : "";
    const rounds = (k.rounds || []).filter(r => r && r.score != null).map(r => {
      const a = laAgainst(k, r, locked), key = sendKeyOf(item, r.n, r.score), q = lrOf(key);
      const pending = k.noise && k.noise.kind === "lockref" && k.noise.round === r.n && !k.noise.applied;
      const verdict = a.sha === locked ? "ok" : q && /^(sent again|not sent|failed)$/.test(q.state) ? "re-scored" : pending || (q && /^(queued|waiting)$/.test(q.state)) ? "re-score queued" : "mismatch";
      if (verdict === "ok") ok++; else if (verdict === "mismatch") mismatched++; else if (verdict === "re-score queued") queued++;
      return { round: r.n, score: r.score, reviewer: (r.reviewer && r.reviewer.model) || "", against: laShort(a.sha), how: a.how, verdict, ...(q ? { rescore: q.state + ": " + q.why } : {}) };
    });
    out.push({ item, column: k.id, on_board: true, locked: laShort(locked), scoring_now: laShort(nowSha), scoring_now_ok: nowSha === locked, locked_picture_in_project: !!(typeof lockedPicOf === "function" && lockedPicOf(k)), rounds });
  }
  // Columns no longer on the board: their sends and lockref's re-score records (never restored here).
  const gone = {};
  Object.keys(CM.sent || {}).forEach(key => {
    const e = CM.sent[key]; if (!e || !e.item || e.state === "skip") return;
    const P = CM.pub && CM.pub[e.item], locked = P && /^[0-9a-f]{64}$/.test(String(P.ref || "")) ? P.ref : ""; if (!locked) return;
    const k = colById(e.col); if (k && itemKeyOf(k) === e.item) return;
    const r = e.snap && e.snap.rounds && e.snap.rounds[0], q = lrOf(key);
    const refused = /different reference|locked reference|scored against/i.test([e.why || ""].concat((e.prev || []).map(p => (p && p.why) || "")).join(" "));
    if (!refused && !(r && r.lockedRef) && !q) return;
    const verdict = r && r.lockedRef === locked ? "ok" : q && /^(sent again|not sent|failed)$/.test(q.state) ? "re-scored" : q && /^(queued|waiting)$/.test(q.state) ? "re-score queued" : "mismatch";
    if (verdict === "mismatch") mismatched++; else if (verdict === "ok") ok++; else if (verdict === "re-score queued") queued++;
    (gone[e.item + "#" + e.col] = gone[e.item + "#" + e.col] || { item: e.item, column: e.col, on_board: false, locked: laShort(locked), rounds: [] }).rounds.push({ round: e.round, score: e.score, reviewer: e.model || "", against: "", how: refused ? "its send was refused for its reference" : "", verdict, ...(q ? { rescore: q.state + ": " + q.why } : {}) });
  });
  Object.keys(gone).forEach(x => out.push(gone[x]));
  return { at: new Date().toISOString(), items: out, mismatched, queued, ok };
}
// Queue the best trusted mismatched round of each column on the board (one per column at a time), through lockref.js's path.
async function laQueue(rep) {
  if (typeof LR !== "object" || !LR || typeof lrSave !== "function") return false;
  let changed = false;
  for (const it of rep.items) {
    if (!it.on_board) continue;
    const k = colById(it.column); if (!k || k.st === "running" || k.st === "queued" || (k.noise && !k.noise.done)) continue;
    const sha = lockedHashOf(k); if (!sha) continue;
    const cand = it.rounds.filter(x => x.verdict === "mismatch" && trustOf(x.reviewer).ok).sort((a, b) => b.score - a.score || b.round - a.round)[0];
    if (!cand) continue;
    const r = (k.rounds || []).find(x => x && x.n === cand.round); if (!r || !r.capture) continue;
    const key = sendKeyOf(it.item, r.n, r.score);
    k.noise = { kind: "lockref", round: r.n, times: 1, got: [], at: Date.now(), by: "locked reference check", sha, key };
    LR.rescore[key] = { item: it.item, col: k.id, round: r.n, score: r.score, sha, at: Date.now(), state: "queued", why: "re-score of round " + r.n + " against Evani.app's locked reference queued by the locked-reference check (it was scored against " + (cand.against || "another picture") + ", " + cand.how + "), with column #" + k.id + "'s own reviewer at the next open run" };
    alog(k.id, "reviewer", "Round " + r.n + " was scored against another picture than Evani.app's locked reference: re-score queued with this column's own reviewer (the locked-reference check).");
    changed = true; paint(k);
  }
  if (changed) { await save(); await lrSave(); }
  return changed;
}
async function laTick() {
  if (!VIEW) return;
  try { if (typeof lrLoad === "function") await lrLoad(); const rep = laCheck(); LA.report = rep; LA.at = Date.now(); await laQueue(rep); } catch (e) { /* the next scan tries again */ }
}
// The column's line (in its Evani.commons box, shown whether the column runs or not): which rounds were scored against another picture.
const laAutoLine0 = autoLine;
autoLine = function (k) {
  const h = laAutoLine0(k);
  if (!k || !sendKind(k) || !LA.report) return h;
  const it = LA.report.items.find(x => x.on_board && x.column === k.id); if (!it) return h;
  const bad = it.rounds.filter(x => x.verdict === "mismatch"), q = it.rounds.filter(x => x.verdict === "re-score queued");
  if (!bad.length && !q.length && it.scoring_now_ok) return h;
  const t = (it.scoring_now_ok ? "" : "New rounds don't score against the locked picture yet (it isn't in the project). ") + (bad.length ? "Scored against another picture: round " + bad.map(x => x.round).join(", ") + ". " : "") + (q.length ? "Re-score queued: round " + q.map(x => x.round).join(", ") + "." : bad.length ? "The best trusted one is re-scored when the column is stopped." : "");
  return h + '<div class="step warn" data-lockaudit>🔒 <span><b>Locked reference check</b> ' + esc(t.trim()) + "</span></div>";
};
(function laRegister() {
  const E = window.evani; if (!E || typeof E.handleRead !== "function") return;
  E.handleRead("commons_lockcheck", async () => { await syncState(); await cmLoad(); if (typeof lrLoad === "function") await lrLoad(); return plain(laCheck()); });
})();
const laAutoScanOnce0 = autoScanOnce;
autoScanOnce = async function (gen) { await laAutoScanOnce0(gen); if (gen == null || gen === AS_GEN) await laTick(); };
