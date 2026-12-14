"use strict";
/* Evani.commons (v1.5.72): the author's model reaches Evani's server from the tab's own record. Loaded after onesend.js,
   before as4.js; the same scope. The pure part (the server's model-identity reading, a round's author model) is authormodel.js.
   docs/EVANI_COMMONS.md section 5.1 ("The author's model and the helpers' threads"), docs/ASSET_STUDIO_GUIDE.md 2.4.

   The owner (2026-11-13): "the server does not need to score my submissions because i use trusted models" / "This should be a standard
   process so it should not fail though". The server skips its own scoring of a round only when the package names an author model it can
   read that is not the reviewer's. Before this, the author's model was what the author helper typed (worker_model), retyped by the packer
   into --author-model; nothing checked it, a roster name such as "opus-xhigh" has no version (the server can't read it), and an empty one
   was allowed. Now:
   1. When a round is posted the tab records which helper authored THAT round (its thread id, kept through a later handover or a change of
      the column's author pick) and the helper type the tab started it on (round.authorRec: { thread, spec, model, src }). The model is the
      versioned name Evani.App's helper list gives that type ("Opus 5.5 xhigh"), else the tab's own table of its fixed types; an OpenAI pick
      is its model id ("gpt-6.1-sol"). A helper's own words never decide it.
   2. The packer's brief gives that name as --author-model; when the tab can't know it, "unknown" (never empty: the export refuses empty).
      When the packer posts, a package that names another model than the tab's record is refused with the reason (pack it again); on the
      owner's click such a package is packed again rather than reused. A package made before 1.5.72 that names no author model still goes.
   3. (Until 1.5.88) a round whose author and reviewer were the same model was not sent automatically, for the server's scoring. Since
      1.5.89 the author never decides anything (the owner, 2026-11-17: "It doesn't matter who builds the model"): only the reviewer must
      be trusted (certify.js), so that hold is gone; the column and the commons read still say when both are the same model.
   4. Every send names the round's author and reviewer helper threads (author_thread, reviewer_thread) beside its column and round, as data,
      so Evani.App can read the author's model from that session itself and sign it (its part; it ignores fields it doesn't know). */

const AM_THREAD_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const amThreadOk = id => (typeof id === "string" && AM_THREAD_RE.test(id.trim()) ? id.trim() : "");
const amWorkers = () => (typeof ACCTS === "object" && ACCTS && Array.isArray(ACCTS.workers) ? ACCTS.workers : []);
const amOf = r => amResolve(r, amWorkers(), typeof WORKER_LABEL === "object" ? WORKER_LABEL : {});

/* ---------- 1. what each author runs on, and each round's author ---------- */
// The model part of an agents.start spec (models.js specOf): a roster name, or "openai:<account>|<model>|<effort>".
function amSpecKey(s) {
  if (!s || typeof s !== "object") return "";
  if (s.model && s.account) return MODELS.openaiValue(String(s.account), String(s.model), String(s.effort || "")).slice(0, 160);
  return String(s.worker || "").slice(0, 60);
}
// The same from Evani.App's helper list entry ({ worker, account, model?, effort? }).
function amHostSpec(a) {
  if (!a || typeof a !== "object") return "";
  if (typeof a.model === "string" && a.model && typeof a.account === "string" && a.account && !a.worker) return MODELS.openaiValue(a.account, a.model, String(a.effort || "")).slice(0, 160);
  return typeof a.worker === "string" ? a.worker.slice(0, 60) : "";
}
// The spec a helper the tab started before 1.5.72 runs on: the pick it was started from (LOOP.pick), as the tab chose it then.
function amOldSpec(k, L) {
  try { const ch = authorChain(k), i = Math.max(0, Math.min(+L.pick || 0, ch.length - 1)), s = ch[i] || {}; return s.model ? MODELS.openaiValue(String(s.account || ""), String(s.model), String(s.effort || "")) : String(s.worker || ""); } catch (e) { return ""; }
}
function amClean(rec) {
  if (!rec || typeof rec !== "object") return null;
  const out = { src: rec.src === "outside" || rec.src === "older" || rec.src === "app" ? rec.src : "tab" };
  const t = amThreadOk(rec.thread); if (t) out.thread = t;
  if (typeof rec.spec === "string" && rec.spec) out.spec = rec.spec.slice(0, 160);
  if (typeof rec.model === "string" && rec.model) out.model = rec.model.slice(0, 60);
  return out;
}
/* A helper's submit_round runs in Evani.App's hidden copy of the tab, whose LOOP is empty or as old as that copy: as4.js calls amPreRound
   first, which reads the stored loop record (the visible copy saves it whenever it starts or adopts a helper; robust.js liveHelpers reads it
   the same way). Never throws: an unreadable record leaves the copy's own LOOP. */
