"use strict";
/* Evani.commons 1.5.121 (reshoot.js): a re-score never goes to a reviewer for a round whose picture is gone. Loaded after restartcol.js, before sendtarget.js (its review hold then runs inside this one); the same scope.
   docs/ASSET_STUDIO_GUIDE.md ("Packing uses that picture and never re-shoots ... Only when the round's picture is missing").

   Why (2026-11-22, column 76 Snow, fresh powder · Photoreal): its trusted re-score of round 1 went to the column's own reviewer with a
   capture path, .evani/shots/asset-studio/col76/round1.png, that no longer existed (about 89 round pictures were lost in Evani.Dev's
   21-22 Nov disk clean-up: `cargo xtask tidy sweep --apply` removed .evani/shots/asset-studio, fixed in Evani.Dev 123dccad). The reviewer
   rightly posted nothing, and the tab would have waited RS_STUCK, tried again, and called the round "needs a new round". The tab only ever
   checked that a round HAD a capture path (roundsend.js rsQueue, plateau.js noiseCheckAction), never that the file was there.
   Now, before any re-score request (noise check, scoring check, a re-score against the locked picture, a trusted re-score: every one goes
   through pumpNoise) is sent to the column's reviewer:
   1. The tab looks for the round's capture in the project (files.list of its folder). There: the request goes as before. A path the tab
      can't look at (outside the project, or no files ability): as before.
   2. Gone: the column's OWN author (woken, or started on the column's author thread) is asked to re-shoot exactly that round: from the
      round's commit, the model as it was committed (never a changed one), view 0 on the item's grey studio set with asset-shoot.mjs,
      checked with check-set, saved to .evani/shots/asset-studio/col<N>/round<R>.png, then posted with reshoot_done. The re-score waits
      meanwhile (noiseDue is false while the author has it), holding no reviewer place.
   3. reshoot_done checks the file is there at that exact path, records the commit it was rendered from (it must be the round's own commit
      when the tab knows it), points the round's capture at it (r.reshot keeps the old path) and restarts the re-score's clock; the next pass
      sends the re-score to the reviewer, who scores the re-shot picture against the locked reference (trust rules unchanged).
   4. At most RSH_TRIES asks; an author that ends its turn without posting, or doesn't answer in RSH_STUCK, counts as a try. After the last,
      or an author's reshoot_done { failed }, the check ends without a score (the re-score's own path then says why and moves on).
   State: on the round, r.reshoot { state: "slot" | "asked" | "done" | "failed", tries, askedAt, to, from, why, commit, path, at }. */

const RSH_TRIES = 2, RSH_LOOK_AGAIN = 60000;
let RSH_STUCK = 3 * 3600000, RSH_TURN_GRACE = 10 * 60000; // a test shortens these
const RSH_SHA = /^[0-9a-f]{7,40}$/i;
const rshPath = (k, n) => ".evani/shots/asset-studio/col" + k.id + "/round" + n + ".png";
const rshRound = (k, n) => ((k && k.rounds) || []).find(r => r && r.n === n) || null;
const RSH_SEEN = {}; // path -> { at, have } (memory only: a minute's cache, so a pass never lists the same folder twice)

// Is the round's capture there? "ok", "missing", or "unknown" (outside the project, or the host can't list files).
async function rshHave(p, fresh) {
  if (!p) return "missing";
  const rel = typeof projectRel === "function" ? projectRel(p) : null; if (!rel) return "unknown";
  const E = window.evani; if (!E || !E.files || typeof E.files.list !== "function") return "unknown";
  const c = RSH_SEEN[rel.toLowerCase()]; if (!fresh && c && Date.now() - c.at < RSH_LOOK_AGAIN) return c.have;
  const at = rel.lastIndexOf("/"), dir = at > 0 ? rel.slice(0, at) : "", name = rel.slice(at + 1).toLowerCase();
  let have;
  try {
    const r = await E.files.list(dir);
    if (r && r.ok === false) have = r.code === "missing" ? "missing" : "unknown";
    else have = ((r && r.entries) || []).some(e => e && e.type !== "folder" && String(e.name).toLowerCase() === name) ? "ok" : "missing";
  } catch (e) { have = /missing|There is no|isn.t there/i.test(String((e && (e.code || e.message)) || e)) ? "missing" : "unknown"; }
  RSH_SEEN[rel.toLowerCase()] = { at: Date.now(), have };
  return have;
}
const rshAbs = p => (typeof projectRel === "function" && projectRel(p) && typeof absPath === "function" ? absPath(projectRel(p)) : p);

