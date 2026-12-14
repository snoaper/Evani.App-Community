"use strict";
/* Evani.commons (tab 1.5.88; 1.5.89: the REVIEWER is what must be trusted, and every send names the certified reference prompt): trusted
   models replace the server's scoring. Loaded after authorsend.js, before overlimit.js and as4.js; the
   same scope. The list is trusted-models.js, the pure check certify.js. docs/EVANI_COMMONS.md section 4, DECISIONS.md "Trusted models
   replace server scoring".

   The owner (Chris, 2026-11-17): "remove the server authentication ... have the app authenticate through trusted helpers, with the AI
   worker", "we must use the reference images", everything goes to the website "as a user upload and it still goes via myself, for
   approval", and "only people with the trusted models can work on the certified [items]. However, they can still do their own versions
   with their own button".

   1. Which models made and scored a round come from the tab's own record of the helpers it started (never a name a helper typed): the
      author's from round.authorRec (authorsend.js), the reviewer's from round.reviewerRec, written here when the review is accepted from
      the helper type the tab started the column's reviewer on (LOOP.revs[col].spec, as2.js / plateau.js). A round reviewed before 1.5.88
      that names its reviewer helper (round.reviewerId) uses the model it recorded then, marked reviewer_model_source "reviewer-thread":
      Evani.App confirms it from that helper's own session before it takes the upload. A round with no such record is not certified.
   2. certOf(k, r) is certify.js on those records, the item's certified reference prompt (promptlock.js cpRecOf, with the one the review
      recorded) and the round's reference picture (Evani.app's locked one, lockaudit.js laAgainst). 1.5.89 (the owner: "It doesn't matter
      who builds the model. It's that at least those models are reviewed by these ones that we identify"): the author's model is recorded
      and sent, never required. trustedBest (autosend.js) only ever picks a certified round, so the hint, auto-send, the catch-up, the
      backlog and the one send button never offer an own version.
   3. Every send is checked again just before its packer starts and before it is handed over, the owner's own click included: an
      uncertified round stops as "skip" with the reason ("own version"). The panel's Share does the same.
   4. Every send carries the certification (trust v2: the reviewer's model, provider and helper thread, the author's as information, the
      certified prompt's id, version and hash, the locked reference image's hash) so Evani.App checks and records it with the upload; the upload always waits for the owner's approval on the website. Nothing
      here approves, publishes or skips that approval. */

const TR_SRC = { tab: 1, "reviewer-thread": 1, app: 1 }; // app (1.5.103): Evani.App's own record of the helper that posted the review (reviewseen.js)
function trClean(rec) {
  if (!rec || typeof rec !== "object") return null;
  const o = { src: TR_SRC[rec.src] ? rec.src : "tab" };
  if (typeof rec.thread === "string" && /^[A-Za-z0-9._:-]{1,80}$/.test(rec.thread)) o.thread = rec.thread;
  if (typeof rec.spec === "string" && rec.spec) o.spec = rec.spec.slice(0, 160);
  if (typeof rec.model === "string" && rec.model) o.model = rec.model.slice(0, 60);
  return o;
}
// The reviewer helper type the tab started the column's reviewer on (its stored spec, else the pick it was started from).
function trRevSpec(k) {
  const R = typeof revIf === "function" ? revIf(k) : null; if (!R) return "";
  if (typeof R.spec === "string" && R.spec) return R.spec;
  try { const ch = reviewerChain(k), i = Math.max(0, Math.min(+R.pick || 0, ch.length - 1)), s = ch[i] || {}; return s.model ? MODELS.openaiValue(String(s.account || ""), String(s.model), String(s.effort || "")) : String(s.worker || ""); } catch (e) { return ""; }
}
// acceptReview (as1.js) records the reviewer's model from the tab's own record of the helper it started (never the helper's words).
/* A helper's submit_review runs in Evani.App's hidden copy of the tab, whose LOOP is empty or as old as that copy: as4.js calls trPreReview
   first, which reads the tab's stored loop record (the visible copy saves it whenever it starts or adopts a helper), as amPreRound does for
   the author. Never throws: an unreadable record leaves the copy's own LOOP. */
