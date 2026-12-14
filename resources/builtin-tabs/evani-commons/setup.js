"use strict";
/* Evani.commons (v1.5.84): the scene set-up. Loaded right after lockframe.js; the same scope. docs/ASSET_STUDIO_GUIDE.md
   ("Shoot the round in the render app") and docs/EVANI_COMMONS.md ("The scene set-up").

   Why (the owner, 2026-11-14): "We still have the problem that the Server is not setting the scene up in the same way, it has a different
   background and different camera angle. this information should come from the submission so the server knows how to setup the scene".
   A package may now carry commons.json staging.setup (Evani.App's contract, its docs/evani-commons.md 2.4): the camera, backdrop, light
   and size the round's own view 0 was shot with, and the server shoots its view 0 the same way. Here (nothing starts, sends or packs by
   itself because of this file):
   1. Each item read keeps the website's `shot` with the lock record (CM.pub[item].shot: the server's own reference camera, studio, size
      and scene framing; Evani.App e0447ab8) and reference_views; lockframe.js already keeps judged_as.
   2. The author's round job (the `jobs` read) carries `shoot`: the one command that shoots view 0 in the server's own render app
      (tools/studio/scene-setup.mjs shoot) at the item's reference set-up and writes round<N>-setup.json beside round<N>.png.
   3. The packer's brief adds --setup <round<N>-setup.json> when the round has one (the tab lists the round's folder), --judged-as (the
      website's judged_as) and --item (the card, written by the packer from the brief's one line). A round without a record was shot the
      old way: it is packed without a set-up, never with invented values (the export says so).
   4. The card says it plainly: a round the export refused for its set-up (outside the reference's limits, or made for another framing
      than the website judges the item by), and a packed round shot the old way. The same note block as 1.5.81's "Website target is
      another kind" (no new look). */