// What the column's author is asked. Its own words: one round, its own commit, the grey studio set, one path, one action.
function rshText(k, r) {
  const n = r.n, to = rshPath(k, n), commit = RSH_SHA.test(String(r.commit || "")) ? String(r.commit) : "", review = !!(r.reshoot && r.reshoot.review);
  return [(review ? "REVIEW HELD, RE-SHOOT ROUND " : "RE-SHOOT ROUND ") + n + " (column " + k.id + ", " + k.n + " · " + styleName(k.style) + "): this round's picture (" + (r.capture ? rshAbs(r.capture) : "none recorded") + ") is gone, so its reviewer can't score it" + (review ? "" : " again") + ". Re-shoot exactly what round " + n + " committed. This is not a new round: change nothing." + (review ? " If you still have this round's own picture, byte for byte, copy that to the path in step 5 instead and post it (step 6) with the round's commit." : ""),
    "1. The round's commit: " + (commit ? commit + " (the tab's record; use exactly this one)." : "the tab has no record of it. Find the last commit of round " + n + " for column " + k.id + " in the project's history (git log --all --format=\"%H %ci %s\" and the column's asset-studio/col" + k.id + "-* branch, merged or not); if you can't tell which commit is round " + n + "'s, post reshoot_done with failed (below) and never guess."),
    "2. Check it out into a new worktree of your own (git worktree add --detach <folder> <commit>). Never edit the asset's code, parameters, materials or scene. If that commit's engine lacks the grey studio sweep (the shoot refuses with exit 5), merge the main branch in for the studio tools only, then put every one of the asset's own files back exactly as the round's commit had them (git checkout <commit> -- <those files>) and confirm git diff <commit> -- <those files> is empty.",
    "3. Build the column's dev scene and shoot view 0 with tools/studio/asset-shoot.mjs on the item's grey studio set (catalog/procedural/references.json: its studio and camera; never the outdoor sky or a beige floor), headless and muted, on the graphics card, one GPU capture at a time (the script's lock).",
    "4. Check the set: node tools/studio/server-views.mjs check-set --picture <the png> --asset " + (typeof libKey === "function" ? libKey(k) : "<asset key>") + ". Exit 5 means it is off the set: never copy it in.",
    "5. Copy the picture to " + rshAbs(to) + " (make the folder; never over another existing file).",
    "6. Post reshoot_done { column: " + k.id + ", round: " + n + ", capture_path: \"" + to + "\", commit: \"<the commit you rendered>\", steps: [what you did, one line each] }, remove your worktree, then end your turn. If you can't re-shoot it as it was committed, post reshoot_done { column: " + k.id + ", round: " + n + ", failed: \"<why>\" } instead.",
    "Never call submit_round or submit_review for this, never score it, never make, upload or replace a reference picture, and never re-shoot any other round. The column's own reviewer scores the re-shot picture after you post."].join("\n");
}

// The re-score can't go yet: the author has the re-shoot.
const rshPending = r => !!(r && r.reshoot && r.reshoot.state === "asked");
const rshMech = k => typeof isMechCol === "function" && !!isMechCol(k); // a code column has no picture to re-shoot
const rshNoiseDue0 = noiseDue;
noiseDue = function (k) { const N = k && k.noise; if (N && !N.done && rshPending(rshRound(k, N.round))) return false; return rshNoiseDue0(k); };

