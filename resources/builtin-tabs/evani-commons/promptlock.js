"use strict";
/* Evani.commons (tab 1.5.89): certified reference prompts, read-only for everyone but the owner. Loaded right after siteframe.js; the same
   scope. The pure rules are certprompt.js. docs/EVANI_COMMONS.md section 4, docs/EVANI_COMMONS_SUBMIT.md, DECISIONS.md "The reviewer is
   what must be trusted; certified reference prompts".

   The owner (Chris, 2026-11-17): "all blocks must contain the reference prompts that we have identified and the certified prompts cannot be
   changed by others. They can only be updated by us here. In other words by me."

   1. The item read keeps the card's certified prompt (text, prompt_id, prompt_version, prompt_sha256; the tab checks the hash itself) in
      CM.pub[item].cert, or the reason there is none in CM.pub[item].certWhy. cpWrite is the one place that writes it: from the website's
      read and from the owner's own update, nothing else.
   2. refPrompt gives the certified text word for word whenever there is one: every reference picture, job and brief uses it. A saved own
      wording (Edit reference prompt…), a set_reference or new_reference prompt, a round, an import, an adopted or packed package never
      changes it: the editor's Save on a certified item keeps the text as a PROPOSAL; agents propose with the prompt_propose action.
   3. The owner's own update (Update certified prompt, or Certify this prompt for an item with none): only from a real click in the visible
      tab, only when Evani.App says the signed-in Evani.app account is the owner's (commons.status().owner), only through Evani.App's
      owner-only commons.updatePrompt (the website refuses anyone else too). It bumps the version by exactly one.
   4. The packer's brief passes the certified prompt (--reference-prompt, --prompt-id, --prompt-version, --prompt-sha256) and the
      reviewer helper's thread; a package that names another prompt is not taken.
   5. A review records the certified prompt it was scored against (round.promptRec); certify.js refuses a round scored against an older
      version. A block without a certified prompt or a locked reference image says so on its column and in the commons read. */

/* ---------- 1. the card's certified prompt, kept with the item read ---------- */
const CP_READ = {};
async function cpSha(text) {
  try {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
    return Array.from(new Uint8Array(d)).map(x => x.toString(16).padStart(2, "0")).join("");
  } catch (e) { return ""; }
}
// THE writer of the tab's copy of a certified prompt (the website's read and the owner's own update call it; nothing else does).
function cpWrite(key, got) {
  const P = CM.pub && CM.pub[key]; if (!P) return false;
  const was = JSON.stringify([P.cert || null, P.certWhy || ""]);
  if (got && got.ok) { P.cert = got.rec; delete P.certWhy; } else { delete P.cert; P.certWhy = String((got && got.why) || "no certified reference prompt").slice(0, 200); }
  return JSON.stringify([P.cert || null, P.certWhy || ""]) !== was;
}
if (typeof cmItemCall === "function") {
  const cpItemCall0 = cmItemCall;
  cmItemCall = async function (args) {
    const r = await cpItemCall0(args);
    try {
      const it = r && r.item, key = String(args.asset) + "@" + String(args.style);
      CP_READ[key] = it && typeof it === "object" ? { prompt: it.prompt, prompt_id: it.prompt_id, prompt_version: it.prompt_version, prompt_sha256: it.prompt_sha256 } : null;
    } catch (e) { /* the read itself stands */ }
    return r;
  };
}
if (typeof cmFetchNow === "function") {
  const cpFetchNow0 = cmFetchNow;
  cmFetchNow = async function (k, full, noSave) {
    const key = itemKeyOf(k); delete CP_READ[key];
    // the certified prompt comes only with the full read: an item whose card was never read in full since 1.5.89 is read in full once
    // (the quick read on every open would otherwise leave its rounds own versions until a send or a Check)
    const P0 = CM.pub && CM.pub[key];
    if (!full && k && sendKind(k) && (k.rounds || []).some(r => r && r.score != null) && !(P0 && (P0.cert || P0.certWhy || P0.err))) full = true;
    await cpFetchNow0(k, full, noSave);
    if (!(key in CP_READ)) return; // no item read happened: keep what the tab had
    const P = CM.pub[key]; if (!P || P.err) return;
    const c = CP_READ[key];
    const got = c ? cpFromCard(c, typeof c.prompt === "string" && c.prompt ? await cpSha(c.prompt) : "") : { ok: false, why: "Evani.app gave no item card" };
    if (cpWrite(key, got) && !noSave) await cmSave();
  };
}
// The item's certified prompt as the tab holds it, or null; and why there is none.
function cpRecOf(k) {
  try {
    if (!k || !sendKind(k) || typeof CM !== "object" || !CM || !CM.pub) return null;
    const P = CM.pub[itemKeyOf(k)], c = P && P.cert;
    return c && typeof c.text === "string" && typeof tmPrompt === "function" && tmPrompt(c) ? c : null;
  } catch (e) { return null; }
}
function cpWhyOf(k) {
  try { const P = CM.pub && CM.pub[itemKeyOf(k)]; return !P ? "Evani.app wasn't checked yet" : P.err ? "Evani.app couldn't be read" : P.certWhy || ""; } catch (e) { return ""; }
}
/* v1.5.91 (2026-11-18: the "commons" read said "no certified reference prompt" for every board item while Evani.app had one for all
   43 live items): the certificate is kept only from a full item read, and the hidden copy that answers the reads never reads Evani.app
   (as4.js boot stops before commonsBoot when it isn't the visible tab), so it answered from records made before 1.5.89. A "no prompt"
   answer was also kept for good. Now the read itself fills them: each board item with no certificate kept is read in full, at most
   once every PUB_EVERY (a fresh "none", outage or "not on Evani.app" waits that long). Read-only: nothing is sent or changed. */
