"use strict";
/* Evani.commons (v1.5.58): qualifying rounds are sent with no asking. Loaded after sendstate.js and lockaudit.js, before
   as4.js (boot); the same scope. The rule itself is sendrule.js (one pure function); this file makes every path use it and removes the
   points where a qualifying round waited for a press. docs/ASSET_STUDIO_GUIDE.md 2.4 and 2.6, docs/EVANI_COMMONS.md section 5.

   The owner (Chris, 2026-11-12): "everything that gets to the target goal or higher than what is already online is automatically
   submitted, no need to ask, the agent should just do it. No asking me whatsoever. And then I can go online and approve it."
   The 5 Whys (2026-11-12, from the tab's real records):
   A. A send waits for its packer, a packer starts only inside an open run, and the tab closed the run the moment no column was working:
      reaching the goal is what stops a column, so the run closed just before the send needed it ("queued: waiting for an open run (Go...)").
   B. There was no single send rule: auto-send, the packages waiting for Share and the Share hint each had an older variant (higher than
      what is online only; a categories round only when it won the closer check), and none knew the column's goal.
   C. A send the server can't take yet (its engine version isn't vouched) was left for the owner's Retry.
   Now:
   1. ONE rule (sendRule): cmGate (the hint, the "commons" read), autoDecide (auto-send and the catch-up), psSendReady and lockref.js all
      ask it with the column's goal. autosend.js's own autoDecide and commons.js's cmGate stay as the fallback if this file didn't load.
   2. The run stays open while a send is waiting to be packed or a just-scored round is still undecided (sendsNeedRun, asked by as2.js
      maybeEndRun), and a send that finds no run opens one itself when Evani.App offers that without a click (abilities().run.purposes
      includes "commons-send"; asked of the Evani.App project 2026-11-12). Otherwise it goes with the next open run. Never a prompt.
   3. (v1.5.108) No switch: the "Ask before sending" switch at the top right and the gear's checkbox are gone. The owner, 2026-11-21:
      "if you beat the website, yours automatically gets submitted, and it's not about asking. This is one of the things that people
      sign up to when they install Evani.app." A qualifying round is always sent; it still waits for approval on the website.
   4. Older finished rounds that qualify are queued once when this version first runs (the backlog; the owner, 2026-11-12: "Yes, send
      the older ones too"; switch S.settings.backlog, on by default): commons_catchup's own list in its "backlog" mode. A round the
      server already has, one the server or the pack check refused for good, and one on its way are never queued again.
   5. A server that can't be reached after the retries files an error report through Evani.App (evani.commons.reportError, when this
      Evani.App has it) and shows Failed with Retry; the report's outcome is on the send and in the commons_status read.
   Never: an upload outside Evani.App's own autoShare, a skipped pack check, an approval (the owner approves on the website), a prompt. */

const SR_BACKLOG_PASS = 1; // raise it to run the backlog pass once more for everyone
const SR_RUN_HOLD = 60 * 60000, SR_DECIDE_HOLD = 5 * 60000, SR_RUN_TRY_EVERY = 5 * 60000;

/* ---------- the rule, for a column ---------- */
const srGoalOf = k => { try { const g = typeof goal === "function" && k ? goal(k) : S && S.settings ? +S.settings.goal : null; return typeof g === "number" && isFinite(g) ? g : null; } catch (e) { return null; } };
// pub: undefined (Evani.app not read), null (nothing published) or the published version as cmPubOf keeps it.
function srFor(k, r, pub) { return sendRule(sendRuleInput(r, srGoalOf(k), pub)); }
function srGoalMet(k, r) { try { return !!sendRule(sendRuleInput(r, srGoalOf(k), undefined)).goalMet; } catch (e) { return false; } }
// A send record's number out of 100 (older records: their stars x 20).
const srRecPts = e => (e && typeof e.pts === "number" ? e.pts : e && e.snap && e.snap.rounds && e.snap.rounds[0] ? sendPoints(e.snap.rounds[0]) : e && e.score != null ? e.score * 20 : -1);

