"use strict";
/* Evani.commons (v1.5.51): Pack sends in the same action. Loaded after lockref.js, before as4.js; the same scope.
   docs/EVANI_COMMONS.md section 5 ("Auto-send") and docs/ASSET_STUDIO_GUIDE.md 2.4.

   The owner (Chris, 2026-11-12, about packing and sending): "This should be one action not two buttons." Before, Pack started a packer and
   left a package "registered, not sent" until a second click on Share; packages sat there and never reached the website or his approval list.
   Now:
   1. Pack round N (his click) puts the round into auto-send's own queue (queueSend, via "pack"): the same packer, checks and Evani.App send
      as auto-send (autosend.js autoAdvance), so packing and sending are one action. His approval on the website is unchanged: every version
      still waits for his Approve there before it goes live.
   2. A package already packed and waiting for Share (CM.pkgs state "ready") for the column's best trusted round that nothing has tried to send
      yet (no send record, or only a skip), with nothing of that item on its way or sent, is handed to the same queue as "packed" and sent,
      when it passes the same share rule auto-send uses. A send that failed is tried again by sendstate.js's rules (v1.5.52: retries for
      failures that pass by themselves, the server's own re-check followed); after that its line says why, and Pack or Retry sends it again.
   3. Every send says its outcome on its column (autoLine): sent and held for his approval, refused or failed with the reason, or waiting with
      why. A round sent by his Pack click says so rather than "automatically".
   Only a trusted reviewer's round is ever packed (cmBest) and sent (2.4); nothing here changes the score rule or the server's own checks. */

const PS_VIA = { pack: 1, repack: 1 };
// The send record for k's round r, if any.
const psRec = (k, r) => CM.sent && CM.sent[sendKey(k, r)];

/* ---------- 1. Pack = pack and send ---------- */
const cmPackClick0 = cmPackClick;
cmPackClick = async function (k) {
  if (!k || !sendKind(k)) return cmPackClick0(k);
  const r = cmBest(k);
  if (!r || !r.reviewer || !r.reviewer.model) return cmPackClick0(k); // no trusted round: the old Pack (it does nothing either)
  await cmEnsureRun(); // inside his click: a run must be open for the packer to start
  const key = sendKey(k, r), cur = CM.sent[key];
  if (cur && cur.state !== "failed" && cur.state !== "skip") { paint(k); return; } // already on its way or sent: its line says where it is
  // v1.5.52 (sendstate.js): a "failed" record is read through its one state. The server holding it, or re-checking it by itself (its own
  // gap), is never sent again; a scheduled automatic try is brought forward to now; only a real failure is packed and sent afresh.
  if (cur && cur.state === "failed" && typeof ssStateOf === "function") {
    const v = ssStateOf(cur);
    if (v && v.state === "retrying" && cur.retry) { cur.retry.at = Date.now(); await cmSave(); paint(k); if (typeof autoScan === "function") autoScan(); return; }
    if (v && v.state !== "failed") { paint(k); return; }
  }
  const P = CM.pub[itemKeyOf(k)], pub = P && P.published;
  queueSend(k, r, { key, published: pub ? pub.server_score : null }, "pack");
  CM.sent[key].why = "queued: your Pack click packs round " + r.n + " and sends it in one go; its packer starts at the next free place";
  await cmSave(); paint(k);
  if (typeof autoScan === "function") autoScan();
};

/* ---------- 2. packages left waiting for Share ---------- */
async function psSendReady() {
  let changed = false;
  for (const k of S.cols) {
    if (!sendKind(k)) continue;
    const pk = CM.pkgs[k.id], r = cmBest(k);
    if (!pk || pk.state !== "ready" || !pk.folder || !r || pk.round !== r.n || !r.reviewer || !r.reviewer.model) continue;
    const key = sendKey(k, r), cur = CM.sent[key];
    if (cur && cur.state !== "skip") continue; // only a package nothing has tried to send: a failed send stays failed and shown (Pack sends it again)
    if (takenFor(itemKeyOf(k), key)) continue;
    const P = CM.pub[itemKeyOf(k)]; if (!cmSendArea(P)) continue; // v1.5.118: Official, Community, or a first version // the site must list it as official (as auto-send)
    const pub = P.published, g = srFor(k, r, pub || null); // v1.5.58: the one send rule (sendrule.js): reaches the goal, or beats what is online
    if (!g.send) continue;
    queueSend(k, r, { key, published: pub ? pub.server_score : null, rule: g.by }, "pack");
    const e = CM.sent[key];
    Object.assign(e, { state: "packed", folder: pk.folder, hash: pk.hash, bytes: pk.bytes, pkg: Object.assign({}, pk), psReady: Date.now(), why: "packed: the package waiting for Share is sent now (Pack and Share are one action)" });
    changed = true;
  }
  if (changed) { await cmSave(); S.cols.forEach(paint); }
  return changed;
}