async function cpFill() {
  try {
    if (!ABIL && typeof refreshAbilities === "function") { try { await refreshAbilities(); } catch (e) { /* commonsOn stays false */ } } // the hidden copy asks only now
    if (typeof commonsOn !== "function" || !commonsOn() || !CM || !CM.pub) return 0;
    const every = typeof PUB_EVERY === "number" ? PUB_EVERY : 600000, now = Date.now(), seen = new Set(), todo = [];
    for (const k of S.cols || []) {
      if (!k || !sendKind(k)) continue;
      const key = itemKeyOf(k); if (seen.has(key)) continue; seen.add(key);
      const P = CM.pub[key];
      if (P && P.cert) continue;
      if (P && (P.certWhy || P.err || P.missing) && now - (P.at || 0) < every) continue;
      todo.push(k);
    }
    if (!todo.length) return 0;
    const wait = p => (typeof within === "function" ? within(p, 45000) : p.catch(() => {}));
    await Promise.all(todo.map(k => wait(cmFetch(k, true, true))));
    await cmSave();
    return todo.length;
  } catch (e) { return 0; } // the read answers with what the tab has
}
const cpKeyOfInfo = info => String(info.asset_key) + "@" + canonStyle(info.style);
const cpRecOfKey = key => { try { const c = CM.pub && CM.pub[key] && CM.pub[key].cert; return c && typeof tmPrompt === "function" && tmPrompt(c) ? c : null; } catch (e) { return null; } };

/* ---------- 2. read-only: the certified text wins; everything else only proposes ---------- */
if (typeof refPrompt === "function") {
  const cpRefPrompt0 = refPrompt;
  refPrompt = function (k) { const c = cpRecOf(k); return c ? c.text : cpRefPrompt0(k); };
}
const CP_PROP_KEY = "promptProposals", CP_PROP_MAX = 60;
async function cpPropose(key, p) {
  const rec = cpRecOfKey(key), one = cpProposal(key, rec, p, Date.now());
  if (!one) throw new Error("A proposal needs the item and its new text.");
  let st = null; try { st = await window.evani.storage.get(CP_PROP_KEY); } catch (e) { st = null; }
  const list = (st && st.v === 1 && Array.isArray(st.list) ? st.list : []).concat([one]).slice(-CP_PROP_MAX);
  await window.evani.storage.set(CP_PROP_KEY, { v: 1, list });
  return one;
}
async function cpProposals(key) {
  let st = null; try { st = await window.evani.storage.get(CP_PROP_KEY); } catch (e) { st = null; }
  const list = st && st.v === 1 && Array.isArray(st.list) ? st.list : [];
  return key ? list.filter(x => x && x.item === key) : list;
}
// The tree editor's Save (and any other caller) on a CERTIFIED item: never written; kept as a proposal, with the reason.
if (typeof storeRefPrompt === "function") {
  const cpStore0 = storeRefPrompt;
  storeRefPrompt = function (info, text) {
    const key = info && info.asset_key ? cpKeyOfInfo(info) : "", rec = key ? cpRecOfKey(key) : null;
    if (!rec) return cpStore0(info, text);
    return cpPropose(key, { text, by: VIEW ? "the tab's editor" : "an agent", why: "Edit reference prompt" }).then(
      () => { throw new Error("this item's reference prompt is certified (version " + rec.version + "): only the owner can change it; your text is kept as a proposal for him"); });
  };
}
// The owner's account, as Evani.App says (absent or false for everyone else; the website refuses anyone else too).
async function cpOwnerNow() {
  try { const C = EV() && EV().commons; if (!C || typeof C.status !== "function" || typeof C.updatePrompt !== "function") return false; const s = await C.status(); return !!(s && s.owner === true); } catch (e) { return false; }
}