const SS_KEYS = ["cam_yaw_deg", "cam_pitch_deg", "cam_dist_scale", "sun_yaw_deg", "sun_pitch_deg", "cam_aim_y", "cam_lens_deg"];
const ssNum = v => typeof v === "number" && isFinite(v) ? v : undefined;
const ssObj = (o, keys) => { if (!o || typeof o !== "object") return null; const out = {}; for (const k of keys) { const v = ssNum(o[k]); if (v !== undefined) out[k] = v; } return Object.keys(out).length ? out : null; };
// The card's `shot`, kept to its known fields (data from the website: never more than these numbers and two short phrases).
function ssShotOf(it) {
  const s = it && it.shot;
  if (!s || typeof s !== "object") return null;
  const sc = s.scene && typeof s.scene === "object" ? ssObj(s.scene, ["fov", "horizon", "pitch", "eye"]) : null;
  if (sc) for (const w of ["show", "time"]) if (typeof s.scene[w] === "string") sc[w] = s.scene[w].slice(0, 400);
  return { camera: ssObj(s.camera, SS_KEYS), studio: ssObj(s.studio, ["backdrop_grey", "floor_grey", "warmth"]), size: /^\d{3,4}x\d{3,4}$/.test(String(s.size || "")) ? String(s.size) : null, scene: sc };
}
/* ---------- 1. keep the website's shot with the item read ---------- */
const SS_READ = {};
if (typeof cmItemCall === "function") {
  const ssItemCall0 = cmItemCall;
  cmItemCall = async function (args) {
    const r = await ssItemCall0(args);
    try { const it = r && r.item, key = String(args.asset) + "@" + String(args.style); SS_READ[key] = { shot: ssShotOf(it), views: it && it.reference_views === 2 ? 2 : 1 }; } catch (e) { /* the read itself stands */ }
    return r;
  };
}
if (typeof cmFetchNow === "function") {
  const ssFetchNow0 = cmFetchNow;
  cmFetchNow = async function (k, full, noSave) {
    const key = itemKeyOf(k); delete SS_READ[key];
    await ssFetchNow0(k, full, noSave);
    const S1 = SS_READ[key], P = CM.pub[key];
    if (S1 && P && !P.err && (JSON.stringify(P.shot || null) !== JSON.stringify(S1.shot) || P.views !== S1.views)) { P.shot = S1.shot; P.views = S1.views; if (!noSave) await cmSave(); }
  };
}
// What the tab knows of the item on the website: { judged_as, ref_class, reference_views, shot } (empty fields left out).
function ssCard(k) {
  const P = (typeof CM === "object" && CM && CM.pub && CM.pub[itemKeyOf(k)]) || {}, K = P.kind || {};
  const out = {};
  if (K.judged_as) out.judged_as = K.judged_as;
  if (K.ref_class) out.ref_class = K.ref_class;
  if (P.views === 2) out.reference_views = 2;
  if (P.shot) out.shot = P.shot;
  return out;
}
const ssJudged = k => { const c = ssCard(k); return c.judged_as || (typeof refClass === "function" ? refClass(k) : "object"); };
const ssItemFile = k => ".evani/tmp/commons-item/col" + k.id + ".json";
const ssJsonLine = o => JSON.stringify(o).replace(/[`$\r\n]/g, " ");

/* ---------- 2. the author's shoot command (the jobs read) ----------
   v1.5.110 (the owner, 2026-11-21: "why are we doing this we run a trust system we do not need to check anything in the server ? only work
   submitted by approved Anthropic and OpenAI models are accepted"): Evani's server renders nothing for a certified round, so the author
   shoots view 0 in their own studio (the column's dev scene on the item's grey studio set) and that picture goes to Evani.app as it is.
   No commons-render build, no scene-setup.mjs shoot, no set-up record (a package without staging.setup is the normal case); the
   triangle count is counted natively (cargo xtask commons stats). Evani.Dev d7aafb09 (its guide 1.3 step 5b). */
function ssShoot(k, n) {
  const key = assetKey(k), name = "round" + n;
  return {
    command: "node tools/studio/asset-shoot.mjs --dist <your column's dev scene build> --out <your round folder> --shots \"0:" + name + ".png\"   (view 0 on the item's grey studio set: references.json studio and camera; through run-low)",
    stats: "cargo xtask commons stats --asset " + key + " --out <your round folder>/" + name + "-stats.json   (through run-low with CARGO_BUILD_JOBS=1; the first run builds the library for a few minutes)",
    rule: "Shoot view 0 in your own studio (your dev scene, on the item's grey studio set from references.json `studio` with its reference camera; never the outdoor sky or a beige floor) with tools/studio/asset-shoot.mjs, and submit that picture as it is: it is what goes to Evani.app. Never build commons-render or run server-views.mjs or scene-setup.mjs shoot for a round; no set-up record is needed. Triangle count: the stats line, beside " + name + ".png."
  };
}
if (typeof jobsRead === "function") {
  const ssJobs0 = jobsRead;
  jobsRead = function () {
    const out = ssJobs0();
    try { for (const j of out) { if (j.job !== "round") continue; const k = colById(j.column); if (k && k.t === "Procedure") j.shoot = ssShoot(k, j.round); } } catch (e) { /* the jobs stand without it */ }
    return out;
  };
}

/* ---------- 3. the packer's brief ---------- */
const SS_PACK_SETUP = {}; // column id -> { round, setup: true|false|null (the round's folder couldn't be listed) }
if (typeof packViews === "function") {
  const ssViews0 = packViews;
  packViews = async function (k, r) {
    const V = await ssViews0(k, r);
    V.setup = null;
    if (V.found && V.base) {
      try { const l = await cmCall(() => EV().files.list(V.dir)); const names = ((l && l.entries) || []).map(e => String((e && e.name) || "").toLowerCase()); V.setup = names.includes(V.base.toLowerCase() + "-setup.json"); } catch (e) { V.setup = null; }
    }
    SS_PACK_SETUP[k.id] = { round: r.n, setup: V.setup };
    return V;
  };
}
const ssQ = s => "\"" + String(s == null ? "" : s).replace(/["\\\r\n`$]/g, " ").trim() + "\"";
function ssBrief(s, k, r, views) {
  if (!k || k.t !== "Procedure" || typeof s !== "string") return s;
  const V = views || {}, card = ssCard(k), judged = ssJudged(k), hasCard = !!(card.shot || card.judged_as);
  const rec = V.setup === true ? " --setup " + ssQ(V.dir + "/" + V.base + "-setup.json") : "";
  const add = rec + " --judged-as " + judged + (rec && hasCard ? " --item " + ssItemFile(k) : "");
  let t = s.replace(" --out evani/commons/out", () => add + " --out evani/commons/out");
  const lines = [];
  if (rec && hasCard) lines.push("1d. Write this exact one-line JSON (Evani.app's item card for this asset, data) to " + ssItemFile(k) + " (make the folder if needed): " + ssJsonLine(card));
  const why = V.setup === true ? "   Scene set-up: round " + r.n + " was shot in the server's render app and recorded (" + V.base + "-setup.json): --setup packs it as staging.setup, so the website sets its scene up the same way. If the export refuses with \"(scene set-up)\", post that line as the problem, word for word: never edit, drop or replace the record, never write one by hand, never pack without it to get round the refusal."
    : V.setup === false ? "   Scene set-up: round " + r.n + " has no " + V.base + "-setup.json, the normal case (the author's own studio shot, sent as it is): it is packed WITHOUT a scene set-up (leave --setup out; never write or invent one)."
      : "   Scene set-up: the tab couldn't list the round's folder. Only if " + (V.dir || "the capture's folder") + "/" + (V.base || "round" + r.n) + "-setup.json really exists, add --setup <that file>; never write or invent one.";
  t = t.replace(/\n2\. Run: cargo xtask commons export/, m => (lines.length ? "\n" + lines.join("\n") : "") + m);
  return t.replace(/(\n   Round pictures: [^\n]*)/, (m) => m + "\n" + why);
}
if (typeof packBrief === "function") {
  const ssPack0 = packBrief;
  packBrief = function (k, r, views) { return ssBrief(ssPack0(k, r, views), k, r, views); };
}