/* ---------- the hint: cmGate asks the rule (commons.js commonsBox and cmRead, lockref.js, older callers) ---------- */
let SR_K = null; // the column whose box is being drawn (commonsBox is synchronous), for callers that don't pass a goal
const cmGateOld = cmGate;
cmGate = function (score, independent, published, _floor, cat, pubCats, goalStars) {
  const c = cat && cat.total != null && isFinite(+cat.total) ? cat : null;
  const d = sendRule({ stars: score, total: c ? +c.total : null, cats: c ? c.scores || null : null, goal: goalStars !== undefined ? goalStars : SR_K ? srGoalOf(SR_K) : null, independent: !!independent,
    published: published === undefined ? undefined : published === null ? null : { stars: published, cats: pubCats || null } });
  return { likely: d.send, reason: d.reason, by: d.by };
};
const commonsBoxSR = commonsBox;
commonsBox = function (k) {
  const was = SR_K; SR_K = k;
  try { return commonsBoxSR(k); } finally { SR_K = was; }
};
const cmReadSR = cmRead;
cmRead = function () {
  return cmReadSR().map(row => {
    const k = colById(row.column); if (!k) return row;
    const P = CM.pub[itemKeyOf(k)], best = cmBest(k), d = srFor(k, best, P ? P.published || null : undefined), g = srGoalOf(k);
    return Object.assign(row, { likely_to_pass: d.send, reason: d.reason, rule: d.by, goal: g, goal_total: g == null ? null : g * 20, best_total: best ? sendPoints(best) : null });
  });
};

/* ---------- the decision (auto-send, the catch-up, the backlog): one rule ---------- */
// Returns { state: "off" | "skip" | "send" | "done", why, key?, round?, score?, model?, published?, rule? }.
const autoDecideOld = autoDecide;
autoDecide = async function (k, opts) {
  const O = opts || {};
  if (k && k.t === "Mine") return { state: "skip", why: "not sent: My items stay on this computer and are never shared" };
  if (!k || !sendKind(k)) return { state: "skip", why: k && k.t === "Mechanic" ? "not sent yet: a mechanic is code with no reference picture, and the engine's packer can't pack it yet" : "not sent: only models, scenes, behaviours, materials and mixes go to Evani.app" }; // v1.5.107 (sendkind.js)
  const T = trustedBest(k);
  if (!T.best) return { state: "skip", why: T.why };
  const r = T.best, key = sendKey(k, r), base = { key, round: r.n, score: r.score, model: r.reviewer.model }, item = itemKeyOf(k), was = CM.sent[key];
  const gone = typeof shGoneSent === "function" && shGoneSent(was); // the owner withdrew that submission (sendhold.js): the round is sent again
  if (was && !gone && (!O.rerun || (was.state === "sent" && !(O.reopen && O.reopen.has(key))))) return Object.assign({ state: "done", why: "" }, base);
  const tk = O.rerun ? null : takenFor(item, key); // only a strictly better round goes after one already sent or on its way
  if (tk && !(sendPoints(r) > srRecPts(tk))) return Object.assign({ state: "skip", why: "not sent: round " + tk.round + " of " + item + " (" + Number(tk.score).toFixed(1) + ") is already " + (tk.state === "sent" ? "sent" : "on its way") + "; only a higher score sends again" }, base);
  if (!validAsset(k.t, k.c, k.n)) return Object.assign({ state: "skip", why: "not sent: " + k.n + " isn't in the official catalogue (user and community assets are never sent)" }, base);
  if (!commonsOn()) return Object.assign({ state: "skip", why: "not sent: sending needs Evani.App's built-in Evani.commons tab" }, base);
  let P = CM.pub[item];
  if (!P || Date.now() - (P.at || 0) > PUB_EVERY || (!P.full && !P.err) || (P.err && Date.now() - (P.at || 0) > 60000)) { await within(cmFetch(k, true, true), 45000); P = CM.pub[item]; }
  if (!P) return Object.assign({ state: "skip", why: "not sent: Evani.app couldn't be checked" }, base);
  if (P.err) { const down = typeof cmDown === "function" && cmDown(P.err); if (down) srDownSeen(item, r.n, P.err); return Object.assign({ state: "skip", why: down ? "not sent yet: Evani.app isn't answering right now (" + clip(P.err, 80) + "); the next check tries again" : "not sent: Evani.app answered \"" + P.err + "\"" }, base); }
  srDownOver();
  if (!cmSendArea(P)) return Object.assign({ state: "skip", why: cmAreaWords(item, P) }, base); // v1.5.118: Official, Community, or a first version
  const pub = P.published, d = srFor(k, r, pub || null), core = d.reason.replace(/^likely to pass: /, "");
  if (!d.send) return Object.assign({ state: "skip", why: "not sent: " + d.reason }, base);
  return Object.assign({ state: "send", why: core, published: pub ? pub.server_score : null, rule: d.by }, base);
};
// Every queued send carries its number out of 100, the goal it was judged against and which half of the rule sent it.
const queueSendSR = queueSend;
queueSend = function (k, r, d, via) {
  queueSendSR(k, r, d, via);
  const e = CM.sent[d.key]; if (!e) return;
  e.pts = sendPoints(r); const g = srGoalOf(k); if (g != null) e.goal = g;
  const rule = d.rule || (() => { const P = CM.pub[itemKeyOf(k)], x = srFor(k, r, P ? P.published || null : undefined); return x.send ? x.by : ""; })();
  if (rule) e.rule = rule;
};
// What Evani.App's autoShare is also told (it ignores what it doesn't know): the goal, the round's total and which half of the rule.
function srShareExtra(e) { return e ? Object.assign({}, typeof e.goal === "number" ? { goal: e.goal, goal_100: Math.round(e.goal * 20) } : {}, typeof e.pts === "number" && e.pts >= 0 ? { total: e.pts } : {}, e.rule ? { rule: e.rule } : {}) : {}; }
const SR_RULE_WORDS = { goal: "it reaches the goal", beats: "it beats the version on Evani.app", first: "nothing is published yet" };