/* ---------- 3. the owner's own update (the one way a certified prompt changes) ---------- */
async function cpOwnerUpdate(a, text, ev) {
  const key = itemKeyOf(a), rec = cpRecOf(a);
  const actor = { owner: await cpOwnerNow(), click: !!(VIEW && ev && ev.isTrusted === true) };
  const ch = cpChange(rec, { text, from_version: rec ? rec.version : 0, id: rec ? rec.id : cpIdOf(key) }, actor);
  if (!ch.ok) {
    if (ch.propose) { try { await cpPropose(key, { text, by: "not the owner", why: "refused update" }); } catch (e) { /* nothing to keep */ } }
    return { ok: false, why: ch.why };
  }
  if (!CM.pub[key]) return { ok: false, why: "check Evani.app for this item first" };
  let ans = null;
  try { ans = await EV().commons.updatePrompt({ asset: libKey(a), style: canonStyle(a.style), prompt_id: ch.next.id, from_version: ch.next.from_version, text: ch.next.text }); }
  catch (e) { return { ok: false, why: "Evani.app didn't update it: " + whyFailed(e) }; }
  const done = cpAfterUpdate(ch.next, ans, await cpSha(ch.next.text));
  if (!done.ok) return done;
  cpWrite(key, done);
  await cmSave();
  S.cols.filter(x => sendKind(x) && itemKeyOf(x) === key).forEach(x => paint(x));
  return { ok: true, rec: done.rec };
}
// The tree editor (tree.js "Edit reference prompt…"): a certified item shows its certified words; Save proposes; the owner updates.
if (typeof xtRpOpen === "function") {
  const cpRpOpen0 = xtRpOpen;
  xtRpOpen = async function (key) {
    await cpRpOpen0(key);
    const p = document.getElementById("xtRefEdit"), a = XTRP && XTRP.a;
    if (!p || !a || !sendKind(a)) return;
    const rec = cpRecOf(a), owner = await cpOwnerNow(), item = itemKeyOf(a);
    const ta = p.querySelector("[data-rp-text]"), msg = p.querySelector("[data-rp-msg]"), note = p.querySelector(".xtrpnote"), bSave = p.querySelector("[data-rp-save]"), bMake = p.querySelector("[data-rp-make]"), btns = p.querySelector(".xtrpbtns");
    if (!ta || !bSave || !btns) return;
    const say = (t, bad) => { if (msg) { msg.textContent = t || ""; msg.classList.toggle("bad", !!bad); } };
    p.setAttribute("data-rp-certified", rec ? String(rec.version) : "");
    if (rec) {
      if (note) note.textContent = "Certified reference prompt, version " + rec.version + " (Evani.app). Every round of this item is scored against these words. Only the owner can change them; anything you write here is kept as a proposal for him.";
      ta.value = rec.text; XTRP.saved = rec.text;
      if (bMake) bMake.hidden = true;
      bSave.textContent = "Propose this change";
      bSave.onclick = async () => {
        if (ta.value.trim() === rec.text.trim()) { say("Nothing to propose: it is the certified text."); return; }
        bSave.disabled = true;
        try { await cpPropose(item, { text: ta.value, by: owner ? "the owner (proposal)" : "the tab's editor", why: "Edit reference prompt" }); say("Kept as a proposal for the owner: the certified prompt is unchanged."); }
        catch (e) { say("Not kept: " + clip((e && e.message) || e, 160), true); }
        bSave.disabled = false;
      };
    } else if (note) note.textContent = note.textContent + " This item has no certified reference prompt on Evani.app yet, so its rounds stay own versions.";
    if (!owner) return;
    const b = document.createElement("button"); b.type = "button"; b.setAttribute("data-rp-certify", "");
    b.textContent = rec ? "Update certified prompt (owner)" : "Certify this prompt (owner)";
    b.title = rec ? "Makes these words version " + (rec.version + 1) + " of the certified prompt on Evani.app (only your account can)" : "Makes these words version 1 of the certified prompt on Evani.app (only your account can)";
    btns.insertBefore(b, btns.firstChild);
    b.onclick = async ev => {
      b.disabled = true; say("Updating the certified prompt on Evani.app…");
      const out = await cpOwnerUpdate(a, ta.value, ev);
      if (out.ok) { XTRP.saved = out.rec.text; p.setAttribute("data-rp-certified", String(out.rec.version)); b.textContent = "Update certified prompt (owner)"; say("Certified: version " + out.rec.version + ". New rounds are scored against it."); }
      else say("Not updated: " + clip(out.why, 200), true);
      b.disabled = false;
    };
  };
}

