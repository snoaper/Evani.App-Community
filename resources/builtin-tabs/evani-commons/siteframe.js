"use strict";
/* Evani.commons (v1.5.87): the website's stored framing is the ONE source of a scene's camera and reference words. Loaded right after
   setup.js; the same scope. docs/ASSET_STUDIO_GUIDE.md ("The locked reference") and docs/EVANI_COMMONS.md ("The scene set-up").

   Why (the owner, 2026-11-14): "We still have the problem that the Server is not setting the scene up in the same way, it has a different
   background and different camera angle. this information should come from the submission so the server knows how to setup the scene".
   The tab, its catalogue and its shoot tool each worked a scene's camera (field of view, horizon, tilt, picture size) and its reference
   words out for themselves, and they disagreed with the website in places (1.5.83 told five two-view items "tilted down about 7 degrees",
   right only for Rolling hills). Now, for an item the website has:
   1. Camera numbers come from the card's `shot` (setup.js keeps it: CM.pub[item].shot): the shoot command's --item file, the packer's
      card file and the card's field of view. tools/studio/scene-setup.mjs takes them from that file first.
   2. The reference words are the website's LOCKED PROMPT when the item has a lock read for the same hash (kept here with the lock:
      CM.pub[item].lockPrompt = { sha, text }): the reference prompt the card shows and the jobs read gives (refPrompt), the camera line
      in the author's and the reviewer's briefs, and a two-view item's inside-panel words, which are its own player-camera clause. So the
      tab and the website can never word the target differently, and a correction on the website arrives by itself with its next lock.
      A lock held for another framing (lockframe.js) is never used: the column keeps its own target and words.
   3. Without a card or a lock (no Evani.commons, an older Evani.App, an item the website doesn't have) the tab's own words and the
      catalogue's camera are the fallback (ref_classes.json, its measured picture sizes in ref_sizes), and the card says so in its
      reference prompt line: "the tab's own words".
   4. A two-view item (overview | inside in one picture) has no scene set-up in set-up v1 (tools/studio/scene-setup.mjs refuses it): its
      round job carries no `shoot`, only `shoot_note` saying it is shot and packed the usual way. */

/* ---------- 1. keep the locked prompt with the lock (the item read) ---------- */
const SF_MAX = 8000;
const SF_READ = {};
if (typeof cmItemCall === "function") {
  const sfItemCall0 = cmItemCall;
  cmItemCall = async function (args) {
    const r = await sfItemCall0(args);
    try {
      const it = r && r.item, key = String(args.asset) + "@" + String(args.style), sha = typeof lockedRefOf === "function" ? lockedRefOf(it) : "";
      const text = it && typeof it.prompt === "string" ? it.prompt.replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").trim().slice(0, SF_MAX) : "";
      SF_READ[key] = sha && text ? { sha, text } : null;
    } catch (e) { /* the read itself stands */ }
    return r;
  };
}
if (typeof cmFetchNow === "function") {
  const sfFetchNow0 = cmFetchNow;
  cmFetchNow = async function (k, full, noSave) {
    const key = itemKeyOf(k); delete SF_READ[key];
    await sfFetchNow0(k, full, noSave);
    if (!(key in SF_READ)) return; // no item read happened (an error, or nothing to read): keep what the tab had
    const L = SF_READ[key], P = CM.pub[key];
    if (!P || P.err) return;
    const want = L && P.ref === L.sha ? L : null;
    if (JSON.stringify(P.lockPrompt || null) !== JSON.stringify(want)) { if (want) P.lockPrompt = want; else delete P.lockPrompt; if (!noSave) await cmSave(); }
  };
}