let TR_LP = null;
async function trPreReview() {
  TR_LP = null;
  if (VIEW) return;
  try { const lp = await window.evani.storage.get("loop"); TR_LP = lp && lp.v === 1 && lp.revs && typeof lp.revs === "object" ? lp.revs : null; } catch (e) { TR_LP = null; }
}
// The column's reviewer helper as the tab started it, read before the review is accepted (accepting it may hand the reviewer on).
function trRevNow(k) {
  const st = TR_LP && TR_LP[k.id] && typeof TR_LP[k.id] === "object" && typeof TR_LP[k.id].id === "string" && TR_LP[k.id].id ? TR_LP[k.id] : null;
  TR_LP = null; // read once, for this review only
  if (st && !(st.key && typeof itemKey === "function" && st.key !== itemKey(k))) return { id: st.id, spec: typeof st.spec === "string" && st.spec ? st.spec : "" };
  const R = typeof revIf === "function" ? revIf(k) : null, id = R && typeof R.id === "string" ? R.id : "";
  return id ? { id, spec: trRevSpec(k) } : null;
}
function trRecordReviewer(r, now) {
  if (!r) return;
  if (!now) { r.reviewerRec = { src: "tab" }; return; } // no helper of the tab's own: no record
  if (r.reviewerId !== now.id) r.reviewerId = now.id; // the stored record is the visible copy's newest (review_agent names it too)
  const m = now.spec ? amFromSpec(now.spec, amWorkers(), typeof WORKER_LABEL === "object" ? WORKER_LABEL : {}) : "";
  r.reviewerRec = trClean({ src: "tab", thread: now.id, spec: now.spec, model: m });
}
const acceptReviewTR = acceptReview;
acceptReview = function (k, a) {
  let r = null, now = null;
  try { r = typeof cur === "function" ? cur(k) : null; now = trRevNow(k); } catch (e) { r = null; }
  const out = acceptReviewTR(k, a);
  try { trRecordReviewer(r, now); } catch (e) { /* the round keeps no record: it is not certified, never sent as certified */ }
  return out;
};
// The reviewer's model as the tab knows it: { model, source, why }.
function trReviewerOf(r) {
  const R = r && trClean(r.reviewerRec);
  if (R && R.model) return { model: R.model, source: "tab", why: "" };
  if (R && R.src === "tab") return { model: "", source: "", why: R.spec ? "its reviewer ran as " + R.spec.slice(0, 60) + ", whose model version the tab can't tell" : "it was reviewed by a helper the tab didn't start" };
  const t = r && typeof r.reviewerId === "string" && /^[A-Za-z0-9._:-]{1,80}$/.test(r.reviewerId) ? r.reviewerId : "";
  if (t && r.reviewer && r.reviewer.model) return { model: String(r.reviewer.model).slice(0, 60), source: "reviewer-thread", why: "" };
  return { model: "", source: "", why: "it was reviewed before the tab kept that record and names no reviewer helper" };
}
// The round's reference picture: present, its hash (the one it was scored against) and Evani.app's locked hash for the item.
function trRefOf(k, r) {
  const locked = typeof lockedHashOf === "function" ? lockedHashOf(k) : "";
  const ref = typeof refFor === "function" ? refFor(k) : null;
  const present = !!((ref && ref.path) || (r && r.lockedRef));
  let sha = "";
  try { if (typeof laAgainst === "function") sha = laAgainst(k, r, locked).sha || ""; } catch (e) { sha = ""; }
  if (!sha && ref && typeof ref.sha256 === "string") sha = ref.sha256;
  return { present, sha256: String(sha || "").toLowerCase(), locked };
}
/* Local progress (the Tree, building blocks, tree runs, Load in Evani.dev) counts a round reviewed by a trusted model with an independent
   score, as before 1.5.89: Evani.app's certified prompt and locked picture are what SENDING needs (trustedBest, cmBest, auto-send and the
   send button stay strict), never what makes a block done on this computer. trLocalBest(k) is trustedBest(k) with that rule. */
