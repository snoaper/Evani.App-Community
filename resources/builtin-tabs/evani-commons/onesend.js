"use strict";
/* Evani.commons (v1.5.63): ONE send button. Loaded after sendhold.js, before as4.js; the same scope.
   docs/EVANI_COMMONS.md section 5 ("One send button"), docs/ASSET_STUDIO_GUIDE.md 2.4.

   The owner (Chris, 2026-11-13, with a picture of Distance fog #77's Publishing panel: "Pack and send round 2", a greyed "Share to
   Evani.app" and "likely to pass: ... · pack it first"): "I thought we removed the need to Pack as obviously if you share you need to
   Pack". His answer to how it should be: "One button that packs and shares".
   The 5 Whys (2026-11-13): 1.5.51 (packsend.js) only renamed the Pack button to "Pack and send round N" and made its click pack and send
   through auto-send's queue; commons.js still drew the Share button, lit only once a package existed, and its hint "· pack it first".
   The removal existed, but it never removed the old row, so a round with nothing packed (here: queued behind the one test send) showed
   both. Beside it, a packer's last words were clipped to 200 characters when it ended without a package, so its reason was cut off.
   Now:
   1. One button, "Send round N to Evani.app", in place of Pack and Share. With nothing packed it packs, checks and sends in one go:
      auto-send's own queue (packsend.js "pack"): the packer, the checks when it posts (manifest, preflight, the reference), the junk
      check, then Evani.App's autoShare with its own share check. A package of this round that is still current (the same round, score
      and content, a reference that names its generator and Evani.app's locked one, not packed on an engine the server turned away) is
      reused: checked, then sent, with no new packer. Anything else is packed again.
   2. A send paused for the server, or already on its way, is never sent twice: the button is off and says why. (v1.5.108: there is no
      test send first any more, and no "Ask before sending" switch: a qualifying round always goes by itself.)
   4. A failed pack is never shared. Its whole reason is shown: the short line, then "more". An older failed pack of a round that a newer
      send has taken over gives way to that send's own line.
   Never: a send without its checks, a second send of a round on its way, a change to the send rule, the goal, the hold or the approval. */

const OS_ON_WAY = { queued: 1, packing: 1, packed: 1, sharing: 1, later: 1, card: 1 };
// The column's best round from a trusted reviewer (the only kind that is ever sent), or null.
const osRound = k => { const r = k && sendKind(k) ? cmBest(k) : null; return r && r.reviewer && r.reviewer.model ? r : null; };
const osLabel = n => "Send round " + n + " to Evani.app";
const OS_TITLE = "One click: the round is packed (a helper), checked and sent to Evani.app. The website still waits for Evani.app approval before it goes live.";

/* ---------- the whole reason of a failure ---------- */
// The full words kept beside a clipped line (commons.js whyFull), only when they are that line's own: every clipped part of the line is
// in them, in order. A newer failure with other words never shows an older one's.
function osFull(why, full) {
  const w = String(why || ""), f = String(full || "");
  if (!f || f === w || f.length <= w.replace(/…/g, "").length) return "";
  let at = 0;
  for (const part of w.split("…")) { if (!part) continue; const i = f.indexOf(part, at); if (i < 0 || (at === 0 && i !== 0)) return ""; at = i + part.length; }
  return f;
}
const osMore = full => full ? '<details class="cmmore" data-cm-more><summary>more</summary><div class="cmmore-t">' + esc(full) + "</div></details>" : "";