// A check that can't be scored ends without a score: its own path (lrApply, roundsend.js, noiseSummary) then says so and moves on.
function rshEnd(k, r, why) {
  const N = k.noise; if (!N || N.done) return;
  Object.assign(N, { done: true, endAt: Date.now(), reshootFailed: true, why: clip(why, 300) });
  alog(k.id, "reviewer", "Round " + r.n + "'s re-score ended without a score: " + why + ".");
}

// Ask the column's own author (woken, or started on its thread) to re-shoot r. true when the ask went out.
async function rshAsk(k, r) {
  const L = lc(k), key = "col:" + k.id;
  if (inflight.has(key) || starts.has(k.id)) return false;
  if (L.id && busySt(L.state)) { r.reshoot.why = "waits for the column's author to finish its turn"; return false; }
  if (!slotFree(undefined, k)) { if (r.reshoot.why !== slotNote()) { r.reshoot.why = slotNote(); await save(); paint(k); } return false; }
  const text = rshText(k, r), was = r.capture || r.reshoot.from || "";
  const asked = id => { Object.assign(r.reshoot, { state: "asked", tries: (+r.reshoot.tries || 0) + 1, askedAt: Date.now(), to: id || "", from: was, why: "" }); L.fbSent = Math.max(+L.fbSent || 0, lastScoredN(k)); };
  if (!workerLive(L)) { // one the loop lost track of is attached, never doubled
    let list = null; try { list = await listAgents(); } catch (e) { list = null; }
    const ex = list && oldestFirst(list.filter(a => isWorkerOf(a, k) && holds(a)))[0];
    if (ex) { Object.assign(L, { id: ex.agentId, key: itemKey(k), state: ex.state || "done", handled: ex.turns || 0, sentAt: ex.turns || 0, starting: null }); if (busySt(L.state)) return false; }
  }
  if (workerLive(L)) {
    L.pendingKind = "reshoot";
    const how = await sendTo(L, key, text, () => { asked(L.id); L.note = "Asked the column's author to re-shoot round " + r.n + " (its picture is gone)"; });
    if (how !== true) { r.reshoot.why = "the author couldn't be woken (" + (how || "busy") + "); tried again on the next pass"; return false; }
  } else {
    inflight.add(key);
    try {
      const spec = Object.assign({ title: workerTitle(k), brief: text, topic: colTopic(k), role: "worker" }, authorSpec(k));
      const s = await startOnce("author", k, spec, L.contFrom);
      if (!s) throw new Error("the author could not be started");
      Object.assign(L, { id: s.agentId, key: itemKey(k), state: s.state || "starting", handled: 0, sentAt: 0, starting: null, pending: null, slot: "", contFrom: null });
      if (typeof amSpecKey === "function") L.spec = amSpecKey(spec);
      if (s.duplicate) { L.handled = L.sentAt = await turnsOf(s.agentId); if (!busySt(L.state)) { await agentSend(L.id, text); L.state = "working"; } }
      asked(L.id); L.note = "Started the column's author to re-shoot round " + r.n + " (its picture is gone)";
    } catch (e) { r.reshoot.why = "the author couldn't be started: " + clip((e && e.message) || e, 160); return false; }
    finally { inflight.delete(key); }
  }
  alog(k.id, "author", "Round " + r.n + "'s picture is gone (" + (was || "no path") + "): the column's own author is asked to re-shoot it from the round's commit on the grey studio set (try " + r.reshoot.tries + " of " + RSH_TRIES + "); the re-score waits for it.");
  return true;
}