let TR_LOCAL = false;
function trLocalBest(k) { TR_LOCAL = true; try { return trustedBest(k); } finally { TR_LOCAL = false; } }
/* The certification of a round (certify.js), with the records it was made from. Pure on the tab's records. */
function certOf(k, r) {
  const c = trCertOf(k, r);
  if (TR_LOCAL && !c.certified && c.reviewer && c.reviewer.ok && !(r && (r.self || !(r.reviewer && r.reviewer.model)))) return Object.assign({}, c, { certified: true, local: true });
  return c;
}
function trCertOf(k, r) {
  if (!k || !r) return certify({});
  const A = amOf(r), V = trReviewerOf(r);
  const P = typeof cpRecOf === "function" ? cpRecOf(k) : null;
  const c = certify({ author: { model: A.known ? A.name : "", why: A.why }, reviewer: { model: V.model, why: V.why, typed: r.reviewer ? String(r.reviewer.typed || r.reviewer.model || "") : "" }, reference: trRefOf(k, r), prompt: P, promptWhy: typeof cpWhyOf === "function" ? cpWhyOf(k) : "", scoredWith: r.promptRec || null, independent: !(r.self || !(r.reviewer && r.reviewer.model)) });
  c.reviewerSource = V.source;
  return c;
}
// What travels with a send: the certification as data (trust v2; Evani.App checks and records it with the upload; the owner still approves
// every one). docs/EVANI_COMMONS_SUBMIT.md is the contract.
function trTrust(c, r, k) {
  const rt = r && typeof reviewAgentOf === "function" ? reviewAgentOf(r, k || null) : (r && typeof r.reviewerId === "string" ? r.reviewerId : "");
  const at = r && typeof amAuthorThread === "function" ? amAuthorThread(r) : "", P = c.prompt || {};
  return { trust: {
    v: 2, certified: !!c.certified, rule: "reviewer-trusted", policy: "trusted-models/" + ((typeof EVANI_TRUSTED_MODELS === "object" && EVANI_TRUSTED_MODELS.version) || 1),
    reviewer_model: c.reviewer.model, reviewer_provider: c.reviewer.provider || "", reviewer_model_source: c.reviewerSource || "", reviewer_thread: rt || "",
    author_model: c.author.model || "unknown", author_provider: c.author.ok ? c.author.provider || "" : "", author_trusted: !!c.author.ok, author_thread: at || "",
    prompt_id: P.id || "", prompt_version: P.version || 0, prompt_sha256: P.sha256 || "",
    reference_sha256: c.reference.sha256, reference_locked: !!c.reference.locked,
    approval: "owner", ...(r && r.n != null ? { round: r.n } : {}),
  } };
}