/* ---------- a package that is still current ---------- */
// An engine the server turned away for this item (its words name the engine commit).
function osEngineRefused(k, eng) {
  if (!eng) return false;
  return (typeof sentFor === "function" ? sentFor(k) : []).some(e => [e.why, e.whyFull, e.serverReason].concat((e.prev || []).map(p => p && p.why)).some(t => t && /engine/i.test(String(t)) && String(t).includes(eng)));
}
// The board column's package of round r when it can be sent as it is; null means pack again.
async function osPkgCurrent(k, r) {
  const pk = CM.pkgs[k.id];
  if (!pk || pk.state !== "ready" || !pk.folder || pk.round !== r.n || (pk.score != null && Number(pk.score) !== Number(r.score))) return null;
  if (!(typeof filesOn === "function" && filesOn())) return null; // it can't be read here: packed again
  const man = await psManifest(pk.folder);
  if (!man || !man.version || Number(man.version.round) !== r.n || !man.score || Number(man.score.value) !== Number(r.score)) return null;
  if (pk.hash && man.content_hash && String(man.content_hash) !== String(pk.hash)) return null;
  if (SHA_RE.test(String(r.commit || "")) && man.version.commit && String(man.version.commit) !== String(r.commit)) return null; // other content
  if ((await psRefProblems(pk.folder)).length) return null; // no generator, or not Evani.app's locked reference
  if (osEngineRefused(k, psEngine(man).slice(0, 12))) return null; // an engine the server can't build
  return pk;
}

/* ---------- the click ---------- */
const cmPackClickOS = cmPackClick;
cmPackClick = async function (k) {
  const r = osRound(k);
  if (!r || !commonsOn()) return cmPackClickOS(k); // a copy without the commons bridge: it packs only
  const key = sendKey(k, r), cur = CM.sent[key];
  if (cur && OS_ON_WAY[cur.state]) { paint(k); return; } // already on its way: never sent twice
  if (!cur || cur.state === "skip") {
    const pk = await osPkgCurrent(k, r);
    if (pk) {
      const P = CM.pub[itemKeyOf(k)], pub = P && P.published;
      queueSend(k, r, { key, published: pub ? pub.server_score : null }, "pack");
      Object.assign(CM.sent[key], { state: "packed", folder: pk.folder, hash: pk.hash, bytes: pk.bytes, pkg: Object.assign({}, pk), reused: Date.now(),
        why: "packed: round " + r.n + "'s package is still current (the same round and score, Evani.app's reference, an engine the server takes), so it is checked and sent with no new packing" });
      await cmSave(); paint(k);
      if (typeof autoScan === "function") autoScan();
      return;
    }
  }
  return cmPackClickOS(k);
};

/* ---------- the row: one button and one line ---------- */
function osRow(k) {
  const best = cmBest(k), on = commonsOn(), pk = CM.pkgs[k.id], P = CM.pub[itemKeyOf(k)];
  let attr = "data-cm-pack", label = osLabel(best ? best.n : ""), ok = false, why = "";
  const d = best ? srFor(k, best, P ? P.published || null : undefined) : null;
  const pkReady = !!(best && pk && pk.state === "ready" && pk.folder && pk.round === best.n);
  const pkPacking = !!(best && pk && pk.state === "packing" && pk.round === best.n);
  if (!best) why = trustedBest(k).why;
  else if (!on) { // a copy without the commons bridge: it can pack, never send
    label = pkPacking ? "Packing round " + best.n + "…" : "Pack round " + best.n; ok = !pkPacking;
    why = pkReady ? "packed (" + kb(pk.bytes) + "), not uploaded: sending comes with Evani.App's built-in Evani.commons tab" : d.reason + " · sending comes with Evani.App's built-in Evani.commons tab";
  } else {
    const e = CM.sent[sendKey(k, best)], v = e && typeof ssStateOf === "function" ? ssStateOf(e) : null, st = v ? (typeof SS_LABEL === "object" && SS_LABEL[v.state]) || v.state : "";
    if (!e || e.state === "skip") { ok = d.send; why = !d.send ? d.reason : d.reason + (pkReady ? " · its package is ready: one click checks and sends it" : " · one click packs, checks and sends it"); }
    else if (v && v.state === "paused") why = "Paused: " + v.why;
    else if (e.state === "needs-click") { attr = "data-cm-share"; ok = pkReady; why = "this Evani.App sends only on your click: press " + label; }
    else if (OS_ON_WAY[e.state]) { label = (e.state === "packing" ? "Packing" : "Sending") + " round " + best.n + "…"; why = "round " + best.n + " is on its way (" + String(st).toLowerCase() + "); it is never sent twice"; }
    else if (e.state === "failed" && v && (v.state === "failed" || v.state === "retrying")) { ok = true; why = v.state === "retrying" ? "your click tries round " + best.n + " again now" : "the last try failed (below): your click packs, checks and sends round " + best.n + " again"; }
    else if (e.state === "sent" && typeof psResendable === "function" && psResendable(k, best, e)) { ok = true; why = "your click sends round " + best.n + " again on the newest engine (" + psResendable(k, best, e) + ")"; }
    else why = "round " + best.n + ": " + String(st || e.state).toLowerCase() + " (its line below says where it is)";
  }
  return '<div class="cmrow"><button class="pri" ' + attr + (ok ? "" : " disabled") + ' title="' + esc(attr === "data-cm-share" ? "Sends the packed round " + (best ? best.n : "") + " to Evani.app: your click is the OK. The website still waits for Evani.app approval before it goes live." : on ? OS_TITLE : "A helper packs the round (no upload)") + '">' + esc(label) + '</button><span class="small" data-cm-why>' + esc(why) + "</span></div>";
}
// The row commons.js draws (Pack, Share and the line, in any of its versions): the first .cmrow that ends with the data-cm-why line.
const OS_ROW_RE = /<div class="cmrow">(?:(?!<div)[\s\S])*?<span class="small" data-cm-why>[\s\S]*?<\/span><\/div>/;
const OS_PKFAIL_RE = /<div class="small cmstate">(Packing failed: |Evani\.App found problems: )([\s\S]*?)<\/div>/;