/* ---------- the packer's answer: no "press Share" for a round that sends by itself ---------- */
const cmPackaged0 = cmPackaged;
cmPackaged = async function (a) {
  const out = await cmPackaged0(a);
  if (out && out.ok && out.share && /press Share/i.test(out.share)) {
    const s = Object.keys(CM.sent || {}).map(x => CM.sent[x]).find(e => e && e.col === a.column && e.round === a.round && PS_VIA[e.via]);
    if (s) out.share = "The tab sends it to Evani.app by itself now (Pack sends in the same action). End your turn.";
  }
  return out;
};

/* ---------- 3. the column's line ---------- */
const autoLine0 = autoLine;
autoLine = function (k) {
  const h = autoLine0(k), e = typeof sentFor === "function" ? sentFor(k)[0] : null;
  if (!e || e.via !== "pack") return h;
  return h.replace(/ to Evani\.app automatically\./, " to Evani.app (your Pack click: packed and sent in one go).").replace(/▶ Sending (.*?) automatically:/, "▶ Sending $1 (packed and sent in one go):").replace(/! Auto-send of /, "! Sending ");
};

// The button says what one click does now.
const commonsBox0 = commonsBox;
commonsBox = function (k) {
  const h = commonsBox0(k);
  return k && sendKind(k) ? h.replace(/>Pack round (\d*)</, ">Pack and send round $1<").replace("A helper packs round", "One click: a helper packs round").replace("(code and pictures, no upload)", "(code and pictures), then Evani.App sends it; the website still waits for Evani.app approval") : h;
};

const autoScanOnce1 = autoScanOnce;
autoScanOnce = async function (gen) { await autoScanOnce1(gen); if (gen == null || gen === AS_GEN) { try { await psSendReady(); } catch (e) { /* the next scan tries again */ } } };

/* ---------- 4. v1.5.56: Pack on a round that is already live sends it again, on the newest engine ---------- */
/* 2026-11-12 (Pebbles #71, the owner: "and neither does the publish work"). Round 3 (4.0) was sent on 2026-11-10 and went live on Evani.app
   as version 479c7e1bfeaf, but the server scored it 3.0: it rendered on that version's engine (dd39fcef), before the grey-studio camera fix
   (c2b7dc05). The panel then said "likely to pass: 4.0 beats the published 3.0 · pack it first" and the button "Pack and send round 3", yet
   the click did nothing: Pack returned at once for a round whose send is "sent", whatever happened to it afterwards. A package of round 3 on
   the newer engine was packed by hand (c7bc07ceb15c), but without the reference's generator and with the preview's hash instead of the
   locked one, so Evani.App's own check refused it ("The reference needs the generator that made it") and Share went grey: no way out.
   Now:
   1. Pack (the owner's click only) on a round whose earlier send is settled on the server (live, or refused for good) and that still passes
      the share rule against what is published (the owner approves it on the website) packs that round again and sends it: auto-send's own queue,
      via "resend", the earlier send kept in prev. A send still in the server's hands (queued, checking, held, waiting for the server) is
      never sent twice, and nothing automatic ever re-sends.
   2. The engine: the server renders a version on its own engine base, so the same round on the same base would score the same. The newest
      package of that round in the project packed on another engine (its commons.json version.commit) is used; otherwise the packer merges
      the main branch into the round's commit on its own branch first and packs that.
   3. A posted package whose reference names no generator, or (a locked item) doesn't name Evani.app's locked reference, is refused when the
      packer posts it, with the reason and the fix, instead of failing later at Evani.App's share check. */