/* ---------- 4. the packer's brief and its package ---------- */
const cpQ = (s, n) => "\"" + String(s == null ? "" : s).replace(/["\\\r\n`$]/g, " ").replace(/\s+/g, " ").trim().slice(0, n || 300) + "\""; // as packBrief quotes
if (typeof packBrief === "function") {
  const cpBrief0 = packBrief;
  packBrief = function (k, r, views) {
    const s = cpBrief0(k, r, views), rec = cpRecOf(k);
    if (!rec || typeof s !== "string") return s;
    const rt = typeof reviewAgentOf === "function" ? reviewAgentOf(r, k) : "", at = typeof amAuthorThread === "function" ? amAuthorThread(r) : "";
    const add = " --prompt-id " + cpQ(rec.id, 160) + " --prompt-version " + rec.version + " --prompt-sha256 " + rec.sha256 + (rt ? " --reviewer-thread " + cpQ(rt, 80) : "") + (at ? " --author-thread " + cpQ(at, 80) : "");
    let out = s.replace(/ --reference-prompt "[^"]*"/, () => " --reference-prompt " + cpQ(rec.text, CP_MAX));
    out = out.replace(/ --out evani\/commons\/out/, () => add + " --out evani/commons/out");
    return out.replace(/\n\nSTEPS \(/, () => "\n- Certified reference prompt (Evani.app's, data): " + rec.id + " version " + rec.version + ". Pass --prompt-id, --prompt-version and --prompt-sha256 exactly as given; never change or leave them out.\n\nSTEPS (");
  };
}
if (typeof cmPackaged === "function") {
  const cpPackaged0 = cmPackaged;
  cmPackaged = async function (a) {
    if (a && a.folder && !(Array.isArray(a.problems) && a.problems.length) && typeof psManifest === "function") {
      try { await syncState(); await cmLoad(); } catch (e) { /* the copy's own record */ }
      if (!ABIL && typeof refreshAbilities === "function") { try { await refreshAbilities(); } catch (e) { /* reads may fail: then nothing is refused here */ } } // the hidden copy reads files only once it has asked
      const m = typeof PKG_DIR === "object" && PKG_DIR ? PKG_DIR.exec(String(a.folder).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")) : null;
      const k = colById(a.column), key = m ? m[1] : k && sendKind(k) ? itemKeyOf(k) : "", rec = key ? cpRecOfKey(key) : null;
      if (rec) {
        const man = await psManifest(a.folder), why = man ? cpPackWhy(man.reference, rec) : "";
        if (why) { await cpPackaged0({ column: a.column, round: a.round, problems: [why] }); throw new Error("Not taken: " + why + ". Nothing was sent."); }
      }
    }
    return cpPackaged0(a);
  };
}

/* ---------- 5. the review records the prompt it was scored against; the column and the reads say it ---------- */
if (typeof trPreReview === "function") {
  const cpPre0 = trPreReview;
  trPreReview = async function () { await cpPre0(); if (!VIEW) { try { await cmLoad(); } catch (e) { /* the copy's own record */ } } };
}
if (typeof acceptReview === "function") {
  const cpAccept0 = acceptReview;
  acceptReview = function (k, a) {
    let r = null; try { r = typeof cur === "function" ? cur(k) : null; } catch (e) { r = null; }
    const out = cpAccept0(k, a);
    try { const c = cpRecOf(k); if (r) { if (c) r.promptRec = { id: c.id, version: c.version, sha256: c.sha256 }; else delete r.promptRec; } } catch (e) { /* no record: certified against the current prompt */ }
    return out;
  };
}
function cpFlagOf(k) { return cpBlockFlag({ prompt: cpRecOf(k), promptWhy: cpWhyOf(k), locked: typeof lockedHashOf === "function" ? lockedHashOf(k) : "" }); }
function cpLine(k) {
  if (!k || !sendKind(k) || typeof CM !== "object" || !CM.pub || !CM.pub[itemKeyOf(k)]) return "";
  const rec = cpRecOf(k), flag = cpFlagOf(k);
  if (flag) return '<div class="small cmstate warn" data-cm-prompt>' + esc(flag) + "</div>";
  return '<div class="small cmstate" data-cm-prompt>Certified reference prompt: version ' + rec.version + " (Evani.app's; only the owner can change it).</div>";
}
if (typeof commonsBox === "function") {
  const cpBox0 = commonsBox;
  commonsBox = function (k) {
    const h = cpBox0(k);
    if (!k || !sendKind(k) || !h || !/<\/div>$/.test(h)) return h;
    const line = cpLine(k);
    return line ? h.slice(0, -6) + line + "</div>" : h;
  };
}
if (typeof cmRead === "function") {
  const cpRead0 = cmRead;
  cmRead = function () {
    return cpRead0().map(row => {
      const k = colById(row.column); if (!k) return row;
      const rec = cpRecOf(k), flag = cpFlagOf(k);
      return Object.assign(row, { prompt_certified: !!rec, ...(rec ? { prompt_id: rec.id, prompt_version: rec.version, prompt_sha256: rec.sha256 } : { prompt_why: cpWhyOf(k) || "no certified reference prompt" }), ...(flag ? { block_flag: flag } : {}) });
    });
  };
}
if (typeof jobsRead === "function") {
  const cpJobs0 = jobsRead;
  jobsRead = function () {
    const out = cpJobs0();
    try { for (const j of out) { const k = colById(j.column), rec = k ? cpRecOf(k) : null; j.reference_prompt_certified = !!rec; if (rec) { j.reference_prompt_id = rec.id; j.reference_prompt_version = rec.version; } } } catch (e) { /* the jobs stand without it */ }
    return out;
  };
}

/* ---------- wiring: agents may PROPOSE, never apply ---------- */
(function cpRegister() {
  const E = typeof window !== "undefined" && window.evani;
  if (!E || typeof E.handleAction !== "function") return;
  E.handleAction("prompt_propose", async a => {
    const A = a || {};
    const k = await withState(() => resolveCol(A), false);
    if (!k || !sendKind(k)) throw new Error("prompt_propose needs a column whose item goes to Evani.app: a model, scene, behaviour, material or mix (column: N).");
    try { await cmLoad(); } catch (e) { /* the copy's own record */ }
    const key = itemKeyOf(k), rec = cpRecOfKey(key);
    const one = await cpPropose(key, { text: A.text, why: A.why, by: A.by || "an agent" });
    return { ok: true, stored: true, applied: false, item: key, prompt_id: one.prompt_id, from_version: one.from_version, next: "Kept as a proposal for the owner. The " + (rec ? "certified prompt (version " + rec.version + ")" : "reference prompt") + " is unchanged; only the owner can change a certified prompt, from his own click in Evani.commons." };
  });
  if (typeof E.handleRead === "function") E.handleRead("prompt_proposals", async () => (await cpProposals("")).map(x => Object.assign({}, x)));
})();