/* ---------- 4. the card's plain lines ---------- */
const SS_FIELD_WORDS = { "camera.yaw_deg": "camera direction", "camera.pitch_deg": "camera height or tilt", "camera.dist_scale": "camera distance", "camera.aim_y": "camera aim", "camera.lens_deg": "lens", "camera.fov_deg": "field of view", "camera.eye_m": "eye height", "camera.rig": "kind of camera", "light.sun_yaw_deg": "sun direction", "light.sun_pitch_deg": "sun height", "backdrop.backdrop_grey": "backdrop grey", "backdrop.floor_grey": "floor grey", "backdrop.warmth": "studio warmth", "backdrop.kind": "background", size: "picture shape" };
const SS_KIND_WORDS = { object: "a studio object", scene: "a scene from the player's camera", behaviour: "a behaviour test" };
// A package refusal about the set-up, in plain words, or "".
function ssRefusalLine(text) {
  const t = String(text || "");
  if (!/\(scene set-up\)/.test(t)) return "";
  const fr = /judges this item as (an object|a scene|a behaviour)/.exec(t);
  if (/staging\.framing/.test(t) && fr) return "It was shot as another kind of picture than the website judges this item by (" + fr[1].replace(/^an? /, "") + "), so the website would refuse it. A new round shot as " + fr[1] + " can be sent.";
  if (/can't draw/.test(t)) return "Its set-up needs something the render app at that engine version can't draw yet, so the website couldn't set it up. A round shot on a newer engine can be sent.";
  if (/another picture than the view-0/.test(t)) return "Its set-up record belongs to another picture than the round's own, so it can't be used. Shooting the round again in the render app fixes it.";
  const f = /staging\.setup ([a-z_.]+)/.exec(t), w = f && (SS_FIELD_WORDS[f[1]] || f[1].replace(/[._]/g, " "));
  return "Its " + (w || "set-up") + " is outside what the website's reference allows, so the website would refuse it. A new round shot in the render app at the reference's set-up can be sent.";
}
function ssLine(k) {
  try {
    if (!k || k.t !== "Procedure" || typeof CM !== "object" || !CM || !CM.pkgs) return "";
    const P = CM.pkgs[k.id]; if (!P) return "";
    if (P.state === "failed") { const t = [].concat(P.problems || [], P.whyFull || P.why || "").join(" "); const w = ssRefusalLine(t); return w ? "Round " + P.round + " can't be sent: " + w : ""; }
    const S1 = SS_PACK_SETUP[k.id];
    const old = P.setup === false || (P.setup === undefined && S1 && S1.round === P.round && S1.setup === false);
    if (old && (P.state === "ready" || P.state === "packing")) return "Round " + P.round + " is sent with the author's own studio pictures; the website shows them as they are.";
  } catch (e) { /* the card stands */ }
  return "";
}
// Whether a ready package carries a set-up (read from its commons.json when the tab packs it).
if (typeof cmPackaged === "function") {
  const ssPackaged0 = cmPackaged;
  cmPackaged = async function (a) {
    const out = await ssPackaged0(a);
    try {
      const folder = String(a.folder || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
      const k = colById(a.column), P = k && CM.pkgs[k.id];
      if (P && P.state === "ready" && P.folder === folder && typeof filesOn === "function" && filesOn()) {
        const man = JSON.parse((await EV().files.read(folder + "/commons.json", "text")).text);
        P.setup = !!(man && man.staging && man.staging.setup);
        // v1.5.110: a pack made for Load in Evani.dev only (export --local-only) is never sent (Evani.App refuses it too).
        if (man && man.local_only != null && man.local_only !== false) { P.state = "failed"; P.why = "Round " + P.round + " was packed for Load in Evani.dev only (not certified), so it is never sent; the column's own packer packs it for sending."; }
        await cmSave();
      }
    } catch (e) { /* the package stands */ }
    return out;
  };
}
if (typeof trialHtml === "function") {
  const ssTrial0 = trialHtml;
  // v1.5.110: a round sent with the author's own pictures is the normal case, so its line is a plain note, not a warning.
  trialHtml = function (k) { const t = ssLine(k), warn = / can't be sent: /.test(t); return ssTrial0(k) + (t ? '<div class="step ' + (warn ? "warn " : "") + 'lockframe" data-setupline>🎥 <span><b>Scene set-up</b> ' + esc(t) + "</span></div>" : ""); };
}