let AM_LP = null;
async function amPreRound() {
  AM_LP = null;
  if (VIEW) return; // the visible copy's own LOOP is the newest
  try { await loadAccounts(true); } catch (e) { /* the list the copy already has stands (an older Evani.App: no model_identity, no error) */ } // v1.5.76: the helper types' model_identity, fresh
  try { const lp = await window.evani.storage.get("loop"); AM_LP = lp && lp.v === 1 && lp.cols && typeof lp.cols === "object" ? lp.cols : null; } catch (e) { AM_LP = null; }
}
// The column's author helper as the tab started it: the stored record in the hidden copy, else this copy's LOOP; only one that belongs to
// this column's item (a renumbered or changed column has new helpers).
function amLoopOf(k) {
  const own = typeof lcIf === "function" ? lcIf(k) : null, stored = AM_LP && AM_LP[k.id] && typeof AM_LP[k.id] === "object" ? AM_LP[k.id] : null;
  const L = (stored && stored.id ? stored : null) || (own && own.id ? own : null);
  return L && !(L.key && typeof itemKey === "function" && L.key !== itemKey(k)) ? L : null;
}
/* acceptRound (as1.js) calls this for every posted round. a.authorRec: replayed from the journal as it was recorded. a.outside: the round
   was posted while the column wasn't running for the tab's own author (as4.js submitRound). Else the column's author helper is the one the
   tab started (LOOP.cols): its thread and the helper type it was started on. */
function amRecord(k, r, a) {
  const A = a || {};
  if (A.authorRec) { const c = amClean(A.authorRec); if (c) r.authorRec = c; return; }
  const L = amLoopOf(k); AM_LP = null; // read once, for this post only
  /* v1.5.105: Evani.App's own record of the helper whose submit_round this is (commonsReviewSeenCore.ts AUTHOR_ARG). Evani.App checks
     every send's author_thread against exactly that record, so it is the round's author thread; the tab's start record still gives the
     helper type (the author's model, information only). A record of another shape is refused, never ignored (reviewseen.js rvOf). */
  const app = amAppAuthor(A.appAuthor);
  if (A.outside || !L) { r.authorRec = app ? { src: "app", thread: app } : { src: "outside" }; return; }
  const spec = L.spec || amOldSpec(k, L), rec = { src: app ? "app" : "tab", thread: app || amThreadOk(L.id), spec };
  const m = amFromSpec(spec, amWorkers(), WORKER_LABEL); if (m) rec.model = m;
  r.authorRec = amClean(rec);
}
// Evani.App's author record for a post: the thread, "" when it passed none (an older Evani.App, or a call it couldn't tie to one helper).
function amAppAuthor(v) {
  if (v === undefined) return "";
  const t = v && typeof v === "object" ? amThreadOk(v.thread) : "";
  if (!t) throw new Error("Not taken: Evani.App's record of who posts this round can't be read here. Nothing was recorded; tell the orchestrator.");
  return t;
}
// The round's author helper thread: its own record, else (an older round) the helper the round card names (as2.js markAuthor).
const amAuthorThread = r => (r && r.authorRec && amThreadOk(r.authorRec.thread)) || (r && amThreadOk(r.author)) || "";