// pumpNoise's first step, outside roundsend.js's stamp (as2.js pumpReviewer calls it for a column with a check due): the picture must be there.
const rshPumpNoise0 = pumpNoise;
pumpNoise = async function (k, R, key) {
  const N = k && k.noise; if (!N || N.done) return rshPumpNoise0(k, R, key);
  const r = rshRound(k, N.round); if (!r || !r.capture || rshMech(k)) return rshPumpNoise0(k, R, key); // no picture recorded: as before
  if (r.reshoot && r.reshoot.state === "failed") { rshEnd(k, r, "its picture is gone and its author couldn't re-shoot it (" + (r.reshoot.why || "no reason given") + ")"); await save(); paint(k); return true; }
  const have = await rshHave(r.capture);
  if (have !== "missing") return rshPumpNoise0(k, R, key);
  if (!r.reshoot || r.reshoot.state === "done") r.reshoot = { state: "slot", tries: 0, from: r.capture || "", at: Date.now() };
  if ((+r.reshoot.tries || 0) >= RSH_TRIES) { r.reshoot.state = "failed"; r.reshoot.why = r.reshoot.why || "asked " + RSH_TRIES + " times without a re-shoot"; rshEnd(k, r, "its picture is gone and its author didn't re-shoot it in " + RSH_TRIES + " tries"); await save(); paint(k); return true; }
  const went = await rshAsk(k, r);
  await saveLoop(); await save(); paint(k);
  return went;
};

// A posted round waiting for its review: its picture must be there too, or the review is held and its author asked (the same re-shoot).
const rshPumpReviewer0 = pumpReviewer;
pumpReviewer = async function (k) {
  try {
    const q = k && loopCol(k) ? nextReviewItem(k) : null, r = q ? rshRound(k, q.round) : null, Rv = q ? revIf(k) : null;
    if (r && r.capture && r.score == null && !rshMech(k) && !(Rv && Rv.on && Rv.on.col === k.id)) {
      if (rshPending(r) || (r.reshoot && r.reshoot.state === "failed")) return; // held: the column says why
      if ((await rshHave(r.capture)) === "missing") {
        if (!r.reshoot || r.reshoot.state === "done") r.reshoot = { state: "slot", tries: 0, from: r.capture, at: Date.now(), review: true };
        if ((+r.reshoot.tries || 0) >= RSH_TRIES) { Object.assign(r.reshoot, { state: "failed", why: r.reshoot.why || "asked " + RSH_TRIES + " times without a re-shoot" }); alog(k.id, "reviewer", "Round " + r.n + "'s review is held: its picture is gone and its author didn't re-shoot it."); await save(); paint(k); return; }
        await rshAsk(k, r); await saveLoop(); await save(); paint(k); return;
      }
    }
  } catch (e) { /* the review goes as before */ }
  return rshPumpReviewer0.apply(this, arguments);
};

// The visible copy's scan: an ask that got no answer counts as a try and goes again (or fails after the last).
async function rshTick() {
  if (!VIEW) return;
  let ch = false; const now = Date.now();
  for (const k of S.cols) for (const r of (k.rounds || []).filter(rshPending)) {
    const X = r.reshoot, L = lcIf(k);
    const ended = L && L.id === X.to && !busySt(L.state) && L.handled > L.sentAt && now - (+X.askedAt || now) > RSH_TURN_GRACE;
    const gone = L && L.id === X.to && !liveSt(L.state);
    if (!(ended || gone || now - (+X.askedAt || now) > RSH_STUCK)) continue;
    const why = gone ? "its author was stopped before posting the re-shoot" : ended ? "its author ended its turn without posting the re-shoot" : "no re-shoot came back in " + Math.round(RSH_STUCK / 3600000) + " h";
    Object.assign(X, (+X.tries || 0) >= RSH_TRIES ? { state: "failed", why } : { state: "slot", why });
    alog(k.id, "author", "Round " + r.n + "'s re-shoot: " + why + (X.state === "failed" ? "; no more tries." : "; asked again on the next pass."));
    ch = true; paint(k);
  }
  if (ch) await save();
}