/* ---------- the run: kept open for a waiting send, opened without a click where Evani.App offers it ---------- */
// as2.js maybeEndRun asks this before it ends the run: a send still to pack, or a round just scored that isn't decided yet.
function sendsNeedRun() {
  try {
    if (typeof shReady === "function" && !shReady()) return false; // paused (sendhold.js): nothing can start, so no run is kept
    const now = Date.now();
    for (const x of Object.keys(CM.sent || {})) {
      const e = CM.sent[x]; if (!e) continue;
      if (e.state === "queued" && e.wait !== "server" && now - (e.at || 0) < SR_RUN_HOLD) return true; // a send paused for the server keeps no run
      if (e.state === "packing" && now - (e.packAt || e.at || 0) < PACK_LIMIT + 120000) return true;
    }
    for (const k of S.cols) {
      if (!sendKind(k)) continue;
      const b = trustedBest(k).best; if (!b || now - (b.reviewedAt || 0) > SR_DECIDE_HOLD) continue;
      const key = sendKey(k, b), a = CM.auto[k.id];
      if (!CM.sent[key] && (!a || a.key !== key)) return true;
    }
  } catch (e) { /* the run ends as before */ }
  return false;
}
const SR_RUN = { at: 0, why: "" };
// Opens a run for the packers with no click, only when this Evani.App says it may (never a prompt, never a plain start from a timer).
async function srOpenRun() {
  if (typeof allHeld === "function" && allHeld()) return false; // v1.5.125: Hold all
  if (Date.now() - SR_RUN.at < SR_RUN_TRY_EVERY) return false;
  SR_RUN.at = Date.now();
  try {
    const a = await within(EV().abilities(), 20000, null), p = a && a.run && a.run.purposes;
    if (!(Array.isArray(p) && p.includes("commons-send")) || !(EV().run && typeof EV().run.start === "function")) { SR_RUN.why = "this Evani.App doesn't open a run without a click yet"; return false; }
    await EV().run.start({ purpose: "commons-send" });
    SR_RUN.why = ""; if (typeof refreshAbilities === "function") refreshAbilities();
    return true;
  } catch (e) { SR_RUN.why = clip(String((e && e.message) || e), 120); return false; }
}
const srRunWaitWhy = () => "queued: waiting for an open run (the next Go, or an agent's resume) to start its packer; it then goes by itself" + (SR_RUN.why ? " (" + SR_RUN.why + ")" : "");

/* ---------- a failure that needs no one: packed once more by itself ---------- */
const SR_PACK_AGAIN_RE = /^packing timed out|posted no package(:|$)/; // v1.5.124: also with its packer's last words after it
const autoAdvanceSR = autoAdvance;
autoAdvance = async function (key, gen) {
  const e0 = CM.sent[key], before = e0 ? e0.state + "|" + (e0.endAt || "") : "";
  await autoAdvanceSR(key, gen);
  const e = CM.sent[key];
  if (!e || e.state !== "failed" || e.state + "|" + (e.endAt || "") === before) return;
  if (SR_PACK_AGAIN_RE.test(String(e.why || "")) && !SR_FINAL_RE.test(String(e.why || "")) && !(e.autoRepack > 0)) { // v1.5.124: a refusal is a fix (failcause.js fcSendCauses), never a blind re-pack
    e.prev = [].concat(e.prev || [], [{ state: "failed", why: clip(String(e.why || ""), 200), at: e.endAt || null }]).slice(-6);
    ["endAt", "ss", "ssAt", "retry", "pkg", "folder", "hash", "packer", "packAt"].forEach(f => { delete e[f]; });
    e.autoRepack = 1; e.state = "queued"; e.why = "queued: its packer gave nothing back; it is packed once more by itself";
  }
};