/* ---------- 2. the send's own record carries the author (resolved once, when it is queued) ---------- */
const roundSnapAM = roundSnap;
roundSnap = function (r, k) {
  const s = roundSnapAM(r, k), A = amOf(r);
  const rec = amClean(r.authorRec) || (A.known ? { src: "older" } : null); // older: a round posted before 1.5.72, its stored author read
  if (rec) { if (A.known) rec.model = A.name; s.authorRec = rec; }
  const t = amAuthorThread(r); if (t && !(s.authorRec && s.authorRec.thread)) s.author = t;
  return s;
};

/* ---------- 3. the packer's brief and its package ---------- */
const AM_BRIEF_LINE = A => "- Author model (the tab's own record of the helper that authored this round, data; recorded only, it never decides whether the round is certified): " + A.name + (A.known ? "." : " (the tab can't know it: " + A.why + ").") + " Pass it to --author-model exactly as given; never leave it out, never change or guess it.";
const packBriefAM = packBrief;
packBrief = function (k, r, views) {
  const A = amOf(r);
  const s = packBriefAM(k, Object.assign({}, r, { worker: A.name }), views); // commons.js puts r.worker in the facts and in --author-model
  return s.replace(/\n\nSTEPS \(/, () => "\n" + AM_BRIEF_LINE(A) + "\n\nSTEPS (");
};
// The round a packer posts for: the send waiting for it (its own record), else the board's column.
function amPostedRound(a) {
  const waiting = Object.keys(CM.sent || {}).map(x => CM.sent[x]).filter(x => x && x.snap && x.col === a.column && x.round === a.round && (x.state === "packing" || x.state === "queued"));
  const m = PKG_DIR.exec(String(a.folder || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""));
  const s0 = waiting.find(x => m && x.item === m[1]) || (waiting.length === 1 ? waiting[0] : null);
  const k = s0 ? s0.snap : colById(a.column);
  return k ? (k.rounds || []).find(x => x && x.n === a.round) || null : null;
}
/* A package that names a different author model than the tab's record of the round: plain words, else "".
   Only a package that names a model the server would read differently is refused: one made before 1.5.72 that names none (the server
   scores it itself, as it always did), or any package of a round whose author the tab can't know, still goes (DONE WHEN 5). */
function amPkgWhy(got, A, n) {
  const g = typeof got === "string" ? got.trim() : "";
  if (!g || !A || !A.known || amIdentity(g) === A.identity) return "";
  return "the package names the author model \"" + g.slice(0, 60) + "\", but the tab's record of round " + n + "'s author is \"" + A.name + "\": pack it again with --author-model \"" + A.name + "\" exactly as the brief gives it";
}
async function amPkgProblem(folder, r) {
  if (!r || typeof psManifest !== "function") return "";
  const man = await psManifest(folder); if (!man || !man.score) return "";
  return amPkgWhy(man.score.author_model, amOf(r), r.n);
}
const cmPackagedAM = cmPackaged;
cmPackaged = async function (a) {
  if (a && a.folder && !(Array.isArray(a.problems) && a.problems.length)) {
    await syncState(); await cmLoad();
    if (!ABIL && typeof refreshAbilities === "function") await refreshAbilities(); // the hidden copy reads files only once it has asked (as cmPackaged does)
    const p = await amPkgProblem(a.folder, amPostedRound(a));
    if (p) { await cmPackagedAM({ column: a.column, round: a.round, problems: [p] }); throw new Error("Not taken: " + p + ". Nothing was sent."); }
  }
  return cmPackagedAM(a);
};
// The owner's click reuses a package of the round only when it names the author model the tab has for it now (else it is packed again).
const osPkgCurrentAM = osPkgCurrent;
osPkgCurrent = async function (k, r) {
  const pk = await osPkgCurrentAM(k, r);
  return pk && (await amPkgProblem(pk.folder, r)) ? null : pk;
};

/* ---------- 4. the same model on both sides (information only since 1.5.89) ---------- */
// Plain words when round r's author and reviewer are the same model, else "".
function amSameWhy(r) {
  const A = r ? amOf(r) : null, id = A && A.known && r.reviewer ? amSame(A.name, r.reviewer.model) : "";
  return id ? "the author and the reviewer of round " + r.n + " are the same model (" + amWords(id) + ")" : "";
}

/* ---------- 5. the helpers' threads go with every send (Evani.App's part reads the author's model from that session) ---------- */
function amThreads(r, k) {
  const at = amAuthorThread(r), rt = typeof reviewAgentOf === "function" ? reviewAgentOf(r, k) : amThreadOk(r && r.reviewerId);
  return Object.assign({}, at ? { author_thread: at } : {}, rt ? { reviewer_thread: rt } : {});
}
// autoShare: the extra fields (an Evani.App that refuses them as unknown is asked again without: autosend.js).
const srShareExtraAM = srShareExtra;
srShareExtra = function (e) {
  const x = srShareExtraAM(e), k = e ? entryCol(e) : null, r = k ? entryRound(k, e) : null;
  return Object.assign(x, r ? amThreads(r, k && colById(k.id) && itemKeyOf(colById(k.id)) === e.item ? colById(k.id) : null) : {});
};
// The panel's own Share (a click by hand): the same two fields on that one call, for that package only.
const cmShareClickAM = cmShareClick;
cmShareClick = async function (k, ev) {
  const C = EV() && EV().commons, P = CM.pkgs[k && k.id], r = P && k ? (k.rounds || []).find(x => x && x.n === P.round) : null;
  const add = r ? amThreads(r, k) : {};
  if (!C || typeof C.share !== "function" || !Object.keys(add).length) return cmShareClickAM(k, ev);
  const share0 = C.share, folder = P.folder;
  let swapped = false;
  try { C.share = function (p) { return share0.call(C, p && p.folder === folder ? Object.assign({}, p, add) : p); }; swapped = C.share !== share0; } catch (e) { swapped = false; } // a read-only bridge: the call goes as before
  try { return await cmShareClickAM(k, ev); } finally { if (swapped) { try { C.share = share0; } catch (e) { /* read-only */ } } }
};

/* ---------- 6. what the column says ---------- */
function amLine(k) {
  // v1.5.88: the best certified round, else the latest independently reviewed one (an own version still says whose its author was)
  const r = (typeof cmBest === "function" ? cmBest(k) : null) || (k.rounds || []).filter(x => x && x.score != null && x.reviewer && x.reviewer.model && !x.self).slice(-1)[0]; if (!r) return "";
  const A = amOf(r), same = amSameWhy(r);
  if (!A.known) return '<div class="small cmstate" data-cm-author title="' + esc(A.why) + '">Author model unknown (' + esc(A.why) + "): recorded only; the trusted reviewer is what certifies a round.</div>";
  return '<div class="small cmstate" data-cm-author>Author model: ' + esc(A.name) + (same ? " (the reviewer is the same model)" : "") + "</div>";
}
const commonsBoxAM = commonsBox;
commonsBox = function (k) {
  const h = commonsBoxAM(k);
  if (!k || !sendKind(k) || !h || !/<\/div>$/.test(h)) return h;
  const line = amLine(k);
  return line ? h.slice(0, -6) + line + "</div>" : h;
};
// Agents read it too (custom_tab_read "commons"): the best round's author model, whether the server can read it, and why not.
const cmReadAM = cmRead;
cmRead = function () {
  return cmReadAM().map(row => {
    const k = colById(row.column), r = k && typeof cmBest === "function" ? cmBest(k) : null; if (!r) return row;
    const A = amOf(r), same = amSameWhy(r);
    return Object.assign(row, { author_model: A.name, author_model_known: A.known, ...(A.known ? {} : { author_model_why: A.why }), ...(same ? { same_model: same } : {}), ...amThreads(r, k) });
  });
};