/* ---------- the decisions and every send ---------- */
const autoDecideTR = autoDecide;
// An "own version" skip whose cause is Evani.app itself (it isn't answering, or doesn't list the item, so its card and certified prompt
// can't be had): the plain site reason, as before 1.5.89. A stale card is read again first (as autoDecide does for a candidate); a fresh
// card that makes the round certified decides again.
async function trSiteSkip(k, opts, d) {
  if (!d || d.state !== "skip" || !/^not sent: own version/.test(d.why || "") || !k || !sendKind(k)) return d;
  // Evani.app's locked picture has another framing, so the tab holds that lock (lockframe.js): that is the reason, said as lockframe says it
  try { const F = typeof lockFrameOf === "function" ? lockFrameOf(k) : null; if (F && F.agree === false) return Object.assign({}, d, { why: "not sent: " + F.why + " The server would judge the round as that, so it waits for Evani.app's picture of the item's framing." }); } catch (e) { /* the own-version words stand */ }
  const item = itemKeyOf(k), every = typeof PUB_EVERY === "number" ? PUB_EVERY : 600000;
  let P = CM.pub[item], read = false;
  if (!P || Date.now() - (P.at || 0) > every || (P.err && Date.now() - (P.at || 0) > 60000)) {
    try { await (typeof within === "function" ? within(cmFetch(k, true, true), 45000) : cmFetch(k, true, true)); } catch (e) { /* said below */ }
    P = CM.pub[item]; read = true;
  }
  if (!P) return d;
  if (P.err) return Object.assign({}, d, { why: typeof cmDown === "function" && cmDown(P.err) ? "not sent yet: Evani.app isn't answering right now (" + clip(P.err, 80) + "); the next check tries again" : "not sent: Evani.app answered \"" + P.err + "\"" });
  if (!cmSendArea(P)) return Object.assign({}, d, { why: cmAreaWords(item, P) }); // v1.5.118
  return read ? autoDecideTR(k, opts) : d;
}
autoDecide = async function (k, opts) {
  const d = await trSiteSkip(k, opts, await autoDecideTR(k, opts));
  if (!d || d.state !== "send") return d;
  const r = (k.rounds || []).find(x => x && x.n === d.round), c = r ? certOf(k, r) : null;
  return c && !c.certified && !c.refOnly ? Object.assign({}, d, { state: "skip", why: "not sent: own version (not certified): " + c.why }) : d; // refOnly: queued, then stopped below for its re-score
};
// Before its packer starts and before it is handed over, every send (an automatic one and the owner's click alike) must be certified.
const autoAdvanceTR = autoAdvance;
autoAdvance = async function (key, gen) {
  const e = CM.sent[key];
  if (e && (e.state === "queued" || e.state === "packed" || e.state === "needs-click" || e.state === "later")) {
    const k = entryCol(e), r = k ? entryRound(k, e) : null;
    // the item's card (its certified prompt and lock) must have been read before the round can be certified: read it now when it wasn't
    if (k && r && sendKind(k) && !(CM.pub && CM.pub[itemKeyOf(k)] && CM.pub[itemKeyOf(k)].full)) {
      try { await (typeof within === "function" ? within(cmFetch(k, true, true), 45000) : cmFetch(k, true, true)); } catch (e2) { /* certified below on what the tab has */ }
    }
    const c = r ? certOf(k, r) : null;
    // Trusted models, but scored against another picture than Evani.app's lock: failed with the reference words, so lockref.js re-scores it
    // against the locked picture with the column's own reviewer (what the server's refusal used to start); nothing is uploaded.
    if (c && c.refOnly) { e.state = "failed"; e.why = "not sent: " + c.why + "; the tab re-scores it against the locked picture"; e.endAt = Date.now(); delete e.trust; return; }
    if (!c || !c.certified) { e.state = "skip"; e.why = "not sent: own version (not certified): " + (c ? c.why : "the tab has no record of that round"); e.endAt = Date.now(); delete e.trust; return; }
    e.trust = trTrust(c, r, k).trust;
  }
  return autoAdvanceTR(key, gen);
};
// The catch-up re-run after a fix (commons_catchup reset_after_fix) picks each item's best CERTIFIED round, and a round is certified only
// against the item's card (its certified prompt): so the items it looks at are read afresh from Evani.app first, and saved, before it picks
// (it read them only after picking before 1.5.89). Board columns only (at most 40 items; `only` narrows it); an item that is only in a
// backup is read after it is picked, as before.
if (typeof catchupAction === "function") {
  const catchupActionTR = catchupAction;
  catchupAction = async function (a) {
    const A = a || {}, pre = {};
    if (A.reset_after_fix === true || A.reset_after_fix === "true") {
      try {
        if (!VIEW && typeof CATALOG_LIVE !== "undefined" && !CATALOG_LIVE) { await refreshAbilities(); await loadLiveCatalog(); } // a hidden copy reads nothing before it has asked (as catchupAction does)
        if (typeof ABIL !== "undefined" && !ABIL && typeof refreshAbilities === "function") await refreshAbilities();
        if (typeof syncState === "function") await syncState();
        if (typeof cmLoad === "function") await cmLoad();
        const only = Array.isArray(A.only) ? new Set(A.only.slice(0, 40).map(x => String(x || "").trim())) : null, seen = new Set();
        for (const k of S.cols || []) {
          if (!k || !sendKind(k) || seen.size >= 40) continue;
          const it = itemKeyOf(k); if (seen.has(it) || (only && !only.has(it))) continue;
          seen.add(it);
          await (typeof within === "function" ? within(cmFetch(k, true, true), 45000) : cmFetch(k, true, true));
          if (CM.pub[it]) pre[it] = Object.assign({}, CM.pub[it]);
        }
        if (seen.size) await cmSave();
      } catch (e) { /* the catch-up reads each item itself after picking */ }
    }
    const out = await catchupActionTR(a);
    // An item with no certified round because Evani.app doesn't list it (or isn't answering): its row says that, the plain reason.
    try {
      for (const row of (out && Array.isArray(out.items) ? out.items : [])) {
        if (!row || row.decision !== "skip" || !/^(no independently scored round yet|not sent: own version)/.test(row.reason || "")) continue;
        const P = (CM.pub && CM.pub[row.item]) || pre[row.item]; if (!P) continue; // the re-run drops its saved read of an item before deciding it
        if (P.err && typeof cmDown === "function" && cmDown(P.err)) row.reason = "not sent yet: Evani.app isn't answering right now (" + clip(P.err, 80) + "); the next check tries again";
        else if (!P.err && !cmSendArea(P)) row.reason = cmAreaWords(row.item, P); // v1.5.118
      }
    } catch (e) { /* the rows stand as they are */ }
    return out;
  };
}
// The send's own record carries the reviewer's record too, so a send without its board column is checked the same way.
const roundSnapTR = roundSnap;
roundSnap = function (r, k) {
  const s = roundSnapTR(r, k), R = r && trClean(r.reviewerRec);
  if (R) s.reviewerRec = R;
  if (r && r.lockedRef) s.lockedRef = String(r.lockedRef).slice(0, 64);
  return s;
};
// autoShare: the certification goes with the other extra fields (an Evani.App that refuses them as unknown is asked again without).
const srShareExtraTR = srShareExtra;
srShareExtra = function (e) {
  const x = srShareExtraTR(e);
  return e && e.trust && e.trust.certified ? Object.assign(x, { trust: e.trust }) : x;
};
// The panel's own Share: only a certified round's package goes, with its certification.
const cmShareClickTR = cmShareClick;
cmShareClick = async function (k, ev) {
  const C = EV() && EV().commons, P = CM.pkgs[k && k.id], r = P && k ? (k.rounds || []).find(x => x && x.n === P.round) : null;
  const c = r ? certOf(k, r) : null;
  if (P && (!c || !c.certified)) { P.why = certOwnWords(c || { why: "the tab has no record of that round" }); if (typeof paint === "function") paint(k); return; }
  if (!C || typeof C.share !== "function" || !c) return cmShareClickTR(k, ev);
  const add = trTrust(c, r, k), share0 = C.share, folder = P.folder;
  let swapped = false;
  try { C.share = function (p) { return share0.call(C, p && p.folder === folder ? Object.assign({}, p, add) : p); }; swapped = C.share !== share0; } catch (e) { swapped = false; }
  try { return await cmShareClickTR(k, ev); } finally { if (swapped) { try { C.share = share0; } catch (e) { /* read-only */ } } }
};