/* ---------- the server can't be reached: one error report per outage or send (no card) ---------- */
const SR_DOWN_RE = /can.t reach|isn.t answering|not answering|service unavailable|bad gateway|gateway time-?out|\b50[234]\b|network|fetch failed|failed to fetch|ECONN|ENOTFOUND|EAI_AGAIN|socket hang up/i;
const SR_DOWN = { since: 0, n: 0, reported: false };
async function srFile(rep) {
  const C = EV() && EV().commons, out = { at: Date.now(), kind: rep.kind, filed: false };
  if (!C || typeof C.reportError !== "function") { out.why = "this Evani.App has no error report call yet"; return out; }
  try { const r = await within(C.reportError(rep), 30000, null); out.filed = !!(r && r.ok !== false); if (r && r.id) out.id = clip(String(r.id), 60); if (!out.filed) out.why = clip(String((r && r.why) || "Evani.App didn't take it"), 120); }
  catch (e) { out.why = clip(String((e && e.message) || e), 120); }
  return out;
}
// sendstate.js calls this when a send's automatic tries are used up.
async function srReport(e) {
  if (!e || e.report || !SR_DOWN_RE.test(String(e.why || ""))) return;
  e.report = { at: Date.now(), kind: "server-unreachable", filed: false, why: "being filed" };
  const r = await srFile({ kind: "server-unreachable", item: e.item, round: e.round, message: clip(String(e.why || ""), 400), tries: 1 + (typeof SS_RETRY_WAITS === "object" ? SS_RETRY_WAITS.length : 3), at: new Date().toISOString() });
  e.report = r; await cmSave(); if (VIEW) S.cols.forEach(paint);
}
// The site check before a send: three failed checks over ten minutes are an outage, reported once until a check works again.
function srDownSeen(item, round, msg) {
  if (!SR_DOWN.since) { SR_DOWN.since = Date.now(); SR_DOWN.n = 0; SR_DOWN.reported = false; }
  SR_DOWN.n++;
  if (SR_DOWN.reported || SR_DOWN.n < 3 || Date.now() - SR_DOWN.since < 10 * 60000) return;
  SR_DOWN.reported = true;
  srFile({ kind: "server-unreachable", item, round, message: clip(String(msg || ""), 400), tries: SR_DOWN.n, at: new Date().toISOString() }).then(r => { CM.outage = Object.assign({ since: SR_DOWN.since, item }, r); cmSave(); }).catch(() => {});
}
function srDownOver() { if (SR_DOWN.since) { SR_DOWN.since = 0; SR_DOWN.n = 0; SR_DOWN.reported = false; } }