// reshoot_done: the column's author's answer. The picture must be at the round's own path, from the round's own commit.
async function reshootDoneAction(a) {
  const n = Math.round(+a.round || 0);
  const pre = await withState(() => { const k = resolveCol(a), r = rshRound(k, n); return k && r ? { id: k.id, path: rshPath(k, n), capture: r.capture || "" } : null; }, false);
  if (!pre) throw new Error("Column " + a.column + " has no round " + a.round + ".");
  let have = "unknown";
  if (!a.failed) {
    const got = projectRel(String(a.capture_path || ""));
    if (!got || got.toLowerCase() !== pre.path.toLowerCase()) throw new Error("capture_path must be " + pre.path + " (the round's own picture in the main project folder), not " + (a.capture_path || "nothing") + ".");
    if (!RSH_SHA.test(String(a.commit || ""))) throw new Error("commit is needed: the commit you rendered round " + n + " from.");
    have = await rshHave(pre.path, true);
    if (have === "missing") throw new Error("There is no " + pre.path + " in the project. Copy the re-shot picture there first, then post again.");
  }
  return withState(() => {
    const k = resolveCol(a), r = rshRound(k, n), X = r && r.reshoot;
    if (!r || !X || (X.state !== "asked" && X.state !== "slot")) throw new Error("Column " + k.id + " round " + n + " has no re-shoot waiting.");
    if (a.failed) {
      const why = clip(String(a.failed), 300);
      Object.assign(X, (+X.tries || 0) >= RSH_TRIES ? { state: "failed", why } : { state: "slot", why });
      alog(k.id, "author", "Round " + n + "'s re-shoot failed: " + why + (X.state === "failed" ? "." : "; asked again on the next pass."));
      paint(k);
      return { ok: true, column: k.id, round: n, state: X.state, next: "Recorded. End your turn." };
    }
    const commit = String(a.commit).toLowerCase(), own = RSH_SHA.test(String(r.commit || "")) ? String(r.commit).toLowerCase() : "";
    if (own && !(own.startsWith(commit) || commit.startsWith(own))) throw new Error("Round " + n + "'s commit is " + own + ": re-shoot that one, never another.");
    const now = Date.now(), from = X.from || r.capture || "";
    r.reshot = { from, at: now, commit, path: pre.path, ...(have === "ok" ? {} : { unchecked: true }) };
    r.capture = pre.path;
    Object.assign(X, { state: "done", at: now, commit, path: pre.path, why: "", steps: Array.isArray(a.steps) ? a.steps.slice(0, 8).map(s => clip(String(s), 200)) : [] });
    if (k.noise && !k.noise.done && k.noise.round === n) k.noise.at = now; // the re-score's own clock starts now
    delete RSH_SEEN[pre.path.toLowerCase()];
    alog(k.id, "author", "Round " + n + " re-shot from its commit " + commit.slice(0, 12) + " (" + pre.path + "): its re-score goes to the column's reviewer.");
    paint(k);
    return { ok: true, column: k.id, round: n, capture_path: pre.path, next: "Recorded: the tab sends round " + n + "'s re-score to the column's reviewer. Remove your re-shoot worktree, then end your turn." };
  }, true);
}

// What the column shows while a re-shoot is under way (or failed).
const rshTrialHtml0 = trialHtml;
trialHtml = function (k) {
  const r = ((k && k.rounds) || []).filter(x => x && x.reshoot && x.reshoot.state !== "done").pop(), X = r && r.reshoot;
  if (!X) return rshTrialHtml0(k);
  const what = X.review ? "review" : "re-score";
  const line = X.state === "failed" ? "Round " + r.n + "'s picture is gone and its author couldn't re-shoot it" + (X.why ? " (" + X.why + ")" : "") + ": its " + what + " can't go." : X.state === "asked" ? "Round " + r.n + "'s picture is gone: the column's author is re-shooting it from the round's commit (try " + X.tries + " of " + RSH_TRIES + "); the " + what + " waits for it." : "Round " + r.n + "'s picture is gone: the column's author will re-shoot it" + (X.why ? " (" + X.why + ")" : "") + ".";
  return rshTrialHtml0(k) + '<div class="step ' + (X.state === "failed" ? "warn" : "act") + '" data-reshoot>📷 <span>' + esc(line) + "</span></div>";
};

const rshAutoScanOnce0 = autoScanOnce;
autoScanOnce = async function (gen) { await rshAutoScanOnce0(gen); if (gen == null || gen === AS_GEN) { try { await rshTick(); } catch (e) { /* the next scan tries again */ } } };
if (window.evani && typeof window.evani.handleAction === "function") window.evani.handleAction("reshoot_done", a => reshootDoneAction(a || {}));