/* ---------- what the tab knows of the item's framing on the website ---------- */
// The player-camera clause of a prompt (as Evani.App's promptFraming reads it: the LAST "standing player's eye height", up to the first
// ":", ";" or ". "): { text, aim, fov, horizon }, or null. A two-view prompt's overview clause is never read.
function sfClause(prompt) {
  const p = String(prompt || ""), all = [...p.matchAll(/standing player[’']s eye height/gi)];
  if (!all.length) return null;
  const rest = p.slice(all[all.length - 1].index), end = rest.search(/[:;]|\.\s/), text = (end > 0 ? rest.slice(0, end) : rest).trim();
  const fm = /(\d{2,3})[ -]degrees? horizontal field of view/i.exec(text);
  const head = /^standing player[’']s eye height \([^)]*\)(?: on the ground)?,?\s*/i.exec(text);
  const aim = head && fm ? text.slice(head[0].length, fm.index).replace(/,\s*$/, "").trim() : "";
  const hz = /\bhorizon\b\s*/i.exec(text);
  return { text, aim, fov: fm ? Number(fm[1]) : null, horizon: hz ? text.slice(hz.index + hz[0].length).trim() : "" };
}
// { prompt, clause, shot, scene, views } for a procedural item the website has (prompt "" when it has no lock prompt for the hash the tab
// holds, or the lock is held for another framing), else null.
function sfSite(k) {
  try {
    if (!k || !sendKind(k) || typeof CM !== "object" || !CM || !CM.pub) return null;
    const P = CM.pub[itemKeyOf(k)]; if (!P || P.err) return null;
    const held = typeof lfHeld === "function" && lfHeld(k), L = P.lockPrompt;
    const prompt = !held && L && L.sha && L.sha === P.ref && typeof L.text === "string" && L.text.trim() ? L.text : "";
    const sc = P.shot && P.shot.scene && typeof P.shot.scene === "object" ? P.shot.scene : null;
    return { prompt, clause: prompt ? sfClause(prompt) : null, shot: P.shot || null, scene: sc, views: P.views === 2 ? 2 : 1 };
  } catch (e) { return null; }
}
// Where the column's reference words come from: "website" (the locked prompt) or "tab" (the tab's own: the fallback).
const sfWordsFrom = k => { const s = sfSite(k); return s && s.prompt ? "website" : "tab"; };

/* ---------- 2. the reference words: the locked prompt ---------- */
if (typeof refPrompt === "function") {
  const sfRefPrompt0 = refPrompt;
  refPrompt = function (k) { const s = sfSite(k); return s && s.prompt ? s.prompt : sfRefPrompt0(k); };
}
// A two-view item's inside panel: the locked prompt's own player clause (its aim, field of view and horizon words).
if (typeof refViews === "function") {
  const sfViews0 = refViews;
  refViews = function (k) {
    const vs = sfViews0(k), s = vs.length > 1 ? sfSite(k) : null, C = s && s.clause;
    if (!C) return vs;
    return vs.map(v => {
      if (v.id !== "player-inside") return v;
      const V = ((RCLS && RCLS.viewpoints) || {})[v.id] || {}, fov = C.fov || v.camera.fov, aim = C.aim || v.aim;
      return Object.assign({}, v, { camera: Object.assign({}, v.camera, { fov }), aim, horizon: C.horizon || v.horizon, short: rcFill(V.short || "", { fov, aim }), site: true });
    });
  };
}
// The camera line of a one-view scene (or a staged item) in the author's and the reviewer's briefs: the locked prompt's own clause.
if (typeof classBriefLines === "function") {
  const sfBrief0 = classBriefLines;
  classBriefLines = function (k, role) {
    const out = sfBrief0(k, role), s = sfSite(k), C = s && s.clause;
    if (!C || (typeof multiView === "function" && multiView(k))) return out;
    return out.map(x => /^Camera: a standing player's eye height \(1\.7 m\), /.test(x) ? "Camera (Evani.app's locked reference words): a " + C.text + "." + (/\. Show: /.test(x) ? x.slice(x.indexOf(". Show: ") + 1) : "") : x);
  };
}

/* ---------- 3. the card: where the words and the field of view come from ---------- */
if (typeof refPromptLine === "function") {
  const sfLine0 = refPromptLine;
  refPromptLine = function (k) {
    const h = sfLine0(k); if (!h || !k || !sendKind(k)) return h;
    const site = sfWordsFrom(k) === "website", own = typeof savedRefPrompt === "function" && !!savedRefPrompt(k);
    const tag = site ? "Evani.app's locked words" : "the tab's own words" + (own ? ", edited" : "");
    const why = site ? "The reference words are Evani.app's own locked prompt for this item: the website judges rounds against them, so the tab uses them word for word." : "Evani.app has no locked prompt for this item here (or this Evani.App doesn't send one), so these words are the tab's own, from its catalogue.";
    return h.replace(/<summary class="small">Reference prompt(?: · edited)?<\/summary>/, '<summary class="small" title="' + esc(why) + '" data-refwords="' + (site ? "website" : "tab") + '">Reference prompt · ' + esc(tag) + "</summary>");
  };
}
// The reference box's "(eye height, N° view)": the card's field of view when the website gives the scene framing.
if (typeof classBox === "function") {
  const sfBox0 = classBox;
  classBox = function (k) {
    const h = sfBox0(k), s = sfSite(k), fov = s && s.scene && typeof s.scene.fov === "number" ? s.scene.fov : null;
    return fov == null ? h : h.replace(/\(eye height, \d+(?:\.\d+)?° view\)/, "(eye height, " + fov + "° view)");
  };
}

/* ---------- 4. the jobs read: where the words come from; no set-up for a two-view item ---------- */
if (typeof jobsRead === "function") {
  const sfJobs0 = jobsRead;
  jobsRead = function () {
    const out = sfJobs0();
    try {
      for (const j of out) {
        const k = colById(j.column); if (!k || !sendKind(k)) continue;
        j.reference_words = sfWordsFrom(k);
        if (j.job === "round" && j.shoot && typeof multiView === "function" && multiView(k)) {
          delete j.shoot;
          j.shoot_note = "This item's reference is two views in one picture: the scene set-up v1 has none for it. Shoot the round the usual way (both panels side by side, tools/studio/shot-sheet.mjs) and pack it without --setup.";
        }
      }
    } catch (e) { /* the jobs stand without it */ }
    return out;
  };
}