const PS_SETTLED = { live: 1, refused: 1 };
async function psManifest(folder) {
  if (!folder || typeof filesOn !== "function" || !filesOn()) return null;
  try { const f = await EV().files.read(String(folder).replace(/\/+$/, "") + "/commons.json", "text"); return JSON.parse(f.text); } catch (e) { return null; }
}
const psEngine = m => String((m && m.engine && m.engine.commit) || "");
const psFolderOf = e => String((e && (e.folder || (e.pkg && e.pkg.folder))) || "");
// Why a round's earlier send may be sent again on the owner's click, or "" when it may not.
function psResendable(k, r, cur) {
  if (!cur || cur.state !== "sent" || typeof ssStateOf !== "function") return "";
  const v = ssStateOf(cur); if (!v || !PS_SETTLED[v.state]) return "";
  const P = CM.pub && CM.pub[itemKeyOf(k)]; if (!cmSendArea(P)) return ""; // v1.5.118
  const pub = P.published, g = cmGate(r.score, true, pub ? (pub.server_score == null ? 0 : pub.server_score) : null, P.floor);
  if (!g.likely) return "";
  return (v.state === "live" ? "it is live" + (pub && pub.server_score != null ? " at the server's " + Number(pub.server_score).toFixed(1) : "") : "the server refused it") + "; " + g.reason.replace(/^likely to pass: /, "");
}
const cmPackClick1 = cmPackClick;
cmPackClick = async function (k) {
  const r = k && sendKind(k) ? cmBest(k) : null;
  const key = r && r.reviewer && r.reviewer.model ? sendKey(k, r) : "", cur = key ? CM.sent[key] : null, why = cur ? psResendable(k, r, cur) : "";
  if (!why) return cmPackClick1(k);
  await cmEnsureRun(); // inside his click: a run must be open for the packer to start
  const was = await psManifest(psFolderOf(cur)), oldEngine = psEngine(was);
  // The newest package of this round in the project, on another engine than the earlier send's: its commit is the round on that engine.
  const pk = CM.pkgs[k.id], man = pk && pk.round === r.n ? await psManifest(pk.folder) : null;
  const onNew = !!(man && man.version && man.version.round === r.n && man.score && Number(man.score.value) === Number(r.score) && SHA_RE.test(String(man.version.commit || "")) && psEngine(man) && psEngine(man) !== oldEngine);
  const r2 = Object.assign({}, r, onNew ? { commit: String(man.version.commit) } : {});
  const P = CM.pub[itemKeyOf(k)], pub = P && P.published;
  const earlier = { version: (psFolderOf(cur).match(/-([0-9a-f]{12})$/) || [])[1] || "", engine: oldEngine.slice(0, 12), submission: String(cur.submission || "") };
  queueSend(k, r2, { key, published: pub ? pub.server_score : null }, "resend");
  const e = CM.sent[key];
  e.resend = Object.assign({ at: Date.now(), onNew }, earlier);
  e.why = "queued: your Pack click sends round " + r.n + " again (" + why + "), packed on the newest engine" + (onNew ? " (" + String(man.version.commit).slice(0, 12) + ", engine " + psEngine(man).slice(0, 12) + ")" : "") + "; its packer starts at the next free place";
  // The stale package box (a package Evani.App refused) gives way to the send's own line.
  if (CM.pkgs[k.id] && CM.pkgs[k.id].round === r.n && !/^(packing|sharing)$/.test(CM.pkgs[k.id].state)) delete CM.pkgs[k.id];
  await cmSave(); paint(k);
  if (typeof autoScan === "function") autoScan();
};
// The packer's brief for a re-send: the round goes onto the newest engine (unless the send already carries such a commit).
const packBrief1 = packBrief;
packBrief = function (k, r, views) {
  const s = packBrief1(k, r, views);
  const e = k && r && CM.sent ? CM.sent[sendKey(k, r)] : null;
  if (!e || e.via !== "resend" || !e.resend) return s;
  const head = "RE-SEND: round " + r.n + " is already on Evani.app" + (e.resend.version ? " as version " + e.resend.version : "") + (e.resend.engine ? ", built on engine " + e.resend.engine : "") + ". The owner pressed Pack to send it again: the server renders and scores a version on its own engine base, so it must be packed on the newest one.";
  const step = e.resend.onNew
    ? "1a. The commit above already has the round on a newer engine base: use it as it is."
    : "1a. Put the round on the newest engine first: git worktree add .evani/worktrees/resend-" + k.id + "-r" + r.n + " -b commons/resend/" + libKey(k) + "-" + canonStyle(k.style) + "-r" + r.n + " <that commit>; in that folder run git merge --no-edit " + branchWord() + "; then git worktree remove that folder (the branch stays). A clash: git merge --abort, post the clash as the problem, word for word, and change nothing else. Use the merge commit as <that commit> in step 2 (its engine base is then the newest of " + branchWord() + ").";
  return s.replace(/\nSTEPS \(/, () => "\n" + head + "\n\nSTEPS (").replace(/\n(1b\. Write this exact|2\. Run: cargo xtask commons export)/, (m0, m1) => "\n" + step + "\n" + m1);
};
// A posted package that Evani.App's share check (or the server) would refuse for its reference is refused now, with the fix.
async function psRefProblems(folder) {
  const m = PKG_DIR.exec(String(folder || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")); if (!m) return [];
  const man = await psManifest(m[0]); if (!man || !man.reference || !man.reference.file) return [];
  const R = man.reference, out = [], P = CM.pub && CM.pub[m[1]], locked = P && /^[0-9a-f]{64}$/.test(String(P.ref || "")) ? String(P.ref) : "";
  if (!String(R.generator || "").trim()) out.push("the package's reference names no generator (Evani.App refuses it: \"The reference needs the generator that made it\"): pack it again with --reference-generator as the brief gives it");
  if (locked && String(R.sha256 || "") !== locked) out.push("the package names the reference " + String(R.sha256 || "?").slice(0, 12) + ", not Evani.app's locked " + locked.slice(0, 12) + " (the server refuses another reference): pack it again with --reference and --locked-sha256 " + locked + " as the brief gives them");
  return out;
}
const cmPackaged1 = cmPackaged;
cmPackaged = async function (a) {
  if (a && a.folder && !(Array.isArray(a.problems) && a.problems.length)) {
    await cmLoad(); // the item's locked hash (CM.pub) as stored
    const probs = await psRefProblems(a.folder);
    if (probs.length) {
      await cmPackaged1({ column: a.column, round: a.round, problems: probs }); // recorded as the round's failure: its column's line says why
      throw new Error("Not taken: " + probs.join("; ") + ". Nothing was sent.");
    }
  }
  return cmPackaged1(a);
};