/* ---------- what the column says, and what agents read ---------- */
function trLine(k) {
  if (!k || !sendKind(k)) return "";
  let own = null, cert = null;
  (k.rounds || []).forEach(r => { if (!r || r.score == null || !(r.reviewer && r.reviewer.model) || r.self) return; const c = certOf(k, r); if (c.certified) cert = { r, c }; else own = { r, c }; });
  const best = typeof cmBest === "function" ? cmBest(k) : null;
  if (best) { const c = certOf(k, best); if (c.refOnly) return '<div class="small cmstate warn" data-cm-cert>Not sent: ' + esc(c.why) + ". The tab re-scores it against the locked picture with the column's own reviewer, and sends it if it passes.</div>"; return '<div class="small cmstate ok" data-cm-cert>✓ Certified: reviewed by ' + esc(c.reviewer.model) + " (trusted), against the certified prompt (version " + esc(String(c.prompt ? c.prompt.version : "?")) + ") and Evani.app's locked reference; made by " + esc(c.author.model || "an unknown model") + ". Sending puts it on Evani.app, waiting for Evani.app approval.</div>"; }
  if (own && !cert) return '<div class="small cmstate warn" data-cm-cert>' + esc(certOwnWords(own.c)) + "</div>";
  return "";
}
const commonsBoxTR = commonsBox;
commonsBox = function (k) {
  const h = commonsBoxTR(k);
  if (!k || !sendKind(k) || !h || !/<\/div>$/.test(h)) return h;
  const line = trLine(k);
  if (/data-cm-cert[^>]*>Own version/.test(line) && /own version \(not certified\)/.test(h)) return h.slice(0, -6) + line.replace(/>Own version \(not certified\): [^<]*</, ">Own version (not certified): it stays in this project; only a round reviewed by a trusted model against the item's certified prompt and locked reference goes to Evani.app for Evani.app approval.<") + "</div>"; // the reason is already on the box once
  return line ? h.slice(0, -6) + line + "</div>" : h;
};
const cmReadTR = cmRead;
cmRead = function () {
  return cmReadTR().map(row => {
    const k = colById(row.column); if (!k) return row;
    const r = typeof cmBest === "function" ? cmBest(k) : null;
    const last = r || (k.rounds || []).filter(x => x && x.score != null).slice(-1)[0];
    if (!last) return row;
    const c = certOf(k, last);
    return Object.assign(row, { certified: !!(r && c.certified), ...(r && c.certified ? {} : { certified_why: c.why || "no certified round yet" }), reviewer_model_recorded: c.reviewer.model, reference_locked: !!c.reference.locked, ...(c.reference.sha256 ? { reference_sha256: c.reference.sha256 } : {}) });
  });
};