/* ---------- the backlog: older finished rounds that qualify, queued once ---------- */
const srBacklogOn = () => !(S && S.settings && S.settings.backlog === false);
// A failed send the same package can't pass by trying again (the pack check, the locked reference, the server's limits): a fix first.
const SR_FINAL_RE = /made against a different reference|export (was )?refused|refused (it|again)|not a usable package|server preflight|triangles; the limit|over the (server's )?triangle|(is|was)(n.t| not) packed|still not packed|^not shared:/i;
// v1.5.123 (Pebbles #71 r3, packed four times): a send Evani.App or the server turned down (autosend.js sendRefusal), or one whose
// package was turned down before, is final for the backlog too: listed as needing a fix with its reason, never queued again by itself.
const srFinalFail = e => !!e && e.state === "failed" && (SR_FINAL_RE.test(String(e.why || "")) || (typeof sendRefusal === "function" && !!sendRefusal(e)) || (Array.isArray(e.refused) && e.refused.some(x => x && x.hash)));
let SR_BL_BUSY = false, SR_BL_TRIES = 0;
// The pass runs once for each time the server turned ready after a pause the tab saw (sendhold.js shArmKey), and once more, for those items only, for each submission the owner withdrew that it hasn't looked at yet.
const srSince = () => (typeof shArmKey === "function" ? shArmKey() : "");
const srGoneNew = () => { const seen = (CM.backlog && CM.backlog.seen) || []; return typeof shGoneIds === "function" ? shGoneIds().filter(x => !seen.includes(x)) : []; };
const srBacklogFull = () => !!(CM.backlog && CM.backlog.pass === SR_BACKLOG_PASS && CM.backlog.done && (CM.backlog.since || "") === srSince());
const srBacklogDone = () => srBacklogFull() && !srGoneNew().length;
async function srBacklog() {
  if (typeof allHeld === "function" && allHeld()) return; // v1.5.125: Hold all: the backlog waits
  if (!VIEW || SR_BL_BUSY || SR_BL_TRIES >= 6 || !srBacklogOn() || !commonsOn()) return;
  if (typeof shReady === "function" && !shReady()) return; // paused until the server is ready: the list is made then, against what the server has then
  await cmLoad();
  if (CM_LOAD_ERR) return;
  if (typeof shArm === "function") shArm(); // marks this "server ready" moment (the pass runs once per moment; v1.5.108: no test send first)
  if (srBacklogDone()) return;
  SR_BL_BUSY = true; SR_BL_TRIES++;
  try {
    // every item, or (the full pass ran for this "ready") only the items of the withdrawals it hasn't looked at
    const full = !srBacklogFull(), gone = typeof shGoneIds === "function" ? shGoneIds() : [], fresh = srGoneNew();
    const only = full ? null : [...new Set(Object.keys(CM.sent || {}).map(x => CM.sent[x]).filter(e => shGoneSent(e) && fresh.includes(shGoneId(e))).map(e => e.item))];
    const out = await catchupAction(Object.assign({ dry_run: false, backlog: true, auto: true }, only ? { only } : {}));
    if (out && out.ok) {
      const rows = (out.items || []).filter(x => x.decision === "send" || x.decision === "needs a fix").map(x => ({ item: x.item, column: x.column, round: x.round, score: x.score, published: x.published == null ? null : x.published, decision: x.decision, reason: clip(String(x.reason || ""), 160) }));
      const was = full ? null : CM.backlog;
      CM.backlog = { pass: SR_BACKLOG_PASS, done: true, since: srSince(), at: Date.now(), queued: (was ? was.queued || 0 : 0) + rows.filter(x => x.decision === "send").length, items: (was ? (was.items || []).filter(x => !rows.some(y => y.item === x.item)) : []).concat(rows).slice(-60), seen: [...new Set([].concat((was && was.seen) || [], gone))].slice(-200) };
      await cmSave(); S.cols.forEach(paint); if (typeof paintAutoSet === "function") paintAutoSet(); autoScan();
    }
  } catch (e) { /* the next try */ } finally { SR_BL_BUSY = false; }
}

/* ---------- the gear: the rule in words, the backlog switch ---------- */
const autoSetHtmlSR = autoSetHtml;
autoSetHtml = function () {
  const b = CM.backlog, on = srBacklogOn();
  const extra = '<label class="chk"><input type="checkbox" data-backlog' + (on ? " checked" : "") + '> Also send older finished rounds that qualify (once each)</label>' +
    '<div class="small" data-backlog-note>' + (b && b.done ? "Older rounds were looked at " + esc(new Date(b.at).toISOString().slice(0, 16).replace("T", " ")) + " UTC: " + (b.queued || 0) + " queued to send" + ((b.items || []).some(x => x.decision === "needs a fix") ? ", " + b.items.filter(x => x.decision === "needs a fix").length + " need a fix first (their columns say why)" : "") + "." : on ? "Older rounds are looked at once, when the tab next starts." : "Older rounds are left alone.") + "</div>";
  return autoSetHtmlSR().replace(/(<div class="small sslist"|<\/div>$)/, extra + "$1");
};
const autoSetWireSR = autoSetWire;
autoSetWire = function (p) {
  autoSetWireSR(p);
  const b = p.querySelector("[data-backlog]"); if (b) b.onchange = async () => { await syncState(); S.settings.backlog = !!b.checked; await save(); paintAutoSet(); if (b.checked) srBacklog(); };
};

/* ---------- boot ---------- */
const autoBootSR = autoBoot;
autoBoot = function () {
  const r = autoBootSR.apply(this, arguments);
  if (VIEW) {
    setTimeout(() => { srBacklog(); }, 20000);
    setInterval(() => { if (!srBacklogDone()) { SR_BL_TRIES = Math.min(SR_BL_TRIES, 5); srBacklog(); } }, 5 * 60000);
  }
  return r;
};