const commonsBoxOS = commonsBox;
commonsBox = function (k) {
  let h = commonsBoxOS(k);
  if (!k || !sendKind(k) || !h) return h;
  const m = OS_ROW_RE.exec(h);
  if (m) h = h.slice(0, m.index) + osRow(k) + h.slice(m.index + m[0].length);
  const pk = CM.pkgs[k.id], best = cmBest(k);
  if (pk && (pk.state === "failed" || pk.state === "problems")) {
    // a send of that round took over after it (or failed with this same pack): its own line says where it is, once
    const e = (typeof sentFor === "function" ? sentFor(k) : []).find(x => x.round === pk.round && x.state !== "skip");
    if (e && (e.state === "failed" ? (e.endAt || e.at || 0) >= (pk.at || 0) : (e.at || 0) > (pk.at || 0))) h = h.replace(OS_PKFAIL_RE, "");
    else { const full = osFull(pk.why || (pk.problems || []).join("; "), pk.whyFull); if (full) h = h.replace(OS_PKFAIL_RE, (m0, a, b) => '<div class="small cmstate">' + a + b + osMore(full) + "</div>"); }
  }
  // the older words for the two buttons, in lines drawn elsewhere (auto-send's own words are unchanged in their files)
  const n = best ? best.n : "";
  return h.replace(/press Pack round (\d+), then Share to Evani\.app, to send it/gi, (x, r) => "press " + osLabel(r) + " to send it")
    .replace(/Press Pack, then Share( to Evani\.app)?, to (send it|try again)/g, (x, a, b) => "Press " + osLabel(n) + " to " + b)
    .replace(/press Share to Evani\.app to send round (\d+)/g, (x, r) => "press " + osLabel(r))
    .replace(/Pack and Share still work by hand/g, osLabel(n) + " still sends it by hand");
};

// The send's line: its whole reason behind "more" when its line was clipped.
const autoLineOS = autoLine;
autoLine = function (k) {
  const h = String(autoLineOS(k) || "").replace(/your Pack click/g, "your click"); // one button now: no "Pack" in its words
  if (!h || !k || typeof ssSendOf !== "function") return h;
  const e = ssSendOf(k), full = e && e.state === "failed" ? osFull(e.why, e.whyFull) : "";
  return full && /<\/div>$/.test(h) ? h.slice(0, -6) + osMore(full) + "</div>" : h;
};
